export const LYRICS_PATH = "/api/lyrics";
export const MOTION_ARTWORK_PATH = "/api/motion-artwork";
export const CATALOG_PATH = "/api/catalog";
export const PLAYER_WRAPPER_PREFIX = "/api/player";
export const PLAYER_KEY_PATH = `${PLAYER_WRAPPER_PREFIX}/key`;

export const APPLE_MUSIC_HTTP_PATHS = new Set([LYRICS_PATH, MOTION_ARTWORK_PATH, CATALOG_PATH]);

export function isPlayerKeyPath(pathname: string): boolean {
  return pathname === PLAYER_KEY_PATH;
}

export function isPlayerPrefixPath(pathname: string): boolean {
  return pathname === PLAYER_WRAPPER_PREFIX || pathname.startsWith(`${PLAYER_WRAPPER_PREFIX}/`);
}

export function isAppleMusicHttpPath(pathname: string): boolean {
  return APPLE_MUSIC_HTTP_PATHS.has(pathname) || isPlayerKeyPath(pathname);
}

export type PlayableCatalogSource = {
  kind: "album" | "playlist" | "song";
  id: string;
  storefront: string;
};

export function parsePlayableCatalogSource(
  item: { id: string; link: string | null },
  defaultStorefront = "cn",
): PlayableCatalogSource | null {
  if (!item.link) return null;

  let parsed: URL;
  try {
    parsed = new URL(item.link);
  } catch {
    return null;
  }

  const segments = parsed.pathname.split("/").filter(Boolean);
  const kindIdx = segments.findIndex(
    (segment) =>
      segment === "album" ||
      segment === "albums" ||
      segment === "playlist" ||
      segment === "playlists" ||
      segment === "song" ||
      segment === "songs",
  );
  if (kindIdx < 0) return null;

  let storefront = defaultStorefront.toLowerCase();
  if (kindIdx > 0 && /^[a-z]{2}$/i.test(segments[0])) {
    storefront = segments[0].toLowerCase();
  }

  const rawKind = segments[kindIdx].toLowerCase();
  const kind: PlayableCatalogSource["kind"] = rawKind.startsWith("album")
    ? "album"
    : rawKind.startsWith("playlist")
      ? "playlist"
      : "song";

  const fallbackId = segments[segments.length - 1] ?? "";
  const id = kind === "song" ? fallbackId || item.id : item.id || fallbackId;
  if (!id) return null;

  return { kind, id, storefront };
}
