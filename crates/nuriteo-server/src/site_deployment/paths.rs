//! Pure rules for deployment file paths, content types and request routing.

use percent_encoding::percent_decode_str;

/// Longest stored deployment file path, in bytes.
pub const MAX_PATH_BYTES: usize = 512;
const MAX_SEGMENT_BYTES: usize = 255;
const MAX_OUTPUT_DIRECTORY_BYTES: usize = 200;
const MAX_BUILD_COMMAND_CHARS: usize = 200;
const NOT_FOUND_PAGE: &str = "404.html";
const INDEX_PAGE: &str = "index.html";

/// Validates a deployment file path: relative, `/`-separated, no empty, `.`
/// or `..` segments, and no characters that would make a URL ambiguous.
#[must_use]
pub fn is_valid_file_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= MAX_PATH_BYTES
        && path.split('/').all(valid_segment)
        && !path
            .chars()
            .any(|character| character.is_control() || matches!(character, '\\' | '?' | '#' | '%'))
}

fn valid_segment(segment: &str) -> bool {
    !segment.is_empty() && segment != "." && segment != ".." && segment.len() <= MAX_SEGMENT_BYTES
}

/// Validates a build output directory relative to the Project root. `.`
/// means the root itself.
#[must_use]
pub fn is_valid_output_directory(path: &str) -> bool {
    path == "."
        || (path.len() <= MAX_OUTPUT_DIRECTORY_BYTES
            && path.split('/').all(valid_segment)
            && !path
                .chars()
                .any(|character| character.is_control() || character == '\\'))
}

/// Validates a build command shown to and run by the Studio. The server only
/// stores it; it never executes it.
#[must_use]
pub fn is_valid_build_command(command: &str) -> bool {
    let count = command.chars().count();
    (1..=MAX_BUILD_COMMAND_CHARS).contains(&count)
        && command.trim() == command
        && !command.chars().any(char::is_control)
}

/// The served media type for a file name. Unknown extensions are served as
/// opaque bytes; browsers never sniff because every response carries
/// `X-Content-Type-Options: nosniff`.
#[must_use]
pub fn content_type_for(path: &str) -> &'static str {
    let name = path.rsplit('/').next().unwrap_or(path);
    let extension = name
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase());
    match extension.as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs" | "cjs") => "text/javascript; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("webmanifest") => "application/manifest+json; charset=utf-8",
        Some("txt") => "text/plain; charset=utf-8",
        Some("xml") => "application/xml; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("avif") => "image/avif",
        Some("ico") => "image/x-icon",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("wasm") => "application/wasm",
        Some("pdf") => "application/pdf",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        _ => "application/octet-stream",
    }
}

/// How one request path maps onto deployment files.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileCandidates {
    /// Tried in order; the first that exists is served with status 200.
    pub found: Vec<String>,
    /// Served with status 404 when nothing in `found` exists.
    pub not_found: String,
}

/// Maps a raw (percent-encoded) URL path to the files that may answer it.
/// `None` means the path can never name a file, such as one with `..`.
///
/// `/a/` serves `a/index.html`; `/a` serves `a`, then `a.html`, then
/// `a/index.html`. With the SPA fallback, an extension-less path that matches
/// nothing serves the root `index.html` instead of a 404.
#[must_use]
pub fn candidates_for(raw_path: &str, spa_fallback: bool) -> Option<FileCandidates> {
    let decoded = percent_decode_str(raw_path).decode_utf8().ok()?;
    let path = decoded.strip_prefix('/')?;
    if path.contains("//") || path.contains('\\') || path.chars().any(char::is_control) {
        return None;
    }
    let directory = path.is_empty() || path.ends_with('/');
    let trimmed = path.trim_end_matches('/');
    if !trimmed.is_empty() && !trimmed.split('/').all(valid_segment) {
        return None;
    }
    let mut found = Vec::new();
    if directory {
        found.push(join(trimmed, INDEX_PAGE));
    } else {
        found.push(trimmed.to_owned());
        found.push(format!("{trimmed}.html"));
        found.push(join(trimmed, INDEX_PAGE));
    }
    let last = trimmed.rsplit('/').next().unwrap_or_default();
    if spa_fallback && !last.contains('.') {
        found.push(INDEX_PAGE.to_owned());
    }
    found.retain(|candidate| candidate.len() <= MAX_PATH_BYTES);
    found.dedup();
    Some(FileCandidates {
        found,
        not_found: NOT_FOUND_PAGE.to_owned(),
    })
}

fn join(directory: &str, name: &str) -> String {
    if directory.is_empty() {
        name.to_owned()
    } else {
        format!("{directory}/{name}")
    }
}

/// Lowercase RFC 4648 base32 without padding, as used for host labels.
#[must_use]
pub fn base32_label(bytes: &[u8], characters: usize) -> String {
    const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut output = String::with_capacity(characters);
    let mut buffer: u32 = 0;
    let mut bits = 0;
    for byte in bytes {
        buffer = (buffer << 8) | u32::from(*byte);
        bits += 8;
        while bits >= 5 && output.len() < characters {
            bits -= 5;
            output.push(char::from(ALPHABET[((buffer >> bits) & 31) as usize]));
        }
    }
    output
}

/// The readable part of a site label: the Project slug cut to 42 characters
/// without a trailing hyphen.
#[must_use]
pub fn site_label_prefix(slug: &str) -> String {
    let mut prefix: String = slug
        .chars()
        .filter(|character| {
            character.is_ascii_lowercase() || character.is_ascii_digit() || *character == '-'
        })
        .take(42)
        .collect();
    while prefix.ends_with('-') {
        prefix.pop();
    }
    while prefix.starts_with('-') {
        prefix.remove(0);
    }
    if prefix.is_empty() {
        "site".to_owned()
    } else {
        prefix
    }
}

/// Whether `label` has the shape of a site label (`<slug>-<8 base32>`).
#[must_use]
pub fn is_site_label(label: &str) -> bool {
    let Some((prefix, suffix)) = label.rsplit_once('-') else {
        return false;
    };
    suffix.len() == 8
        && suffix.bytes().all(is_base32)
        && !prefix.is_empty()
        && prefix.len() <= 42
        && prefix
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        && !prefix.starts_with('-')
        && !prefix.ends_with('-')
}

/// Whether `label` has the shape of a deployment label (20 base32, no hyphen).
#[must_use]
pub fn is_deployment_label(label: &str) -> bool {
    label.len() == 20 && label.bytes().all(is_base32)
}

const fn is_base32(byte: u8) -> bool {
    byte.is_ascii_lowercase() || matches!(byte, b'2'..=b'7')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_paths_are_relative_and_unambiguous() {
        for valid in [
            "index.html",
            "assets/app-1a2b.js",
            "a b/ü.png",
            ".well-known/security.txt",
        ] {
            assert!(is_valid_file_path(valid), "{valid}");
        }
        for invalid in [
            "",
            "/index.html",
            "a//b",
            "a/",
            "../secret",
            "a/./b",
            "a\\b",
            "a?b",
            "a#b",
            "a%2e",
            "a\nb",
        ] {
            assert!(!is_valid_file_path(invalid), "{invalid:?}");
        }
        assert!(!is_valid_file_path(&"a".repeat(MAX_PATH_BYTES + 1)));
    }

    #[test]
    fn output_directories_and_build_commands_are_bounded() {
        assert!(is_valid_output_directory("."));
        assert!(is_valid_output_directory("dist"));
        assert!(is_valid_output_directory("apps/web/out"));
        assert!(!is_valid_output_directory("../dist"));
        assert!(!is_valid_output_directory("/dist"));
        assert!(!is_valid_output_directory(""));
        assert!(is_valid_build_command("npm run build"));
        assert!(!is_valid_build_command(" npm run build"));
        assert!(!is_valid_build_command("npm\nrm -rf /"));
        assert!(!is_valid_build_command(&"x".repeat(201)));
    }

    #[test]
    fn content_types_are_explicit() {
        assert_eq!(content_type_for("index.HTML"), "text/html; charset=utf-8");
        assert_eq!(
            content_type_for("a/b.mjs"),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(content_type_for("logo.svg"), "image/svg+xml");
        assert_eq!(content_type_for("Makefile"), "application/octet-stream");
        assert_eq!(content_type_for("a.exe"), "application/octet-stream");
    }

    #[test]
    fn request_paths_map_to_candidates() {
        let root = candidates_for("/", false).unwrap();
        assert_eq!(root.found, ["index.html"]);
        assert_eq!(root.not_found, "404.html");
        assert_eq!(
            candidates_for("/about", false).unwrap().found,
            ["about", "about.html", "about/index.html"]
        );
        assert_eq!(
            candidates_for("/docs/", false).unwrap().found,
            ["docs/index.html"]
        );
        assert_eq!(
            candidates_for("/app/settings", true).unwrap().found,
            [
                "app/settings",
                "app/settings.html",
                "app/settings/index.html",
                "index.html"
            ]
        );
        assert_eq!(
            candidates_for("/assets/missing.js", true).unwrap().found,
            [
                "assets/missing.js",
                "assets/missing.js.html",
                "assets/missing.js/index.html"
            ]
        );
        assert_eq!(
            candidates_for("/a%20b/%C3%BC.png", false).unwrap().found[0],
            "a b/ü.png"
        );
        for rejected in [
            "",
            "relative",
            "/../etc/passwd",
            "/a/%2e%2e/b",
            "/a//b",
            "/%ff",
        ] {
            assert!(candidates_for(rejected, true).is_none(), "{rejected}");
        }
    }

    #[test]
    fn labels_are_disjoint() {
        let label = base32_label(&[0xff; 13], 20);
        assert_eq!(label.len(), 20);
        assert!(is_deployment_label(&label));
        assert!(!is_site_label(&label));
        let site = format!(
            "{}-{}",
            site_label_prefix("my-app"),
            base32_label(&[1; 5], 8)
        );
        assert!(is_site_label(&site), "{site}");
        assert!(!is_deployment_label(&site));
        assert_eq!(site_label_prefix("-a-"), "a");
        assert_eq!(site_label_prefix(&"b".repeat(63)).len(), 42);
        assert!(!is_site_label("-aaaaaaaa"));
        assert!(!is_site_label("app-AAAAAAAA"));
    }
}
