import type { DigestRpc } from "@shared/digest";
import type { OriginEnv } from "@shared/http-origins";
import type { MusicKitTokenEnv } from "@shared/musickit-token";
import type { StateCoreRpc } from "@shared/state-core";

import type { CronSlots } from "./cron-slots";

export interface Env extends MusicKitTokenEnv, OriginEnv {
  COLLECTOR_KV: KVNamespace;
  LAG: KVNamespace;
  CREDENTIALS: KVNamespace;
  APPLE_CACHE?: KVNamespace;
  APPLE_LOOKUPS: Pick<Fetcher, "fetch">;
  CORE: StateCoreRpc;
  DIGEST?: DigestRpc;
  HISTORY?: D1Database;
  CRON_SLOTS?: DurableObjectNamespace<CronSlots>;

  STORAGE_PREFIX?: string;
  DEV_TRIGGERS?: string;

  APPLE_MUSIC_STOREFRONT?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  SITE_WORKER_TAG?: string;
  SITE_ANALYTICS_SITES?: string;

  HIRO_MANAGER_URL?: string;
  HIRO_MANAGER_TOKEN?: string;

  GITHUB_TOKEN?: string;
  GITHUB_DISPATCH_TOKEN?: string;
  CLOUDFLARE_METRICS_TOKEN?: string;
  PAGESPEED_API_KEY?: string;
  APPLE_MUSIC_OWNER_NAME?: string;
}
