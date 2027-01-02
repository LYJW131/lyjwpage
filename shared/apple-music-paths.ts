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
