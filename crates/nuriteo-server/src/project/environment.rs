//! Per-project environment variables and secrets for Studio processes.
//!
//! Plain variables are stored as text. Secrets are sealed with the instance
//! master keyring, bound to the project and the variable name, and are only
//! ever opened for the runtime environment a writer's Studio injects into the
//! processes it starts. Nothing here is project content, so bundles, versions,
//! published examples, downloads, copies and share links never carry it.

use std::fmt;

use sqlx::{Postgres, Row, Transaction};
use time::OffsetDateTime;
use zeroize::Zeroizing;

use crate::identity::UserId;
use crate::integration::MasterKeyring;

use super::ProjectId;

/// The most variables, plain and secret together, one project keeps.
pub const MAX_ENVIRONMENT_VARIABLES: usize = 100;

/// The largest value of one variable, in UTF-8 bytes.
pub const MAX_ENVIRONMENT_VALUE_BYTES: usize = 32 * 1024;

/// The most value bytes all of a project's variables hold together.
pub const MAX_ENVIRONMENT_TOTAL_BYTES: usize = 128 * 1024;

const MAX_NAME_BYTES: usize = 128;

const ENVELOPE_DOMAIN: &[u8] = b"nuriteo.project-environment.secret.v1";

/// Names the Studio runtime owns. A project value would either be overwritten
/// by the runtime or break the shell, the package managers or Node itself.
const RESERVED_NAMES: &[&str] = &[
    "PATH",
    "HOME",
    "PWD",
    "OLDPWD",
    "SHELL",
    "SHLVL",
    "USER",
    "LOGNAME",
    "TERM",
    "LANG",
    "HOSTNAME",
    "TMPDIR",
    "PORT",
    "INIT_CWD",
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_EXTRA_CA_CERTS",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
];

/// Prefixes the runtime, the package managers and Nuriteo itself set.
const RESERVED_PREFIXES: &[&str] = &["NURITEO_", "npm_", "__NEXT_", "__INTERNAL_"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvironmentNameError {
    /// Not a POSIX name: a letter or `_`, then letters, digits and `_`.
    Invalid,
    /// A name the Studio runtime sets itself.
    Reserved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvironmentValueError {
    /// Larger than [`MAX_ENVIRONMENT_VALUE_BYTES`].
    TooLarge,
    /// Holds a NUL byte, which no process environment can carry.
    Invalid,
    /// A secret must hold something.
    Empty,
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct EnvironmentVariableName(String);

impl EnvironmentVariableName {
    pub fn new(value: impl Into<String>) -> Result<Self, EnvironmentNameError> {
        let value = value.into();
        let mut bytes = value.bytes();
        let valid = value.len() <= MAX_NAME_BYTES
            && bytes
                .next()
                .is_some_and(|first| first.is_ascii_alphabetic() || first == b'_')
            && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
        if !valid {
            return Err(EnvironmentNameError::Invalid);
        }
        if RESERVED_NAMES.contains(&value.as_str())
            || RESERVED_PREFIXES
                .iter()
                .any(|prefix| value.starts_with(prefix))
        {
            return Err(EnvironmentNameError::Reserved);
        }
        Ok(Self(value))
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for EnvironmentVariableName {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvironmentVariableKind {
    Plain,
    Secret,
}

impl EnvironmentVariableKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Plain => "plain",
            Self::Secret => "secret",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "plain" => Some(Self::Plain),
            "secret" => Some(Self::Secret),
            _ => None,
        }
    }
}

/// A value on its way in. Its memory is cleared when it is dropped, and its
/// `Debug` form never shows it.
#[derive(Clone)]
pub struct EnvironmentVariableValue(Zeroizing<String>);

impl EnvironmentVariableValue {
    pub fn new(
        value: String,
        kind: EnvironmentVariableKind,
    ) -> Result<Self, EnvironmentValueError> {
        let value = Zeroizing::new(value);
        if value.len() > MAX_ENVIRONMENT_VALUE_BYTES {
            return Err(EnvironmentValueError::TooLarge);
        }
        if value.contains('\0') {
            return Err(EnvironmentValueError::Invalid);
        }
        if kind == EnvironmentVariableKind::Secret && value.is_empty() {
            return Err(EnvironmentValueError::Empty);
        }
        Ok(Self(value))
    }

    fn len(&self) -> usize {
        self.0.len()
    }
}

impl fmt::Debug for EnvironmentVariableValue {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("EnvironmentVariableValue([REDACTED])")
    }
}

/// What the settings list shows of a variable. `value` is set only for a
/// plain variable read by someone who may edit; a secret's value never leaves
/// the server through this type.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnvironmentVariableSummary {
    pub name: String,
    pub kind: EnvironmentVariableKind,
    pub value: Option<String>,
    pub updated_at: OffsetDateTime,
}

/// A variable as a process receives it.
pub struct RuntimeEnvironmentVariable {
    pub name: String,
    pub value: Zeroizing<String>,
    pub secret: bool,
}

impl fmt::Debug for RuntimeEnvironmentVariable {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("RuntimeEnvironmentVariable")
            .field("name", &self.name)
            .field("secret", &self.secret)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvironmentStoreError {
    /// The variable count or total size would pass the project's limit.
    LimitExceeded,
    /// A secret could not be sealed or opened with the configured keyring.
    KeyUnavailable,
    Database,
}

/// What an upsert changed, for the audit record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvironmentChange {
    Created,
    Updated { kind_changed: bool },
}

#[derive(Clone)]
pub struct ProjectEnvironmentStore {
    keyring: MasterKeyring,
}

impl fmt::Debug for ProjectEnvironmentStore {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProjectEnvironmentStore")
            .finish_non_exhaustive()
    }
}

impl ProjectEnvironmentStore {
    #[must_use]
    pub const fn new(keyring: MasterKeyring) -> Self {
        Self { keyring }
    }

    /// Lists the project's variables by name. Plain values are included only
    /// when `include_plain_values` is set; secret values never are.
    pub(crate) async fn list(
        transaction: &mut Transaction<'_, Postgres>,
        project_id: ProjectId,
        include_plain_values: bool,
    ) -> Result<Vec<EnvironmentVariableSummary>, EnvironmentStoreError> {
        let rows = sqlx::query(
            "SELECT name,kind,plain_value,updated_at \
             FROM project_environment_variables WHERE project_id=$1::uuid ORDER BY name",
        )
        .bind(project_id.to_string())
        .fetch_all(&mut **transaction)
        .await
        .map_err(|_| EnvironmentStoreError::Database)?;
        rows.iter()
            .map(|row| {
                let kind = EnvironmentVariableKind::parse(row.get::<&str, _>("kind"))
                    .ok_or(EnvironmentStoreError::Database)?;
                Ok(EnvironmentVariableSummary {
                    name: row.get("name"),
                    kind,
                    value: if include_plain_values && kind == EnvironmentVariableKind::Plain {
                        row.get("plain_value")
                    } else {
                        None
                    },
                    updated_at: row.get("updated_at"),
                })
            })
            .collect()
    }

    /// Creates or replaces one variable. The caller holds the project row
    /// lock, so the limit check and the write see the same set of variables.
    pub(crate) async fn upsert(
        &self,
        transaction: &mut Transaction<'_, Postgres>,
        project_id: ProjectId,
        actor: UserId,
        name: &EnvironmentVariableName,
        kind: EnvironmentVariableKind,
        value: &EnvironmentVariableValue,
    ) -> Result<EnvironmentChange, EnvironmentStoreError> {
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT kind FROM project_environment_variables \
             WHERE project_id=$1::uuid AND name=$2 FOR UPDATE",
        )
        .bind(project_id.to_string())
        .bind(name.as_str())
        .fetch_optional(&mut **transaction)
        .await
        .map_err(|_| EnvironmentStoreError::Database)?;
        let (count, total): (i64, i64) = sqlx::query_as(
            "SELECT COUNT(*), COALESCE(SUM(value_bytes),0)::bigint \
             FROM project_environment_variables WHERE project_id=$1::uuid AND name<>$2",
        )
        .bind(project_id.to_string())
        .bind(name.as_str())
        .fetch_one(&mut **transaction)
        .await
        .map_err(|_| EnvironmentStoreError::Database)?;
        let count = usize::try_from(count).map_err(|_| EnvironmentStoreError::Database)?;
        let total = usize::try_from(total).map_err(|_| EnvironmentStoreError::Database)?;
        if count + 1 > MAX_ENVIRONMENT_VARIABLES
            || total + value.len() > MAX_ENVIRONMENT_TOTAL_BYTES
        {
            return Err(EnvironmentStoreError::LimitExceeded);
        }
        let value_bytes =
            i32::try_from(value.len()).map_err(|_| EnvironmentStoreError::LimitExceeded)?;
        let (plain, key_version, nonce, ciphertext) = match kind {
            EnvironmentVariableKind::Plain => (Some(value.0.as_str()), None, None, None),
            EnvironmentVariableKind::Secret => {
                let sealed = self.seal(project_id, name, value)?;
                (
                    None,
                    Some(
                        i32::try_from(sealed.key_version)
                            .map_err(|_| EnvironmentStoreError::KeyUnavailable)?,
                    ),
                    Some(sealed.nonce),
                    Some(sealed.ciphertext),
                )
            }
        };
        sqlx::query(
            "INSERT INTO project_environment_variables \
             (project_id,name,kind,plain_value,key_version,nonce,ciphertext,value_bytes,updated_by_user_id) \
             VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9::uuid) \
             ON CONFLICT (project_id,name) DO UPDATE SET kind=EXCLUDED.kind, \
               plain_value=EXCLUDED.plain_value, key_version=EXCLUDED.key_version, \
               nonce=EXCLUDED.nonce, ciphertext=EXCLUDED.ciphertext, \
               value_bytes=EXCLUDED.value_bytes, updated_by_user_id=EXCLUDED.updated_by_user_id, \
               updated_at=GREATEST(clock_timestamp(), project_environment_variables.created_at)",
        )
        .bind(project_id.to_string())
        .bind(name.as_str())
        .bind(kind.as_str())
        .bind(plain)
        .bind(key_version)
        .bind(nonce)
        .bind(ciphertext)
        .bind(value_bytes)
        .bind(actor.to_string())
        .execute(&mut **transaction)
        .await
        .map_err(|_| EnvironmentStoreError::Database)?;
        Ok(match existing {
            None => EnvironmentChange::Created,
            Some(previous) => EnvironmentChange::Updated {
                kind_changed: previous != kind.as_str(),
            },
        })
    }

    /// Removes one variable; false when the project had none by that name.
    pub(crate) async fn delete(
        transaction: &mut Transaction<'_, Postgres>,
        project_id: ProjectId,
        name: &EnvironmentVariableName,
    ) -> Result<Option<EnvironmentVariableKind>, EnvironmentStoreError> {
        let kind: Option<String> = sqlx::query_scalar(
            "DELETE FROM project_environment_variables \
             WHERE project_id=$1::uuid AND name=$2 RETURNING kind",
        )
        .bind(project_id.to_string())
        .bind(name.as_str())
        .fetch_optional(&mut **transaction)
        .await
        .map_err(|_| EnvironmentStoreError::Database)?;
        kind.map(|kind| {
            EnvironmentVariableKind::parse(&kind).ok_or(EnvironmentStoreError::Database)
        })
        .transpose()
    }

    /// Every variable with its value, secrets opened, for a Studio session's
    /// processes. Only the HTTP service's writer check stands before this.
    pub(crate) async fn runtime(
        &self,
        transaction: &mut Transaction<'_, Postgres>,
        project_id: ProjectId,
    ) -> Result<Vec<RuntimeEnvironmentVariable>, EnvironmentStoreError> {
        let rows = sqlx::query(
            "SELECT name,kind,plain_value,key_version,nonce,ciphertext \
             FROM project_environment_variables WHERE project_id=$1::uuid ORDER BY name",
        )
        .bind(project_id.to_string())
        .fetch_all(&mut **transaction)
        .await
        .map_err(|_| EnvironmentStoreError::Database)?;
        rows.iter()
            .map(|row| {
                let name: String = row.get("name");
                match EnvironmentVariableKind::parse(row.get::<&str, _>("kind")) {
                    Some(EnvironmentVariableKind::Plain) => Ok(RuntimeEnvironmentVariable {
                        value: Zeroizing::new(row.get("plain_value")),
                        name,
                        secret: false,
                    }),
                    Some(EnvironmentVariableKind::Secret) => {
                        let key_version = u32::try_from(row.get::<i32, _>("key_version"))
                            .map_err(|_| EnvironmentStoreError::KeyUnavailable)?;
                        let opened = self.keyring.open_scoped(
                            ENVELOPE_DOMAIN,
                            &SealContext::new(project_id, &name).parts(),
                            key_version,
                            row.get::<&[u8], _>("nonce"),
                            row.get::<&[u8], _>("ciphertext"),
                        );
                        let bytes = opened.map_err(|_| EnvironmentStoreError::KeyUnavailable)?;
                        let value = std::str::from_utf8(&bytes)
                            .map_err(|_| EnvironmentStoreError::KeyUnavailable)?;
                        Ok(RuntimeEnvironmentVariable {
                            value: Zeroizing::new(value.to_owned()),
                            name,
                            secret: true,
                        })
                    }
                    None => Err(EnvironmentStoreError::Database),
                }
            })
            .collect()
    }

    fn seal(
        &self,
        project_id: ProjectId,
        name: &EnvironmentVariableName,
        value: &EnvironmentVariableValue,
    ) -> Result<crate::integration::EncryptedSecretEnvelope, EnvironmentStoreError> {
        self.keyring
            .seal_scoped(
                ENVELOPE_DOMAIN,
                &SealContext::new(project_id, name.as_str()).parts(),
                value.0.as_bytes(),
            )
            .map_err(|_| EnvironmentStoreError::KeyUnavailable)
    }
}

/// What a secret's envelope is bound to: its project and its name.
struct SealContext<'a> {
    project: [u8; 16],
    name: &'a str,
}

impl<'a> SealContext<'a> {
    fn new(project_id: ProjectId, name: &'a str) -> Self {
        Self {
            project: project_id.into_uuid().into_bytes(),
            name,
        }
    }

    fn parts(&self) -> [&[u8]; 2] {
        [self.project.as_slice(), self.name.as_bytes()]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Duplicates, share links and published examples copy saved bundles, never this table:
    /// a secret must not leave its project through any of them.
    #[test]
    fn sharing_paths_never_read_project_environment() {
        let sources = [
            (
                "project_sharing/copy.rs",
                include_str!("../project_sharing/copy.rs"),
            ),
            (
                "project_sharing/duplicate.rs",
                include_str!("../project_sharing/duplicate.rs"),
            ),
            (
                "project_sharing/share_link.rs",
                include_str!("../project_sharing/share_link.rs"),
            ),
            (
                "project_sharing/origin.rs",
                include_str!("../project_sharing/origin.rs"),
            ),
            (
                "published_example/fork.rs",
                include_str!("../published_example/fork.rs"),
            ),
            (
                "published_example/content.rs",
                include_str!("../published_example/content.rs"),
            ),
            (
                "published_example/service.rs",
                include_str!("../published_example/service.rs"),
            ),
        ];
        for (path, source) in sources {
            assert!(
                !source.contains("project_environment_variables"),
                "{path} must not copy or serve project environment variables"
            );
        }
    }

    #[test]
    fn names_follow_posix_and_refuse_runtime_names() {
        for valid in ["API_URL", "_private", "a", "VITE_API_KEY", "next_public_x1"] {
            assert!(EnvironmentVariableName::new(valid).is_ok(), "{valid}");
        }
        for invalid in ["", "1ABC", "A-B", "A B", "ÄPI", "A=B", &"A".repeat(129)] {
            assert_eq!(
                EnvironmentVariableName::new(invalid),
                Err(EnvironmentNameError::Invalid),
                "{invalid}"
            );
        }
        for reserved in [
            "PATH",
            "HOME",
            "NODE_OPTIONS",
            "PORT",
            "NURITEO_TOKEN",
            "npm_config_registry",
            "__NEXT_PRIVATE_X",
        ] {
            assert_eq!(
                EnvironmentVariableName::new(reserved),
                Err(EnvironmentNameError::Reserved),
                "{reserved}"
            );
        }
        assert!(EnvironmentVariableName::new("path").is_ok());
    }

    #[test]
    fn values_are_bounded_and_never_debug_printed() {
        let value =
            EnvironmentVariableValue::new("hunter2".into(), EnvironmentVariableKind::Secret)
                .unwrap();
        assert_eq!(format!("{value:?}"), "EnvironmentVariableValue([REDACTED])");
        assert!(
            EnvironmentVariableValue::new(String::new(), EnvironmentVariableKind::Plain).is_ok()
        );
        assert_eq!(
            EnvironmentVariableValue::new(String::new(), EnvironmentVariableKind::Secret)
                .unwrap_err(),
            EnvironmentValueError::Empty
        );
        assert_eq!(
            EnvironmentVariableValue::new(
                "x".repeat(MAX_ENVIRONMENT_VALUE_BYTES + 1),
                EnvironmentVariableKind::Plain
            )
            .unwrap_err(),
            EnvironmentValueError::TooLarge
        );
        assert_eq!(
            EnvironmentVariableValue::new("a\0b".into(), EnvironmentVariableKind::Plain)
                .unwrap_err(),
            EnvironmentValueError::Invalid
        );
        let runtime = RuntimeEnvironmentVariable {
            name: "TOKEN".into(),
            value: Zeroizing::new("hunter2".into()),
            secret: true,
        };
        assert!(!format!("{runtime:?}").contains("hunter2"));
    }

    #[test]
    fn sealed_secrets_open_only_for_their_project_and_name() {
        let keyring = MasterKeyring::test(1, &[(1, [5; 32])]);
        let store = ProjectEnvironmentStore::new(keyring.clone());
        let project = ProjectId::new();
        let name = EnvironmentVariableName::new("TOKEN").unwrap();
        let value =
            EnvironmentVariableValue::new("hunter2".into(), EnvironmentVariableKind::Secret)
                .unwrap();
        let sealed = store.seal(project, &name, &value).unwrap();
        assert!(
            !sealed
                .ciphertext
                .windows(b"hunter2".len())
                .any(|window| window == b"hunter2")
        );
        let open = |project: ProjectId, name: &str| {
            keyring.open_scoped(
                ENVELOPE_DOMAIN,
                &SealContext::new(project, name).parts(),
                sealed.key_version,
                &sealed.nonce,
                &sealed.ciphertext,
            )
        };
        assert_eq!(open(project, "TOKEN").unwrap().as_slice(), b"hunter2");
        assert!(open(project, "OTHER").is_err());
        assert!(open(ProjectId::new(), "TOKEN").is_err());
    }
}
