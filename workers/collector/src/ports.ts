import { installAppleCache } from "@shared/apple-cache";
import { installAppleMusicAuth } from "@shared/apple-music-auth";
import { appleMusicCredentialsResult } from "@shared/credentials";
import { installStorage } from "@shared/storage";

import { enrollAlbumTracks } from "./enrichment";
import { isPlayableTrackAllowed } from "./player-allowlist";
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
    onSongAlbumResolved: async (songId, albumId, storefront) => {
      const env = currentEnv();
      // 只给已在白名单内的首页曲目顺手登记所属专辑，防止任意单曲借 song-album 绕过白名单。
      if (!(await isPlayableTrackAllowed(env.CRON_SLOTS, songId, { strict: true }))) return;
      await enrollAlbumTracks(env.CRON_SLOTS, albumId, storefront);
    },
  });
}
