//! Instance AI settings (singleton row) and the sealed provider API key.

use std::fmt;
use std::time::Duration;

use ::time::OffsetDateTime;
use sqlx::{Acquire, Postgres, Row, Transaction};
use tokio::time;
use url::Url;
use uuid::Uuid;

use super::AiError;
use crate::database::DatabasePool;
use crate::integration::{
    CredentialIdentity, IntegrationAdminActor, IntegrationError, IntegrationRepository,
    SecretValue, authorize_recent_admin,
};

pub const DEFAULT_MODEL: &str = "claude-opus-5-5";
pub const DEFAULT_ANTHROPIC_BASE_URL: &str = "https://api.anthropic.com";
const OPERATION_TIMEOUT: Duration = Duration::from_secs(5);
const INSTANCE_ID: &str = "instance";
const INTEGRATION_TYPE: &str = "ai";
const INTEGRATION_ID: &str = "default";
const CREDENTIAL_KIND: &str = "api_key";
const MAX_API_KEY_BYTES: usize = 4096;
const MAX_BASE_URL_CHARS: usize = 2048;
const MAX_MODEL_CHARS: usize = 200;
pub(crate) const MAX_OUTPUT_TOKENS: std::ops::RangeInclusive<u32> = 256..=64_000;
pub(crate) const REQUESTS_PER_HOUR: std::ops::RangeInclusive<u32> = 1..=10_000;
pub(crate) const TOKENS_PER_DAY: std::ops::RangeInclusive<u64> = 1_000..=100_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AiProviderKind {
    Anthropic,
    OpenAiCompatible,
}

impl AiProviderKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Anthropic => "anthropic",
            Self::OpenAiCompatible => "openai_compatible",
        }
    }

    pub fn parse(value: &str) -> Result<Self, AiError> {
        match value {
            "anthropic" => Ok(Self::Anthropic),
            "openai_compatible" => Ok(Self::OpenAiCompatible),
            _ => Err(AiError::InvalidInput),
        }
    }
}

/// Persisted settings. The key itself is never part of this value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiSettings {
    pub enabled: bool,
    pub provider: AiProviderKind,
    pub base_url: Option<Url>,
    pub model: String,
    pub max_output_tokens: u32,
    pub requests_per_hour: u32,
    pub tokens_per_day: u64,
    pub inline_completion_enabled: bool,
    pub has_api_key: bool,
    pub api_key_updated_at: Option<OffsetDateTime>,
    pub config_version: u64,
    credential_id: Option<Uuid>,
}

impl AiSettings {
    /// Settings of a fresh Instance: everything off.
    #[must_use]
    pub fn disabled_default() -> Self {
        Self {
            enabled: false,
            provider: AiProviderKind::Anthropic,
            base_url: None,
            model: DEFAULT_MODEL.to_owned(),
            max_output_tokens: 16_000,
            requests_per_hour: 60,
            tokens_per_day: 2_000_000,
            inline_completion_enabled: false,
            has_api_key: false,
            api_key_updated_at: None,
            config_version: 1,
            credential_id: None,
        }
    }

    /// Whether the stored configuration can reach a provider at all.
    #[must_use]
    pub fn is_usable(&self) -> bool {
        self.enabled
            && !self.model.is_empty()
            && match self.provider {
                AiProviderKind::Anthropic => self.has_api_key,
                AiProviderKind::OpenAiCompatible => self.base_url.is_some(),
            }
    }

    /// Effective provider base URL and whether it is the public default.
    #[must_use]
    pub fn endpoint(&self) -> Option<(Url, bool)> {
        match (&self.base_url, self.provider) {
            (Some(url), _) => {
                let default = self.provider == AiProviderKind::Anthropic
                    && url.as_str().trim_end_matches('/') == DEFAULT_ANTHROPIC_BASE_URL;
                Some((url.clone(), default))
            }
            (None, AiProviderKind::Anthropic) => Url::parse(DEFAULT_ANTHROPIC_BASE_URL)
                .ok()
                .map(|url| (url, true)),
            (None, AiProviderKind::OpenAiCompatible) => None,
        }
    }
}

/// Validated administrator update.
#[derive(Clone)]
pub struct AiSettingsUpdate {
    pub enabled: bool,
    pub provider: AiProviderKind,
    pub base_url: Option<Url>,
    pub model: String,
    pub max_output_tokens: u32,
    pub requests_per_hour: u32,
    pub tokens_per_day: u64,
    pub inline_completion_enabled: bool,
    pub api_key: KeyChange,
}

#[derive(Clone)]
pub enum KeyChange {
    Keep,
    Replace(SecretValue),
    Clear,
}

impl fmt::Debug for AiSettingsUpdate {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AiSettingsUpdate")
            .field("enabled", &self.enabled)
            .field("provider", &self.provider)
            .field("model", &self.model)
            .field(
                "api_key",
                &match self.api_key {
                    KeyChange::Keep => "keep",
                    KeyChange::Replace(_) => "[REDACTED]",
                    KeyChange::Clear => "clear",
                },
            )
            .finish_non_exhaustive()
    }
}

impl AiSettingsUpdate {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        enabled: bool,
        provider: &str,
        base_url: Option<&str>,
        model: &str,
        max_output_tokens: u32,
        requests_per_hour: u32,
        tokens_per_day: u64,
        inline_completion_enabled: bool,
        api_key: Option<String>,
        clear_api_key: bool,
    ) -> Result<Self, AiError> {
        let provider = AiProviderKind::parse(provider)?;
        let base_url = base_url
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(parse_base_url)
            .transpose()?;
        let model = model.trim();
        if model.is_empty()
            || model.chars().count() > MAX_MODEL_CHARS
            || !model
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "._:/@-".contains(c))
        {
            return Err(AiError::InvalidInput);
        }
        if !MAX_OUTPUT_TOKENS.contains(&max_output_tokens)
            || !REQUESTS_PER_HOUR.contains(&requests_per_hour)
            || !TOKENS_PER_DAY.contains(&tokens_per_day)
        {
            return Err(AiError::InvalidInput);
        }
        let api_key = match (api_key, clear_api_key) {
            (Some(_), true) => return Err(AiError::InvalidInput),
            (None, true) => KeyChange::Clear,
            (None, false) => KeyChange::Keep,
            (Some(key), false) => {
                let key = key.trim();
                if key.is_empty()
                    || key.len() > MAX_API_KEY_BYTES
                    || key.chars().any(|c| c.is_control() || c.is_whitespace())
                {
                    return Err(AiError::InvalidInput);
                }
                KeyChange::Replace(
                    SecretValue::new(key.as_bytes().to_vec()).map_err(|_| AiError::InvalidInput)?,
                )
            }
        };
        if provider == AiProviderKind::OpenAiCompatible && enabled && base_url.is_none() {
            return Err(AiError::InvalidInput);
        }
        Ok(Self {
            enabled,
            provider,
            base_url,
            model: model.to_owned(),
            max_output_tokens,
            requests_per_hour,
            tokens_per_day,
            inline_completion_enabled,
            api_key,
        })
    }
}

/// Accepts absolute http(s) URLs without credentials, query or fragment.
/// Plain http is allowed because self-hosted model servers often live on a
/// private network; the administrator owns that choice.
pub(crate) fn parse_base_url(value: &str) -> Result<Url, AiError> {
    if value.chars().count() > MAX_BASE_URL_CHARS {
        return Err(AiError::InvalidInput);
    }
    let url = Url::parse(value).map_err(|_| AiError::InvalidInput)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(AiError::InvalidInput);
    }
    let mut url = url;
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(&path);
    Ok(url)
}

#[derive(Clone)]
pub struct AiSettingsRepository {
    pool: DatabasePool,
    integrations: IntegrationRepository,
}

impl fmt::Debug for AiSettingsRepository {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("AiSettingsRepository")
            .finish_non_exhaustive()
    }
}

impl AiSettingsRepository {
    #[must_use]
    pub const fn new(pool: DatabasePool, integrations: IntegrationRepository) -> Self {
        Self { pool, integrations }
    }

    pub async fn load(&self) -> Result<AiSettings, AiError> {
        time::timeout(OPERATION_TIMEOUT, async {
            let mut connection = self
                .pool
                .acquire()
                .await
                .map_err(|_| AiError::Unavailable)?;
            let mut transaction = connection.begin().await.map_err(|_| AiError::Unavailable)?;
            let settings = read_settings(&mut transaction, false).await?;
            transaction
                .rollback()
                .await
                .map_err(|_| AiError::Unavailable)?;
            Ok(settings)
        })
        .await
        .map_err(|_| AiError::Unavailable)?
    }

    /// Loads settings together with the decrypted key for a provider call.
    pub async fn load_with_key(&self) -> Result<(AiSettings, Option<SecretValue>), AiError> {
        time::timeout(OPERATION_TIMEOUT, async {
            let mut connection = self
                .pool
                .acquire()
                .await
                .map_err(|_| AiError::Unavailable)?;
            let mut transaction = connection.begin().await.map_err(|_| AiError::Unavailable)?;
            let settings = read_settings(&mut transaction, false).await?;
            let key = match settings.credential_id {
                Some(id) => Some(
                    self.integrations
                        .read_credential_by_id_in_transaction(&mut transaction, id)
                        .await
                        .map_err(|_| AiError::Unavailable)?
                        .2,
                ),
                None => None,
            };
            transaction
                .rollback()
                .await
                .map_err(|_| AiError::Unavailable)?;
            Ok((settings, key))
        })
        .await
        .map_err(|_| AiError::Unavailable)?
    }

    /// Applies an administrator update with optimistic concurrency. Changing
    /// the key requires a recent reauthentication, like other integration
    /// credentials.
    pub async fn update(
        &self,
        actor: IntegrationAdminActor,
        expected_version: u64,
        update: AiSettingsUpdate,
        correlation_id: &str,
    ) -> Result<AiSettings, AiError> {
        time::timeout(
            OPERATION_TIMEOUT,
            self.update_inner(actor, expected_version, update, correlation_id),
        )
        .await
        .map_err(|_| AiError::Unavailable)?
    }

    async fn update_inner(
        &self,
        actor: IntegrationAdminActor,
        expected_version: u64,
        update: AiSettingsUpdate,
        correlation_id: &str,
    ) -> Result<AiSettings, AiError> {
        let mut connection = self
            .pool
            .acquire()
            .await
            .map_err(|_| AiError::Unavailable)?;
        let mut transaction = connection.begin().await.map_err(|_| AiError::Unavailable)?;
        let is_admin: Option<bool> = sqlx::query_scalar(
            "SELECT status='active' AND is_instance_admin FROM users WHERE id=$1::uuid",
        )
        .bind(actor.user_id.to_string())
        .fetch_optional(&mut *transaction)
        .await
        .map_err(|_| AiError::Unavailable)?;
        if is_admin != Some(true) {
            return Err(AiError::Forbidden);
        }
        let current = read_settings(&mut transaction, true).await?;
        if current.config_version != expected_version {
            return Err(AiError::StaleVersion);
        }
        let has_key_after = match update.api_key {
            KeyChange::Keep => current.credential_id.is_some(),
            KeyChange::Replace(_) => true,
            KeyChange::Clear => false,
        };
        let mut next = AiSettings {
            enabled: update.enabled,
            provider: update.provider,
            base_url: update.base_url.clone(),
            model: update.model.clone(),
            max_output_tokens: update.max_output_tokens,
            requests_per_hour: update.requests_per_hour,
            tokens_per_day: update.tokens_per_day,
            inline_completion_enabled: update.inline_completion_enabled,
            has_api_key: has_key_after,
            api_key_updated_at: None,
            config_version: current.config_version + 1,
            credential_id: current.credential_id,
        };
        if next.enabled && !next.is_usable() {
            return Err(AiError::InvalidInput);
        }
        let mut changed = vec!["settings"];
        let mut removed_credential = None;
        match &update.api_key {
            KeyChange::Keep => {}
            KeyChange::Replace(secret) => {
                authorize_recent_admin(&mut transaction, actor)
                    .await
                    .map_err(map_integration_error)?;
                let metadata = self
                    .integrations
                    .upsert_credential_in_transaction(&mut transaction, &identity()?, secret)
                    .await
                    .map_err(map_integration_error)?;
                next.credential_id = Some(metadata.id);
                changed.push("api_key");
            }
            KeyChange::Clear => {
                authorize_recent_admin(&mut transaction, actor)
                    .await
                    .map_err(map_integration_error)?;
                removed_credential = next.credential_id.take();
                changed.push("api_key");
            }
        }
        let key_updated = next.credential_id.is_some();
        let key_touched = !matches!(update.api_key, KeyChange::Keep);
        sqlx::query(
            "UPDATE ai_settings SET enabled=$1,provider=$2,base_url=$3,model=$4,
               max_output_tokens=$5,requests_per_hour=$6,tokens_per_day=$7,
               inline_completion_enabled=$8,credential_id=$9::uuid,
               api_key_updated_at=CASE WHEN $10 THEN (CASE WHEN $11 THEN transaction_timestamp() ELSE NULL END)
                                       ELSE api_key_updated_at END,
               config_version=$12,updated_at=transaction_timestamp(),updated_by=$13::uuid
             WHERE id=1",
        )
        .bind(next.enabled)
        .bind(next.provider.as_str())
        .bind(next.base_url.as_ref().map(Url::to_string))
        .bind(&next.model)
        .bind(i32::try_from(next.max_output_tokens).map_err(|_| AiError::InvalidInput)?)
        .bind(i32::try_from(next.requests_per_hour).map_err(|_| AiError::InvalidInput)?)
        .bind(i64::try_from(next.tokens_per_day).map_err(|_| AiError::InvalidInput)?)
        .bind(next.inline_completion_enabled)
        .bind(next.credential_id.map(|id| id.to_string()))
        .bind(key_touched)
        .bind(key_updated)
        .bind(i64::try_from(next.config_version).map_err(|_| AiError::Unavailable)?)
        .bind(actor.user_id.to_string())
        .execute(&mut *transaction)
        .await
        .map_err(|_| AiError::Unavailable)?;
        if let Some(id) = removed_credential {
            sqlx::query("DELETE FROM integration_credentials WHERE id=$1::uuid")
                .bind(id.to_string())
                .execute(&mut *transaction)
                .await
                .map_err(|_| AiError::Unavailable)?;
        }
        sqlx::query(
            "INSERT INTO audit_events(id,actor_type,actor_id,actor_user_id,action_code,target_type,
               target_id,scope_type,scope_id,result,correlation_id,changed_fields,metadata)
             VALUES($1::uuid,'user',$2,$2::uuid,'ai.settings_updated','ai_settings','default',
               'instance','instance','succeeded',$3,$4,$5::jsonb)",
        )
        .bind(Uuid::now_v7().to_string())
        .bind(actor.user_id.to_string())
        .bind(correlation_id)
        .bind(changed.iter().map(ToString::to_string).collect::<Vec<_>>())
        .bind(
            serde_json::json!({
                "enabled": next.enabled,
                "provider": next.provider.as_str(),
                "model": next.model,
                "version": next.config_version,
            })
            .to_string(),
        )
        .execute(&mut *transaction)
        .await
        .map_err(|_| AiError::Unavailable)?;
        let stored = read_settings(&mut transaction, false).await?;
        transaction
            .commit()
            .await
            .map_err(|_| AiError::Unavailable)?;
        Ok(stored)
    }
}

fn identity() -> Result<CredentialIdentity, AiError> {
    CredentialIdentity::new(
        INSTANCE_ID,
        INTEGRATION_TYPE,
        INTEGRATION_ID,
        CREDENTIAL_KIND,
    )
    .map_err(|_| AiError::Unavailable)
}

fn map_integration_error(error: IntegrationError) -> AiError {
    match error {
        IntegrationError::ReauthenticationRequired => AiError::ReauthenticationRequired,
        IntegrationError::InvalidInput => AiError::InvalidInput,
        _ => AiError::Unavailable,
    }
}

async fn read_settings(
    transaction: &mut Transaction<'_, Postgres>,
    for_update: bool,
) -> Result<AiSettings, AiError> {
    let query = if for_update {
        "SELECT enabled,provider,base_url,model,max_output_tokens,requests_per_hour,tokens_per_day,
           inline_completion_enabled,credential_id::text AS credential_id,api_key_updated_at,
           config_version FROM ai_settings WHERE id=1 FOR UPDATE"
    } else {
        "SELECT enabled,provider,base_url,model,max_output_tokens,requests_per_hour,tokens_per_day,
           inline_completion_enabled,credential_id::text AS credential_id,api_key_updated_at,
           config_version FROM ai_settings WHERE id=1"
    };
    let Some(row) = sqlx::query(query)
        .fetch_optional(&mut **transaction)
        .await
        .map_err(|_| AiError::Unavailable)?
    else {
        return Ok(AiSettings::disabled_default());
    };
    let invalid = |_| AiError::Unavailable;
    let provider: String = row.try_get("provider").map_err(invalid)?;
    let base_url: Option<String> = row.try_get("base_url").map_err(invalid)?;
    let credential_id: Option<String> = row.try_get("credential_id").map_err(invalid)?;
    let credential_id = credential_id
        .map(|value| Uuid::parse_str(&value))
        .transpose()
        .map_err(|_| AiError::Unavailable)?;
    Ok(AiSettings {
        enabled: row.try_get("enabled").map_err(invalid)?,
        provider: AiProviderKind::parse(&provider).map_err(|_| AiError::Unavailable)?,
        base_url: base_url
            .map(|value| Url::parse(&value))
            .transpose()
            .map_err(|_| AiError::Unavailable)?,
        model: row.try_get("model").map_err(invalid)?,
        max_output_tokens: u32::try_from(
            row.try_get::<i32, _>("max_output_tokens")
                .map_err(invalid)?,
        )
        .map_err(|_| AiError::Unavailable)?,
        requests_per_hour: u32::try_from(
            row.try_get::<i32, _>("requests_per_hour")
                .map_err(invalid)?,
        )
        .map_err(|_| AiError::Unavailable)?,
        tokens_per_day: u64::try_from(row.try_get::<i64, _>("tokens_per_day").map_err(invalid)?)
            .map_err(|_| AiError::Unavailable)?,
        inline_completion_enabled: row.try_get("inline_completion_enabled").map_err(invalid)?,
        has_api_key: credential_id.is_some(),
        api_key_updated_at: row.try_get("api_key_updated_at").map_err(invalid)?,
        config_version: u64::try_from(row.try_get::<i64, _>("config_version").map_err(invalid)?)
            .map_err(|_| AiError::Unavailable)?,
        credential_id,
    })
}
