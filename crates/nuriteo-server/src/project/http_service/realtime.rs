//! Who may join a project's realtime room, checked when the WebSocket opens
//! and again while it stays open.

use std::sync::Arc;

use tokio::time as tokio_time;

use crate::identity::{BrowserRequestHeaders, UserId};
use crate::project::EffectiveProjectRole;
use crate::project::realtime::{RealtimeHub, RealtimeLimits};

use super::super::{ProjectId, ProjectOwner};
use super::environment::{begin, effective_role};
use super::response_cursors::{map_browser_error, map_save_authorization_query};
use super::{ProjectHttpError, ProjectHttpService};

/// A caller admitted to a project's room: readers watch, writers also edit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RealtimeGrant {
    pub(crate) user_id: UserId,
    pub(crate) display_name: String,
    pub(crate) can_edit: bool,
}

/// Whether looking at a Session counts as the user's use of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SessionUse {
    /// A request of the user: the Session's idle time starts again.
    Renew,
    /// A timer's check of an open connection, which an unattended tab has too.
    Check,
}

impl ProjectHttpService {
    /// Replaces the realtime limits; tests shorten the intervals with it.
    pub fn with_realtime_limits(
        mut self,
        limits: RealtimeLimits,
    ) -> Result<Self, ProjectHttpError> {
        let runtime = self
            .runtime
            .as_mut()
            .and_then(Arc::get_mut)
            .ok_or(ProjectHttpError::Internal)?;
        runtime.realtime = Arc::new(RealtimeHub::new(limits));
        Ok(self)
    }

    pub(crate) fn realtime_hub(&self) -> Result<Arc<RealtimeHub>, ProjectHttpError> {
        Ok(Arc::clone(&self.runtime()?.realtime))
    }

    /// The exact application Origin, a live Session, a project the caller can
    /// see and at least the read role. Editing also needs the write role on an
    /// active project. A WebSocket carries no CSRF header, so the Origin check
    /// is what keeps another site from opening the room with the user's cookie.
    pub(crate) async fn realtime_grant(
        &self,
        request: BrowserRequestHeaders<'_>,
        session_use: SessionUse,
        owner: ProjectOwner,
        project_id: ProjectId,
    ) -> Result<RealtimeGrant, ProjectHttpError> {
        let runtime = self.runtime()?;
        runtime
            .cookies
            .validate_unauthenticated_origin(request.origins)
            .map_err(map_browser_error)?;
        tokio_time::timeout(runtime.operation_timeout, async {
            let identity = runtime.identify(request, session_use).await?;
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
            let state: String = sqlx::query_scalar("SELECT state FROM projects WHERE id=$1::uuid")
                .bind(project_id.to_string())
                .fetch_one(&mut *transaction)
                .await
                .map_err(map_save_authorization_query)?;
            transaction
                .rollback()
                .await
                .map_err(map_save_authorization_query)?;
            Ok(RealtimeGrant {
                user_id: identity.user_id,
                display_name: identity.display_name,
                can_edit: role >= EffectiveProjectRole::Write && state == "active",
            })
        })
        .await
        .map_err(|_| ProjectHttpError::OperationTimeout)?
    }
}
