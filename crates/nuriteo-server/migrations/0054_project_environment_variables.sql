-- Per-project environment variables for the processes a Studio starts.
-- A plain variable keeps its value as text. A secret keeps only an AES-GCM
-- envelope sealed with the instance master keyring and bound to the project
-- and variable name, so a row copied to another project or name cannot be
-- opened. Nothing here is part of project content: bundles, versions,
-- published examples, downloads and copies never read this table.

CREATE TABLE project_environment_variables (
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    name text NOT NULL,
    kind text NOT NULL,
    plain_value text,
    key_version integer,
    nonce bytea,
    ciphertext bytea,
    value_bytes integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
    PRIMARY KEY (project_id, name),
    CONSTRAINT project_environment_variables_name_check
        CHECK (name ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$'),
    CONSTRAINT project_environment_variables_kind_check
        CHECK (kind IN ('plain', 'secret')),
    CONSTRAINT project_environment_variables_value_check
        CHECK (
            (kind = 'plain'
                AND plain_value IS NOT NULL
                AND key_version IS NULL AND nonce IS NULL AND ciphertext IS NULL
                AND value_bytes = octet_length(plain_value))
            OR (kind = 'secret'
                AND plain_value IS NULL
                AND key_version >= 1
                AND octet_length(nonce) = 12
                AND octet_length(ciphertext) > 16)
        ),
    CONSTRAINT project_environment_variables_size_check
        CHECK (value_bytes BETWEEN 0 AND 32768),
    CONSTRAINT project_environment_variables_time_check
        CHECK (updated_at >= created_at)
);

COMMENT ON TABLE project_environment_variables IS
    'Environment for Studio processes; secrets are sealed and never returned after write.';
