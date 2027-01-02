export const LYRICS_PATH = "/api/lyrics";
export const MOTION_ARTWORK_PATH = "/api/motion-artwork";
export const CATALOG_PATH = "/api/catalog";
export const PLAYER_WRAPPER_PREFIX = "/api/player";

export const PLAYER_WRAPPER_SUBPATHS = new Set(["/status", "/m3u8", "/key", "/classic"]);

export const APPLE_MUSIC_HTTP_PATHS = new Set([LYRICS_PATH, MOTION_ARTWORK_PATH, CATALOG_PATH]);

export function playerWrapperSubpath(pathname: string): string | null {
  if (!pathname.startsWith(`${PLAYER_WRAPPER_PREFIX}/`)) return null;
  const sub = pathname.slice(PLAYER_WRAPPER_PREFIX.length);
  return PLAYER_WRAPPER_SUBPATHS.has(sub) ? sub : null;
}

export function isAppleMusicHttpPath(pathname: string): boolean {
  return APPLE_MUSIC_HTTP_PATHS.has(pathname) || playerWrapperSubpath(pathname) !== null;
}
