//! Deployment lifecycle: admission, file upload, finalization, promotion,
//! deletion, provider publishing and serving.

use std::{collections::BTreeMap, str::FromStr, sync::Arc, time::Duration};

use ::time::OffsetDateTime;
use bytes::Bytes;
use serde_json::json;
use sha1::Sha1;
use sha2::{Digest as _, Sha256};
use sqlx::{Acquire, Postgres, Transaction};
use tokio::time;
use uuid::Uuid;

use crate::{
    audit::{
        ActorType, AuditActor, AuditEvent, AuditEventFields, AuditEventId, AuditMetadata,
        AuditResult, AuditScope, AuditTarget, AuditWriter, ScopeType,
    },
    database::DatabasePool,
    identity::{Timestamp, UserId},
    integration::{CredentialIdentity, IntegrationRepository, SecretValue},
    object_storage::{ObjectKey, ObjectStoreErrorKind, PutRequest, S3ObjectStore},
    project::{
        EffectiveProjectRole, ProjectAccessRepository, ProjectAuditContext, ProjectId, ProjectOwner,
    },
    quota::{EffectiveQuota, QuotaService, QuotaServiceError, QuotaServicePolicy},
    workspace::StorageScopeId,
};

use super::{
    DeploymentState, DeploymentTarget, SiteDeploymentError, SiteDeploymentPolicy,
    hosting::SiteHosting,
    paths::{
        base32_label, candidates_for, content_type_for, is_deployment_label, is_site_label,
        is_valid_build_command, is_valid_file_path, is_valid_output_directory, site_label_prefix,
    },
    providers::{
        DeployProvider, HttpDeployProvider, ProviderError, ProviderFile, ProviderFileSource,
        StoredFileReader, hex,
    },
};

/// One projection for every deployment read; the filter is a literal suffix.
macro_rules! deployment_select {
    ($filter:literal) => {
        concat!(
            "SELECT d.id::text,d.target,d.state,d.spa_fallback,d.file_count,d.total_bytes,",
            "d.created_at,d.ready_at,creator.display_name,d.external_url,d.failure_code,",
            "d.deployment_label,",
            "COALESCE(site.current_deployment_id=d.id,false),",
            "(d.state IN ('uploading','publishing') AND d.expires_at<transaction_timestamp()) ",
            "FROM site_deployments d ",
            "LEFT JOIN users creator ON creator.id=d.created_by_user_id ",
            "LEFT JOIN project_sites site ON site.project_id=d.project_id ",
            $filter
        )
    };
}

const CREDENTIAL_INSTANCE: &str = "instance";
const CREDENTIAL_TYPE: &str = "deploy_user";
const CREDENTIAL_KIND: &str = "access_token";
const PUBLISH_DEADLINE: ::time::Duration = ::time::Duration::minutes(15);
const MAX_LISTED_DEPLOYMENTS: i64 = 50;
const GARBAGE_BATCH: i64 = 200;
const NETLIFY_SPA_RULE: &[u8] = b"/*    /index.html    200\n";
const VERCEL_SPA_CONFIG: &[u8] =
    b"{\"rewrites\":[{\"source\":\"/(.*)\",\"destination\":\"/index.html\"}]}\n";

/// A Project's site: its stable label and the build settings the Studio uses.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectSite {
    pub label: String,
    /// `None` when this instance does not host sites.
    pub url: Option<String>,
    pub output_directory: String,
    pub build_command: Option<String>,
    pub spa_fallback: bool,
    pub current_deployment_id: Option<Uuid>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SiteSettings {
    pub output_directory: String,
    pub build_command: Option<String>,
    pub spa_fallback: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SiteDeployment {
    pub id: Uuid,
    pub target: DeploymentTarget,
    pub state: DeploymentState,
    pub spa_fallback: bool,
    pub file_count: u32,
    pub total_bytes: u64,
    pub created_at: Timestamp,
    pub ready_at: Option<Timestamp>,
    pub created_by_display_name: Option<String>,
    /// Immutable URL of this deployment (Nuriteo) or the provider's URL.
    pub url: Option<String>,
    pub is_current: bool,
    pub failure_code: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeploymentFileInput {
    pub path: String,
    pub size: u64,
    pub sha256: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateDeployment {
    pub target: DeploymentTarget,
    pub files: Vec<DeploymentFileInput>,
    pub spa_fallback: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreatedDeployment {
    pub deployment: SiteDeployment,
    /// Distinct contents the client must upload, by SHA-256.
    pub missing: Vec<[u8; 32]>,
}

/// One response from a site origin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServedFile {
    /// 200, or 404 when the deployment's `404.html` answers a miss.
    pub status: u16,
    pub content_type: String,
    pub etag: String,
    /// Served from an immutable deployment URL rather than the site URL.
    pub immutable: bool,
    pub bytes: Bytes,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeployCredential {
    pub provider: DeployProvider,
    pub account_name: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

/// Who is acting, for authorization and audit.
#[derive(Clone, Debug)]
pub struct ProjectRef {
    pub owner: ProjectOwner,
    pub project_id: ProjectId,
}

#[derive(Clone)]
pub struct SiteDeploymentService {
    inner: Arc<Inner>,
}

struct Inner {
    pool: DatabasePool,
    store: S3ObjectStore,
    integrations: IntegrationRepository,
    providers: HttpDeployProvider,
    quota: QuotaService,
    fallback_quota: EffectiveQuota,
    hosting: Option<SiteHosting>,
    policy: SiteDeploymentPolicy,
}

impl std::fmt::Debug for SiteDeploymentService {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SiteDeploymentService")
            .field("hosting", &self.inner.hosting)
            .finish_non_exhaustive()
    }
}

struct AuthorizedProject {
    storage_scope_id: StorageScopeId,
    slug: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Need {
    Read,
    Write,
}

impl SiteDeploymentService {
    #[allow(clippy::too_many_arguments, reason = "explicit runtime dependencies")]
    #[must_use]
    pub fn new(
        pool: DatabasePool,
        store: S3ObjectStore,
        integrations: IntegrationRepository,
        providers: HttpDeployProvider,
        fallback_quota: EffectiveQuota,
        hosting: Option<SiteHosting>,
        policy: SiteDeploymentPolicy,
    ) -> Self {
        Self {
            inner: Arc::new(Inner {
                quota: QuotaService::new_live(pool.clone(), QuotaServicePolicy::default()),
                pool,
                store,
                integrations,
                providers,
                fallback_quota,
                hosting,
                policy,
            }),
        }
    }

    #[must_use]
    pub fn hosting_available(&self) -> bool {
        self.inner.hosting.is_some()
    }

    #[must_use]
    pub fn policy(&self) -> SiteDeploymentPolicy {
        self.inner.policy
    }

    /// The Project's site, created on first use so its URL is known before
    /// the first deployment.
    pub async fn site(
        &self,
        actor: UserId,
        project: &ProjectRef,
    ) -> Result<ProjectSite, SiteDeploymentError> {
        self.bounded(async {
            let mut connection = self.connection().await?;
            let mut tx = connection.begin().await.map_err(map_sql_error)?;
            let authorized = authorize(&mut tx, actor, project, Need::Read).await?;
            let site = ensure_site(&mut tx, project.project_id, &authorized.slug).await?;
            tx.commit().await.map_err(map_commit_error)?;
            Ok(self.inner.project_site(site))
        })
        .await
    }

    pub async fn update_site(
        &self,
        audit: &ProjectAuditContext,
        project: &ProjectRef,
        settings: SiteSettings,
    ) -> Result<ProjectSite, SiteDeploymentError> {
        if !is_valid_output_directory(&settings.output_directory)
            || settings
                .build_command
                .as_deref()
                .is_some_and(|command| !is_valid_build_command(command))
        {
            return Err(SiteDeploymentError::InvalidInput);
        }
        self.bounded(async {
            let mut connection = self.connection().await?;
            let mut tx = connection.begin().await.map_err(map_sql_error)?;
            let authorized =
                authorize(&mut tx, audit.actor_user_id(), project, Need::Write).await?;
            ensure_site(&mut tx, project.project_id, &authorized.slug).await?;
            sqlx::query(
                "UPDATE project_sites SET output_directory=$2,build_command=$3,spa_fallback=$4,\
                 updated_at=GREATEST(updated_at,transaction_timestamp()) WHERE project_id=$1::uuid",
            )
            .bind(project.project_id.to_string())
            .bind(&settings.output_directory)
            .bind(settings.build_command.as_deref())
            .bind(settings.spa_fallback)
            .execute(&mut *tx)
            .await
            .map_err(map_sql_error)?;
            append_audit(
                &mut tx,
                audit,
                project.project_id,
                "project.site_settings_updated",
                json!({
                    "outputDirectory": settings.output_directory,
                    "buildCommandSet": settings.build_command.is_some(),
                    "spaFallback": settings.spa_fallback,
                }),
            )
            .await?;
            let site = load_site(&mut tx, project.project_id)
                .await?
                .ok_or(SiteDeploymentError::InvariantViolation)?;
            tx.commit().await.map_err(map_commit_error)?;
            Ok(self.inner.project_site(site))
        })
        .await
    }

    /// Newest deployments first, including failed ones.
    pub async fn list(
        &self,
        actor: UserId,
        project: &ProjectRef,
    ) -> Result<Vec<SiteDeployment>, SiteDeploymentError> {
        self.bounded(async {
            let mut connection = self.connection().await?;
            let mut tx = connection.begin().await.map_err(map_sql_error)?;
            authorize(&mut tx, actor, project, Need::Read).await?;
            let rows = sqlx::query_as::<_, DeploymentRow>(deployment_select!(
                "WHERE d.project_id=$1::uuid ORDER BY d.created_at DESC, d.id DESC LIMIT $2"
            ))
            .bind(project.project_id.to_string())
            .bind(MAX_LISTED_DEPLOYMENTS)
            .fetch_all(&mut *tx)
            .await
            .map_err(map_sql_error)?;
            tx.rollback().await.map_err(map_sql_error)?;
            rows.into_iter()
                .map(|row| self.inner.decode_deployment(row))
                .collect()
        })
        .await
    }

    /// Admits a deployment: validates the manifest, checks limits and the
    /// Workspace quota, and records it as `uploading`.
    pub async fn create(
        &self,
        audit: &ProjectAuditContext,
        project: &ProjectRef,
        request: CreateDeployment,
    ) -> Result<CreatedDeployment, SiteDeploymentError> {
        let policy = self.inner.policy;
        let total = validate_manifest(&request.files, policy)?;
        if request.target == DeploymentTarget::Nuriteo && self.inner.hosting.is_none() {
            return Err(SiteDeploymentError::HostingUnavailable);
        }
        let id = Uuid::now_v7();
        let label = random_label(20, 13)?;
        let created = self
            .bounded(async {
                let mut connection = self.connection().await?;
                let mut tx = connection.begin().await.map_err(map_sql_error)?;
                let actor = audit.actor_user_id();
                let authorized = authorize(&mut tx, actor, project, Need::Write).await?;
                if let Some(provider) = request.target.provider() {
                    let connected: bool = sqlx::query_scalar(
                        "SELECT EXISTS(SELECT 1 FROM user_deploy_credentials \
                         WHERE user_id=$1::uuid AND provider=$2)",
                    )
                    .bind(actor.to_string())
                    .bind(provider.as_str())
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(map_sql_error)?;
                    if !connected {
                        return Err(SiteDeploymentError::CredentialMissing);
                    }
                }
                // Abandoned uploads and interrupted publishes stop counting.
                sqlx::query(
                    "DELETE FROM site_deployments WHERE project_id=$1::uuid \
                     AND state IN ('uploading','publishing') AND expires_at<transaction_timestamp()",
                )
                .bind(project.project_id.to_string())
                .execute(&mut *tx)
                .await
                .map_err(map_sql_error)?;
                let existing: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM site_deployments WHERE project_id=$1::uuid",
                )
                .bind(project.project_id.to_string())
                .fetch_one(&mut *tx)
                .await
                .map_err(map_sql_error)?;
                if existing >= policy.max_deployments {
                    return Err(SiteDeploymentError::LimitExceeded);
                }
                ensure_site(&mut tx, project.project_id, &authorized.slug).await?;
                self.inner
                    .quota
                    .admit_bytes_before_commit(
                        &mut tx,
                        authorized.storage_scope_id,
                        self.inner.fallback_quota,
                        total,
                    )
                    .await
                    .map_err(map_quota_error)?;
                sqlx::query(
                    "INSERT INTO site_deployments (id,project_id,storage_scope_id,deployment_label,\
                     target,spa_fallback,file_count,total_bytes,created_by_user_id,created_at,expires_at) \
                     VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7,$8,$9::uuid,transaction_timestamp(),\
                     transaction_timestamp()+make_interval(secs=>$10))",
                )
                .bind(id.to_string())
                .bind(project.project_id.to_string())
                .bind(authorized.storage_scope_id.to_string())
                .bind(&label)
                .bind(request.target.as_str())
                .bind(request.spa_fallback)
                .bind(i32::try_from(request.files.len()).map_err(|_| SiteDeploymentError::InvalidInput)?)
                .bind(i64::try_from(total).map_err(|_| SiteDeploymentError::InvalidInput)?)
                .bind(actor.to_string())
                .bind(policy.upload_ttl.as_secs_f64())
                .execute(&mut *tx)
                .await
                .map_err(map_sql_error)?;
                let paths: Vec<String> = request.files.iter().map(|file| file.path.clone()).collect();
                let sizes: Vec<i64> = request
                    .files
                    .iter()
                    .map(|file| i64::try_from(file.size).unwrap_or(i64::MAX))
                    .collect();
                let digests: Vec<Vec<u8>> =
                    request.files.iter().map(|file| file.sha256.to_vec()).collect();
                let types: Vec<String> = request
                    .files
                    .iter()
                    .map(|file| content_type_for(&file.path).to_owned())
                    .collect();
                sqlx::query(
                    "INSERT INTO site_deployment_files (deployment_id,path,size_bytes,sha256,content_type) \
                     SELECT $1::uuid,file.path,file.size,file.sha256,file.content_type \
                     FROM UNNEST($2::text[],$3::bigint[],$4::bytea[],$5::text[]) \
                       AS file(path,size,sha256,content_type)",
                )
                .bind(id.to_string())
                .bind(paths)
                .bind(sizes)
                .bind(digests)
                .bind(types)
                .execute(&mut *tx)
                .await
                .map_err(map_sql_error)?;
                append_audit(
                    &mut tx,
                    audit,
                    project.project_id,
                    "project.site_deployment_created",
                    json!({
                        "deploymentId": id.to_string(),
                        "target": request.target.as_str(),
                        "fileCount": request.files.len(),
                        "totalBytes": total,
                    }),
                )
                .await?;
                let row = load_deployment(&mut tx, project.project_id, id)
                    .await?
                    .ok_or(SiteDeploymentError::InvariantViolation)?;
                tx.commit().await.map_err(map_commit_error)?;
                self.inner.decode_deployment(row)
            })
            .await?;
        self.inner.sweep_garbage().await;
        let mut missing: Vec<[u8; 32]> = request.files.iter().map(|file| file.sha256).collect();
        missing.sort_unstable();
        missing.dedup();
        Ok(CreatedDeployment {
            deployment: created,
            missing,
        })
    }

    /// Stores one file's content. Idempotent: an already stored content
    /// succeeds without writing again.
    pub async fn upload_file(
        &self,
        actor: UserId,
        project: &ProjectRef,
        deployment_id: Uuid,
        sha256: [u8; 32],
        body: Bytes,
    ) -> Result<(), SiteDeploymentError> {
        if body.len() as u64 > self.inner.policy.max_file_bytes
            || <[u8; 32]>::from(Sha256::digest(&body)) != sha256
        {
            return Err(SiteDeploymentError::InvalidInput);
        }
        let content_type = self
            .bounded(async {
                let mut connection = self.connection().await?;
                let mut tx = connection.begin().await.map_err(map_sql_error)?;
                authorize(&mut tx, actor, project, Need::Write).await?;
                lock_uploading(&mut tx, project.project_id, deployment_id, false).await?;
                let row: Option<(i64, String, bool)> = sqlx::query_as(
                    "SELECT size_bytes,content_type,sha1 IS NOT NULL FROM site_deployment_files \
                     WHERE deployment_id=$1::uuid AND sha256=$2 ORDER BY path LIMIT 1",
                )
                .bind(deployment_id.to_string())
                .bind(sha256.to_vec())
                .fetch_optional(&mut *tx)
                .await
                .map_err(map_sql_error)?;
                tx.rollback().await.map_err(map_sql_error)?;
                match row {
                    None => Err(SiteDeploymentError::NotFound),
                    Some((size, _, _)) if size != body.len() as i64 => {
                        Err(SiteDeploymentError::InvalidInput)
                    }
                    Some((_, _, true)) => Ok(None),
                    Some((_, content_type, false)) => Ok(Some(content_type)),
                }
            })
            .await?;
        let Some(content_type) = content_type else {
            return Ok(());
        };
        let sha1: [u8; 20] = Sha1::digest(&body).into();
        self.inner
            .store
            .put(PutRequest {
                key: object_key(deployment_id, &sha256)?,
                body,
                content_type: Some(content_type),
            })
            .await
            .map_err(|_| SiteDeploymentError::StorageUnavailable)?;
        self.bounded(async {
            let mut connection = self.connection().await?;
            let mut tx = connection.begin().await.map_err(map_sql_error)?;
            let still_uploading: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM site_deployments WHERE id=$1::uuid \
                 AND state='uploading' FOR UPDATE)",
            )
            .bind(deployment_id.to_string())
            .fetch_one(&mut *tx)
            .await
            .map_err(map_sql_error)?;
            if still_uploading {
                sqlx::query(
                    "UPDATE site_deployment_files SET sha1=$3 \
                     WHERE deployment_id=$1::uuid AND sha256=$2 AND sha1 IS NULL",
                )
                .bind(deployment_id.to_string())
                .bind(sha256.to_vec())
                .bind(sha1.to_vec())
                .execute(&mut *tx)
                .await
                .map_err(map_sql_error)?;
            } else {
                // Deleted while this upload ran: the object must not outlive it.
                sqlx::query(
                    "INSERT INTO site_deployment_garbage (deployment_id,sha256) \
                     VALUES ($1::uuid,$2) ON CONFLICT DO NOTHING",
                )
                .bind(deployment_id.to_string())
                .bind(sha256.to_vec())
                .execute(&mut *tx)
                .await
                .map_err(map_sql_error)?;
            }
            tx.commit().await.map_err(map_commit_error)?;
            if still_uploading {
                Ok(())
            } else {
                Err(SiteDeploymentError::Conflict)
            }
        })
        .await
    }

    /// Completes an upload. A Nuriteo deployment becomes `ready` (and current
    /// when `promote`); a provider deployment becomes `publishing` and is
    /// pushed in the background.
    pub async fn finalize(
        &self,
        audit: &ProjectAuditContext,
        project: &ProjectRef,
        deployment_id: Uuid,
        promote: bool,
    ) -> Result<SiteDeployment, SiteDeploymentError> {
        let (deployment, target) = self
            .bounded(async {
                let mut connection = self.connection().await?;
                let mut tx = connection.begin().await.map_err(map_sql_error)?;
                authorize(&mut tx, audit.actor_user_id(), project, Need::Write).await?;
                let target = lock_uploading(&mut tx, project.project_id, deployment_id, true).await?;
                let pending: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM site_deployment_files \
                     WHERE deployment_id=$1::uuid AND sha1 IS NULL)",
                )
                .bind(deployment_id.to_string())
                .fetch_one(&mut *tx)
                .await
                .map_err(map_sql_error)?;
                if pending {
                    return Err(SiteDeploymentError::UploadIncomplete);
                }
                let action = if target == DeploymentTarget::Nuriteo {
                    sqlx::query(
                        "UPDATE site_deployments SET state='ready',ready_at=transaction_timestamp() \
                         WHERE id=$1::uuid",
                    )
                    .bind(deployment_id.to_string())
                    .execute(&mut *tx)
                    .await
                    .map_err(map_sql_error)?;
                    if promote {
                        set_current(&mut tx, project.project_id, deployment_id).await?;
                    }
                    "project.site_deployment_ready"
                } else {
                    sqlx::query(
                        "UPDATE site_deployments SET state='publishing',\
                         expires_at=transaction_timestamp()+make_interval(mins=>$2) WHERE id=$1::uuid",
                    )
                    .bind(deployment_id.to_string())
                    .bind(i32::try_from(PUBLISH_DEADLINE.whole_minutes()).unwrap_or(15))
                    .execute(&mut *tx)
                    .await
                    .map_err(map_sql_error)?;
                    "project.site_deployment_publishing"
                };
                append_audit(
                    &mut tx,
                    audit,
                    project.project_id,
                    action,
                    json!({
                        "deploymentId": deployment_id.to_string(),
                        "target": target.as_str(),
                        "promoted": promote && target == DeploymentTarget::Nuriteo,
                    }),
                )
                .await?;
                let row = load_deployment(&mut tx, project.project_id, deployment_id)
                    .await?
                    .ok_or(SiteDeploymentError::InvariantViolation)?;
                tx.commit().await.map_err(map_commit_error)?;
                Ok((self.inner.decode_deployment(row)?, target))
            })
            .await?;
        if let Some(provider) = target.provider() {
            let inner = Arc::clone(&self.inner);
            let audit = ProjectAuditContext::new(
                AuditEventId::new(),
                audit.actor_user_id(),
                audit.actor_display_name(),
                audit.correlation_id(),
                audit.source_ip(),
            );
            let project_id = project.project_id;
            tokio::spawn(async move {
                inner
                    .publish(provider, project_id, deployment_id, audit)
                    .await;
            });
        }
        Ok(deployment)
    }

    /// Makes a ready Nuriteo deployment the one the site URL serves. Used
    /// both to publish a new deployment and to roll back to an older one.
    pub async fn promote(
        &self,
        audit: &ProjectAuditContext,
        project: &ProjectRef,
        deployment_id: Uuid,
    ) -> Result<SiteDeployment, SiteDeploymentError> {
        self.bounded(async {
            let mut connection = self.connection().await?;
            let mut tx = connection.begin().await.map_err(map_sql_error)?;
            let authorized =
                authorize(&mut tx, audit.actor_user_id(), project, Need::Write).await?;
            let site = ensure_site(&mut tx, project.project_id, &authorized.slug).await?;
            let row = load_deployment(&mut tx, project.project_id, deployment_id)
                .await?
                .ok_or(SiteDeploymentError::NotFound)?;
            if row.1 != DeploymentTarget::Nuriteo.as_str()
                || row.2 != DeploymentState::Ready.as_str()
            {
                return Err(SiteDeploymentError::Conflict);
            }
            set_current(&mut tx, project.project_id, deployment_id).await?;
            append_audit(
                &mut tx,
                audit,
                project.project_id,
                "project.site_deployment_promoted",
                json!({
                    "deploymentId": deployment_id.to_string(),
                    "previousDeploymentId": site.current_deployment_id.map(|id| id.to_string()),
                }),
            )
            .await?;
            let row = load_deployment(&mut tx, project.project_id, deployment_id)
                .await?
                .ok_or(SiteDeploymentError::InvariantViolation)?;
            tx.commit().await.map_err(map_commit_error)?;
            self.inner.decode_deployment(row)
        })
        .await
    }

    /// Deletes a deployment and its stored files. The current deployment and
    /// one still publishing cannot be deleted.
    pub async fn delete(
        &self,
        audit: &ProjectAuditContext,
        project: &ProjectRef,
        deployment_id: Uuid,
    ) -> Result<(), SiteDeploymentError> {
        self.bounded(async {
            let mut connection = self.connection().await?;
            let mut tx = connection.begin().await.map_err(map_sql_error)?;
            authorize(&mut tx, audit.actor_user_id(), project, Need::Write).await?;
            let row: Option<(String, String, bool, bool)> = sqlx::query_as(
                "SELECT d.target,d.state,d.expires_at<transaction_timestamp(),\
                 EXISTS(SELECT 1 FROM project_sites s WHERE s.current_deployment_id=d.id) \
                 FROM site_deployments d WHERE d.id=$1::uuid AND d.project_id=$2::uuid FOR UPDATE",
            )
            .bind(deployment_id.to_string())
            .bind(project.project_id.to_string())
            .fetch_optional(&mut *tx)
            .await
            .map_err(map_sql_error)?;
            let (target, state, expired, current) = row.ok_or(SiteDeploymentError::NotFound)?;
            if current || (state == "publishing" && !expired) {
                return Err(SiteDeploymentError::Conflict);
            }
            sqlx::query("DELETE FROM site_deployments WHERE id=$1::uuid")
                .bind(deployment_id.to_string())
                .execute(&mut *tx)
                .await
                .map_err(map_sql_error)?;
            append_audit(
                &mut tx,
                audit,
                project.project_id,
                "project.site_deployment_deleted",
                json!({ "deploymentId": deployment_id.to_string(), "target": target }),
            )
            .await?;
            tx.commit().await.map_err(map_commit_error)
        })
        .await?;
        self.inner.sweep_garbage().await;
        Ok(())
    }

    /// Resolves one request on a site origin. Unknown labels, inactive
    /// Projects and paths that name nothing are all `NotFound`.
    pub async fn serve(
        &self,
        label: &str,
        raw_path: &str,
    ) -> Result<ServedFile, SiteDeploymentError> {
        if self.inner.hosting.is_none() {
            return Err(SiteDeploymentError::NotFound);
        }
        let site_label = is_site_label(label);
        if !site_label && !is_deployment_label(label) {
            return Err(SiteDeploymentError::NotFound);
        }
        let (deployment_id, spa_fallback) = self
            .bounded(async {
                let mut connection = self.connection().await?;
                let statement = if site_label {
                    "SELECT d.id::text,d.spa_fallback FROM project_sites s \
                     JOIN site_deployments d ON d.id=s.current_deployment_id \
                     JOIN projects p ON p.id=s.project_id \
                     LEFT JOIN organizations o ON o.id=p.owner_organization_id \
                     WHERE s.site_label=$1 AND d.state='ready' AND p.state='active' \
                       AND (o.id IS NULL OR o.status='active')"
                } else {
                    "SELECT d.id::text,d.spa_fallback FROM site_deployments d \
                     JOIN projects p ON p.id=d.project_id \
                     LEFT JOIN organizations o ON o.id=p.owner_organization_id \
                     WHERE d.deployment_label=$1 AND d.target='nuriteo' AND d.state='ready' \
                       AND p.state='active' AND (o.id IS NULL OR o.status='active')"
                };
                let row: Option<(String, bool)> = sqlx::query_as(statement)
                    .bind(label)
                    .fetch_optional(&mut *connection)
                    .await
                    .map_err(map_sql_error)?;
                let (id, spa) = row.ok_or(SiteDeploymentError::NotFound)?;
                Ok((
                    Uuid::parse_str(&id).map_err(|_| SiteDeploymentError::InvariantViolation)?,
                    spa,
                ))
            })
            .await?;
        let candidates =
            candidates_for(raw_path, spa_fallback).ok_or(SiteDeploymentError::NotFound)?;
        let mut wanted = candidates.found.clone();
        wanted.push(candidates.not_found.clone());
        let files: Vec<(String, Vec<u8>, String)> = self
            .bounded(async {
                let mut connection = self.connection().await?;
                sqlx::query_as(
                    "SELECT path,sha256,content_type FROM site_deployment_files \
                     WHERE deployment_id=$1::uuid AND path=ANY($2::text[]) AND sha1 IS NOT NULL",
                )
                .bind(deployment_id.to_string())
                .bind(&wanted)
                .fetch_all(&mut *connection)
                .await
                .map_err(map_sql_error)
            })
            .await?;
        let by_path: BTreeMap<&str, (&[u8], &str)> = files
            .iter()
            .map(|(path, sha, content_type)| {
                (path.as_str(), (sha.as_slice(), content_type.as_str()))
            })
            .collect();
        let (status, (sha, content_type)) = candidates
            .found
            .iter()
            .find_map(|path| by_path.get(path.as_str()).map(|file| (200, *file)))
            .or_else(|| {
                by_path
                    .get(candidates.not_found.as_str())
                    .map(|file| (404, *file))
            })
            .ok_or(SiteDeploymentError::NotFound)?;
        let sha: [u8; 32] = sha
            .try_into()
            .map_err(|_| SiteDeploymentError::InvariantViolation)?;
        let object = self
            .inner
            .store
            .get(&object_key(deployment_id, &sha)?)
            .await
            .map_err(|error| match error.kind() {
                ObjectStoreErrorKind::NotFound => SiteDeploymentError::NotFound,
                _ => SiteDeploymentError::StorageUnavailable,
            })?;
        Ok(ServedFile {
            status,
            content_type: content_type.to_owned(),
            etag: format!("\"{}\"", &hex(&sha)[..32]),
            immutable: !site_label,
            bytes: object.body,
        })
    }

    pub async fn list_credentials(
        &self,
        user: UserId,
    ) -> Result<Vec<DeployCredential>, SiteDeploymentError> {
        self.bounded(async {
            let mut connection = self.connection().await?;
            let rows: Vec<(String, String, OffsetDateTime, OffsetDateTime)> = sqlx::query_as(
                "SELECT provider,account_name,created_at,updated_at FROM user_deploy_credentials \
                 WHERE user_id=$1::uuid ORDER BY provider",
            )
            .bind(user.to_string())
            .fetch_all(&mut *connection)
            .await
            .map_err(map_sql_error)?;
            rows.into_iter()
                .map(|(provider, account_name, created_at, updated_at)| {
                    Ok(DeployCredential {
                        provider: DeployProvider::parse(&provider)
                            .ok_or(SiteDeploymentError::InvariantViolation)?,
                        account_name,
                        created_at: timestamp(created_at)?,
                        updated_at: timestamp(updated_at)?,
                    })
                })
                .collect()
        })
        .await
    }

    /// Verifies the token with the provider, then stores it encrypted,
    /// replacing any earlier token for the same provider.
    pub async fn put_credential(
        &self,
        user: UserId,
        display_name: Option<String>,
        correlation_id: &str,
        provider: DeployProvider,
        token: SecretValue,
    ) -> Result<DeployCredential, SiteDeploymentError> {
        let account_name = self
            .inner
            .providers
            .verify(provider, &token)
            .await
            .map_err(|error| match error {
                ProviderError::Unauthorized => SiteDeploymentError::CredentialRejected,
                _ => SiteDeploymentError::ProviderUnavailable,
            })?;
        self.bounded(async {
            let mut connection = self.connection().await?;
            let mut tx = connection.begin().await.map_err(map_sql_error)?;
            let existing: Option<String> = sqlx::query_scalar(
                "SELECT id::text FROM user_deploy_credentials \
                 WHERE user_id=$1::uuid AND provider=$2 FOR UPDATE",
            )
            .bind(user.to_string())
            .bind(provider.as_str())
            .fetch_optional(&mut *tx)
            .await
            .map_err(map_sql_error)?;
            let (id, replacing) = match existing {
                Some(id) => (
                    Uuid::parse_str(&id).map_err(|_| SiteDeploymentError::InvariantViolation)?,
                    true,
                ),
                None => (Uuid::now_v7(), false),
            };
            let metadata = self
                .inner
                .integrations
                .upsert_credential_in_transaction(&mut tx, &credential_identity(id)?, &token)
                .await
                .map_err(|_| SiteDeploymentError::CredentialStorageUnavailable)?;
            let version = i64::try_from(metadata.credential_version)
                .map_err(|_| SiteDeploymentError::InvariantViolation)?;
            if replacing {
                sqlx::query(
                    "UPDATE user_deploy_credentials SET credential_version=$2,account_name=$3,\
                     updated_at=GREATEST(updated_at,transaction_timestamp()) WHERE id=$1::uuid",
                )
                .bind(id.to_string())
                .bind(version)
                .bind(&account_name)
                .execute(&mut *tx)
                .await
                .map_err(map_sql_error)?;
            } else {
                sqlx::query(
                    "INSERT INTO user_deploy_credentials \
                     (id,user_id,provider,credential_id,credential_version,account_name) \
                     VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5,$6)",
                )
                .bind(id.to_string())
                .bind(user.to_string())
                .bind(provider.as_str())
                .bind(metadata.id.to_string())
                .bind(version)
                .bind(&account_name)
                .execute(&mut *tx)
                .await
                .map_err(map_sql_error)?;
            }
            append_user_audit(
                &mut tx,
                user,
                display_name,
                correlation_id,
                if replacing {
                    "deploy.credential_rotated"
                } else {
                    "deploy.credential_connected"
                },
                provider,
            )
            .await?;
            let row: (OffsetDateTime, OffsetDateTime) = sqlx::query_as(
                "SELECT created_at,updated_at FROM user_deploy_credentials WHERE id=$1::uuid",
            )
            .bind(id.to_string())
            .fetch_one(&mut *tx)
            .await
            .map_err(map_sql_error)?;
            tx.commit().await.map_err(map_commit_error)?;
            Ok(DeployCredential {
                provider,
                account_name,
                created_at: timestamp(row.0)?,
                updated_at: timestamp(row.1)?,
            })
        })
        .await
    }

    pub async fn delete_credential(
        &self,
        user: UserId,
        display_name: Option<String>,
        correlation_id: &str,
        provider: DeployProvider,
    ) -> Result<(), SiteDeploymentError> {
        self.bounded(async {
            let mut connection = self.connection().await?;
            let mut tx = connection.begin().await.map_err(map_sql_error)?;
            let credential_id: Option<String> = sqlx::query_scalar(
                "DELETE FROM user_deploy_credentials WHERE user_id=$1::uuid AND provider=$2 \
                 RETURNING credential_id::text",
            )
            .bind(user.to_string())
            .bind(provider.as_str())
            .fetch_optional(&mut *tx)
            .await
            .map_err(map_sql_error)?;
            let credential_id = credential_id.ok_or(SiteDeploymentError::NotFound)?;
            sqlx::query("DELETE FROM integration_credentials WHERE id=$1::uuid")
                .bind(credential_id)
                .execute(&mut *tx)
                .await
                .map_err(map_sql_error)?;
            append_user_audit(
                &mut tx,
                user,
                display_name,
                correlation_id,
                "deploy.credential_disconnected",
                provider,
            )
            .await?;
            tx.commit().await.map_err(map_commit_error)
        })
        .await
    }

    async fn connection(
        &self,
    ) -> Result<sqlx::pool::PoolConnection<Postgres>, SiteDeploymentError> {
        self.inner.connection().await
    }

    async fn bounded<T>(
        &self,
        operation: impl Future<Output = Result<T, SiteDeploymentError>>,
    ) -> Result<T, SiteDeploymentError> {
        time::timeout(self.inner.policy.operation_timeout, operation)
            .await
            .map_err(|_| SiteDeploymentError::OperationTimeout)?
    }
}

impl Inner {
    async fn connection(
        &self,
    ) -> Result<sqlx::pool::PoolConnection<Postgres>, SiteDeploymentError> {
        self.pool
            .acquire()
            .await
            .map_err(|_| SiteDeploymentError::DatabaseUnavailable)
    }

    fn project_site(&self, site: SiteRow) -> ProjectSite {
        ProjectSite {
            url: self
                .hosting
                .as_ref()
                .map(|hosting| hosting.origin_for(&site.label)),
            label: site.label,
            output_directory: site.output_directory,
            build_command: site.build_command,
            spa_fallback: site.spa_fallback,
            current_deployment_id: site.current_deployment_id,
        }
    }

    fn decode_deployment(&self, row: DeploymentRow) -> Result<SiteDeployment, SiteDeploymentError> {
        let invalid = |_| SiteDeploymentError::InvariantViolation;
        let target =
            DeploymentTarget::parse(&row.1).ok_or(SiteDeploymentError::InvariantViolation)?;
        let stored =
            DeploymentState::parse(&row.2).ok_or(SiteDeploymentError::InvariantViolation)?;
        let expired = row.13;
        let (state, failure_code) = match (stored, expired) {
            (DeploymentState::Uploading, true) => {
                (DeploymentState::Failed, Some("upload_expired".to_owned()))
            }
            (DeploymentState::Publishing, true) => (
                DeploymentState::Failed,
                Some("publish_interrupted".to_owned()),
            ),
            (state, _) => (state, row.10),
        };
        let url = match target {
            DeploymentTarget::Nuriteo if state == DeploymentState::Ready => self
                .hosting
                .as_ref()
                .map(|hosting| hosting.origin_for(&row.11)),
            DeploymentTarget::Nuriteo => None,
            _ => row.9,
        };
        Ok(SiteDeployment {
            id: Uuid::parse_str(&row.0).map_err(invalid)?,
            target,
            state,
            spa_fallback: row.3,
            file_count: u32::try_from(row.4)
                .map_err(|_| SiteDeploymentError::InvariantViolation)?,
            total_bytes: u64::try_from(row.5)
                .map_err(|_| SiteDeploymentError::InvariantViolation)?,
            created_at: timestamp(row.6)?,
            ready_at: row.7.map(timestamp).transpose()?,
            created_by_display_name: row.8,
            url,
            is_current: row.12,
            failure_code,
        })
    }

    /// Pushes a finalized provider deployment and records the outcome.
    async fn publish(
        &self,
        provider: DeployProvider,
        project_id: ProjectId,
        deployment_id: Uuid,
        audit: ProjectAuditContext,
    ) {
        let outcome = self.publish_inner(provider, deployment_id, &audit).await;
        let (state, url, external_id, site_ref, failure) = match outcome {
            Ok(deployment) => (
                "ready",
                Some(deployment.url),
                Some(deployment.deployment_id),
                Some(deployment.site_ref),
                None,
            ),
            Err(code) => ("failed", None, None, None, Some(code)),
        };
        let record = async {
            let mut connection = self.connection().await?;
            let mut tx = connection.begin().await.map_err(map_sql_error)?;
            let updated = sqlx::query(
                "UPDATE site_deployments SET state=$2,external_url=$3,external_id=$4,failure_code=$5,\
                 ready_at=CASE WHEN $2='ready' THEN transaction_timestamp() END \
                 WHERE id=$1::uuid AND state='publishing'",
            )
            .bind(deployment_id.to_string())
            .bind(state)
            .bind(url.as_deref())
            .bind(external_id.as_deref())
            .bind(failure.as_deref())
            .execute(&mut *tx)
            .await
            .map_err(map_sql_error)?;
            if updated.rows_affected() == 0 {
                return Ok(());
            }
            if let Some(site_ref) = site_ref.as_deref() {
                let column = match provider {
                    DeployProvider::Netlify => {
                        "UPDATE project_sites SET netlify_site_id=$2 WHERE project_id=$1::uuid"
                    }
                    DeployProvider::Vercel => {
                        "UPDATE project_sites SET vercel_project_name=$2 WHERE project_id=$1::uuid"
                    }
                };
                sqlx::query(column)
                    .bind(project_id.to_string())
                    .bind(site_ref)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_sql_error)?;
            }
            append_audit_result(
                &mut tx,
                &audit,
                project_id,
                if state == "ready" {
                    "project.site_deployment_published"
                } else {
                    "project.site_deployment_failed"
                },
                if state == "ready" {
                    AuditResult::Succeeded
                } else {
                    AuditResult::Failed
                },
                failure.clone(),
                json!({
                    "deploymentId": deployment_id.to_string(),
                    "provider": provider.as_str(),
                    "url": url,
                }),
            )
            .await?;
            tx.commit().await.map_err(map_commit_error)
        };
        if let Err(error) = time::timeout(self.policy.operation_timeout, record)
            .await
            .unwrap_or(Err(SiteDeploymentError::OperationTimeout))
        {
            tracing::warn!(%error, "site deployment publish outcome was not recorded");
        }
    }

    async fn publish_inner(
        &self,
        provider: DeployProvider,
        deployment_id: Uuid,
        audit: &ProjectAuditContext,
    ) -> Result<super::providers::ExternalDeployment, String> {
        let internal = |error: SiteDeploymentError| error.code().to_owned();
        let load = async {
            let mut connection = self.connection().await?;
            let mut tx = connection.begin().await.map_err(map_sql_error)?;
            let credential: Option<String> = sqlx::query_scalar(
                "SELECT credential_id::text FROM user_deploy_credentials \
                 WHERE user_id=$1::uuid AND provider=$2",
            )
            .bind(audit.actor_user_id().to_string())
            .bind(provider.as_str())
            .fetch_optional(&mut *tx)
            .await
            .map_err(map_sql_error)?;
            let credential = credential.ok_or(SiteDeploymentError::CredentialMissing)?;
            let (_, _, token) = self
                .integrations
                .read_credential_by_id_in_transaction(
                    &mut tx,
                    Uuid::parse_str(&credential)
                        .map_err(|_| SiteDeploymentError::InvariantViolation)?,
                )
                .await
                .map_err(|_| SiteDeploymentError::CredentialStorageUnavailable)?;
            let site: (String, Option<String>, Option<String>, bool) = sqlx::query_as(
                "SELECT p.slug,s.netlify_site_id,s.vercel_project_name,d.spa_fallback \
                 FROM site_deployments d JOIN projects p ON p.id=d.project_id \
                 JOIN project_sites s ON s.project_id=d.project_id WHERE d.id=$1::uuid",
            )
            .bind(deployment_id.to_string())
            .fetch_one(&mut *tx)
            .await
            .map_err(map_sql_error)?;
            let files: Vec<PublishFileRow> = sqlx::query_as(
                "SELECT path,sha256,sha1,size_bytes FROM site_deployment_files \
                 WHERE deployment_id=$1::uuid ORDER BY path",
            )
            .bind(deployment_id.to_string())
            .fetch_all(&mut *tx)
            .await
            .map_err(map_sql_error)?;
            tx.rollback().await.map_err(map_sql_error)?;
            Ok::<_, SiteDeploymentError>((token, site, files))
        };
        let (token, (slug, netlify_site, vercel_project, spa), rows) =
            time::timeout(self.policy.operation_timeout, load)
                .await
                .map_err(|_| internal(SiteDeploymentError::OperationTimeout))?
                .map_err(internal)?;
        let mut files = Vec::with_capacity(rows.len() + 1);
        for (path, sha256, sha1, size) in rows {
            files.push(ProviderFile {
                path,
                sha1: sha1
                    .and_then(|value| value.try_into().ok())
                    .ok_or_else(|| internal(SiteDeploymentError::InvariantViolation))?,
                size: u64::try_from(size)
                    .map_err(|_| internal(SiteDeploymentError::InvariantViolation))?,
                source: ProviderFileSource::Stored(
                    sha256
                        .try_into()
                        .map_err(|_| internal(SiteDeploymentError::InvariantViolation))?,
                ),
            });
        }
        let (config_path, config) = match provider {
            DeployProvider::Netlify => ("_redirects", NETLIFY_SPA_RULE),
            DeployProvider::Vercel => ("vercel.json", VERCEL_SPA_CONFIG),
        };
        if spa && !files.iter().any(|file| file.path == config_path) {
            files.push(ProviderFile::inline(
                config_path,
                Bytes::from_static(config),
            ));
        }
        let (site_ref, name) = match provider {
            DeployProvider::Netlify => (netlify_site, slug),
            DeployProvider::Vercel => {
                let name = vercel_project.unwrap_or_else(|| vercel_project_name(&slug));
                (Some(name.clone()), name)
            }
        };
        let reader = ObjectReader {
            store: self.store.clone(),
            deployment_id,
        };
        self.providers
            .deploy(
                provider,
                &token,
                site_ref.as_deref(),
                &name,
                &files,
                &reader,
            )
            .await
            .map_err(|error| error.code().to_owned())
    }

    /// Deletes stored objects of deleted deployments. Best effort: a failure
    /// leaves the record for the next sweep.
    async fn sweep_garbage(&self) {
        let rows: Vec<(String, Vec<u8>)> = match async {
            let mut connection = self.connection().await?;
            sqlx::query_as(
                "SELECT deployment_id::text,sha256 FROM site_deployment_garbage \
                 ORDER BY recorded_at LIMIT $1",
            )
            .bind(GARBAGE_BATCH)
            .fetch_all(&mut *connection)
            .await
            .map_err(map_sql_error)
        }
        .await
        {
            Ok(rows) => rows,
            Err(_) => return,
        };
        for (deployment_id, sha256) in rows {
            let (Ok(id), Ok(sha)) = (
                Uuid::parse_str(&deployment_id),
                <[u8; 32]>::try_from(sha256.as_slice()),
            ) else {
                continue;
            };
            let Ok(key) = object_key(id, &sha) else {
                continue;
            };
            match self.store.delete(&key).await {
                Ok(()) => {}
                Err(error) if error.kind() == ObjectStoreErrorKind::NotFound => {}
                Err(_) => continue,
            }
            if let Ok(mut connection) = self.connection().await {
                let _ = sqlx::query(
                    "DELETE FROM site_deployment_garbage WHERE deployment_id=$1::uuid AND sha256=$2",
                )
                .bind(id.to_string())
                .bind(sha.to_vec())
                .execute(&mut *connection)
                .await;
            }
        }
    }
}

struct ObjectReader {
    store: S3ObjectStore,
    deployment_id: Uuid,
}

impl StoredFileReader for ObjectReader {
    async fn read(&self, sha256: [u8; 32]) -> Result<Bytes, ProviderError> {
        let key = object_key(self.deployment_id, &sha256)
            .map_err(|_| ProviderError::StorageUnavailable)?;
        self.store
            .get(&key)
            .await
            .map(|object| object.body)
            .map_err(|_| ProviderError::StorageUnavailable)
    }
}

/// Validates the manifest and returns its total size.
fn validate_manifest(
    files: &[DeploymentFileInput],
    policy: SiteDeploymentPolicy,
) -> Result<u64, SiteDeploymentError> {
    if files.is_empty() {
        return Err(SiteDeploymentError::InvalidInput);
    }
    if files.len() > policy.max_files as usize {
        return Err(SiteDeploymentError::LimitExceeded);
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut total: u64 = 0;
    for file in files {
        if !is_valid_file_path(&file.path) || !seen.insert(file.path.as_str()) {
            return Err(SiteDeploymentError::InvalidInput);
        }
        if file.size > policy.max_file_bytes {
            return Err(SiteDeploymentError::LimitExceeded);
        }
        total = total
            .checked_add(file.size)
            .ok_or(SiteDeploymentError::LimitExceeded)?;
    }
    // A path cannot be both a file and a directory of other files.
    for path in &seen {
        let mut prefix = String::new();
        for segment in path
            .split('/')
            .take(path.split('/').count().saturating_sub(1))
        {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(segment);
            if seen.contains(prefix.as_str()) {
                return Err(SiteDeploymentError::InvalidInput);
            }
        }
    }
    if total > policy.max_total_bytes {
        return Err(SiteDeploymentError::LimitExceeded);
    }
    Ok(total)
}

fn random_label(characters: usize, bytes: usize) -> Result<String, SiteDeploymentError> {
    let mut entropy = vec![0_u8; bytes];
    getrandom::fill(&mut entropy).map_err(|_| SiteDeploymentError::EntropyUnavailable)?;
    Ok(base32_label(&entropy, characters))
}

fn vercel_project_name(slug: &str) -> String {
    let mut name = format!("nuriteo-{slug}");
    name.truncate(100);
    name.trim_end_matches(['-', '.', '_']).to_owned()
}

fn object_key(deployment_id: Uuid, sha256: &[u8; 32]) -> Result<ObjectKey, SiteDeploymentError> {
    ObjectKey::parse(format!("site-deployments/{deployment_id}/{}", hex(sha256)))
        .map_err(|_| SiteDeploymentError::InvariantViolation)
}

fn credential_identity(id: Uuid) -> Result<CredentialIdentity, SiteDeploymentError> {
    CredentialIdentity::new(
        CREDENTIAL_INSTANCE,
        CREDENTIAL_TYPE,
        id.to_string(),
        CREDENTIAL_KIND,
    )
    .map_err(|_| SiteDeploymentError::InvariantViolation)
}

fn timestamp(value: OffsetDateTime) -> Result<Timestamp, SiteDeploymentError> {
    Timestamp::from_datetime(value).map_err(|_| SiteDeploymentError::InvariantViolation)
}

/// Requires the actor's role on the Project named by `project` (owner and
/// id must match). Users without access see `NotFound`; readers asking to
/// write see `Forbidden`. Writes also require an active Project.
async fn authorize(
    tx: &mut Transaction<'_, Postgres>,
    actor: UserId,
    project: &ProjectRef,
    need: Need,
) -> Result<AuthorizedProject, SiteDeploymentError> {
    let row: Option<ProjectAccessRow> = sqlx::query_as(
        "SELECT storage_scope_id::text,slug,state,owner_user_id::text,owner_organization_id::text \
         FROM projects WHERE id=$1::uuid FOR SHARE",
    )
    .bind(project.project_id.to_string())
    .fetch_optional(&mut **tx)
    .await
    .map_err(map_sql_error)?;
    let (scope, slug, state, owner_user, owner_organization) =
        row.ok_or(SiteDeploymentError::NotFound)?;
    let owner_matches = match project.owner {
        ProjectOwner::User(user) => owner_user.as_deref() == Some(user.to_string().as_str()),
        ProjectOwner::Organization(organization) => {
            owner_organization.as_deref() == Some(organization.to_string().as_str())
        }
    };
    if !owner_matches {
        return Err(SiteDeploymentError::NotFound);
    }
    let role = ProjectAccessRepository::resolve_effective_role(tx, project.project_id, actor)
        .await
        .map_err(|_| SiteDeploymentError::NotFound)?;
    match (role, need) {
        (EffectiveProjectRole::None, _) => return Err(SiteDeploymentError::NotFound),
        (EffectiveProjectRole::Read, Need::Write) => return Err(SiteDeploymentError::Forbidden),
        _ => {}
    }
    if need == Need::Write && state != "active" {
        return Err(SiteDeploymentError::Conflict);
    }
    Ok(AuthorizedProject {
        storage_scope_id: StorageScopeId::from_str(&scope)
            .map_err(|_| SiteDeploymentError::InvariantViolation)?,
        slug,
    })
}

/// Locks an `uploading` deployment of the Project and returns its target.
async fn lock_uploading(
    tx: &mut Transaction<'_, Postgres>,
    project_id: ProjectId,
    deployment_id: Uuid,
    for_update: bool,
) -> Result<DeploymentTarget, SiteDeploymentError> {
    let statement = if for_update {
        "SELECT target,state,expires_at<transaction_timestamp() FROM site_deployments \
         WHERE id=$1::uuid AND project_id=$2::uuid FOR UPDATE"
    } else {
        "SELECT target,state,expires_at<transaction_timestamp() FROM site_deployments \
         WHERE id=$1::uuid AND project_id=$2::uuid FOR SHARE"
    };
    let row: Option<(String, String, bool)> = sqlx::query_as(statement)
        .bind(deployment_id.to_string())
        .bind(project_id.to_string())
        .fetch_optional(&mut **tx)
        .await
        .map_err(map_sql_error)?;
    let (target, state, expired) = row.ok_or(SiteDeploymentError::NotFound)?;
    if state != "uploading" || expired {
        return Err(SiteDeploymentError::Conflict);
    }
    DeploymentTarget::parse(&target).ok_or(SiteDeploymentError::InvariantViolation)
}

async fn set_current(
    tx: &mut Transaction<'_, Postgres>,
    project_id: ProjectId,
    deployment_id: Uuid,
) -> Result<(), SiteDeploymentError> {
    sqlx::query(
        "UPDATE project_sites SET current_deployment_id=$2::uuid,\
         updated_at=GREATEST(updated_at,transaction_timestamp()) WHERE project_id=$1::uuid",
    )
    .bind(project_id.to_string())
    .bind(deployment_id.to_string())
    .execute(&mut **tx)
    .await
    .map_err(map_sql_error)?;
    Ok(())
}

struct SiteRow {
    label: String,
    output_directory: String,
    build_command: Option<String>,
    spa_fallback: bool,
    current_deployment_id: Option<Uuid>,
}

async fn load_site(
    tx: &mut Transaction<'_, Postgres>,
    project_id: ProjectId,
) -> Result<Option<SiteRow>, SiteDeploymentError> {
    let row: Option<SiteSqlRow> = sqlx::query_as(
        "SELECT site_label,output_directory,build_command,spa_fallback,current_deployment_id::text \
         FROM project_sites WHERE project_id=$1::uuid",
    )
    .bind(project_id.to_string())
    .fetch_optional(&mut **tx)
    .await
    .map_err(map_sql_error)?;
    row.map(
        |(label, output_directory, build_command, spa_fallback, current)| {
            Ok(SiteRow {
                label,
                output_directory,
                build_command,
                spa_fallback,
                current_deployment_id: current
                    .map(|value| Uuid::parse_str(&value))
                    .transpose()
                    .map_err(|_| SiteDeploymentError::InvariantViolation)?,
            })
        },
    )
    .transpose()
}

async fn ensure_site(
    tx: &mut Transaction<'_, Postgres>,
    project_id: ProjectId,
    slug: &str,
) -> Result<SiteRow, SiteDeploymentError> {
    for _ in 0..3 {
        if let Some(site) = load_site(tx, project_id).await? {
            return Ok(site);
        }
        let label = format!("{}-{}", site_label_prefix(slug), random_label(8, 5)?);
        sqlx::query(
            "INSERT INTO project_sites (project_id,site_label) VALUES ($1::uuid,$2) \
             ON CONFLICT DO NOTHING",
        )
        .bind(project_id.to_string())
        .bind(label)
        .execute(&mut **tx)
        .await
        .map_err(map_sql_error)?;
    }
    load_site(tx, project_id)
        .await?
        .ok_or(SiteDeploymentError::InvariantViolation)
}

/// `path, sha256, sha1, size_bytes` of one file to publish.
type PublishFileRow = (String, Vec<u8>, Option<Vec<u8>>, i64);
/// `storage_scope_id, slug, state, owner_user_id, owner_organization_id`.
type ProjectAccessRow = (String, String, String, Option<String>, Option<String>);
/// `site_label, output_directory, build_command, spa_fallback, current_deployment_id`.
type SiteSqlRow = (String, String, Option<String>, bool, Option<String>);

type DeploymentRow = (
    String,
    String,
    String,
    bool,
    i32,
    i64,
    OffsetDateTime,
    Option<OffsetDateTime>,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    bool,
    bool,
);

async fn load_deployment(
    tx: &mut Transaction<'_, Postgres>,
    project_id: ProjectId,
    deployment_id: Uuid,
) -> Result<Option<DeploymentRow>, SiteDeploymentError> {
    sqlx::query_as::<_, DeploymentRow>(deployment_select!(
        "WHERE d.project_id=$1::uuid AND d.id=$2::uuid"
    ))
    .bind(project_id.to_string())
    .bind(deployment_id.to_string())
    .fetch_optional(&mut **tx)
    .await
    .map_err(map_sql_error)
}

async fn append_audit(
    tx: &mut Transaction<'_, Postgres>,
    audit: &ProjectAuditContext,
    project_id: ProjectId,
    action_code: &str,
    metadata: serde_json::Value,
) -> Result<(), SiteDeploymentError> {
    append_audit_result(
        tx,
        audit,
        project_id,
        action_code,
        AuditResult::Succeeded,
        None,
        metadata,
    )
    .await
}

#[allow(clippy::too_many_arguments, reason = "audit fields stay explicit")]
async fn append_audit_result(
    tx: &mut Transaction<'_, Postgres>,
    audit: &ProjectAuditContext,
    project_id: ProjectId,
    action_code: &str,
    result: AuditResult,
    reason_code: Option<String>,
    metadata: serde_json::Value,
) -> Result<(), SiteDeploymentError> {
    let occurred_at = transaction_now(tx).await?;
    let event = AuditEvent::new(AuditEventFields {
        id: AuditEventId::new(),
        occurred_at,
        actor: AuditActor {
            kind: ActorType::User,
            id: audit.actor_user_id().to_string(),
            user_id: Some(audit.actor_user_id()),
            display_name: audit.actor_display_name(),
        },
        action_code: action_code.into(),
        target: AuditTarget {
            kind: "site_deployment".into(),
            id: project_id.to_string(),
        },
        scope: AuditScope {
            kind: ScopeType::Project,
            id: project_id.to_string(),
        },
        result,
        reason_code,
        correlation_id: audit.correlation_id(),
        source_ip: audit.source_ip(),
        schema_version: 1,
        changed_fields: vec!["site_deployment".into()],
        metadata: AuditMetadata::new(metadata)
            .map_err(|_| SiteDeploymentError::InvariantViolation)?,
    })
    .map_err(|_| SiteDeploymentError::InvalidInput)?;
    AuditWriter::append(tx, &event)
        .await
        .map_err(|_| SiteDeploymentError::AuditUnavailable)
}

async fn append_user_audit(
    tx: &mut Transaction<'_, Postgres>,
    user: UserId,
    display_name: Option<String>,
    correlation_id: &str,
    action_code: &str,
    provider: DeployProvider,
) -> Result<(), SiteDeploymentError> {
    let occurred_at = transaction_now(tx).await?;
    let event = AuditEvent::new(AuditEventFields {
        id: AuditEventId::new(),
        occurred_at,
        actor: AuditActor {
            kind: ActorType::User,
            id: user.to_string(),
            user_id: Some(user),
            display_name,
        },
        action_code: action_code.into(),
        target: AuditTarget {
            kind: "deploy_credential".into(),
            id: user.to_string(),
        },
        scope: AuditScope {
            kind: ScopeType::User,
            id: user.to_string(),
        },
        result: AuditResult::Succeeded,
        reason_code: None,
        correlation_id: correlation_id.to_owned(),
        source_ip: None,
        schema_version: 1,
        changed_fields: vec!["deploy_credential".into()],
        metadata: AuditMetadata::new(json!({ "provider": provider.as_str() }))
            .map_err(|_| SiteDeploymentError::InvariantViolation)?,
    })
    .map_err(|_| SiteDeploymentError::InvalidInput)?;
    AuditWriter::append(tx, &event)
        .await
        .map_err(|_| SiteDeploymentError::AuditUnavailable)
}

async fn transaction_now(
    tx: &mut Transaction<'_, Postgres>,
) -> Result<Timestamp, SiteDeploymentError> {
    let value: OffsetDateTime = sqlx::query_scalar("SELECT transaction_timestamp()")
        .fetch_one(&mut **tx)
        .await
        .map_err(map_sql_error)?;
    timestamp(value)
}

fn map_quota_error(error: QuotaServiceError) -> SiteDeploymentError {
    match error {
        QuotaServiceError::QuotaExceeded => SiteDeploymentError::QuotaExceeded,
        QuotaServiceError::OperationTimeout => SiteDeploymentError::OperationTimeout,
        QuotaServiceError::ScopeNotFound => SiteDeploymentError::NotFound,
        _ => SiteDeploymentError::DatabaseUnavailable,
    }
}

fn map_sql_error(error: sqlx::Error) -> SiteDeploymentError {
    match error
        .as_database_error()
        .and_then(|database| database.code())
        .as_deref()
    {
        Some("57014" | "55P03") => SiteDeploymentError::OperationTimeout,
        Some("23505" | "23503" | "23514") => SiteDeploymentError::InvariantViolation,
        _ => SiteDeploymentError::DatabaseUnavailable,
    }
}

fn map_commit_error(error: sqlx::Error) -> SiteDeploymentError {
    if error.as_database_error().is_some() {
        map_sql_error(error)
    } else {
        SiteDeploymentError::CommitOutcomeUnknown
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(path: &str, size: u64) -> DeploymentFileInput {
        DeploymentFileInput {
            path: path.into(),
            size,
            sha256: [0; 32],
        }
    }

    #[test]
    fn manifests_are_bounded_and_unambiguous() {
        let policy = SiteDeploymentPolicy::default();
        assert_eq!(
            validate_manifest(&[file("index.html", 10), file("a/b.js", 5)], policy),
            Ok(15)
        );
        assert_eq!(
            validate_manifest(&[], policy),
            Err(SiteDeploymentError::InvalidInput)
        );
        assert_eq!(
            validate_manifest(&[file("a", 1), file("a", 1)], policy),
            Err(SiteDeploymentError::InvalidInput)
        );
        assert_eq!(
            validate_manifest(&[file("a", 1), file("a/b", 1)], policy),
            Err(SiteDeploymentError::InvalidInput)
        );
        assert_eq!(
            validate_manifest(&[file("../x", 1)], policy),
            Err(SiteDeploymentError::InvalidInput)
        );
        assert_eq!(
            validate_manifest(&[file("big", policy.max_file_bytes + 1)], policy),
            Err(SiteDeploymentError::LimitExceeded)
        );
        let many: Vec<_> = (0..=policy.max_files)
            .map(|index| file(&format!("f{index}"), 1))
            .collect();
        assert_eq!(
            validate_manifest(&many, policy),
            Err(SiteDeploymentError::LimitExceeded)
        );
        let heavy: Vec<_> = (0..11)
            .map(|index| file(&format!("f{index}"), policy.max_file_bytes))
            .collect();
        assert_eq!(
            validate_manifest(&heavy, policy),
            Err(SiteDeploymentError::LimitExceeded)
        );
    }

    #[test]
    fn generated_names_fit_provider_rules() {
        assert_eq!(vercel_project_name("my-app"), "nuriteo-my-app");
        assert!(vercel_project_name(&"a".repeat(120)).len() <= 100);
        let label = random_label(20, 13).unwrap();
        assert!(is_deployment_label(&label));
        assert!(object_key(Uuid::nil(), &[0xab; 32]).is_ok());
    }
}
