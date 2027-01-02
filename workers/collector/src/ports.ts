import { installAppleCache } from "@shared/apple-cache";
import { installAppleMusicAuth } from "@shared/apple-music-auth";
import { appleMusicCredentialsResult } from "@shared/credentials";
import { installStorage } from "@shared/storage";

import { fetchPrefetchKey, fetchWrapperLyrics } from "./player-proxy";
import { currentEnv } from "./runtime";
import { collectorStorage } from "./storage-driver";

export function installCollectorPorts(): void {
  installStorage(collectorStorage);
  installAppleCache(() => currentEnv().APPLE_CACHE ?? null);
  installAppleMusicAuth({
    credentials: () => appleMusicCredentialsResult(currentEnv().CREDENTIALS),
    wrapperLyrics: (songId, storefront) => fetchWrapperLyrics(currentEnv(), songId, storefront),
    prefetchKey: () => fetchPrefetchKey(currentEnv()),
  });
}
