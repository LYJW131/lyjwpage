import type { CollectorRpc } from "@shared/collector";
import type { StateCoreRpc } from "@shared/state-core";

// StateCore.fetch 由 core 私有入口承接 Quest WebSocket 升级；RPC 契约 shared/state-core.ts 保持只加不改。
export type CoreBinding = StateCoreRpc & {
  fetch(request: Request): Promise<Response>;
};

export interface Env {
  CORE: CoreBinding;
  COLLECTOR?: CollectorRpc;
  IMAGES: R2Bucket;
  BEATSABER_PACKS?: R2Bucket;
  LAG?: KVNamespace;
  CREDENTIALS?: KVNamespace;
  HISTORY?: D1Database;

  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ACCESS_DEV_JWKS?: string;
  ACCESS_CLIENTS?: Record<string, string[]>;
  EMBY_PUBLIC_URL?: string;
}

// CORE 指向生产状态核心，Preview 必须拒收，避免分支构建写入生产。
export function previewWorkerEnabled(): boolean {
  return process.env.PREVIEW_WORKER?.trim() === "true";
}
