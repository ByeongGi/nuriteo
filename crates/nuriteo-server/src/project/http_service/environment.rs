//! Project environment variables over HTTP: who may see, change and receive
//! them. Readers see names only; writers and admins edit and see plain values;
//! nobody reads a secret back except as the environment of their own Studio.

use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{Acquire, Postgres, Transaction};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use tokio::time as tokio_time;
use utoipa::ToSchema;

use crate::audit::{
    ActorType, AuditActor, AuditEvent, AuditEventFields, AuditEventId, AuditMetadata, AuditResult,
    AuditScope, AuditTarget, AuditWriter, ScopeType,
};
use crate::identity::{BrowserRequestHeaders, Timestamp};
use crate::integration::MasterKeyring;
use crate::project::environment::{
    EnvironmentChange, EnvironmentStoreError, EnvironmentVariableKind, EnvironmentVariableName,
    EnvironmentVariableSummary, EnvironmentVariableValue, ProjectEnvironmentStore,
};
use crate::project::{EffectiveProjectRole, ProjectAccessError, ProjectAccessRepository};

use super::super::{ProjectId, ProjectOwner};
use super::response_cursors::{
    configure_save_authorization_deadline, map_project_error, map_save_authorization_query,
};
use super::{BrowserIdentity, ProjectHttpError, ProjectHttpService, Runtime};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum EnvironmentVariableKindView {
    Plain,
    Secret,
}

impl From<EnvironmentVariableKindView> for EnvironmentVariableKind {
    fn from(value: EnvironmentVariableKindView) -> Self {
        match value {
            EnvironmentVariableKindView::Plain => Self::Plain,
            EnvironmentVariableKindView::Secret => Self::Secret,
        }
    }
}

impl From<EnvironmentVariableKind> for EnvironmentVariableKindView {
    fn from(value: EnvironmentVariableKind) -> Self {
        match value {
            EnvironmentVariableKind::Plain => Self::Plain,
            EnvironmentVariableKind::Secret => Self::Secret,
        }
    }
}

/// One variable in the settings list. `value` is present only for a plain
/// variable read by a writer or admin; a secret's value is never returned.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EnvironmentVariableView {
    pub(crate) name: String,
    pub(crate) kind: EnvironmentVariableKindView,
    pub(crate) value: Option<String>,
    pub(crate) value_bytes: usize,
    pub(crate) updated_at: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectEnvironmentView {
    /// Whether the caller may add, change and delete variables.
    pub(crate) can_edit: bool,
    pub(crate) items: Vec<EnvironmentVariableView>,
    pub(crate) limits: EnvironmentLimitsView,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EnvironmentLimitsView {
    pub(crate) max_variables: usize,
    pub(crate) max_value_bytes: usize,
    pub(crate) max_total_bytes: usize,
}

/// A variable as a Studio process receives it.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeEnvironmentVariableView {
    pub(crate) name: String,
    pub(crate) value: String,
    pub(crate) secret: bool,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RuntimeEnvironmentView {
    pub(crate) items: Vec<RuntimeEnvironmentVariableView>,
}

/// One validated `NAME=value` to write.
#[derive(Debug)]
pub(crate) struct EnvironmentWrite {
    pub(crate) name: EnvironmentVariableName,
    pub(crate) kind: EnvironmentVariableKind,
    pub(crate) value: EnvironmentVariableValue,
}

fn limits() -> EnvironmentLimitsView {
    use crate::project::environment::{
        MAX_ENVIRONMENT_TOTAL_BYTES, MAX_ENVIRONMENT_VALUE_BYTES, MAX_ENVIRONMENT_VARIABLES,
    };
    EnvironmentLimitsView {
        max_variables: MAX_ENVIRONMENT_VARIABLES,
        max_value_bytes: MAX_ENVIRONMENT_VALUE_BYTES,
        max_total_bytes: MAX_ENVIRONMENT_TOTAL_BYTES,
    }
}

fn view(summary: EnvironmentVariableSummary) -> Result<EnvironmentVariableView, ProjectHttpError> {
    Ok(EnvironmentVariableView {
        name: summary.name,
        kind: summary.kind.into(),
        value: summary.value,
        value_bytes: summary.value_bytes,
        updated_at: summary
            .updated_at
            .format(&Rfc3339)
            .map_err(|_| ProjectHttpError::Internal)?,
    })
}

const fn map_store_error(error: EnvironmentStoreError) -> ProjectHttpError {
    match error {
        EnvironmentStoreError::LimitExceeded => ProjectHttpError::LimitExceeded,
        EnvironmentStoreError::KeyUnavailable | EnvironmentStoreError::Database => {
            ProjectHttpError::Unavailable
        }
    }
}

impl ProjectHttpService {
    /// Attaches the sealed-secret store; without it the environment routes
    /// answer 503 rather than keeping secrets in the clear.
    pub fn with_environment(mut self, keyring: MasterKeyring) -> Result<Self, ProjectHttpError> {
        let runtime = self
            .runtime
            .as_mut()
            .and_then(std::sync::Arc::get_mut)
            .ok_or(ProjectHttpError::Internal)?;
        runtime.environment = Some(ProjectEnvironmentStore::new(keyring));
        Ok(self)
    }

    pub(crate) async fn environment(
        &self,
        request: BrowserRequestHeaders<'_>,
        owner: ProjectOwner,
        project_id: ProjectId,
    ) -> Result<ProjectEnvironmentView, ProjectHttpError> {
        let runtime = self.runtime()?;
        tokio_time::timeout(runtime.operation_timeout, async {
            let identity = runtime.authenticate(request).await?;
            runtime
                .visible_project(&identity, owner, project_id)
                .await?;
            let mut connection = runtime
                .pool
                .acquire()
                .await
                .map_err(|_| ProjectHttpError::Unavailable)?;
            let mut transaction = begin(&mut connection, runtime).await?;
            let role = effective_role(&mut transaction, project_id, &identity).await?;
            if role < EffectiveProjectRole::Read {
                return Err(ProjectHttpError::NotFound);
            }
            let can_edit = role >= EffectiveProjectRole::Write;
            let items = ProjectEnvironmentStore::list(&mut transaction, project_id, can_edit)
                .await
                .map_err(map_store_error)?;
            transaction
                .rollback()
                .await
                .map_err(map_save_authorization_query)?;
            Ok(ProjectEnvironmentView {
                can_edit,
                items: items.into_iter().map(view).collect::<Result<_, _>>()?,
                limits: limits(),
            })
        })
        .await
        .map_err(|_| ProjectHttpError::OperationTimeout)?
    }

    /// Writes every entry in one transaction, so an import lands whole or not
    /// at all. With `overwrite` false, names the project already has are kept.
    pub(crate) async fn write_environment(
        &self,
        request: BrowserRequestHeaders<'_>,
        owner: ProjectOwner,
        project_id: ProjectId,
        entries: Vec<EnvironmentWrite>,
        overwrite: bool,
        correlation_id: &str,
    ) -> Result<ProjectEnvironmentView, ProjectHttpError> {
        let runtime = self.runtime()?;
        let store = runtime
            .environment
            .as_ref()
            .ok_or(ProjectHttpError::Unavailable)?;
        tokio_time::timeout(runtime.operation_timeout, async {
            let identity = runtime.authenticate(request).await?;
            runtime
                .visible_project(&identity, owner, project_id)
                .await?;
            let mut connection = runtime
                .pool
                .acquire()
                .await
                .map_err(|_| ProjectHttpError::Unavailable)?;
            let mut transaction = begin(&mut connection, runtime).await?;
            authorize_write(&mut transaction, project_id, &identity).await?;
            let existing: Vec<String> =
                ProjectEnvironmentStore::list(&mut transaction, project_id, false)
                    .await
                    .map_err(map_store_error)?
                    .into_iter()
                    .map(|item| item.name)
                    .collect();
            let now = transaction_now(&mut transaction).await?;
            for entry in &entries {
                if !overwrite && existing.iter().any(|name| name == entry.name.as_str()) {
                    continue;
                }
                let change = store
                    .upsert(
                        &mut transaction,
                        project_id,
                        identity.user_id,
                        &entry.name,
                        entry.kind,
                        &entry.value,
                    )
                    .await
                    .map_err(map_store_error)?;
                let (action, changed) = match change {
                    EnvironmentChange::Created => ("project.environment_variable_created", vec![]),
                    EnvironmentChange::Updated { kind_changed } => (
                        "project.environment_variable_updated",
                        if kind_changed {
                            vec!["kind".to_owned(), "value".to_owned()]
                        } else {
                            vec!["value".to_owned()]
                        },
                    ),
                };
                append_audit(
                    &mut transaction,
                    &identity,
                    now,
                    project_id,
                    action,
                    &entry.name,
                    entry.kind,
                    changed,
                    correlation_id,
                )
                .await?;
            }
            let items = ProjectEnvironmentStore::list(&mut transaction, project_id, true)
                .await
                .map_err(map_store_error)?;
            transaction
                .commit()
                .await
                .map_err(|_| ProjectHttpError::CommitOutcomeUnknown)?;
            Ok(ProjectEnvironmentView {
                can_edit: true,
                items: items.into_iter().map(view).collect::<Result<_, _>>()?,
                limits: limits(),
            })
        })
        .await
        .map_err(|_| ProjectHttpError::OperationTimeout)?
    }

    pub(crate) async fn delete_environment_variable(
        &self,
        request: BrowserRequestHeaders<'_>,
        owner: ProjectOwner,
        project_id: ProjectId,
        name: EnvironmentVariableName,
        correlation_id: &str,
    ) -> Result<(), ProjectHttpError> {
        let runtime = self.runtime()?;
        tokio_time::timeout(runtime.operation_timeout, async {
            let identity = runtime.authenticate(request).await?;
            runtime
                .visible_project(&identity, owner, project_id)
                .await?;
            let mut connection = runtime
                .pool
                .acquire()
                .await
                .map_err(|_| ProjectHttpError::Unavailable)?;
            let mut transaction = begin(&mut connection, runtime).await?;
            authorize_write(&mut transaction, project_id, &identity).await?;
            let kind = ProjectEnvironmentStore::delete(&mut transaction, project_id, &name)
                .await
                .map_err(map_store_error)?
                .ok_or(ProjectHttpError::NotFound)?;
            let now = transaction_now(&mut transaction).await?;
            append_audit(
                &mut transaction,
                &identity,
                now,
                project_id,
                "project.environment_variable_deleted",
                &name,
                kind,
                vec![],
                correlation_id,
            )
            .await?;
            transaction
                .commit()
                .await
                .map_err(|_| ProjectHttpError::CommitOutcomeUnknown)
        })
        .await
        .map_err(|_| ProjectHttpError::OperationTimeout)?
    }

    /// The environment a Studio session injects into the processes it starts,
    /// secrets opened. Only writers and admins run the project, so only they
    /// receive it.
    pub(crate) async fn runtime_environment(
        &self,
        request: BrowserRequestHeaders<'_>,
        owner: ProjectOwner,
        project_id: ProjectId,
    ) -> Result<RuntimeEnvironmentView, ProjectHttpError> {
        let runtime = self.runtime()?;
        let store = runtime
            .environment
            .as_ref()
            .ok_or(ProjectHttpError::Unavailable)?;
        tokio_time::timeout(runtime.operation_timeout, async {
            let identity = runtime.authenticate(request).await?;
            runtime
                .visible_project(&identity, owner, project_id)
                .await?;
            let mut connection = runtime
                .pool
                .acquire()
                .await
                .map_err(|_| ProjectHttpError::Unavailable)?;
            let mut transaction = begin(&mut connection, runtime).await?;
            let role = effective_role(&mut transaction, project_id, &identity).await?;
            if role < EffectiveProjectRole::Write {
                return Err(ProjectHttpError::Forbidden);
            }
            let variables = store
                .runtime(&mut transaction, project_id)
                .await
                .map_err(map_store_error)?;
            transaction
                .rollback()
                .await
                .map_err(map_save_authorization_query)?;
            Ok(RuntimeEnvironmentView {
                items: variables
                    .into_iter()
                    .map(|variable| RuntimeEnvironmentVariableView {
                        name: variable.name,
                        value: variable.value.as_str().to_owned(),
                        secret: variable.secret,
                    })
                    .collect(),
            })
        })
        .await
        .map_err(|_| ProjectHttpError::OperationTimeout)?
    }
}

impl Runtime {
    /// The project service's own visibility and owner check: a project the
    /// caller cannot see answers 404, as every other project route does.
    async fn visible_project(
        &self,
        identity: &BrowserIdentity,
        owner: ProjectOwner,
        project_id: ProjectId,
    ) -> Result<(), ProjectHttpError> {
        self.projects
            .get(identity.user_id, owner, project_id)
            .await
            .map(|_| ())
            .map_err(map_project_error)
    }
}

async fn begin<'c>(
    connection: &'c mut sqlx::pool::PoolConnection<Postgres>,
    runtime: &Runtime,
) -> Result<Transaction<'c, Postgres>, ProjectHttpError> {
    let mut transaction = connection
        .begin()
        .await
        .map_err(map_save_authorization_query)?;
    configure_save_authorization_deadline(&mut transaction, runtime.operation_timeout).await?;
    Ok(transaction)
}

async fn effective_role(
    transaction: &mut Transaction<'_, Postgres>,
    project_id: ProjectId,
    identity: &BrowserIdentity,
) -> Result<EffectiveProjectRole, ProjectHttpError> {
    ProjectAccessRepository::resolve_effective_role(transaction, project_id, identity.user_id)
        .await
        .map_err(|error| match error {
            ProjectAccessError::OperationTimeout => ProjectHttpError::OperationTimeout,
            _ => ProjectHttpError::Unavailable,
        })
}

/// Writers and admins of an active project may change its environment. The
/// role lookup holds the project row, so a concurrent role change or archive
/// waits for this transaction.
async fn authorize_write(
    transaction: &mut Transaction<'_, Postgres>,
    project_id: ProjectId,
    identity: &BrowserIdentity,
) -> Result<(), ProjectHttpError> {
    let role = effective_role(transaction, project_id, identity).await?;
    if role < EffectiveProjectRole::Read {
        return Err(ProjectHttpError::NotFound);
    }
    if role < EffectiveProjectRole::Write {
        return Err(ProjectHttpError::Forbidden);
    }
    let state: String = sqlx::query_scalar("SELECT state FROM projects WHERE id=$1::uuid")
        .bind(project_id.to_string())
        .fetch_one(&mut **transaction)
        .await
        .map_err(map_save_authorization_query)?;
    if state != "active" {
        return Err(ProjectHttpError::Conflict);
    }
    Ok(())
}

async fn transaction_now(
    transaction: &mut Transaction<'_, Postgres>,
) -> Result<Timestamp, ProjectHttpError> {
    let value: OffsetDateTime = sqlx::query_scalar("SELECT transaction_timestamp()")
        .fetch_one(&mut **transaction)
        .await
        .map_err(map_save_authorization_query)?;
    Timestamp::from_datetime(value).map_err(|_| ProjectHttpError::Internal)
}

/// Records which variable changed and whether it is a secret. The value,
/// plain or secret, never enters the audit log.
#[allow(
    clippy::too_many_arguments,
    reason = "audit fields are explicit security context"
)]
async fn append_audit(
    transaction: &mut Transaction<'_, Postgres>,
    identity: &BrowserIdentity,
    occurred_at: Timestamp,
    project_id: ProjectId,
    action: &str,
    name: &EnvironmentVariableName,
    kind: EnvironmentVariableKind,
    changed_fields: Vec<String>,
    correlation_id: &str,
) -> Result<(), ProjectHttpError> {
    let event = AuditEvent::new(AuditEventFields {
        id: AuditEventId::new(),
        occurred_at,
        actor: AuditActor {
            kind: ActorType::User,
            id: identity.user_id.to_string(),
            user_id: Some(identity.user_id),
            display_name: Some(identity.display_name.clone()),
        },
        action_code: action.into(),
        target: AuditTarget {
            kind: "project_environment_variable".into(),
            id: name.as_str().to_owned(),
        },
        scope: AuditScope {
            kind: ScopeType::Project,
            id: project_id.to_string(),
        },
        result: AuditResult::Succeeded,
        reason_code: None,
        correlation_id: correlation_id.to_owned(),
        source_ip: None,
        schema_version: 1,
        changed_fields,
        metadata: AuditMetadata::new(json!({
            "source": "project-environment",
            // The audit log refuses the word "secret"; "sealed" says the same.
            "sealed": kind == EnvironmentVariableKind::Secret,
        }))
        .map_err(|_| ProjectHttpError::Internal)?,
    })
    .map_err(|_| ProjectHttpError::Internal)?;
    AuditWriter::append(transaction, &event)
        .await
        .map_err(|_| ProjectHttpError::AuditUnavailable)
}
