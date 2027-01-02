import assert from "node:assert/strict";
import test from "node:test";

import { ALL, DEPLOYER, MAC_ONLY, QUEST_ONLY, json, mac, post, world } from "./testing/world";

test("quest socket: GET + Upgrade websocket with ingest:quest forwards a clean request to StateCore.fetch", async () => {
  const upgraded = { status: 101, webSocket: {} } as unknown as Response;
  const w = world({ coreFetch: () => upgraded });
  const response = await w.send("/api/ingest/quest?room=evil&role=admin&token=leak", {
    method: "GET",
    client: QUEST_ONLY,
    headers: {
      Upgrade: "WebSocket",
      Connection: "Upgrade",
      Origin: "https://evil.example",
      Cookie: "session=secret",
      "CF-Access-Client-Id": "leaked-id",
      "CF-Access-Client-Secret": "leaked-secret",
      "X-Forwarded-For": "192.0.2.9",
      "Sec-WebSocket-Protocol": "custom",
    },
  });
  assert.equal(response, upgraded);
  assert.equal(w.calls.coreFetches.length, 1);
  const [forwarded] = w.calls.coreFetches;
  assert.equal(forwarded?.method, "GET");
  assert.equal(forwarded?.url, "https://core/quest");
  assert.deepEqual([...(forwarded?.headers.entries() ?? [])], [["upgrade", "websocket"]]);
  assert.equal(w.calls.commits.length, 0);
  assert.equal(w.lag.writes, 0);
  assert.equal(w.calls.archived.length, 0);
});

test("quest socket: rejects legacy HTTP POST, non-GET methods, missing/invalid Upgrade, and sub-paths", async () => {
  const w = world();
  for (const method of ["POST", "PUT", "DELETE"]) {
    const refused = await w.send("/api/ingest/quest", {
      method,
      client: QUEST_ONLY,
      ...(method === "POST" ? post({ version: 1, presence: { observedAt: Date.now(), playing: null } }) : {}),
    });
    assert.equal(refused.status, 405, method);
    assert.deepEqual(await json(refused), { ok: false, error: "只接受 GET" });
  }

  const badUpgradeHeaders: Record<string, string>[] = [{}, { Upgrade: "h2c" }, { Upgrade: "http/1.1" }];
  for (const headers of badUpgradeHeaders) {
    const noUpgrade = await w.send("/api/ingest/quest", { method: "GET", client: QUEST_ONLY, headers });
    assert.equal(noUpgrade.status, 426);
    assert.deepEqual(await json(noUpgrade), { ok: false, error: "需要 WebSocket 升级" });
  }

  const subPath = await w.send("/api/ingest/quest/extra", { ...post({}), client: QUEST_ONLY });
  assert.equal(subPath.status, 404);
  assert.deepEqual(await json(subPath), { ok: false, error: "没有这个上报来源：quest/extra" });
  assert.equal(w.calls.coreFetches.length, 0);
  assert.equal(w.calls.commits.length, 0);
});

test("quest socket: Access auth and privilege isolation match ingest:quest only; other sources stay intact", async () => {
  const w = world();
  const upgrade = { Upgrade: "websocket" };

  assert.equal((await w.send("/api/ingest/quest", { method: "GET", client: null, headers: upgrade })).status, 401);
  assert.equal((await w.send("/api/ingest/quest", {
    method: "GET",
    client: null,
    headers: { ...upgrade, authorization: "Bearer retired-secret" },
  })).status, 401);
  assert.equal((await w.send("/api/ingest/quest", {
    method: "GET",
    client: null,
    headers: { ...upgrade, "CF-Access-Client-Id": QUEST_ONLY, "CF-Access-Client-Secret": "unsigned" },
  })).status, 401);

  for (const client of [MAC_ONLY, ALL, DEPLOYER, "unregistered.access"]) {
    const denied = await w.send("/api/ingest/quest", { method: "GET", client, headers: upgrade });
    assert.equal(denied.status, 403, client);
    assert.deepEqual(await json(denied), { ok: false, error: "这把凭据不能做这件事" });
  }

  for (const path of ["/api/ingest/mac", "/api/ingest/agents/otlp", "/api/internal/site-deployed"]) {
    assert.equal((await w.send(path, { ...post({}), client: QUEST_ONLY })).status, 403, path);
  }
  assert.equal(w.calls.coreFetches.length, 0);
  assert.equal(w.calls.commits.length, 0);

  assert.equal((await w.send("/api/ingest/mac", { ...post(mac({})), client: MAC_ONLY })).status, 202);
  assert.equal(w.calls.commits.length, 1);
});

test("quest socket: preview versions refuse WebSocket upgrades before auth or CORE.fetch", async () => {
  const previous = process.env.PREVIEW_WORKER;
  process.env.PREVIEW_WORKER = "true";
  try {
    const w = world();
    const refused = await w.send("/api/ingest/quest", {
      method: "GET",
      client: QUEST_ONLY,
      headers: { Upgrade: "websocket" },
    });
    assert.equal(refused.status, 403);
    assert.deepEqual(await json(refused), { ok: false, error: "预览 Worker 不接收上报" });
    assert.equal(w.calls.coreFetches.length, 0);
  } finally {
    if (previous === undefined) delete process.env.PREVIEW_WORKER; else process.env.PREVIEW_WORKER = previous;
  }
});
