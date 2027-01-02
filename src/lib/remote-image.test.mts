import assert from "node:assert/strict";
import test from "node:test";

import { inlineQuestCover } from "@/app/cards/inline-images";
import type { SiteServices } from "@/server/site-context";
import { BEAT_SABER_COVER_URL, type QuestNow } from "@shared/quest";
import type { StatusResponse } from "@shared/types";
import { ImagePolicyError, ImageUpstreamError, parseImageSource } from "./image-proxy.ts";
import { remoteImageDataUri } from "./remote-image.ts";

const png = new Uint8Array([137, 80, 78, 71]);
const ALLOWED = "https://psn-rsc.prod.dl.playstation.net/a.png";

function recordingFetch(respond: () => Response) {
  const calls: string[] = [];
  const impl = (async (input: URL | string) => {
    calls.push(String(input));
    return respond();
  }) as typeof fetch;
  return { calls, impl };
}

test("远程内联：非白名单、非 https、带端口或 IP 的地址不发请求", async () => {
  const { calls, impl } = recordingFetch(() => new Response(png));
  for (const src of [
    "https://attacker.example/beacon.png",
    "http://image.api.playstation.com/x.png",
    "https://psn-rsc.prod.dl.playstation.net:8443/x.png",
    "http://127.0.0.1:9/beacon.png",
    "https://user:pw@psn-rsc.prod.dl.playstation.net/x.png",
  ]) {
    await assert.rejects(remoteImageDataUri(src, impl), ImagePolicyError, src);
  }
  assert.deepEqual(calls, []);
});

test("远程内联：白名单地址内联为 data URI，并带上上游 Content-Type", async () => {
  const { calls, impl } = recordingFetch(() => new Response(png, { headers: { "Content-Type": "image/png" } }));
  const uri = await remoteImageDataUri(ALLOWED, impl);
  assert.equal(uri, `data:image/png;base64,${Buffer.from(png).toString("base64")}`);
  assert.deepEqual(calls, [ALLOWED]);
});

test("远程内联：重定向出白名单、超大响应都拒绝", async () => {
  const redirect = recordingFetch(() => new Response(null, { status: 302, headers: { Location: "https://attacker.example/x.png" } }));
  await assert.rejects(remoteImageDataUri(ALLOWED, redirect.impl), ImagePolicyError);
  assert.deepEqual(redirect.calls, [ALLOWED]);

  const declared = recordingFetch(() => new Response(png, { headers: { "Content-Length": String(21 * 1024 * 1024) } }));
  await assert.rejects(remoteImageDataUri(ALLOWED, declared.impl), ImageUpstreamError);

  const streamed = recordingFetch(() => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
  })));
  await assert.rejects(remoteImageDataUri(ALLOWED, streamed.impl), ImageUpstreamError);
});

test("远程内联：保留 PSN 图床，拒绝已退役的 Quest 外链与跨域重定向", async () => {
  for (const src of [
    "https://image.api.playstation.com/x.png?w=224&h=224",
    "https://psnobj.prod.dl.playstation.net/x.png",
  ]) {
    const { impl } = recordingFetch(() => new Response(png, { headers: { "Content-Type": "image/png" } }));
    assert.match(await remoteImageDataUri(src, impl), /^data:image\/png;base64,/, src);
  }
  const blocked = [
    "https://www.oculus.com/rich_presence/image/2448060205267927/",
    "https://scontent-ord5-1.oculuscdn.com/v/x.webp",
    "https://cdn.discordapp.com/app-assets/123/cover.png?size=256",
    "https://media.discordapp.net/external/a/https/www.oculus.com/rich_presence/image/2448060205267927/",
  ];
  const { calls: blockedCalls, impl: blockedFetch } = recordingFetch(() => new Response(png));
  for (const src of blocked) {
    assert.equal(parseImageSource(src), null, src);
    await assert.rejects(remoteImageDataUri(src, blockedFetch), ImagePolicyError, src);
  }
  assert.deepEqual(blockedCalls, []);

  const badRedirect = recordingFetch(() => new Response(null, { status: 302, headers: { Location: blocked[1] } }));
  await assert.rejects(remoteImageDataUri(ALLOWED, badRedirect.impl), ImagePolicyError);
  assert.deepEqual(badRedirect.calls, [ALLOWED]);
});

test("Quest 卡片封面内联：当前歌曲、站内游戏图与空图回退", async () => {
  const questOf = (largeImageUrl: string | null): StatusResponse<QuestNow> => ({
    ok: true,
    data: {
      available: true,
      observedAt: 1,
      receivedAt: 1,
      playing: {
        name: "Beat Saber",
        platform: "meta_quest",
        details: null,
        state: null,
        startedAt: null,
        applicationId: null,
        parentApplicationId: null,
        largeImageUrl,
      },
    },
  });
  const makeSite = (respond: (src: string) => Promise<string | null>) => {
    const calls: string[] = [];
    const site = {
      asset: async (src: string) => {
        calls.push(src);
        return respond(src);
      },
    } as unknown as SiteServices;
    return { calls, site };
  };

  const songUrl = "/api/beatsaber/cover/89abcdef0123456789abcdef01234567";
  const songSite = makeSite(async () => "data:image/jpeg;base64,AA==");
  const song = await inlineQuestCover(songSite.site, questOf(songUrl));
  assert.deepEqual(songSite.calls, [songUrl]);
  assert.equal(song.ok && song.data.playing?.largeImageUrl, "data:image/jpeg;base64,AA==");

  const expiredSite = makeSite(async (src) => src === BEAT_SABER_COVER_URL ? "data:image/webp;base64,AA==" : null);
  const expired = await inlineQuestCover(expiredSite.site, questOf(songUrl));
  assert.deepEqual(expiredSite.calls, [songUrl, BEAT_SABER_COVER_URL]);
  assert.equal(expired.ok && expired.data.playing?.largeImageUrl, "data:image/webp;base64,AA==");

  const okSite = makeSite(async () => "data:image/webp;base64,AA==");
  const inlined = await inlineQuestCover(okSite.site, questOf(BEAT_SABER_COVER_URL));
  assert.deepEqual(okSite.calls, [BEAT_SABER_COVER_URL]);
  assert.equal(inlined.ok && inlined.data.playing?.largeImageUrl, "data:image/webp;base64,AA==");

  const fallbackSite = makeSite(async () => null);
  const failedGame = await inlineQuestCover(fallbackSite.site, questOf(BEAT_SABER_COVER_URL));
  assert.deepEqual(fallbackSite.calls, [BEAT_SABER_COVER_URL]);
  assert.equal(failedGame.ok && failedGame.data.playing?.largeImageUrl, null);

  const discordProxyUrl = "https://media.discordapp.net/external/abc/https/www.oculus.com/rich_presence/image/2448060205267927/";
  const noRetrySite = makeSite(async () => null);
  const failedDiscord = await inlineQuestCover(noRetrySite.site, questOf(discordProxyUrl));
  assert.deepEqual(noRetrySite.calls, [discordProxyUrl]);
  assert.equal(failedDiscord.ok && failedDiscord.data.playing?.largeImageUrl, null);

  const untouchedSite = makeSite(async () => "data:image/webp;base64,AA==");
  const emptyCover = questOf(null);
  assert.equal(await inlineQuestCover(untouchedSite.site, emptyCover), emptyCover);
  const unavailable: StatusResponse<QuestNow> = { ok: false, error: "offline" };
  assert.equal(await inlineQuestCover(untouchedSite.site, unavailable), unavailable);
  assert.deepEqual(untouchedSite.calls, []);
});
