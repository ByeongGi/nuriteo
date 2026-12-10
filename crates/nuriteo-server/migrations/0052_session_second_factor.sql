-- A password or OIDC login proves only the first factor. An account with an
-- active TOTP credential stays restricted to the MFA endpoints until the
-- Session that carries the login records a successful second factor here.

ALTER TABLE sessions ADD COLUMN second_factor_verified_at timestamptz;

ALTER TABLE sessions ADD CONSTRAINT sessions_second_factor_check
    CHECK (second_factor_verified_at IS NULL OR second_factor_verified_at >= created_at);
