use std::{fmt, time::Duration};

use ::time::OffsetDateTime;
use sqlx::{Acquire, Postgres, Transaction};
use tokio::time;

use crate::{
    database::DatabasePool,
    identity::{Timestamp, UserId},
    project::{
        EffectiveProjectRole, ProjectAccessError, ProjectAccessRepository, ProjectId, ProjectOwner,
        ProjectRepository,
    },
};

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum ProjectOriginError {
    NotFound,
    OperationTimeout,
    DatabaseUnavailable,
    InvariantViolation,
}

impl fmt::Display for ProjectOriginError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::NotFound => "Project was not found",
            Self::OperationTimeout => "Project origin lookup timed out",
            Self::DatabaseUnavailable => "Project origin persistence is unavailable",
            Self::InvariantViolation => "Project origin persistence state is invalid",
        })
    }
}

impl std::error::Error for ProjectOriginError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProjectOriginKind {
    Project,
    PublishedExample,
}

/// Where a Project was copied from. Source locators are disclosed only while
/// the viewer can still read the source Project.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectOrigin {
    pub kind: ProjectOriginKind,
    pub duplicated_at: Timestamp,
    pub source_name: Option<String>,
    pub source_project: Option<SourceProjectLink>,
    pub source_public_id: Option<String>,
    pub source_version_number: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SourceProjectLink {
    pub project_id: ProjectId,
    pub owner: ProjectOwner,
}

#[derive(Clone, Debug)]
pub struct ProjectOriginService {
    pool: DatabasePool,
}

impl ProjectOriginService {
    #[must_use]
    pub fn new(pool: DatabasePool) -> Self {
        Self { pool }
    }

    pub async fn origin(
        &self,
        actor: UserId,
        owner: ProjectOwner,
        project_id: ProjectId,
    ) -> Result<Option<ProjectOrigin>, ProjectOriginError> {
        time::timeout(DEFAULT_TIMEOUT, self.origin_inner(actor, owner, project_id))
            .await
            .map_err(|_| ProjectOriginError::OperationTimeout)?
    }

    async fn origin_inner(
        &self,
        actor: UserId,
        owner: ProjectOwner,
        project_id: ProjectId,
    ) -> Result<Option<ProjectOrigin>, ProjectOriginError> {
        let mut connection = self
            .pool
            .acquire()
            .await
            .map_err(|_| ProjectOriginError::DatabaseUnavailable)?;
        let mut transaction = connection.begin().await.map_err(map_sql_error)?;
        if !can_read(&mut transaction, actor, project_id).await?
            || ProjectRepository::get_by_id(&mut transaction, owner, project_id)
                .await
                .map_err(|_| ProjectOriginError::DatabaseUnavailable)?
                .is_none()
        {
            return Err(ProjectOriginError::NotFound);
        }
        let origin = match duplicate_origin(&mut transaction, actor, project_id).await? {
            Some(origin) => Some(origin),
            None => fork_origin(&mut transaction, project_id).await?,
        };
        transaction.rollback().await.map_err(map_sql_error)?;
        Ok(origin)
    }
}

async fn can_read(
    transaction: &mut Transaction<'_, Postgres>,
    actor: UserId,
    project_id: ProjectId,
) -> Result<bool, ProjectOriginError> {
    match ProjectAccessRepository::resolve_effective_role(transaction, project_id, actor).await {
        Ok(role) => Ok(role >= EffectiveProjectRole::Read),
        Err(ProjectAccessError::ProjectUnavailable) => Ok(false),
        Err(ProjectAccessError::OperationTimeout) => Err(ProjectOriginError::OperationTimeout),
        Err(ProjectAccessError::InvalidPersistedState) => {
            Err(ProjectOriginError::InvariantViolation)
        }
        Err(_) => Err(ProjectOriginError::DatabaseUnavailable),
    }
}

async fn duplicate_origin(
    transaction: &mut Transaction<'_, Postgres>,
    actor: UserId,
    project_id: ProjectId,
) -> Result<Option<ProjectOrigin>, ProjectOriginError> {
    type Row = (
        String,
        Option<String>,
        Option<String>,
        String,
        OffsetDateTime,
    );
    let Some(row) = sqlx::query_as::<_, Row>(
        "SELECT source_project_id::text,source_owner_user_id::text,\
                source_owner_organization_id::text,source_name,created_at \
         FROM project_duplicates WHERE destination_project_id=$1::uuid",
    )
    .bind(project_id.to_string())
    .fetch_optional(&mut **transaction)
    .await
    .map_err(map_sql_error)?
    else {
        return Ok(None);
    };
    let source_id: ProjectId = row
        .0
        .parse()
        .map_err(|_| ProjectOriginError::InvariantViolation)?;
    let source_owner = ProjectOwner::from_nullable_ids(
        row.1
            .map(|value| value.parse())
            .transpose()
            .map_err(|_| ProjectOriginError::InvariantViolation)?,
        row.2
            .map(|value| value.parse())
            .transpose()
            .map_err(|_| ProjectOriginError::InvariantViolation)?,
    )
    .map_err(|_| ProjectOriginError::InvariantViolation)?;
    let source_project =
        can_read(transaction, actor, source_id)
            .await?
            .then_some(SourceProjectLink {
                project_id: source_id,
                owner: source_owner,
            });
    Ok(Some(ProjectOrigin {
        kind: ProjectOriginKind::Project,
        duplicated_at: timestamp(row.4)?,
        source_name: Some(row.3),
        source_project,
        source_public_id: None,
        source_version_number: None,
    }))
}

async fn fork_origin(
    transaction: &mut Transaction<'_, Postgres>,
    project_id: ProjectId,
) -> Result<Option<ProjectOrigin>, ProjectOriginError> {
    type Row = (String, i64, Option<String>, OffsetDateTime);
    let row = sqlx::query_as::<_, Row>(
        "SELECT fork.source_public_id,fork.source_version_number,example.name,fork.created_at \
         FROM published_example_forks fork \
         LEFT JOIN published_examples example \
           ON example.public_id=fork.source_public_id AND example.state='published' \
         WHERE fork.destination_project_id=$1::uuid",
    )
    .bind(project_id.to_string())
    .fetch_optional(&mut **transaction)
    .await
    .map_err(map_sql_error)?;
    row.map(|row| {
        Ok(ProjectOrigin {
            kind: ProjectOriginKind::PublishedExample,
            duplicated_at: timestamp(row.3)?,
            source_name: row.2,
            source_project: None,
            source_public_id: Some(row.0),
            source_version_number: Some(row.1),
        })
    })
    .transpose()
}

fn timestamp(value: OffsetDateTime) -> Result<Timestamp, ProjectOriginError> {
    Timestamp::from_datetime(value).map_err(|_| ProjectOriginError::InvariantViolation)
}

fn map_sql_error(error: sqlx::Error) -> ProjectOriginError {
    match error
        .as_database_error()
        .and_then(|database| database.code())
        .as_deref()
    {
        Some("57014" | "55P03") => ProjectOriginError::OperationTimeout,
        _ => ProjectOriginError::DatabaseUnavailable,
    }
}
