-- AI assistant (#23). The Instance administrator configures one model
-- provider; it is disabled until they turn it on. The provider API key is an
-- integration credential (sealed with the master keyring), referenced here by
-- id so the key itself never lives in this table. Every provider call is
-- logged in ai_usage_events, which also backs the per-user quotas.

CREATE TABLE ai_settings (
    id smallint PRIMARY KEY,
    enabled boolean NOT NULL DEFAULT false,
    provider text NOT NULL DEFAULT 'anthropic',
    base_url text,
    model text NOT NULL DEFAULT 'claude-opus-5-5',
    max_output_tokens integer NOT NULL DEFAULT 16000,
    requests_per_hour integer NOT NULL DEFAULT 60,
    tokens_per_day bigint NOT NULL DEFAULT 2000000,
    inline_completion_enabled boolean NOT NULL DEFAULT false,
    credential_id uuid REFERENCES integration_credentials (id) ON DELETE SET NULL,
    api_key_updated_at timestamptz,
    config_version bigint NOT NULL DEFAULT 1,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_by uuid REFERENCES users (id) ON DELETE SET NULL,
    CONSTRAINT ai_settings_singleton_check CHECK (id = 1),
    CONSTRAINT ai_settings_provider_check
        CHECK (provider IN ('anthropic', 'openai_compatible')),
    CONSTRAINT ai_settings_base_url_check CHECK (
        base_url IS NULL
        OR (char_length(base_url) BETWEEN 8 AND 2048 AND base_url ~ '^https?://')
    ),
    CONSTRAINT ai_settings_model_check
        CHECK (model ~ '^[A-Za-z0-9._:/@-]{1,200}$'),
    CONSTRAINT ai_settings_max_output_tokens_check
        CHECK (max_output_tokens BETWEEN 256 AND 64000),
    CONSTRAINT ai_settings_requests_per_hour_check
        CHECK (requests_per_hour BETWEEN 1 AND 10000),
    CONSTRAINT ai_settings_tokens_per_day_check
        CHECK (tokens_per_day BETWEEN 1000 AND 100000000),
    CONSTRAINT ai_settings_config_version_check CHECK (config_version >= 1),
    CONSTRAINT ai_settings_usable_when_enabled_check CHECK (
        NOT enabled
        OR (provider = 'anthropic' AND credential_id IS NOT NULL)
        OR (provider = 'openai_compatible' AND base_url IS NOT NULL)
    )
);

INSERT INTO ai_settings (id) VALUES (1);

CREATE TABLE ai_usage_events (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    project_id uuid REFERENCES projects (id) ON DELETE SET NULL,
    kind text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    status text NOT NULL,
    error_code text,
    input_tokens bigint NOT NULL DEFAULT 0,
    output_tokens bigint NOT NULL DEFAULT 0,
    request_bytes integer NOT NULL DEFAULT 0,
    edit_count integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at timestamptz,
    CONSTRAINT ai_usage_events_id_v7_check CHECK (
        substring(id::text FROM 15 FOR 1) = '7'
        AND substring(id::text FROM 20 FOR 1) IN ('8', '9', 'a', 'b')
    ),
    CONSTRAINT ai_usage_events_kind_check CHECK (kind IN ('chat', 'completion')),
    CONSTRAINT ai_usage_events_status_check
        CHECK (status IN ('started', 'succeeded', 'failed')),
    CONSTRAINT ai_usage_events_error_code_check
        CHECK (error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
    CONSTRAINT ai_usage_events_counts_check CHECK (
        input_tokens >= 0 AND output_tokens >= 0
        AND request_bytes >= 0 AND edit_count >= 0
    ),
    CONSTRAINT ai_usage_events_completion_check
        CHECK ((status = 'started') = (completed_at IS NULL))
);

CREATE INDEX ai_usage_events_user_created_idx
    ON ai_usage_events (user_id, created_at DESC);
CREATE INDEX ai_usage_events_created_idx
    ON ai_usage_events (created_at);
