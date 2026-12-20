const CONTENT_HASH = /^[0-9a-f]{64}$/u;

/** The pinned runtime asset revision, as the Studio route passes it. */
export function runtimeAssetRevisionProps(): { readonly runtimeAssetRevision?: string } {
  const revision = process.env.NURITEO_RUNTIME_ASSET_REVISION;
  return revision !== undefined && CONTENT_HASH.test(revision) ? { runtimeAssetRevision: revision } : {};
}
