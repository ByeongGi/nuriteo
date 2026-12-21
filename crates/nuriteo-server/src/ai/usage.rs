//! Per-user quotas and the usage log (`ai_usage_events`).
//!
//! Every provider call is admitted by inserting a `started` row while holding
//! a per-user advisory lock, so concurrent requests cannot overrun the hourly
//! request limit. The row is completed with token counts when the call ends.

use std::time::Duration;

use sqlx::{Acquire, Row};
use tokio::time;
use uuid::Uuid;

use super::AiError;
use super::settings::AiSettings;
use crate::database::DatabasePool;
use crate::identity::UserId;
use crate::project::ProjectId;

const OPERATION_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum UsageKind {
    Chat,
    Completion,
}

impl UsageKind {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Chat => "chat",
            Self::Completion => "completion",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct UserUsage {
    pub(crate) requests_last_hour: u64,
    pub(crate) tokens_today: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct UsageTotals {
    pub(crate) requests: u64,
    pub(crate) input_tokens: u64,
    pub(crate) output_tokens: u64,
}

/// Decides whether a user may start another provider call.
pub(crate) const fn within_limits(settings: &AiSettings, usage: UserUsage) -> bool {
    usage.requests_last_hour < settings.requests_per_hour as u64
        && usage.tokens_today < settings.tokens_per_day
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct UsageTicket(Uuid);

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct UsageCompletion<'a> {
    pub(crate) input_tokens: u64,
    pub(crate) output_tokens: u64,
    pub(crate) edit_count: u32,
    pub(crate) error_code: Option<&'a str>,
}

#[derive(Clone, Debug)]
pub(crate) struct UsageLog {
    pool: DatabasePool,
}

impl UsageLog {
    pub(crate) const fn new(pool: DatabasePool) -> Self {
        Self { pool }
    }

    pub(crate) async fn user_usage(&self, user: UserId) -> Result<UserUsage, AiError> {
        time::timeout(OPERATION_TIMEOUT, async {
            let mut connection = self
                .pool
                .acquire()
                .await
                .map_err(|_| AiError::Unavailable)?;
            read_user_usage(&mut connection, user).await
        })
        .await
        .map_err(|_| AiError::Unavailable)?
    }

    pub(crate) async fn totals_last_day(&self) -> Result<UsageTotals, AiError> {
        time::timeout(OPERATION_TIMEOUT, async {
            let mut connection = self
                .pool
                .acquire()
                .await
                .map_err(|_| AiError::Unavailable)?;
            let row = sqlx::query(
                "SELECT count(*)::bigint AS requests,
                   coalesce(sum(input_tokens),0)::bigint AS input_tokens,
                   coalesce(sum(output_tokens),0)::bigint AS output_tokens
                 FROM ai_usage_events
                 WHERE created_at > transaction_timestamp() - interval '24 hours'",
            )
            .fetch_one(&mut *connection)
            .await
            .map_err(|_| AiError::Unavailable)?;
            Ok(UsageTotals {
                requests: non_negative(row.try_get("requests").ok()),
                input_tokens: non_negative(row.try_get("input_tokens").ok()),
                output_tokens: non_negative(row.try_get("output_tokens").ok()),
            })
        })
        .await
        .map_err(|_| AiError::Unavailable)?
    }

    /// Checks the user's quotas and records a `started` call atomically.
    pub(crate) async fn admit(
        &self,
        settings: &AiSettings,
        user: UserId,
        project: ProjectId,
        kind: UsageKind,
        request_bytes: usize,
    ) -> Result<UsageTicket, AiError> {
        time::timeout(OPERATION_TIMEOUT, async {
            let mut connection = self.pool.acquire().await.map_err(|_| AiError::Unavailable)?;
            let mut transaction = connection.begin().await.map_err(|_| AiError::Unavailable)?;
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 23))")
                .bind(format!("ai-usage:{user}"))
                .execute(&mut *transaction)
                .await
                .map_err(|_| AiError::Unavailable)?;
            let usage = read_user_usage(&mut transaction, user).await?;
            if !within_limits(settings, usage) {
                return Err(AiError::RateLimited);
            }
            let id = Uuid::now_v7();
            sqlx::query(
                "INSERT INTO ai_usage_events(id,user_id,project_id,kind,provider,model,status,request_bytes)
                 VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,'started',$7)",
            )
            .bind(id.to_string())
            .bind(user.to_string())
            .bind(project.to_string())
            .bind(kind.as_str())
            .bind(settings.provider.as_str())
            .bind(&settings.model)
            .bind(i32::try_from(request_bytes).unwrap_or(i32::MAX))
            .execute(&mut *transaction)
            .await
            .map_err(|_| AiError::Unavailable)?;
            transaction.commit().await.map_err(|_| AiError::Unavailable)?;
            Ok(UsageTicket(id))
        })
        .await
        .map_err(|_| AiError::Unavailable)?
    }

    /// Completes a started call. Failures are logged and swallowed: the
    /// answer has already been delivered.
    pub(crate) async fn complete(&self, ticket: UsageTicket, completion: UsageCompletion<'_>) {
        let result = time::timeout(OPERATION_TIMEOUT, async {
            let mut connection = self.pool.acquire().await.ok()?;
            sqlx::query(
                "UPDATE ai_usage_events SET status=$2,error_code=$3,input_tokens=$4,
                   output_tokens=$5,edit_count=$6,completed_at=transaction_timestamp()
                 WHERE id=$1::uuid AND status='started'",
            )
            .bind(ticket.0.to_string())
            .bind(if completion.error_code.is_some() {
                "failed"
            } else {
                "succeeded"
            })
            .bind(completion.error_code)
            .bind(i64::try_from(completion.input_tokens).unwrap_or(i64::MAX))
            .bind(i64::try_from(completion.output_tokens).unwrap_or(i64::MAX))
            .bind(i32::try_from(completion.edit_count).unwrap_or(i32::MAX))
            .execute(&mut *connection)
            .await
            .ok()
        })
        .await;
        if !matches!(result, Ok(Some(_))) {
            tracing::warn!(usage_event = %ticket.0, "failed to record AI usage");
        }
    }
}

async fn read_user_usage(
    connection: &mut sqlx::PgConnection,
    user: UserId,
) -> Result<UserUsage, AiError> {
    let row = sqlx::query(
        "SELECT
           count(*) FILTER (WHERE created_at > transaction_timestamp() - interval '1 hour')::bigint
             AS requests_last_hour,
           coalesce(sum(input_tokens + output_tokens)
             FILTER (WHERE created_at >= date_trunc('day', transaction_timestamp(), 'UTC')),0)::bigint
             AS tokens_today
         FROM ai_usage_events
         WHERE user_id=$1::uuid AND created_at > transaction_timestamp() - interval '25 hours'",
    )
    .bind(user.to_string())
    .fetch_one(connection)
    .await
    .map_err(|_| AiError::Unavailable)?;
    Ok(UserUsage {
        requests_last_hour: non_negative(row.try_get("requests_last_hour").ok()),
        tokens_today: non_negative(row.try_get("tokens_today").ok()),
    })
}

fn non_negative(value: Option<i64>) -> u64 {
    value
        .and_then(|value| u64::try_from(value).ok())
        .unwrap_or(0)
}
