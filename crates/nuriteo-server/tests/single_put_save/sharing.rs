#![allow(unused_imports)]
use super::fake_store::*;
use super::postgres_bucket::*;
use super::relay_client::*;
use super::*;

use nuriteo_server::project_sharing::{
    DuplicateProject, DuplicateSource, MAX_ACTIVE_SHARE_LINKS, ProjectDuplicateError,
    ProjectDuplicateKey, ProjectDuplicateService, ProjectOriginKind, ProjectOriginService,
    ProjectShareLinkService, ShareLinkError, ShareLinkScope, ShareLinkState, ShareLinkToken,
};

fn audit(actor: &str) -> ProjectAuditContext {
    ProjectAuditContext::new(
        AuditEventId::new(),
        UserId::from_str(actor).unwrap(),
        Some("Sharing Test".into()),
        "project-sharing-integration".into(),
        None,
    )
}

fn user(id: &str) -> UserId {
    UserId::from_str(id).unwrap()
}

fn project(id: &str) -> ProjectId {
    ProjectId::from_str(id).unwrap()
}

fn personal(id: &str) -> ProjectOwner {
    ProjectOwner::User(user(id))
}

fn organization() -> ProjectOwner {
    ProjectOwner::Organization(OrganizationId::from_str(ORG).unwrap())
}

fn duplicate_request(
    actor: &str,
    source: DuplicateSource,
    destination: ProjectOwner,
    slug: &str,
    key: &str,
) -> DuplicateProject {
    DuplicateProject {
        actor_user_id: user(actor),
        source,
        destination_owner: destination,
        destination_slug: ProjectSlug::new(slug.into()).unwrap(),
        destination_name: ProjectName::new(format!("Copy {slug}")).unwrap(),
        idempotency_key: ProjectDuplicateKey::new(key.into()).unwrap(),
    }
}

fn source_a() -> DuplicateSource {
    DuplicateSource::Project {
        owner: personal(USER),
        project_id: project(PROJECT_A),
    }
}

async fn scalar_count(pool: &DatabasePool, statement: &'static str, bind: &str) -> i64 {
    sqlx::query_scalar(statement)
        .bind(bind)
        .fetch_one(&mut *pool.acquire().await.unwrap())
        .await
        .unwrap()
}

#[tokio::test]
#[ignore = "requires tests/fixtures/project-sharing/run.sh"]
pub(crate) async fn project_duplicates_and_share_links_enforce_access() {
    let pool = fixture_pool().await;
    reset_and_seed(&pool).await;
    InstanceSettingsRepository::new(pool.clone(), Duration::from_secs(5))
        .unwrap()
        .materialize(&InstanceSettingBootstrap::empty())
        .await
        .unwrap();
    // Personal Workspaces for the Users that receive copies.
    pool.acquire()
        .await
        .unwrap()
        .execute(
            "INSERT INTO storage_scopes (id,owner_user_id) VALUES \
             ('0199ee6c-c777-7000-8000-000000008012','0199ee6c-c777-7000-8000-000000008002'),\
             ('0199ee6c-c777-7000-8000-000000008014','0199ee6c-c777-7000-8000-000000008004'),\
             ('0199ee6c-c777-7000-8000-000000008016','0199ee6c-c777-7000-8000-000000008006')",
        )
        .await
        .unwrap();
    let endpoint = env::var(S3_ENDPOINT_ENV).unwrap();
    let ca_file = env::var(S3_CA_ENV).unwrap();
    create_bucket(&endpoint, &ca_file).await;
    let config = ObjectStorageConfig::load(
        &FixtureEnvironment {
            endpoint,
            ca_file: ca_file.clone(),
        },
        &SystemFileReader,
    )
    .unwrap();
    let store = S3ObjectStore::new(&config, OperationLimits::default())
        .await
        .unwrap();

    // Save one file into the personal source Project.
    let creator = SinglePutService::new(
        pool.clone(),
        store.clone(),
        SinglePutServicePolicy::new(Duration::from_secs(5), 5).unwrap(),
        IdempotencySecret::new([0x77; 32]).unwrap(),
    )
    .unwrap();
    let verifier = StagingVerifier::new(
        pool.clone(),
        store.clone(),
        StagingVerifierPolicy::new(Duration::from_secs(5)).unwrap(),
    );
    let committer = WorkingHeadCommitService::new(
        pool.clone(),
        store.clone(),
        WorkingHeadCommitPolicy::new(Duration::from_secs(5)).unwrap(),
    );
    let body = canonical_test_bundle(PROJECT_A, SCOPE, "src/app.ts", b"export const a = 1;\n");
    let mut save = request(PROJECT_A, "project-sharing-src1", &body);
    save.expected_logical_bytes = 20;
    save.expected_file_count = 1;
    let session = creator.create(save).await.unwrap();
    assert!(
        send_with_mutation(
            &fixture_http_client(&ca_file),
            session.capability().request(),
            &body,
            None,
            None,
        )
        .await
    );
    let verified = verifier
        .verify(verification_context(PROJECT_A, session.session_id()))
        .await
        .unwrap();
    committer.commit(&verified).await.unwrap();

    let duplicates = ProjectDuplicateService::new(pool.clone(), store.clone());
    let links = ProjectShareLinkService::new(pool.clone());
    let origins = ProjectOriginService::new(pool.clone());

    // #5: the owner duplicates into their own Workspace. Content and template
    // move; roles, versions and share links do not. Replays are idempotent.
    let own = duplicate_request(
        USER,
        source_a(),
        personal(USER),
        "save-a-copy",
        "dup-own-0001",
    );
    let copied = duplicates
        .duplicate(own.clone(), &audit(USER))
        .await
        .unwrap();
    assert!(!copied.is_idempotent_retry());
    assert_eq!(copied.project().lock_version().get(), 2);
    let replay = duplicates
        .duplicate(own.clone(), &audit(USER))
        .await
        .unwrap();
    assert!(replay.is_idempotent_retry());
    assert_eq!(replay.project().id(), copied.project().id());
    assert_eq!(
        duplicates
            .duplicate(
                DuplicateProject {
                    destination_slug: ProjectSlug::new("other-slug".into()).unwrap(),
                    ..own
                },
                &audit(USER)
            )
            .await,
        Err(ProjectDuplicateError::IdempotencyConflict)
    );
    let destination: (String, String, String, String) = sqlx::query_as(
        "SELECT bundle.object_key,project.storage_scope_id::text,duplicate.source_project_id::text,\
                duplicate.source_kind \
         FROM projects project \
         JOIN bundles bundle ON bundle.id=project.working_head_bundle_id \
         JOIN project_duplicates duplicate ON duplicate.destination_project_id=project.id \
         WHERE project.id=$1::uuid",
    )
    .bind(copied.project().id().to_string())
    .fetch_one(&mut *pool.acquire().await.unwrap())
    .await
    .unwrap();
    assert_eq!(
        (destination.2.as_str(), destination.3.as_str()),
        (PROJECT_A, "project")
    );
    let object = store
        .get(&ObjectKey::parse(destination.0).unwrap())
        .await
        .unwrap();
    let tree = decode_git_bundle(
        copied.project().id(),
        StorageScopeId::from_str(&destination.1).unwrap(),
        &object.body,
    )
    .unwrap();
    assert_eq!(tree.files().len(), 1);
    assert_eq!(tree.files()[0].path(), "src/app.ts");
    assert_eq!(tree.files()[0].content(), b"export const a = 1;\n");
    let origin = origins
        .origin(user(USER), personal(USER), copied.project().id())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(origin.kind, ProjectOriginKind::Project);
    assert_eq!(origin.source_name.as_deref(), Some("Save A"));
    assert_eq!(
        origin.source_project.map(|source| source.project_id),
        Some(project(PROJECT_A))
    );

    // Users who cannot read the source cannot copy it, and nobody copies
    // into an Organization they do not own.
    assert_eq!(
        duplicates
            .duplicate(
                duplicate_request(
                    OUTSIDER,
                    source_a(),
                    personal(OUTSIDER),
                    "stolen",
                    "dup-out-0001"
                ),
                &audit(OUTSIDER)
            )
            .await,
        Err(ProjectDuplicateError::SourceUnavailable)
    );
    let org_read_source = DuplicateSource::Project {
        owner: organization(),
        project_id: project(ORG_PROJECT_READ),
    };
    let read_copy = duplicates
        .duplicate(
            duplicate_request(
                ORG_READ,
                org_read_source.clone(),
                personal(ORG_READ),
                "read-copy",
                "dup-read-0001",
            ),
            &audit(ORG_READ),
        )
        .await
        .unwrap();
    // The source was never saved: the copy is an empty Project.
    assert_eq!(read_copy.project().lock_version().get(), 1);
    assert_eq!(
        duplicates
            .duplicate(
                duplicate_request(
                    ORG_READ,
                    org_read_source.clone(),
                    organization(),
                    "read-copy-org",
                    "dup-read-0002",
                ),
                &audit(ORG_READ),
            )
            .await,
        Err(ProjectDuplicateError::Forbidden)
    );
    assert_eq!(
        duplicates
            .duplicate(
                duplicate_request(
                    ORG_MEMBER,
                    org_read_source,
                    personal(ORG_MEMBER),
                    "member-copy",
                    "dup-member-01",
                ),
                &audit(ORG_MEMBER),
            )
            .await,
        Err(ProjectDuplicateError::SourceUnavailable)
    );

    // #6: only admins manage links; organization scope needs an Organization
    // Project; expiry is bounded.
    assert_eq!(
        links
            .create(
                &audit(USER),
                personal(USER),
                project(PROJECT_A),
                ShareLinkScope::Organization,
                None
            )
            .await
            .unwrap_err(),
        ShareLinkError::InvalidInput
    );
    let now = time::OffsetDateTime::now_utc();
    for invalid in [
        now + time::Duration::seconds(10),
        now + time::Duration::days(400),
    ] {
        assert_eq!(
            links
                .create(
                    &audit(USER),
                    personal(USER),
                    project(PROJECT_A),
                    ShareLinkScope::Anyone,
                    Some(nuriteo_server::identity::Timestamp::from_datetime(invalid).unwrap()),
                )
                .await
                .unwrap_err(),
            ShareLinkError::InvalidInput
        );
    }
    assert_eq!(
        links
            .create(
                &audit(ORG_READ),
                organization(),
                project(ORG_PROJECT_READ),
                ShareLinkScope::Anyone,
                None
            )
            .await
            .unwrap_err(),
        ShareLinkError::Forbidden
    );
    assert_eq!(
        links
            .create(
                &audit(ORG_MEMBER),
                organization(),
                project(ORG_PROJECT_READ),
                ShareLinkScope::Anyone,
                None
            )
            .await
            .unwrap_err(),
        ShareLinkError::NotFound
    );
    assert_eq!(
        links
            .create(
                &audit(OUTSIDER),
                personal(USER),
                project(PROJECT_A),
                ShareLinkScope::Anyone,
                None
            )
            .await
            .unwrap_err(),
        ShareLinkError::NotFound
    );

    let (anyone_link, anyone_token) = links
        .create(
            &audit(USER),
            personal(USER),
            project(PROJECT_A),
            ShareLinkScope::Anyone,
            None,
        )
        .await
        .unwrap();
    assert_eq!(anyone_link.state, ShareLinkState::Active);
    // Only the digest is stored.
    assert_eq!(
        scalar_count(
            &pool,
            "SELECT COUNT(*) FROM project_share_links \
             WHERE token_digest=sha256(convert_to($1,'UTF8'))",
            anyone_token.expose(),
        )
        .await,
        1
    );
    assert_eq!(
        scalar_count(
            &pool,
            "SELECT COUNT(*) FROM project_share_links WHERE encode(token_digest,'escape') LIKE '%' || $1 || '%'",
            anyone_token.expose(),
        )
        .await,
        0
    );
    let shared = links.resolve(&anyone_token, None).await.unwrap();
    assert_eq!(shared.project_id, project(PROJECT_A));
    assert!(shared.has_content);
    assert_eq!(shared.version, 2);

    // Anyone holding the link can copy it into a Workspace they own; the copy
    // does not reveal the source to someone who still cannot read it.
    let via_link = duplicates
        .duplicate(
            duplicate_request(
                OUTSIDER,
                DuplicateSource::ShareLink(anyone_token.clone()),
                personal(OUTSIDER),
                "linked-copy",
                "dup-link-0001",
            ),
            &audit(OUTSIDER),
        )
        .await
        .unwrap();
    assert_eq!(via_link.project().lock_version().get(), 2);
    let linked_origin = origins
        .origin(user(OUTSIDER), personal(OUTSIDER), via_link.project().id())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(linked_origin.source_project, None);
    assert_eq!(linked_origin.source_name.as_deref(), Some("Save A"));

    // Organization scope: members only, and signed-out visitors are asked to sign in.
    let (_, org_token) = links
        .create(
            &audit(ORG_OWNER),
            organization(),
            project(ORG_PROJECT_READ),
            ShareLinkScope::Organization,
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        links.resolve(&org_token, None).await.unwrap_err(),
        ShareLinkError::AuthenticationRequired
    );
    assert_eq!(
        links
            .resolve(&org_token, Some(user(OUTSIDER)))
            .await
            .unwrap_err(),
        ShareLinkError::NotFound
    );
    assert!(
        !links
            .resolve(&org_token, Some(user(ORG_MEMBER)))
            .await
            .unwrap()
            .has_content
    );
    assert_eq!(
        duplicates
            .duplicate(
                duplicate_request(
                    OUTSIDER,
                    DuplicateSource::ShareLink(org_token.clone()),
                    personal(OUTSIDER),
                    "org-link-copy",
                    "dup-orglink-01",
                ),
                &audit(OUTSIDER),
            )
            .await,
        Err(ProjectDuplicateError::SourceUnavailable)
    );
    duplicates
        .duplicate(
            duplicate_request(
                ORG_MEMBER,
                DuplicateSource::ShareLink(org_token.clone()),
                personal(ORG_MEMBER),
                "org-link-copy",
                "dup-orglink-02",
            ),
            &audit(ORG_MEMBER),
        )
        .await
        .unwrap();

    // Revocation is immediate and idempotent; only admins revoke.
    assert_eq!(
        links
            .revoke(
                &audit(ORG_WRITE),
                personal(USER),
                project(PROJECT_A),
                anyone_link.id
            )
            .await
            .unwrap_err(),
        ShareLinkError::NotFound
    );
    links
        .revoke(
            &audit(USER),
            personal(USER),
            project(PROJECT_A),
            anyone_link.id,
        )
        .await
        .unwrap();
    links
        .revoke(
            &audit(USER),
            personal(USER),
            project(PROJECT_A),
            anyone_link.id,
        )
        .await
        .unwrap();
    assert_eq!(
        links.resolve(&anyone_token, None).await.unwrap_err(),
        ShareLinkError::NotFound
    );
    assert_eq!(
        duplicates
            .duplicate(
                duplicate_request(
                    OUTSIDER,
                    DuplicateSource::ShareLink(anyone_token),
                    personal(OUTSIDER),
                    "after-revoke",
                    "dup-link-0002",
                ),
                &audit(OUTSIDER),
            )
            .await,
        Err(ProjectDuplicateError::SourceUnavailable)
    );
    assert!(
        sqlx::query(
            "UPDATE project_share_links SET revoked_at=NULL,revoked_by_user_id=NULL WHERE id=$1::uuid",
        )
        .bind(anyone_link.id.to_string())
        .execute(&mut *pool.acquire().await.unwrap())
        .await
        .is_err(),
        "revocation must be final"
    );

    // Expiry is evaluated on every request.
    let (expiring, expiring_token) = links
        .create(
            &audit(USER),
            personal(USER),
            project(PROJECT_A),
            ShareLinkScope::Anyone,
            Some(
                nuriteo_server::identity::Timestamp::from_datetime(now + time::Duration::hours(1))
                    .unwrap(),
            ),
        )
        .await
        .unwrap();
    assert!(links.resolve(&expiring_token, None).await.is_ok());
    let mut connection = pool.acquire().await.unwrap();
    connection
        .execute("ALTER TABLE project_share_links DISABLE TRIGGER project_share_links_update_guard")
        .await
        .unwrap();
    sqlx::query(
        "UPDATE project_share_links SET created_at=now()-interval '2 hours',\
                expires_at=now()-interval '1 second',last_accessed_at=NULL WHERE id=$1::uuid",
    )
    .bind(expiring.id.to_string())
    .execute(&mut *connection)
    .await
    .unwrap();
    connection
        .execute("ALTER TABLE project_share_links ENABLE TRIGGER project_share_links_update_guard")
        .await
        .unwrap();
    drop(connection);
    assert_eq!(
        links.resolve(&expiring_token, None).await.unwrap_err(),
        ShareLinkError::NotFound
    );
    let listed = links
        .list(user(USER), personal(USER), project(PROJECT_A))
        .await
        .unwrap();
    let states: Vec<_> = listed.iter().map(|link| (link.id, link.state)).collect();
    assert!(states.contains(&(expiring.id, ShareLinkState::Expired)));
    assert!(states.contains(&(anyone_link.id, ShareLinkState::Revoked)));
    assert_eq!(
        links
            .list(user(ORG_READ), organization(), project(ORG_PROJECT_READ))
            .await
            .unwrap_err(),
        ShareLinkError::Forbidden
    );

    // The number of simultaneously active links is bounded.
    for _ in 0..MAX_ACTIVE_SHARE_LINKS {
        links
            .create(
                &audit(USER),
                personal(USER),
                project(PROJECT_B),
                ShareLinkScope::Anyone,
                None,
            )
            .await
            .unwrap();
    }
    assert_eq!(
        links
            .create(
                &audit(USER),
                personal(USER),
                project(PROJECT_B),
                ShareLinkScope::Anyone,
                None
            )
            .await
            .unwrap_err(),
        ShareLinkError::LimitExceeded
    );

    // Every mutation is audited.
    let audited: Vec<(String, i64)> = sqlx::query_as(
        "SELECT action_code,COUNT(*) FROM audit_events \
         WHERE action_code IN ('project.duplicated','project.share_link_created',\
                               'project.share_link_revoked') \
         GROUP BY action_code ORDER BY action_code",
    )
    .fetch_all(&mut *pool.acquire().await.unwrap())
    .await
    .unwrap();
    assert_eq!(
        audited,
        vec![
            ("project.duplicated".to_owned(), 4),
            (
                "project.share_link_created".to_owned(),
                3 + MAX_ACTIVE_SHARE_LINKS
            ),
            ("project.share_link_revoked".to_owned(), 1),
        ]
    );
}
