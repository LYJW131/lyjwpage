import type { AppleMusicCredentialsResult } from "@shared/credentials";

export type PrefetchKeyPayload = {
  uri: string;
  arch: "aes128cbc";
  key: string;
  iv: string;
};

export type AppleMusicAuth = {
  credentials(): Promise<AppleMusicCredentialsResult>;
  wrapperLyrics?: (songId: string, storefront?: string) => Promise<string | null>;
  prefetchKey?: () => Promise<PrefetchKeyPayload | null>;
  onSongAlbumResolved?: (songId: string, albumId: string, storefront: string) => Promise<void>;
};

let auth: AppleMusicAuth | null = null;

export function installAppleMusicAuth(next: AppleMusicAuth | null): void {
  auth = next;
}

function installed(): AppleMusicAuth {
  if (!auth) throw new Error("Apple Music 凭据没有装上：Worker 入口先调 installAppleMusicAuth");
  return auth;
}

export function readAppleMusicCredentials(): Promise<AppleMusicCredentialsResult> {
  return installed().credentials();
}

export function readWrapperLyrics(songId: string, storefront?: string): Promise<string | null> {
  const fn = auth?.wrapperLyrics;
  if (!fn) return Promise.resolve(null);
  return fn(songId, storefront);
}

export function readPrefetchKey(): Promise<PrefetchKeyPayload | null> {
  const fn = auth?.prefetchKey;
  if (!fn) return Promise.resolve(null);
  return fn();
}

export function notifySongAlbumResolved(
  songId: string,
  albumId: string,
  storefront: string,
): Promise<void> {
  const fn = auth?.onSongAlbumResolved;
  if (!fn) return Promise.resolve();
  return fn(songId, albumId, storefront);
}
