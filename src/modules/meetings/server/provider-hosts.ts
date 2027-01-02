/** Domains Stream serves transcripts and recordings from. */
const STREAM_ASSET_DOMAINS = [
  "stream-io-cdn.com",
  "stream-video-cdn.com",
  "getstream.io",
];

/**
 * The server only downloads from Stream (or from extra domains an operator
 * lists, for Stream external storage). This is an allowlist, so internal
 * addresses cannot be reached through a stored URL.
 */
export function isAllowedAssetUrl(
  rawUrl: string,
  extraDomains = process.env.STREAM_ASSET_HOSTS
): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  if (url.port && url.port !== "443") return false;

  const host = url.hostname.toLowerCase();
  const extra = (extraDomains ?? "")
    .split(",")
    .map((domain) => domain.trim().toLowerCase())
    .filter(Boolean);
  return [...STREAM_ASSET_DOMAINS, ...extra].some(
    (domain) => host === domain || host.endsWith(`.${domain}`)
  );
}
