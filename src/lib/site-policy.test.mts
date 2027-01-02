import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  FEED_CACHE_CONTROL,
  HOME_CACHE_CONTROL,
  HOME_CACHE_TAG,
  IMMUTABLE_ASSET_CACHE_CONTROL,
  NO_STORE,
  STATUS_CACHE_CONTROL,
  CLOCKED_LAYOUT_STATUS_CACHE_CONTROL,
  STATUS_DEGRADED_CACHE_CONTROL,
  classifyGatewayRequest,
  classifyRenderRequest,
  gatewayRateLimitResponse,
  imageObjectHeaders,
  imageObjectPart,
  parseByteRange,
  imageObjectRequest,
  isPublicStatusEnvelope,
  renderCacheHeaders,
  statusSnapshotHeaders,
} from "./site-policy.ts";
import { filterStatusTags } from "@shared/status-views.ts";

test("网关按路径分流：渲染、代理、资产、非法", () => {
  assert.deepEqual(classifyGatewayRequest("GET", "/"), { kind: "render" });
  assert.deepEqual(classifyGatewayRequest("GET", "/github-callback"), { kind: "render" });
  assert.deepEqual(classifyGatewayRequest("GET", "/local/charging"), { kind: "render" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/version"), { kind: "render" });
  assert.deepEqual(classifyGatewayRequest("GET", "/no-such-page"), { kind: "render" });
  assert.deepEqual(classifyGatewayRequest("GET", "/_.data"), { kind: "render" });
  assert.deepEqual(classifyGatewayRequest("GET", "/github-callback.data"), { kind: "render" });
  assert.deepEqual(classifyGatewayRequest("POST", "/mcp"), { kind: "ai" });
  assert.deepEqual(classifyGatewayRequest("POST", "/mcp/tools/call"), { kind: "ai" });
  assert.deepEqual(classifyGatewayRequest("POST", "/relay"), { kind: "error-relay" });
  assert.deepEqual(classifyGatewayRequest("GET", "/relay"), { kind: "invalid" });
  assert.deepEqual(classifyGatewayRequest("POST", "/relay/api/1/envelope/"), { kind: "invalid" });
  assert.deepEqual(classifyGatewayRequest("POST", "/"), { kind: "invalid" });
  assert.deepEqual(classifyGatewayRequest("GET", "/image"), { kind: "image-proxy" });
  assert.deepEqual(classifyGatewayRequest("GET", "/manifest.webmanifest"), { kind: "render" });
  assert.deepEqual(classifyGatewayRequest("GET", "/feed"), { kind: "render" });
  assert.deepEqual(classifyGatewayRequest("HEAD", "/rss.xml"), { kind: "render" });
  assert.deepEqual(classifyGatewayRequest("GET", "/atom.xml"), { kind: "render" });
  assert.deepEqual(classifyGatewayRequest("POST", "/feed"), { kind: "invalid" });
  assert.deepEqual(classifyGatewayRequest("GET", "/icon"), { kind: "site-asset" });
  assert.deepEqual(classifyGatewayRequest("HEAD", "/pwa/icon-192.png"), { kind: "site-asset" });
  assert.deepEqual(classifyGatewayRequest("POST", "/opengraph-image"), { kind: "invalid" });
  assert.deepEqual(classifyGatewayRequest("GET", "/assets/root-C_I5jH7t.css"), { kind: "archived-asset" });
  assert.deepEqual(classifyGatewayRequest("HEAD", "/assets/page-DVkeLdAJ.js"), { kind: "archived-asset" });
  assert.deepEqual(classifyGatewayRequest("GET", "/_next/static/immutable/chunks/02cb0mgy2t-x7.js"), { kind: "archived-asset" });
  assert.deepEqual(classifyGatewayRequest("GET", "/assets/a/b.js"), { kind: "render" });
  assert.deepEqual(classifyGatewayRequest("POST", "/assets/page-DVkeLdAJ.js"), { kind: "invalid" });
});

test("API 路径按数据归属分流：可滞后视图 site 自己读，Apple Music 交给 collector，其余交给 core 或 ai", () => {
  assert.deepEqual(classifyGatewayRequest("GET", "/api/status/server"), { kind: "lag-status", view: "server" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/status/github-chart"), { kind: "lag-status", view: "githubChart" });
  assert.deepEqual(classifyGatewayRequest("HEAD", "/api/status/server"), { kind: "core" }, "只有 GET 由 site 回，其余方法照旧交给 core");
  assert.deepEqual(classifyGatewayRequest("OPTIONS", "/api/status/server"), { kind: "core" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/status/listening/now"), { kind: "core" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/status/vercel-deployments"), { kind: "core" }, "未登记的视图由 core 回 404");
  assert.deepEqual(classifyGatewayRequest("GET", "/ws"), { kind: "core" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/lyrics"), { kind: "collector" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/motion-artwork"), { kind: "collector" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/catalog"), { kind: "collector" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/player/key"), { kind: "player-key" });
  assert.deepEqual(classifyGatewayRequest("OPTIONS", "/api/player/key"), { kind: "player-key" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/player/status"), { kind: "invalid" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/player/m3u8"), { kind: "invalid" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/player/classic"), { kind: "invalid" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/player/admin"), { kind: "invalid" });
  assert.deepEqual(classifyGatewayRequest("OPTIONS", "/api/lyrics"), { kind: "collector" }, "预检也交给 collector 现判来源");
  assert.deepEqual(classifyGatewayRequest("PUT", "/api/dev/override/api/status/listening"), { kind: "invalid" }, "生产网关不转发假数据注入");
  assert.deepEqual(classifyGatewayRequest("GET", "/api/dev/overrides"), { kind: "invalid" });
  assert.deepEqual(classifyGatewayRequest("POST", "/api/chat"), { kind: "ai" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/chat/usage"), { kind: "ai" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/build/status"), { kind: "ai" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/build/issue"), { kind: "ai" });
  assert.deepEqual(classifyGatewayRequest("POST", "/api/build/webhook"), { kind: "ai" });
  assert.deepEqual(classifyGatewayRequest("GET", "/api/version"), { kind: "render" });
});

test("网关 429 限流响应为白名单跨域附带 CORS 与 Retry-After 暴露头", async () => {
  const env = { ALLOWED_ORIGINS: "https://lyjw131.com,https://lyjw.me,https://dev.lyjw.me" };
  const allowed = gatewayRateLimitResponse(
    new Request("https://lyjw.me/api/player/key?adamId=1&uri=skd://x", {
      headers: { Origin: "https://lyjw131.com" },
    }),
    env,
    5,
  );
  assert.equal(allowed.status, 429);
  assert.equal(allowed.headers.get("Access-Control-Allow-Origin"), "https://lyjw131.com");
  assert.equal(allowed.headers.get("Vary"), "Origin");
  assert.equal(allowed.headers.get("Retry-After"), "5");
  assert.equal(allowed.headers.get("Access-Control-Expose-Headers"), "Retry-After");
  assert.equal(allowed.headers.get("Cache-Control"), NO_STORE);
  assert.deepEqual(await allowed.json(), { code: 429, msg: "Too many requests" });

  const foreign = gatewayRateLimitResponse(
    new Request("https://lyjw.me/api/player/key?adamId=1&uri=skd://x", {
      headers: { Origin: "https://evil.example" },
    }),
    env,
    15,
  );
  assert.equal(foreign.status, 429);
  assert.equal(foreign.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal(foreign.headers.get("Retry-After"), "15");
});

test("/img 只放行内容地址键", () => {
  const key = `${"a".repeat(64)}.webp`;
  assert.deepEqual(classifyGatewayRequest("GET", `/img/${key}`), { kind: "image-object" });
  assert.equal(classifyGatewayRequest("GET", "/img/short.webp").kind, "invalid");
  assert.equal(classifyGatewayRequest("GET", "/img/ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789.webp").kind, "invalid");
  assert.equal(classifyGatewayRequest("GET", `/img/${"a".repeat(64)}.exe`).kind, "invalid");
  assert.equal(classifyGatewayRequest("GET", `/img/${"a".repeat(63)}`).kind, "invalid");
  assert.equal(classifyGatewayRequest("GET", `/img/${"a".repeat(64)}-zh.av1.mp4`).kind, "image-object");
  for (const key of [`${"a".repeat(64)}.mp4`, `${"a".repeat(64)}-fr.av1.mp4`, `${"a".repeat(64)}-zh.h264.mp4`, `${"a".repeat(64)}-zh.av1.webp`]) {
    assert.equal(classifyGatewayRequest("GET", `/img/${key}`).kind, "invalid", key);
  }
});

test("原始 /img 回源请求剥掉查询串，只带条件头进缓存入口", () => {
  const key = `${"b".repeat(64)}.mp3`;
  const incoming = new Request(`https://lyjw.me/img/${key}?v=1&session=abc`, {
    headers: {
      Range: "bytes=0-1023",
      "If-None-Match": '"etag"',
      Cookie: "session=secret",
      Authorization: "Bearer token",
    },
  });
  const loopback = imageObjectRequest(incoming);
  assert.equal(loopback.url, `https://lyjw.me/img/${key}`);
  assert.equal(loopback.headers.get("range"), "bytes=0-1023");
  assert.equal(loopback.headers.get("if-none-match"), '"etag"');
  assert.equal(loopback.headers.get("cookie"), null);
  assert.equal(loopback.headers.get("authorization"), null);
});

test("原始 /img 对象头：只有命中对象才有 immutable，元数据完整", () => {
  const headers = imageObjectHeaders({
    httpEtag: '"etag-value"',
    size: 1234,
    writeHttpMetadata(h) {
      h.set("Content-Type", "audio/mpeg");
    },
  });
  assert.equal(headers.get("Cache-Control"), IMMUTABLE_ASSET_CACHE_CONTROL);
  assert.equal(headers.get("ETag"), '"etag-value"');
  assert.equal(headers.get("Content-Length"), "1234");
  assert.equal(headers.get("Content-Type"), "audio/mpeg");
  assert.equal(headers.get("Accept-Ranges"), "bytes");
});

test("/img 的 Range：只认单段，越界不可满足，换算成 206 的 Content-Range 与分段长度", () => {
  assert.deepEqual(parseByteRange("bytes=100-149"), { offset: 100, length: 50 });
  assert.deepEqual(parseByteRange("bytes=900-"), { offset: 900 });
  assert.deepEqual(parseByteRange("bytes=-200"), { suffix: 200 });
  for (const ignored of [null, "", "bytes=-", "bytes=5-1", "bytes=0-1,4-5", "items=0-1"]) {
    assert.equal(parseByteRange(ignored), null);
  }

  assert.deepEqual(imageObjectPart({ offset: 100, length: 50 }, 1000), { offset: 100, length: 50 });
  assert.deepEqual(imageObjectPart({ offset: 900 }, 1000), { offset: 900, length: 100 });
  assert.deepEqual(imageObjectPart({ offset: 990, length: 50 }, 1000), { offset: 990, length: 10 });
  assert.deepEqual(imageObjectPart({ suffix: 200 }, 1000), { offset: 800, length: 200 });
  assert.deepEqual(imageObjectPart({ suffix: 5000 }, 1000), { offset: 0, length: 1000 });
  assert.equal(imageObjectPart({ offset: 1000 }, 1000), null);
  assert.equal(imageObjectPart({ suffix: 0 }, 1000), null);

  const headers = imageObjectHeaders(
    { httpEtag: '"e"', size: 1000, writeHttpMetadata() {} },
    { offset: 100, length: 50 },
  );
  assert.equal(headers.get("Content-Range"), "bytes 100-149/1000");
  assert.equal(headers.get("Content-Length"), "50");
  assert.equal(headers.get("Accept-Ranges"), "bytes");
});

test("静态资源层按 _headers 出缓存头：/assets 与 explainer 哈希资源 immutable，/sw.js 不缓存", () => {
  const rules = readFileSync(new URL("../../public/_headers", import.meta.url), "utf8");
  assert.ok(rules.includes(`/assets/*\n  Cache-Control: ${IMMUTABLE_ASSET_CACHE_CONTROL}\n`));
  assert.ok(rules.includes(`/explainer/a/*\n  Cache-Control: ${IMMUTABLE_ASSET_CACHE_CONTROL}\n`));
  assert.ok(rules.includes("/sw.js\n  Content-Type: application/javascript; charset=utf-8\n  Cache-Control: no-cache, no-store, must-revalidate\n"));
});

test("渲染分类区分首页文档、根数据与其他路由", () => {
  assert.equal(classifyRenderRequest("/"), "home-document");
  assert.equal(classifyRenderRequest("/_.data"), "home-data");
  assert.equal(classifyRenderRequest("/.data"), "home-data");
  assert.equal(classifyRenderRequest("/api/version"), "other");
  assert.equal(classifyRenderRequest("/github-callback"), "other");
  assert.equal(classifyRenderRequest("/local/charging"), "other");
  assert.equal(classifyRenderRequest("/other.data"), "other");
});

test("首页 HTML 与根数据才可缓存，SSR 错误一律 no-store", () => {
  assert.deepEqual(renderCacheHeaders("home-document", 200, "text/html; charset=utf-8", null, false), {
    "Cache-Control": HOME_CACHE_CONTROL,
    "Cache-Tag": HOME_CACHE_TAG,
  });
  assert.deepEqual(renderCacheHeaders("home-data", 200, "text/x-script; charset=utf-8", null, false), {
    "Cache-Control": HOME_CACHE_CONTROL,
    "Cache-Tag": HOME_CACHE_TAG,
  });
  assert.deepEqual(renderCacheHeaders("home-data", 200, "text/html", null, false), {
    "Cache-Control": NO_STORE,
  });
  assert.deepEqual(renderCacheHeaders("home-data", 200, "text/x-turbo", null, false), {
    "Cache-Control": NO_STORE,
  });
  assert.deepEqual(renderCacheHeaders("home-document", 200, "text/x-script", null, false), {
    "Cache-Control": NO_STORE,
  });
  assert.deepEqual(renderCacheHeaders("home-document", 500, "text/html", null, false), {
    "Cache-Control": NO_STORE,
  });
  assert.deepEqual(renderCacheHeaders("home-document", 500, "text/html", "public, max-age=3600", false), {
    "Cache-Control": NO_STORE,
  });
  assert.deepEqual(renderCacheHeaders("home-document", 200, "text/html", "public, max-age=3600", true), {
    "Cache-Control": NO_STORE,
  });
  assert.equal(
    renderCacheHeaders("home-document", 200, "text/html", "private, max-age=60", false),
    null,
  );
  assert.equal(
    renderCacheHeaders("home-document", 200, "text/html", "no-store", false),
    null,
  );
  assert.deepEqual(renderCacheHeaders("home-document", 200, "application/json", null, false), {
    "Cache-Control": NO_STORE,
  });
  assert.deepEqual(renderCacheHeaders("home-data", 404, "text/x-script", null, false), {
    "Cache-Control": NO_STORE,
  });
  assert.equal(
    renderCacheHeaders("other", 200, "application/rss+xml; charset=utf-8", FEED_CACHE_CONTROL, false),
    null,
  );
  assert.equal(
    renderCacheHeaders("other", 200, "application/json", "public, max-age=0, must-revalidate", false),
    null,
  );
  assert.deepEqual(renderCacheHeaders("other", 200, "text/html", null, false), {
    "Cache-Control": NO_STORE,
  });
});

test("状态快照可缓存并带白名单标签", () => {
  assert.deepEqual(statusSnapshotHeaders("listening", true), {
    "Cache-Control": STATUS_CACHE_CONTROL,
    "Cache-Tag": "page:listening",
  });
  assert.deepEqual(statusSnapshotHeaders(undefined, true), {
    "Cache-Control": STATUS_CACHE_CONTROL,
  });
  assert.deepEqual(statusSnapshotHeaders("listening", false), {
    "Cache-Control": STATUS_DEGRADED_CACHE_CONTROL,
    "Cache-Tag": "page:listening",
  });
  assert.doesNotMatch(STATUS_DEGRADED_CACHE_CONTROL, /stale-/);
});

test("首页后台重建读到的快照不再是过期仍在用的那份", () => {
  for (const control of [STATUS_CACHE_CONTROL, CLOCKED_LAYOUT_STATUS_CACHE_CONTROL]) {
    assert.doesNotMatch(control, /stale-while-revalidate/);
    assert.match(control, /stale-if-error/);
  }
});

test("充电头与充电宝的快照按短期限过期，跟上上报断档与恢复", () => {
  for (const tag of ["charger", "powerbank"]) {
    assert.deepEqual(statusSnapshotHeaders(tag, true), {
      "Cache-Control": CLOCKED_LAYOUT_STATUS_CACHE_CONTROL,
      "Cache-Tag": `page:${tag}`,
    });
  }
  assert.deepEqual(statusSnapshotHeaders("charger", false)["Cache-Control"], STATUS_DEGRADED_CACHE_CONTROL);
});

test("失效标签白名单过滤、去重、空输入", () => {
  assert.deepEqual(filterStatusTags(["listening", "nonsense", "listening", "server"]), [
    "listening",
    "server",
  ]);
  assert.deepEqual(filterStatusTags([]), []);
  assert.deepEqual(filterStatusTags(["home", "api/lyrics", "*"]), []);
});

test("状态信封校验：200 的坏 JSON/坏信封不能当成功快照", () => {
  assert.equal(isPublicStatusEnvelope({ ok: true, data: {} }), true);
  assert.equal(isPublicStatusEnvelope({ ok: true, data: null }), true);
  assert.equal(isPublicStatusEnvelope({ ok: false, error: "Status unavailable" }), true);
  assert.equal(isPublicStatusEnvelope({ ok: true }), false);
  assert.equal(isPublicStatusEnvelope({ ok: false }), false);
  assert.equal(isPublicStatusEnvelope({ ok: "true", data: {} }), false);
  assert.equal(isPublicStatusEnvelope(null), false);
  assert.equal(isPublicStatusEnvelope([]), false);
  assert.equal(isPublicStatusEnvelope("ok"), false);
});
