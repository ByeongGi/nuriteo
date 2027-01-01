//! The network gateway of this server and its audit trail.

use std::sync::Arc;

use serde_json::{Value, json};
use sqlx::Acquire;
use time::OffsetDateTime;

use crate::audit::{
    ActorType, AuditActor, AuditEvent, AuditEventFields, AuditEventId, AuditMetadata, AuditResult,
    AuditScope, AuditTarget, AuditWriter, ScopeType,
};
use crate::identity::{Timestamp, UserId};
use crate::network_gateway::{NetworkGateway, Report};

use super::super::ProjectId;
use super::environment::begin;
use super::response_cursors::map_save_authorization_query;
use super::{ProjectHttpError, ProjectHttpService};

/// A session of the gateway as the audit log names it.
#[derive(Debug, Clone)]
pub(crate) struct NetworkSession {
    /// Also in the log line of each of its connections.
    pub(crate) id: String,
    pub(crate) user_id: UserId,
    pub(crate) project_id: ProjectId,
    pub(crate) correlation_id: String,
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum NetworkEvent<'a> {
    Opened,
    /// What a session that is still open did since it began, so that a crash does not lose it.
    Active(&'a Report),
    Closed(&'a Report),
}

fn described(report: &Report) -> Value {
    let destinations: Vec<String> = report
        .destinations
        .iter()
        .map(|(destination, count)| format!("{destination} x{count}"))
        .collect();
    json!({
        "connections": report.connections,
        "failed_connections": report.failures,
        "refusals": report.refusals,
        "sent_bytes": report.sent,
        "received_bytes": report.received,
        "destinations": destinations,
        "unlisted_connections": report.unlisted,
    })
}

impl ProjectHttpService {
    /// Turns the network gateway on; without it its route answers 404. Needs a Tokio runtime, in
    /// which the gateway keeps the address of the application's own host.
    pub fn with_network_gateway(
        mut self,
        gateway: NetworkGateway,
    ) -> Result<Self, ProjectHttpError> {
        let runtime = self
            .runtime
            .as_mut()
            .and_then(Arc::get_mut)
            .ok_or(ProjectHttpError::Internal)?;
        runtime.network_gateway = Some(gateway.start());
        Ok(self)
    }

    pub(crate) fn network_gateway(&self) -> Result<Arc<NetworkGateway>, ProjectHttpError> {
        self.runtime()?
            .network_gateway
            .clone()
            .ok_or(ProjectHttpError::NotFound)
    }

    /// Records what became of a session, with what it reached. The addresses are in the record and
    /// the names are not: a name is the guest's own text, and the audit log refuses text that looks
    /// like a credential.
    pub(crate) async fn audit_network(
        &self,
        session: &NetworkSession,
        event: NetworkEvent<'_>,
    ) -> Result<(), ProjectHttpError> {
        let (action, metadata) = match event {
            NetworkEvent::Opened => ("network_gateway.session_opened", json!({})),
            NetworkEvent::Active(report) => ("network_gateway.session_active", described(report)),
            NetworkEvent::Closed(report) => ("network_gateway.session_closed", described(report)),
        };
        let runtime = self.runtime()?;
        let unavailable = |_| ProjectHttpError::AuditUnavailable;
        let write = async {
            let mut connection = runtime.pool.acquire().await.map_err(unavailable)?;
            let mut transaction = begin(&mut connection, runtime).await?;
            let now: OffsetDateTime = sqlx::query_scalar("SELECT transaction_timestamp()")
                .fetch_one(&mut *transaction)
                .await
                .map_err(map_save_authorization_query)?;
            let event = AuditEvent::new(AuditEventFields {
                id: AuditEventId::new(),
                occurred_at: Timestamp::from_datetime(now)
                    .map_err(|_| ProjectHttpError::Internal)?,
                actor: AuditActor {
                    kind: ActorType::User,
                    id: session.user_id.to_string(),
                    user_id: Some(session.user_id),
                    display_name: None,
                },
                action_code: action.into(),
                target: AuditTarget {
                    kind: "network_gateway_session".into(),
                    id: session.id.clone(),
                },
                scope: AuditScope {
                    kind: ScopeType::Project,
                    id: session.project_id.to_string(),
                },
                result: AuditResult::Succeeded,
                reason_code: None,
                correlation_id: session.correlation_id.clone(),
                source_ip: None,
                schema_version: 1,
                changed_fields: Vec::new(),
                metadata: AuditMetadata::new(metadata).map_err(|_| ProjectHttpError::Internal)?,
            })
            .map_err(|_| ProjectHttpError::Internal)?;
            AuditWriter::append(&mut transaction, &event)
                .await
                .map_err(|_| ProjectHttpError::AuditUnavailable)?;
            transaction
                .commit()
                .await
                .map_err(map_save_authorization_query)
        };
        tokio::time::timeout(runtime.operation_timeout, write)
            .await
            .map_err(|_| ProjectHttpError::OperationTimeout)?
    }
}
