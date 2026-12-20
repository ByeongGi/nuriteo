-- Git branch switching and provider pull/merge requests.
--
-- A Project stays linked to exactly one repository, but the linked branch may
-- now change through an audited switch or a commit pushed to a new branch. The
-- repository identity (provider, URL, importer) remains immutable.

CREATE OR REPLACE FUNCTION enforce_project_git_remote_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.project_id<>OLD.project_id OR NEW.provider_id<>OLD.provider_id
       OR NEW.repository_url<>OLD.repository_url
       OR NEW.imported_by_user_id<>OLD.imported_by_user_id
       OR NEW.created_at<>OLD.created_at THEN
        RAISE EXCEPTION 'Project Git remote identity cannot change' USING ERRCODE='23514';
    END IF;
    IF NEW.remote_version<>OLD.remote_version+1 THEN
        RAISE EXCEPTION 'Project Git remote generation must advance once' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
END;
$$;

-- Pull requests (GitHub) and merge requests (GitLab) opened from Nuriteo. The
-- provider remains the source of truth; `state` is the last observed value.
CREATE TABLE project_git_pull_requests (
    id uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    provider_id uuid NOT NULL REFERENCES git_providers(id) ON DELETE RESTRICT,
    repository_url text NOT NULL,
    number bigint NOT NULL,
    web_url text NOT NULL,
    title text NOT NULL,
    source_branch text NOT NULL,
    target_branch text NOT NULL,
    state text NOT NULL,
    created_by_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT project_git_pull_requests_uuid_v7_check CHECK (
        (get_byte(uuid_send(id),6) >> 4)=7
        AND (get_byte(uuid_send(id),8) & 192)=128
    ),
    CONSTRAINT project_git_pull_requests_number_check CHECK (number>=1),
    CONSTRAINT project_git_pull_requests_url_check CHECK (
        web_url LIKE 'https://%' AND char_length(web_url) BETWEEN 9 AND 2048
        AND web_url !~ '[[:cntrl:][:space:]]'
    ),
    CONSTRAINT project_git_pull_requests_title_check CHECK (
        char_length(title) BETWEEN 1 AND 256 AND title !~ '[[:cntrl:]]'
    ),
    CONSTRAINT project_git_pull_requests_branch_check CHECK (
        char_length(source_branch) BETWEEN 1 AND 255
        AND char_length(target_branch) BETWEEN 1 AND 255
        AND source_branch<>target_branch
    ),
    CONSTRAINT project_git_pull_requests_state_check CHECK (
        state IN ('open','merged','closed')
    ),
    CONSTRAINT project_git_pull_requests_time_check CHECK (updated_at>=created_at),
    CONSTRAINT project_git_pull_requests_identity_unique
        UNIQUE (project_id, provider_id, repository_url, number)
);

CREATE INDEX project_git_pull_requests_project_idx
    ON project_git_pull_requests(project_id, created_at DESC);
