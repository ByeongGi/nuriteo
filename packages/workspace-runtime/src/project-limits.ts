/**
 * The size of a Project the Studio opens, edits and saves, in one place for
 * apps/web and the workspace runtime.
 *
 * They are the limits the Core server admits into a saved Project bundle
 * (compat/project-bundle-admission-v1.json, `defaults`), so every Project the
 * server stores, whether it came from a Save, a zip upload or a Git
 * repository, opens in the Studio, and everything the Studio holds saves.
 * apps/web/test/project/project-limits.test.ts and the server's
 * `save::admission` tests check both sides against that file.
 */
export const PROJECT_CONTENT_LIMITS = Object.freeze({
  /** Files in one Project. */
  maxFiles: 2_500,
  /** Bytes in one file. */
  maxFileBytes: 16 * 1024 * 1024,
  /** Bytes in all files together. */
  maxTotalBytes: 128 * 1024 * 1024,
  /** UTF-8 bytes in one relative path. */
  maxPathBytes: 512,
  /** Segments in one relative path. */
  maxDepth: 32,
  /** UTF-8 bytes in one path segment. */
  maxSegmentBytes: 255
});

/**
 * Room a project-bundle-v1 tar needs beyond its files: the manifest, two
 * headers and padding per file. 2,500 files with 512-byte paths stay under
 * 10 MiB; the server's published-example reader allows the same 32 MiB.
 */
export const PROJECT_BUNDLE_OVERHEAD_BYTES = 32 * 1024 * 1024;

/** The largest project-bundle-v1 archive the Studio downloads. */
export const PROJECT_BUNDLE_MAX_BYTES = PROJECT_CONTENT_LIMITS.maxTotalBytes + PROJECT_BUNDLE_OVERHEAD_BYTES;

/** The bundle's manifest.json: one line per file with path, size, mode and SHA-256. */
export const PROJECT_BUNDLE_MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

const encoder = new TextEncoder();

/**
 * Whether `path` is a relative Project path inside the limits: NFC, no
 * absolute or drive paths, no backslashes, control characters, unpaired
 * surrogates, or empty, `.` and `..` segments.
 */
export function isProjectPathWithinLimits(path: string): boolean {
  if (
    path.length === 0 ||
    path !== path.normalize("NFC") ||
    path.startsWith("/") ||
    /^[A-Za-z]:\//u.test(path) ||
    path.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(path) ||
    !path.isWellFormed() ||
    encoder.encode(path).byteLength > PROJECT_CONTENT_LIMITS.maxPathBytes
  )
    return false;
  const segments = path.split("/");
  return (
    segments.length <= PROJECT_CONTENT_LIMITS.maxDepth &&
    segments.every(
      (segment) =>
        segment.length > 0 &&
        segment !== "." &&
        segment !== ".." &&
        encoder.encode(segment).byteLength <= PROJECT_CONTENT_LIMITS.maxSegmentBytes
    )
  );
}
