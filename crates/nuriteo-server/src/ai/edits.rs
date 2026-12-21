//! Tool-use edit protocol: the model proposes file edits through a single
//! `propose_file_edits` tool. The server validates every edit before it is
//! streamed to the browser, which shows it as a diff for the user to apply.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;

pub(crate) const EDIT_TOOL_NAME: &str = "propose_file_edits";
pub(crate) const MAX_EDITS_PER_CALL: usize = 50;
const MAX_PATH_CHARS: usize = 1024;
const MAX_CONTENT_BYTES: usize = 1024 * 1024;
const MAX_BLOCKS: usize = 100;
const MAX_DESCRIPTION_CHARS: usize = 500;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AiEditBlock {
    pub search: String,
    pub replace: String,
}

/// One proposed change. Paths are Project-relative POSIX paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum AiFileEdit {
    Create {
        path: String,
        content: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
    },
    Replace {
        path: String,
        content: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
    },
    Patch {
        path: String,
        blocks: Vec<AiEditBlock>,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
    },
    Delete {
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
    },
}

impl AiFileEdit {
    #[must_use]
    pub fn path(&self) -> &str {
        match self {
            Self::Create { path, .. }
            | Self::Replace { path, .. }
            | Self::Patch { path, .. }
            | Self::Delete { path, .. } => path,
        }
    }
}

#[derive(Deserialize)]
struct RawEdit {
    op: String,
    path: String,
    content: Option<String>,
    blocks: Option<Vec<AiEditBlock>>,
    description: Option<String>,
}

#[derive(Deserialize)]
struct RawToolInput {
    edits: Vec<Value>,
}

/// Outcome of parsing one tool call: the valid edits plus the paths (or
/// positions) of the edits that were rejected.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct ParsedEdits {
    pub(crate) edits: Vec<AiFileEdit>,
    pub(crate) rejected: Vec<String>,
}

/// Parses the JSON input of a `propose_file_edits` call. Returns `None` when
/// the input is not an object with an `edits` array (a malformed call).
pub(crate) fn parse_tool_input(input: &str) -> Option<ParsedEdits> {
    let raw: RawToolInput = serde_json::from_str(input).ok()?;
    let mut parsed = ParsedEdits::default();
    for (index, value) in raw.edits.into_iter().enumerate() {
        if parsed.edits.len() >= MAX_EDITS_PER_CALL {
            parsed.rejected.push(format!("#{}", index + 1));
            continue;
        }
        let label = value
            .get("path")
            .and_then(Value::as_str)
            .map_or_else(|| format!("#{}", index + 1), truncate_label);
        match serde_json::from_value::<RawEdit>(value)
            .ok()
            .and_then(validate)
        {
            Some(edit) => parsed.edits.push(edit),
            None => parsed.rejected.push(label),
        }
    }
    Some(parsed)
}

fn truncate_label(path: &str) -> String {
    path.chars().take(120).collect()
}

fn validate(raw: RawEdit) -> Option<AiFileEdit> {
    let path = normalize_path(&raw.path)?;
    let description = raw
        .description
        .map(|value| {
            value
                .trim()
                .chars()
                .take(MAX_DESCRIPTION_CHARS)
                .collect::<String>()
        })
        .filter(|value| !value.is_empty());
    let content_ok = |content: &String| content.len() <= MAX_CONTENT_BYTES;
    match raw.op.as_str() {
        "create" => {
            let content = raw.content.filter(content_ok)?;
            Some(AiFileEdit::Create {
                path,
                content,
                description,
            })
        }
        "replace" => {
            let content = raw.content.filter(content_ok)?;
            Some(AiFileEdit::Replace {
                path,
                content,
                description,
            })
        }
        "patch" => {
            let blocks = raw.blocks?;
            let total: usize = blocks
                .iter()
                .map(|block| block.search.len() + block.replace.len())
                .sum();
            if blocks.is_empty()
                || blocks.len() > MAX_BLOCKS
                || total > MAX_CONTENT_BYTES
                || blocks.iter().any(|block| block.search.is_empty())
            {
                return None;
            }
            Some(AiFileEdit::Patch {
                path,
                blocks,
                description,
            })
        }
        "delete" => Some(AiFileEdit::Delete { path, description }),
        _ => None,
    }
}

/// Accepts Project-relative POSIX paths only. A leading `./` is dropped;
/// absolute paths, `..`, empty segments, backslashes and control characters
/// are rejected so an edit can never address anything outside the Project.
pub(crate) fn normalize_path(path: &str) -> Option<String> {
    let trimmed = path.trim();
    let trimmed = trimmed.strip_prefix("./").unwrap_or(trimmed);
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_PATH_CHARS
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.contains('\\')
        || trimmed.chars().any(char::is_control)
    {
        return None;
    }
    if trimmed
        .split('/')
        .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return None;
    }
    Some(trimmed.to_owned())
}

/// JSON schema of the edit tool, shared by every provider.
pub(crate) fn tool_input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "edits": {
                "type": "array",
                "description": "File edits to propose. The user reviews each one as a diff.",
                "items": {
                    "type": "object",
                    "properties": {
                        "op": {
                            "type": "string",
                            "enum": ["create", "replace", "patch", "delete"],
                            "description": "create: new file with full content. replace: full new content of an existing file. patch: exact search/replace blocks on an existing file. delete: remove a file."
                        },
                        "path": {
                            "type": "string",
                            "description": "Project-relative POSIX path, for example src/App.tsx."
                        },
                        "content": {
                            "type": "string",
                            "description": "Full file content for create and replace."
                        },
                        "blocks": {
                            "type": "array",
                            "description": "For patch: each search string must appear exactly once in the current file and is replaced by replace.",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "search": {"type": "string"},
                                    "replace": {"type": "string"}
                                },
                                "required": ["search", "replace"]
                            }
                        },
                        "description": {
                            "type": "string",
                            "description": "One short sentence explaining the change."
                        }
                    },
                    "required": ["op", "path"]
                }
            }
        },
        "required": ["edits"]
    })
}

pub(crate) const TOOL_DESCRIPTION: &str = "Propose changes to files in the user's Project. \
The user reviews every edit as a diff and decides whether to apply it, so nothing changes until \
they accept. Use this whenever the user asks you to create, modify, rename or delete files. \
Prefer `patch` with small exact search/replace blocks for targeted changes to an existing file, \
`replace` for rewrites, `create` for new files and `delete` to remove files (a rename is a \
create plus a delete). Only edit files whose current content you were shown, unless you create them.";
