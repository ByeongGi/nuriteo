-- Static site deployments (#24). A Studio build output is uploaded file by
-- file into object storage as an immutable deployment. Nuriteo serves the
-- Project's current deployment on its own wildcard origin; Netlify and Vercel
-- deployments push the same stored files with a user-owned access token kept
-- in the common Master Key envelope.

CREATE TABLE site_deployments (
    id uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    storage_scope_id uuid NOT NULL REFERENCES storage_scopes (id) ON DELETE RESTRICT,
    deployment_label text NOT NULL UNIQUE,
    target text NOT NULL,
    state text NOT NULL DEFAULT 'uploading',
    spa_fallback boolean NOT NULL,
    file_count integer NOT NULL,
    total_bytes bigint NOT NULL,
    created_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at timestamptz NOT NULL,
    ready_at timestamptz,
    external_id text,
    external_url text,
    failure_code text,
    CONSTRAINT site_deployments_id_v7_check CHECK (
        substring(id::text FROM 15 FOR 1) = '7'
        AND substring(id::text FROM 20 FOR 1) IN ('8', '9', 'a', 'b')
    ),
    -- Deployment labels never contain a hyphen; site labels always do, so a
    -- host label names exactly one of them.
    CONSTRAINT site_deployments_label_check CHECK (deployment_label ~ '^[a-z2-7]{20}$'),
    CONSTRAINT site_deployments_target_check CHECK (target IN ('nuriteo', 'netlify', 'vercel')),
    CONSTRAINT site_deployments_state_check
        CHECK (state IN ('uploading', 'publishing', 'ready', 'failed')),
    CONSTRAINT site_deployments_files_check CHECK (file_count BETWEEN 1 AND 2000),
    CONSTRAINT site_deployments_bytes_check CHECK (total_bytes BETWEEN 0 AND 104857600),
    CONSTRAINT site_deployments_ready_check CHECK ((state = 'ready') = (ready_at IS NOT NULL)),
    CONSTRAINT site_deployments_external_check CHECK (
        (target = 'nuriteo' AND external_id IS NULL AND external_url IS NULL)
        OR target <> 'nuriteo'
    ),
    CONSTRAINT site_deployments_external_url_check CHECK (
        external_url IS NULL
        OR (external_url ~ '^https://[A-Za-z0-9.-]+(/[^[:space:][:cntrl:]]*)?$'
            AND char_length(external_url) <= 2048)
    ),
    CONSTRAINT site_deployments_external_id_check CHECK (
        external_id IS NULL OR external_id ~ '^[A-Za-z0-9_.:-]{1,128}$'
    ),
    CONSTRAINT site_deployments_failure_check CHECK (
        (state = 'failed') = (failure_code IS NOT NULL)
        AND (failure_code IS NULL OR failure_code ~ '^[a-z][a-z0-9_]{0,63}$')
    ),
    CONSTRAINT site_deployments_time_check CHECK (
        expires_at > created_at AND (ready_at IS NULL OR ready_at >= created_at)
    )
);

CREATE INDEX site_deployments_project_idx
    ON site_deployments (project_id, created_at DESC, id DESC);
CREATE INDEX site_deployments_scope_idx ON site_deployments (storage_scope_id);

CREATE TABLE site_deployment_files (
    deployment_id uuid NOT NULL REFERENCES site_deployments (id) ON DELETE CASCADE,
    path text NOT NULL,
    size_bytes bigint NOT NULL,
    sha256 bytea NOT NULL,
    content_type text NOT NULL,
    -- Set by the server from the received bytes; NULL until uploaded.
    sha1 bytea,
    PRIMARY KEY (deployment_id, path),
    CONSTRAINT site_deployment_files_path_check CHECK (
        octet_length(path) BETWEEN 1 AND 512
        AND path !~ '[[:cntrl:]\\?#%]'
        AND path !~ '(^|/)\.{1,2}(/|$)'
        AND path !~ '(^/|//|/$)'
    ),
    CONSTRAINT site_deployment_files_size_check CHECK (size_bytes BETWEEN 0 AND 10485760),
    CONSTRAINT site_deployment_files_sha_check CHECK (
        octet_length(sha256) = 32 AND (sha1 IS NULL OR octet_length(sha1) = 20)
    ),
    CONSTRAINT site_deployment_files_type_check
        CHECK (content_type ~ '^[a-z]+/[a-z0-9.+-]+(; charset=utf-8)?$')
);

CREATE INDEX site_deployment_files_sha_idx ON site_deployment_files (deployment_id, sha256);

-- One row per Project that has used deployments. The site label is stable
-- across deployments; the current deployment is what the site origin serves.
CREATE TABLE project_sites (
    project_id uuid PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
    site_label text NOT NULL UNIQUE,
    output_directory text NOT NULL DEFAULT 'dist',
    build_command text,
    spa_fallback boolean NOT NULL DEFAULT false,
    current_deployment_id uuid REFERENCES site_deployments (id) ON DELETE SET NULL,
    netlify_site_id text,
    vercel_project_name text,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT project_sites_label_check
        CHECK (site_label ~ '^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?-[a-z2-7]{8}$'),
    CONSTRAINT project_sites_output_check CHECK (
        output_directory = '.'
        OR (octet_length(output_directory) BETWEEN 1 AND 200
            AND output_directory !~ '[[:cntrl:]\\]'
            AND output_directory !~ '(^|/)\.{1,2}(/|$)'
            AND output_directory !~ '(^/|//|/$)')
    ),
    CONSTRAINT project_sites_build_check CHECK (
        build_command IS NULL
        OR (char_length(build_command) BETWEEN 1 AND 200 AND build_command !~ '[[:cntrl:]]')
    ),
    CONSTRAINT project_sites_netlify_check
        CHECK (netlify_site_id IS NULL OR netlify_site_id ~ '^[A-Za-z0-9_-]{1,128}$'),
    CONSTRAINT project_sites_vercel_check
        CHECK (vercel_project_name IS NULL OR vercel_project_name ~ '^[a-z0-9][a-z0-9._-]{0,99}$'),
    CONSTRAINT project_sites_time_check CHECK (updated_at >= created_at)
);

-- The current deployment must be a ready Nuriteo deployment of the same Project.
CREATE FUNCTION enforce_project_site_current() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.current_deployment_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM site_deployments
        WHERE id = NEW.current_deployment_id AND project_id = NEW.project_id
          AND target = 'nuriteo' AND state = 'ready'
    ) THEN
        RAISE EXCEPTION 'current site deployment is not a ready deployment of the Project'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER project_sites_current_guard
BEFORE INSERT OR UPDATE ON project_sites
FOR EACH ROW EXECUTE FUNCTION enforce_project_site_current();

-- Stored objects outlive their rows only until the next sweep: deleting a
-- deployment (directly or through Project deletion) records its object keys.
CREATE TABLE site_deployment_garbage (
    deployment_id uuid NOT NULL,
    sha256 bytea NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (deployment_id, sha256),
    CONSTRAINT site_deployment_garbage_sha_check CHECK (octet_length(sha256) = 32)
);

CREATE FUNCTION collect_site_deployment_objects() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO site_deployment_garbage (deployment_id, sha256)
    SELECT DISTINCT OLD.id, file.sha256 FROM site_deployment_files file
    WHERE file.deployment_id = OLD.id AND file.sha1 IS NOT NULL
    ON CONFLICT DO NOTHING;
    RETURN OLD;
END;
$$;

CREATE TRIGGER site_deployments_collect_objects
BEFORE DELETE ON site_deployments
FOR EACH ROW EXECUTE FUNCTION collect_site_deployment_objects();

-- User-owned Netlify and Vercel access tokens.
CREATE TABLE user_deploy_credentials (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    provider text NOT NULL,
    credential_id uuid NOT NULL REFERENCES integration_credentials (id)
        ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
    credential_version bigint NOT NULL,
    account_name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT user_deploy_credentials_identity_unique UNIQUE (user_id, provider),
    CONSTRAINT user_deploy_credentials_uuid_v7_check CHECK (
        (get_byte(uuid_send(id), 6) >> 4) = 7
        AND (get_byte(uuid_send(id), 8) & 192) = 128
    ),
    CONSTRAINT user_deploy_credentials_provider_check CHECK (provider IN ('netlify', 'vercel')),
    CONSTRAINT user_deploy_credentials_version_check CHECK (credential_version >= 1),
    CONSTRAINT user_deploy_credentials_account_check CHECK (
        char_length(account_name) BETWEEN 1 AND 200 AND account_name !~ '[[:cntrl:]]'
    ),
    CONSTRAINT user_deploy_credentials_time_check CHECK (updated_at >= created_at)
);

CREATE FUNCTION enforce_user_deploy_credential_binding() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM integration_credentials
        WHERE id = NEW.credential_id AND instance_id = 'instance'
          AND integration_type = 'deploy_user' AND integration_id = NEW.id::text
          AND credential_kind = 'access_token'
          AND credential_version = NEW.credential_version
    ) THEN
        RAISE EXCEPTION 'deploy credential generation is unavailable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER user_deploy_credential_binding_guard
AFTER INSERT OR UPDATE ON user_deploy_credentials DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION enforce_user_deploy_credential_binding();

-- Credentials may be deleted only once every durable owner is gone.
CREATE OR REPLACE FUNCTION protect_integration_credential_ownership() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS(SELECT 1 FROM oidc_providers WHERE client_secret_credential_id=OLD.id)
       OR EXISTS(SELECT 1 FROM registry_connections WHERE credential_id=OLD.id)
       OR EXISTS(SELECT 1 FROM user_git_credentials WHERE credential_id=OLD.id)
       OR EXISTS(SELECT 1 FROM user_deploy_credentials WHERE credential_id=OLD.id) THEN
        RAISE EXCEPTION 'adopted integration credentials cannot be deleted';
    END IF;
    RETURN OLD;
END;
$$;
