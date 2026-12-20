//! Opens repository URLs as new Projects against real PostgreSQL and RustFS.
//! The remote is a local repository read by the same snapshot code the HTTPS
//! executor uses, so ref selection and limits are exercised for real.

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use sqlx::Row;

use super::super::*;
use super::actual_https_fixture::{
    assert_head_is_verified_and_admitted, create_bucket, fixture_keyring, fixture_pool,
    object_store, required, reset_schema,
};
use crate::audit::AuditEventId;
use crate::database::{MigrationOptions, run_embedded_migrations};
use crate::project::{ProjectAuditContext, ProjectName, ProjectOwner, ProjectSlug};

/// Serves `fetch_snapshot` from a local repository path chosen by the locator:
/// `<root>/<repository>`.
struct LocalSnapshotExecutor {
    root: PathBuf,
}

impl GitRemoteExecutor for LocalSnapshotExecutor {
    fn import<'a>(&'a self, _: GitExecution<'a>) -> GitExecutionFuture<'a> {
        Box::pin(async { Err(GitExecutorError::Unavailable) })
    }

    fn pull<'a>(&'a self, _: GitUpdateExecution<'a>) -> GitExecutionFuture<'a> {
        Box::pin(async { Err(GitExecutorError::Unavailable) })
    }

    fn commit_and_push<'a>(&'a self, _: GitPushExecution<'a>) -> GitExecutionFuture<'a> {
        Box::pin(async { Err(GitExecutorError::Unavailable) })
    }

    fn fetch_snapshot<'a>(&'a self, input: GitSnapshotRequest<'a>) -> GitSnapshotFuture<'a> {
        Box::pin(async move {
            assert!(
                input.credential.is_none(),
                "fixture user links no credential"
            );
            let url = url::Url::parse(input.repository_url).unwrap();
            let repository = url.path().trim_start_matches('/').trim_end_matches(".git");
            let path = self.root.join(repository);
            let tree_path = input.tree_path.map(str::to_owned);
            tokio::task::spawn_blocking(move || {
                embedded::tests::local_snapshot(path.to_str().unwrap(), tree_path.as_deref())
            })
            .await
            .unwrap()
        })
    }
}

#[tokio::test]
#[ignore = "requires tests/fixtures/git-repository-open/run.sh"]
async fn repository_urls_open_as_new_projects() {
    let pool = fixture_pool().await;
    reset_schema(&pool).await;
    run_embedded_migrations(
        &pool,
        MigrationOptions::new(Duration::from_secs(5), Duration::from_secs(30)).unwrap(),
    )
    .await
    .unwrap();
    let endpoint = required("NURITEO_TEST_S3_ENDPOINT");
    let s3_ca = required("NURITEO_TEST_S3_CA_FILE");
    create_bucket(&endpoint, &fs::read(&s3_ca).unwrap()).await;
    let store = object_store(&endpoint, &s3_ca).await;

    let root = tempfile::TempDir::new().unwrap();
    let owner_dir = root.path().join("octo");
    fs::create_dir_all(&owner_dir).unwrap();
    let app = embedded::tests::snapshot_fixture();
    fs::rename(app.path(), owner_dir.join("app")).unwrap();
    let huge = embedded::tests::oversized_fixture();
    fs::rename(huge.path(), owner_dir.join("huge")).unwrap();

    let user_id = UserId::new();
    seed_user(&pool, user_id).await;
    let integrations = IntegrationRepository::new(pool.clone(), fixture_keyring());
    let service = GitOperationService::new(
        integrations,
        Arc::new(LocalSnapshotExecutor {
            root: root.path().to_owned(),
        }),
    )
    .with_working_head_store(Arc::new(working_head::S3GitWorkingHeadStore::new(
        pool.clone(),
        store,
        crate::quota::EffectiveQuota::unlimited(),
    )));
    let open = |repository: &str, tree_path: Option<&str>, slug: &str| {
        let locator =
            GitRepositoryLocator::new(GitRepositoryHost::GitHub, repository, tree_path).unwrap();
        let audit = ProjectAuditContext::new(
            AuditEventId::new(),
            user_id,
            Some("Git Owner".to_owned()),
            format!("open-{slug}"),
            None,
        );
        let service = service.clone();
        let slug = slug.to_owned();
        async move {
            service
                .open_repository(GitRepositoryOpenRequest {
                    actor_user_id: user_id,
                    locator: &locator,
                    owner: ProjectOwner::User(user_id),
                    slug: ProjectSlug::new(slug.clone()).unwrap(),
                    name: ProjectName::new(format!("Opened {slug}")).unwrap(),
                    audit: &audit,
                    correlation_id: &format!("open-{slug}"),
                })
                .await
        }
    };

    // Success: no path opens the default branch with its whole tree.
    let opened = open("octo/app", None, "app-main").await.unwrap();
    assert_eq!(opened.reference.kind, GitReferenceKind::Branch);
    assert_eq!(opened.reference.name, "main");
    assert_eq!(opened.file_count, 3);
    assert!(
        !opened.linked,
        "the built-in github.com origin is never bound"
    );
    assert_head_is_verified_and_admitted(&pool, opened.project.id()).await;
    assert_eq!(opened.project.slug().to_string(), "app-main");

    // Ref selection: a slashed branch plus a directory, and a tag.
    let directory = open("octo/app", Some("feature/login/examples/blog"), "app-blog")
        .await
        .unwrap();
    assert_eq!(directory.reference.name, "feature/login");
    assert_eq!(
        directory.reference.subpath.as_deref(),
        Some("examples/blog")
    );
    assert_eq!(directory.file_count, 2);
    assert_head_is_verified_and_admitted(&pool, directory.project.id()).await;
    let tag = open("octo/app", Some("v1.0.0"), "app-tag").await.unwrap();
    assert_eq!(tag.reference.kind, GitReferenceKind::Tag);
    assert_ne!(tag.head_sha, opened.head_sha);

    // Failures create nothing.
    let before = project_count(&pool).await;
    assert_eq!(
        open("octo/app", Some("no-such-branch"), "app-missing")
            .await
            .unwrap_err(),
        GitOperationError::NotFound
    );
    assert_eq!(
        open("octo/huge", None, "huge").await.unwrap_err(),
        GitOperationError::TransferLimitExceeded
    );
    assert_eq!(
        open("octo/app", None, "app-main").await.unwrap_err(),
        GitOperationError::Conflict
    );
    assert_eq!(project_count(&pool).await, before);
    let remotes: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM project_git_remotes")
        .fetch_one(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap();
    assert_eq!(remotes, 0);
    let audit = sqlx::query(
        "SELECT COUNT(*) FILTER (WHERE action_code='git.project_opened') AS opened,
                COUNT(*) FILTER (WHERE action_code='project.created') AS created
         FROM audit_events",
    )
    .fetch_one(&mut *pool.acquire().await.unwrap())
    .await
    .unwrap();
    assert_eq!(audit.get::<i64, _>("opened"), 3);
    assert_eq!(audit.get::<i64, _>("created"), 3);
    pool.close(Duration::from_secs(2)).await.unwrap();
}

async fn seed_user(pool: &crate::database::DatabasePool, user: UserId) {
    let mut connection = pool.acquire().await.unwrap();
    sqlx::query("INSERT INTO users(id,email,normalized_email,display_name) VALUES($1::uuid,'open@example.test','open@example.test','Git Owner')")
        .bind(user.to_string()).execute(&mut *connection).await.unwrap();
    sqlx::query("INSERT INTO storage_scopes(id,owner_user_id) VALUES($1::uuid,$2::uuid)")
        .bind(crate::workspace::StorageScopeId::new().to_string())
        .bind(user.to_string())
        .execute(&mut *connection)
        .await
        .unwrap();
}

async fn project_count(pool: &crate::database::DatabasePool) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM projects")
        .fetch_one(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap()
}
