import type { AppleMusicCredentialsResult } from "@shared/credentials";

export type AppleMusicAuth = {
  developerToken(): Promise<string>;
  credentials(): Promise<AppleMusicCredentialsResult>;
  wrapperLyrics?: (songId: string, storefront?: string) => Promise<string | null>;
};

let auth: AppleMusicAuth | null = null;

export function installAppleMusicAuth(next: AppleMusicAuth | null): void {
  auth = next;
}

function installed(): AppleMusicAuth {
  if (!auth) throw new Error("Apple Music 凭据没有装上：Worker 入口先调 installAppleMusicAuth");
  return auth;
}

export function appleDeveloperToken(): Promise<string> {
  return installed().developerToken();
}

export function readAppleMusicCredentials(): Promise<AppleMusicCredentialsResult> {
  return installed().credentials();
}

export function readWrapperLyrics(songId: string, storefront?: string): Promise<string | null> {
  const fn = auth?.wrapperLyrics;
  if (!fn) return Promise.resolve(null);
  return fn(songId, storefront);
}
