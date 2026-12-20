-- Project duplication copies the latest saved Working Head of any Project the
-- actor may read into a Workspace the actor may create Projects in. The copy is
-- re-materialized with the destination identity exactly like a Published
-- Example fork; members, roles, tokens, integrations and versions never move.

CREATE TABLE project_duplicates (
    id uuid PRIMARY KEY,
    actor_user_id uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
    idempotency_digest bytea NOT NULL,
    source_kind text NOT NULL,
    source_project_id uuid NOT NULL,
    source_share_link_id uuid,
    source_owner_user_id uuid,
    source_owner_organization_id uuid,
    source_name text NOT NULL,
    source_bundle_id uuid,
    destination_bundle_id uuid UNIQUE,
    canonical_materialization_id uuid UNIQUE,
    destination_project_id uuid NOT NULL UNIQUE,
    destination_owner_user_id uuid,
    destination_owner_organization_id uuid,
    destination_storage_scope_id uuid NOT NULL,
    destination_slug text NOT NULL,
    destination_name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT project_duplicates_id_v7_check CHECK (
        substring(id::text FROM 15 FOR 1) = '7'
        AND substring(id::text FROM 20 FOR 1) IN ('8', '9', 'a', 'b')
    ),
    CONSTRAINT project_duplicates_idempotency_digest_check
        CHECK (octet_length(idempotency_digest) = 32),
    CONSTRAINT project_duplicates_source_kind_check CHECK (
        (source_kind = 'project' AND source_share_link_id IS NULL)
        OR (source_kind = 'share-link' AND source_share_link_id IS NOT NULL)
    ),
    CONSTRAINT project_duplicates_source_owner_check
        CHECK (num_nonnulls(source_owner_user_id, source_owner_organization_id) = 1),
    CONSTRAINT project_duplicates_source_name_check CHECK (
        source_name = btrim(source_name)
        AND source_name !~ '[[:cntrl:]]'
        AND char_length(source_name) BETWEEN 1 AND 200
    ),
    CONSTRAINT project_duplicates_bundle_check CHECK (
        (source_bundle_id IS NULL AND destination_bundle_id IS NULL
            AND canonical_materialization_id IS NULL)
        OR (source_bundle_id IS NOT NULL AND destination_bundle_id IS NOT NULL
            AND canonical_materialization_id IS NOT NULL
            AND source_bundle_id <> destination_bundle_id)
    ),
    CONSTRAINT project_duplicates_canonical_source_fk
        FOREIGN KEY (canonical_materialization_id)
        REFERENCES canonical_bundle_materializations (id) ON DELETE RESTRICT,
    CONSTRAINT project_duplicates_exactly_one_owner_check
        CHECK (num_nonnulls(destination_owner_user_id, destination_owner_organization_id) = 1),
    CONSTRAINT project_duplicates_user_scope_fk
        FOREIGN KEY (destination_storage_scope_id, destination_owner_user_id)
        REFERENCES storage_scopes (id, owner_user_id) ON DELETE RESTRICT,
    CONSTRAINT project_duplicates_organization_scope_fk
        FOREIGN KEY (destination_storage_scope_id, destination_owner_organization_id)
        REFERENCES storage_scopes (id, owner_organization_id) ON DELETE RESTRICT,
    CONSTRAINT project_duplicates_slug_check CHECK (
        char_length(destination_slug) BETWEEN 1 AND 63
        AND destination_slug ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'
    ),
    CONSTRAINT project_duplicates_name_check CHECK (
        destination_name = btrim(destination_name)
        AND destination_name !~ '[[:cntrl:]]'
        AND char_length(destination_name) BETWEEN 1 AND 200
    ),
    CONSTRAINT project_duplicates_actor_key_unique
        UNIQUE (actor_user_id, idempotency_digest)
);

COMMENT ON COLUMN project_duplicates.source_project_id IS
    'Snapshot identity without FK: deleting the source keeps the copy and its provenance.';
COMMENT ON COLUMN project_duplicates.destination_project_id IS
    'Snapshot identity without FK: deleting the result does not erase idempotency history.';

CREATE INDEX project_duplicates_destination_idx
    ON project_duplicates (destination_project_id);

-- The source Working Head must still be the captured Bundle when the copy is
-- exposed, and the destination Bundle must be its own exact materialization.
CREATE FUNCTION enforce_project_duplicate_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM projects source
        WHERE source.id = NEW.source_project_id
          AND source.working_head_bundle_id IS NOT DISTINCT FROM NEW.source_bundle_id
    ) THEN
        RAISE EXCEPTION 'Project duplicate requires the captured source Working Head'
            USING ERRCODE = '23514';
    END IF;
    IF NEW.destination_bundle_id IS NOT NULL AND NOT EXISTS (
        SELECT 1
        FROM canonical_bundle_materializations materialization
        JOIN bundles bundle
          ON bundle.id = NEW.destination_bundle_id
         AND bundle.sha256 = materialization.sha256
         AND bundle.object_key = materialization.object_key
         AND bundle.physical_bytes = materialization.physical_bytes
         AND bundle.logical_bytes = materialization.logical_bytes
         AND bundle.file_count = materialization.file_count
         AND bundle.verification_state = 'verified'
         AND bundle.format = 'project-bundle-v1'
        WHERE materialization.id = NEW.canonical_materialization_id
          AND materialization.project_id = NEW.destination_project_id
          AND materialization.storage_scope_id = NEW.destination_storage_scope_id
          AND materialization.state = 'uploaded'
    ) THEN
        RAISE EXCEPTION 'Project duplicate requires its exact destination materialization'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER project_duplicates_source_guard
    BEFORE INSERT ON project_duplicates
    FOR EACH ROW EXECUTE FUNCTION enforce_project_duplicate_insert();

CREATE FUNCTION reject_project_duplicate_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Project duplicate provenance is immutable'
        USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER project_duplicates_immutable
    BEFORE UPDATE OR DELETE ON project_duplicates
    FOR EACH ROW EXECUTE FUNCTION reject_project_duplicate_mutation();

CREATE TRIGGER project_duplicates_no_truncate
    BEFORE TRUNCATE ON project_duplicates
    FOR EACH STATEMENT EXECUTE FUNCTION reject_bundle_persistence_truncate();

ALTER TABLE project_bundle_admissions
    ADD COLUMN source_project_duplicate_id uuid UNIQUE,
    ADD CONSTRAINT project_bundle_admissions_duplicate_source_fk
        FOREIGN KEY (source_project_duplicate_id)
        REFERENCES project_duplicates (id) ON DELETE RESTRICT;

ALTER TABLE project_bundle_admissions
    DROP CONSTRAINT project_bundle_admissions_provenance_check,
    ADD CONSTRAINT project_bundle_admissions_provenance_check CHECK (
        num_nonnulls(
            source_save_session_id,
            source_published_example_fork_id,
            source_git_materialization_id,
            source_project_duplicate_id
        ) = 1
        AND (
            source_save_session_id IS NULL
            OR (save_session_id IS NULL OR save_session_id = source_save_session_id)
        )
        AND (source_save_session_id IS NOT NULL OR save_session_id IS NULL)
    );

CREATE OR REPLACE FUNCTION enforce_project_bundle_admission_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    candidate_object_key text;
BEGIN
    IF NEW.source_save_session_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM save_sessions session
            WHERE session.id = NEW.source_save_session_id
              AND session.project_id = NEW.project_id
              AND session.storage_scope_id = NEW.storage_scope_id
              AND session.committed_bundle_id = NEW.bundle_id
              AND session.state = 'committed'
              AND NEW.save_session_id = NEW.source_save_session_id
        ) THEN
            RAISE EXCEPTION 'Project Bundle admission requires its committed Save session'
                USING ERRCODE = '23514';
        END IF;
    ELSIF NEW.source_published_example_fork_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM published_example_forks fork
            WHERE fork.id = NEW.source_published_example_fork_id
              AND fork.destination_project_id = NEW.project_id
              AND fork.destination_storage_scope_id = NEW.storage_scope_id
              AND fork.destination_bundle_id = NEW.bundle_id
        ) THEN
            RAISE EXCEPTION 'Project Bundle admission requires its Published Example fork operation'
                USING ERRCODE = '23514';
        END IF;
    ELSIF NEW.source_project_duplicate_id IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM project_duplicates duplicate
            WHERE duplicate.id = NEW.source_project_duplicate_id
              AND duplicate.destination_project_id = NEW.project_id
              AND duplicate.destination_storage_scope_id = NEW.storage_scope_id
              AND duplicate.destination_bundle_id = NEW.bundle_id
        ) THEN
            RAISE EXCEPTION 'Project Bundle admission requires its Project duplicate operation'
                USING ERRCODE = '23514';
        END IF;
    ELSIF NOT EXISTS (
        SELECT 1 FROM git_working_head_materializations materialization
        WHERE materialization.id = NEW.source_git_materialization_id
          AND materialization.project_id = NEW.project_id
          AND materialization.storage_scope_id = NEW.storage_scope_id
          AND materialization.bundle_id = NEW.bundle_id
    ) THEN
        RAISE EXCEPTION 'Project Bundle admission requires its Git materialization'
            USING ERRCODE = '23514';
    END IF;

    SELECT bundle.object_key INTO candidate_object_key
    FROM bundles bundle WHERE bundle.id = NEW.bundle_id;
    IF candidate_object_key IS NULL THEN
        RAISE EXCEPTION 'Project Bundle admission requires a verified Bundle'
            USING ERRCODE = '23514';
    END IF;
    PERFORM lock_project_bundle_transition(NEW.project_id, NEW.bundle_id);
    IF EXISTS (
        SELECT 1 FROM gc_candidates candidate
        WHERE candidate.object_key = candidate_object_key
          AND candidate.status IN ('running', 'completed')
    ) THEN
        RAISE EXCEPTION 'Project Bundle admission is fenced by GC'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION reject_project_bundle_admission_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.source_save_session_id IS NOT NULL
        AND OLD.save_session_id IS NOT NULL
        AND NEW.save_session_id IS NULL
        AND NEW.source_save_session_id IS NOT DISTINCT FROM OLD.source_save_session_id
        AND NEW.source_published_example_fork_id IS NOT DISTINCT FROM OLD.source_published_example_fork_id
        AND NEW.source_git_materialization_id IS NOT DISTINCT FROM OLD.source_git_materialization_id
        AND NEW.source_project_duplicate_id IS NOT DISTINCT FROM OLD.source_project_duplicate_id
        AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id
        AND NEW.storage_scope_id IS NOT DISTINCT FROM OLD.storage_scope_id
        AND NEW.bundle_id IS NOT DISTINCT FROM OLD.bundle_id
        AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
    THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Project Bundle admission is immutable'
        USING ERRCODE = '23514';
END;
$$;

-- Read-only share links. Only a SHA-256 digest of the 256-bit bearer token is
-- stored, so a database read cannot recover a usable link. Every request
-- re-checks revocation and expiry; there is no cached grant to outlive them.
CREATE TABLE project_share_links (
    id uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    token_digest bytea NOT NULL UNIQUE,
    scope text NOT NULL,
    created_by_user_id uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at timestamptz,
    revoked_at timestamptz,
    revoked_by_user_id uuid REFERENCES users (id) ON DELETE RESTRICT,
    last_accessed_at timestamptz,
    CONSTRAINT project_share_links_id_v7_check CHECK (
        substring(id::text FROM 15 FOR 1) = '7'
        AND substring(id::text FROM 20 FOR 1) IN ('8', '9', 'a', 'b')
    ),
    CONSTRAINT project_share_links_digest_check CHECK (octet_length(token_digest) = 32),
    CONSTRAINT project_share_links_scope_check CHECK (scope IN ('anyone', 'organization')),
    CONSTRAINT project_share_links_timestamps_check CHECK (
        (expires_at IS NULL OR expires_at > created_at)
        AND (revoked_at IS NULL OR revoked_at >= created_at)
        AND (last_accessed_at IS NULL OR last_accessed_at >= created_at)
    ),
    CONSTRAINT project_share_links_revocation_check
        CHECK ((revoked_at IS NULL) = (revoked_by_user_id IS NULL))
);

CREATE INDEX project_share_links_project_idx
    ON project_share_links (project_id, created_at DESC, id DESC);

CREATE FUNCTION enforce_project_share_link_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.scope = 'organization' AND NOT EXISTS (
        SELECT 1 FROM projects project
        WHERE project.id = NEW.project_id AND project.owner_organization_id IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'organization share links require an Organization Project'
            USING ERRCODE = '23514';
    END IF;
    IF NEW.revoked_at IS NOT NULL OR NEW.last_accessed_at IS NOT NULL THEN
        RAISE EXCEPTION 'share links begin active and unused'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER project_share_links_insert_guard
    BEFORE INSERT ON project_share_links
    FOR EACH ROW EXECUTE FUNCTION enforce_project_share_link_insert();

-- Revocation is one-way, and only access bookkeeping may change afterwards.
CREATE FUNCTION enforce_project_share_link_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.id IS DISTINCT FROM OLD.id
        OR NEW.project_id IS DISTINCT FROM OLD.project_id
        OR NEW.token_digest IS DISTINCT FROM OLD.token_digest
        OR NEW.scope IS DISTINCT FROM OLD.scope
        OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
        OR NEW.created_at IS DISTINCT FROM OLD.created_at
        OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
        OR (OLD.revoked_at IS NOT NULL AND (
            NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
            OR NEW.revoked_by_user_id IS DISTINCT FROM OLD.revoked_by_user_id
        ))
    THEN
        RAISE EXCEPTION 'share link identity is immutable and revocation is final'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER project_share_links_update_guard
    BEFORE UPDATE ON project_share_links
    FOR EACH ROW EXECUTE FUNCTION enforce_project_share_link_update();
