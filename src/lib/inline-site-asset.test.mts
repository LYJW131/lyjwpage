import assert from "node:assert/strict";
import test from "node:test";

import { inlineQuestCover } from "@/app/cards/inline-images";
import type { SiteServices } from "@/server/site-context";
import { BEAT_SABER_COVER_URL, BEAT_SABER_SONG_COVER_PREFIX } from "@shared/quest";
import { inlineSiteAsset } from "./inline-site-asset.ts";

const song = `${BEAT_SABER_SONG_COVER_PREFIX}89abcdef0123456789abcdef01234567`;

for (const scenario of ["live", "expired", "interrupted"] as const) {
  test(`Quest 卡片导出 ${scenario}：内存封面只读 core，失效或读取中断回落游戏图`, async () => {
    const calls: string[] = [];
    const site = {
      asset: (src: string) => inlineSiteAsset(src, {
        core: async (request) => {
          calls.push("core " + new URL(request.url).pathname);
          if (scenario === "expired") return new Response(null, { status: 404 });
          if (scenario === "interrupted") return new Response(new ReadableStream({
            start(controller) { controller.error(new DOMException("Truncated", "AbortError")); },
          }));
          return new Response(new Uint8Array([255, 216, 255]), { headers: { "Content-Type": "image/jpeg" } });
        },
        image: async () => { calls.push("unexpected image"); return new Response(null, { status: 404 }); },
        asset: async (request) => {
          calls.push("asset " + new URL(request.url).pathname);
          return new Response("game", { headers: { "Content-Type": "image/webp" } });
        },
      }),
    } as SiteServices;
    const result = await inlineQuestCover(site, {
      ok: true,
      data: {
        available: true, observedAt: 1, receivedAt: 1,
        playing: {
          name: "Beat Saber", platform: "meta_quest", details: "Song", state: "ExpertPlus", startedAt: 1,
          applicationId: null, parentApplicationId: null, largeImageUrl: song,
        },
      },
    });
    assert.ok(result.ok);
    assert.equal(result.data.playing?.largeImageUrl, scenario === "live" ? "data:image/jpeg;base64,/9j/" : "data:image/webp;base64,Z2FtZQ==");
    assert.deepEqual(calls, scenario === "live" ? ["core " + song] : ["core " + song, "asset " + BEAT_SABER_COVER_URL]);
  });
}
