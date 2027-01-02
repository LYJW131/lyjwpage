import assert from "node:assert/strict";
import test from "node:test";

import {
  BEATSABER_PACK_MANIFEST_KEY,
  MAX_BEATSABER_PACK_BYTES,
  beatSaberPackObjectKey,
  type BeatSaberPackManifest,
} from "@shared/beatsaber-packs";
import { buildSampleBeatSaberPack, buildTestZip } from "@shared/testing/beatsaber-pack-zip";

import {
  handleBeatSaberPacksRequest,
  isAllowedBeatSaverDownloadUrl,
  readBoundedPackBytes,
} from "./beatsaber-packs";
import { ALL, DEPLOYER, MAC_ONLY, QUEST_ONLY, json, jwt, world } from "./testing/world";

interface StoredEntry {
  bytes: Uint8Array;
  etag: string;
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
}

class MemoryR2Bucket {
  readonly objects = new Map<string, StoredEntry>();
  private version = 0;
  private failNextConditionalPuts = 0;

  failNextManifestCas(count: number): void {
    this.failNextConditionalPuts = count;
  }

  private toR2Object(key: string, entry: StoredEntry): R2Object {
    return {
      key,
      version: entry.etag,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      uploaded: new Date(1_770_000_000_000),
      httpMetadata: entry.httpMetadata,
      customMetadata: entry.customMetadata,
      checksums: { toJSON: () => ({}) },
      storageClass: "Standard",
      writeHttpMetadata(headers: Headers) {
        if (entry.httpMetadata?.contentType) headers.set("content-type", entry.httpMetadata.contentType);
      },
    } as unknown as R2Object;
  }

  async head(key: string): Promise<R2Object | null> {
    const entry = this.objects.get(key);
    return entry ? this.toR2Object(key, entry) : null;
  }

  async get(key: string): Promise<R2ObjectBody | null> {
    const entry = this.objects.get(key);
    if (!entry) return null;
    const copy = new Uint8Array(entry.bytes);
    const meta = this.toR2Object(key, entry);
    return {
      ...meta,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(copy);
          controller.close();
        },
      }),
      bodyUsed: false,
      async arrayBuffer() { return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength); },
      async bytes() { return new Uint8Array(copy); },
      async text() { return new TextDecoder().decode(copy); },
      async json<T>() { return JSON.parse(new TextDecoder().decode(copy)) as T; },
      async blob() { return new Blob([copy]); },
    } as unknown as R2ObjectBody;
  }

  async put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions,
  ): Promise<R2Object | null> {
    const onlyIf = options?.onlyIf as R2Conditional | undefined;
    const current = this.objects.get(key);
    if (onlyIf) {
      if (this.failNextConditionalPuts > 0) {
        this.failNextConditionalPuts -= 1;
        return null;
      }
      if (onlyIf.etagDoesNotMatch === "*" && current !== undefined) return null;
      if (onlyIf.etagMatches !== undefined && current?.etag !== onlyIf.etagMatches) return null;
    }

    let bytes: Uint8Array;
    if (typeof value === "string") {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof Uint8Array) {
      bytes = new Uint8Array(value);
    } else if (ArrayBuffer.isView(value)) {
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value).slice();
    } else if (value === null) {
      bytes = new Uint8Array();
    } else {
      throw new Error("Unsupported test value type");
    }

    const etag = `etag-${++this.version}`;
    const entry: StoredEntry = {
      bytes,
      etag,
      httpMetadata: options?.httpMetadata as R2HTTPMetadata | undefined,
      customMetadata: options?.customMetadata,
    };
    this.objects.set(key, entry);
    return this.toR2Object(key, entry);
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      this.objects.delete(key);
    }
  }
}

test("鉴权、预览拦截与未绑定 R2 守卫：仅允许 ingest:quest 凭据", async () => {
  const bucket = new MemoryR2Bucket();
  const w = world({ packsBucket: bucket as unknown as R2Bucket });

  assert.equal((await w.send("/api/ingest/quest/packs/manifest", { method: "GET", client: null })).status, 401);
  for (const client of [MAC_ONLY, ALL, DEPLOYER, "unregistered.access"]) {
    assert.equal((await w.send("/api/ingest/quest/packs/manifest", { method: "GET", client })).status, 403, client);
  }

  const noBucket = world();
  assert.equal((await noBucket.send("/api/ingest/quest/packs/manifest", { method: "GET", client: QUEST_ONLY })).status, 503);

  const previous = process.env.PREVIEW_WORKER;
  process.env.PREVIEW_WORKER = "true";
  try {
    const refused = await w.send("/api/ingest/quest/packs/manifest", { method: "GET", client: QUEST_ONLY });
    assert.equal(refused.status, 403);
    assert.deepEqual(await json(refused), { ok: false, error: "预览 Worker 不接收上报" });
  } finally {
    if (previous === undefined) delete process.env.PREVIEW_WORKER; else process.env.PREVIEW_WORKER = previous;
  }
});

test("完整曲库包生命周期：空 manifest、PUT 校验与 CAS 重试、HEAD/GET、幂等更新与 DELETE 墓碑", async () => {
  const bucket = new MemoryR2Bucket();
  const w = world({ packsBucket: bucket as unknown as R2Bucket });
  const sample = buildSampleBeatSaberPack({ songName: "Idol", artist: "YOASOBI", mapper: "MapperA" });

  // 初始 manifest 为空且带 no-store。
  const emptyRes = await w.send("/api/ingest/quest/packs/manifest", { method: "GET", client: QUEST_ONLY });
  assert.equal(emptyRes.status, 200);
  assert.equal(emptyRes.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await json(emptyRes), { version: 1, updatedAtMs: 0, items: {}, deleted: {} });

  // 未上传前 HEAD/GET 返回 404。
  assert.equal((await w.send(`/api/ingest/quest/packs/${sample.hash}`, { method: "HEAD", client: QUEST_ONLY })).status, 404);
  assert.equal((await w.send(`/api/ingest/quest/packs/${sample.hash}`, { method: "GET", client: QUEST_ONLY })).status, 404);

  // 非法哈希与方法返回 400 / 405。
  assert.equal((await w.send("/api/ingest/quest/packs/not-a-hash", { method: "HEAD", client: QUEST_ONLY })).status, 400);
  assert.equal((await w.send("/api/ingest/quest/packs/manifest", { method: "POST", client: QUEST_ONLY })).status, 405);

  // 哈希不匹配或无效 ZIP 被 400 拒绝，不写入 R2。
  const wrongHash = "f".repeat(40);
  const mismatch = await w.send(`/api/ingest/quest/packs/${wrongHash}`, {
    method: "PUT",
    client: QUEST_ONLY,
    body: sample.zip as BodyInit,
  });
  assert.equal(mismatch.status, 400);
  assert.equal(bucket.objects.size, 0);

  const badZip = await w.send(`/api/ingest/quest/packs/${sample.hash}`, {
    method: "PUT",
    client: QUEST_ONLY,
    body: new Uint8Array([1, 2, 3, 4]) as BodyInit,
  });
  assert.equal(badZip.status, 400);

  // Content-Length 超 64 MiB 返回 413。
  const tooLargeHeader = await w.send(`/api/ingest/quest/packs/${sample.hash}`, {
    method: "PUT",
    client: QUEST_ONLY,
    headers: { "Content-Length": String(MAX_BEATSABER_PACK_BYTES + 1) },
    body: new Uint8Array([1]) as BodyInit,
  });
  assert.equal(tooLargeHeader.status, 413);

  // 首次 PUT 触发两次 CAS 冲突仍重试成功，返回 201 并清洗目录名。
  bucket.failNextManifestCas(2);
  const created = await w.send(`/api/ingest/quest/packs/${sample.hash.toUpperCase()}`, {
    method: "PUT",
    client: QUEST_ONLY,
    headers: {
      "X-BeatSaber-Folder": "../custom/Idol:Map*",
      "X-BeatSaber-Source": "seed",
    },
    body: sample.zip as BodyInit,
  });
  assert.equal(created.status, 201);
  const createdBody = (await json(created)) as { ok: boolean; data: { hash: string; sizeBytes: number; alreadyExists: boolean; item: { folderName: string; source: string; songName: string } } };
  assert.equal(createdBody.ok, true);
  assert.equal(createdBody.data.hash, sample.hash);
  assert.equal(createdBody.data.sizeBytes, sample.zip.byteLength);
  assert.equal(createdBody.data.alreadyExists, false);
  assert.equal(createdBody.data.item.folderName, "custom Idol Map");
  assert.equal(createdBody.data.item.source, "seed");
  assert.equal(createdBody.data.item.songName, "Idol");

  // HEAD 与 GET 均返回对象与 ETag。
  const headRes = await w.send(`/api/ingest/quest/packs/${sample.hash}`, { method: "HEAD", client: QUEST_ONLY });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("Content-Length"), String(sample.zip.byteLength));
  assert.ok(headRes.headers.get("ETag"));

  const getRes = await w.send(`/api/ingest/quest/packs/${sample.hash}`, { method: "GET", client: QUEST_ONLY });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("Content-Type"), "application/zip");
  assert.equal(getRes.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(new Uint8Array(await getRes.arrayBuffer()), sample.zip);

  // 重复 PUT 返回 200 + alreadyExists: true。
  const repeat = await w.send(`/api/ingest/quest/packs/${sample.hash}`, {
    method: "PUT",
    client: QUEST_ONLY,
    body: sample.zip as BodyInit,
  });
  assert.equal(repeat.status, 200);
  const repeatBody = (await json(repeat)) as { data: { alreadyExists: boolean; item: { source: string; folderName: string } } };
  assert.equal(repeatBody.data.alreadyExists, true);
  assert.equal(repeatBody.data.item.source, "quest");
  assert.equal(repeatBody.data.item.folderName, "Idol - MapperA");

  // DELETE 删除 R2 对象并写入 deleted 墓碑。
  const delRes = await w.send(`/api/ingest/quest/packs/${sample.hash}`, { method: "DELETE", client: QUEST_ONLY });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await json(delRes), { ok: true, data: { hash: sample.hash, deleted: true } });
  assert.equal(bucket.objects.has(beatSaberPackObjectKey(sample.hash)), false);

  const afterDel = (await json(await w.send("/api/ingest/quest/packs/manifest", { method: "GET", client: QUEST_ONLY }))) as BeatSaberPackManifest;
  assert.equal(afterDel.items[sample.hash], undefined);
  assert.ok(afterDel.deleted[sample.hash]?.deletedAtMs > 0);

  // 重新上传同一哈希自动移除 deleted 墓碑。
  const reupload = await w.send(`/api/ingest/quest/packs/${sample.hash}`, {
    method: "PUT",
    client: QUEST_ONLY,
    body: sample.zip as BodyInit,
  });
  assert.equal(reupload.status, 201);
  const afterReupload = (await json(await w.send("/api/ingest/quest/packs/manifest", { method: "GET", client: QUEST_ONLY }))) as BeatSaberPackManifest;
  assert.ok(afterReupload.items[sample.hash]);
  assert.equal(afterReupload.deleted[sample.hash], undefined);

  // CAS 连续 5 次冲突返回 409。
  bucket.failNextManifestCas(5);
  const conflict = await w.send(`/api/ingest/quest/packs/${sample.hash}`, { method: "DELETE", client: QUEST_ONLY });
  assert.equal(conflict.status, 409);
  assert.ok(bucket.objects.has(BEATSABER_PACK_MANIFEST_KEY));
});

test("BeatSaver 导入：按 id/hash 下载验哈希、命中已存在跳过下载，且严格阻断 SSRF 主机与重定向", async () => {
  assert.equal(isAllowedBeatSaverDownloadUrl("https://r2cdn.beatsaver.com/abc.zip"), true);
  assert.equal(isAllowedBeatSaverDownloadUrl("https://beatsaver.com/cdn/abc.zip"), true);
  assert.equal(isAllowedBeatSaverDownloadUrl("http://r2cdn.beatsaver.com/abc.zip"), false);
  assert.equal(isAllowedBeatSaverDownloadUrl("https://evilbeatsaver.com/abc.zip"), false);
  assert.equal(isAllowedBeatSaverDownloadUrl("https://beatsaver.com@evil.invalid/abc.zip"), false);
  assert.equal(isAllowedBeatSaverDownloadUrl("https://169.254.169.254/latest/meta-data/"), false);

  const bucket = new MemoryR2Bucket();
  const w = world({ packsBucket: bucket as unknown as R2Bucket });
  const sample = buildSampleBeatSaberPack({ songName: "Racing Into The Night", artist: "YOASOBI", mapper: "Joetastic" });
  const token = await jwt(QUEST_ONLY);

  let downloadCalls = 0;
  const fakeFetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://api.beatsaver.com/maps/id/1a2b3") {
      return new Response(JSON.stringify({
        id: "1a2b3",
        metadata: { songName: "Racing Into The Night", songAuthorName: "YOASOBI", levelAuthorName: "Joetastic" },
        versions: [{ hash: sample.hash.toUpperCase(), downloadURL: `https://r2cdn.beatsaver.com/${sample.hash}.zip` }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === `https://r2cdn.beatsaver.com/${sample.hash}.zip`) {
      downloadCalls += 1;
      return new Response(sample.zip as BodyInit, { status: 200, headers: { "Content-Type": "application/zip" } });
    }
    if (url === "https://api.beatsaver.com/maps/id/ssrf1") {
      return new Response(JSON.stringify({
        id: "ssrf1",
        versions: [{ hash: sample.hash, downloadURL: "https://internal.local/evil.zip" }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "https://api.beatsaver.com/maps/id/ssrf2") {
      return new Response(JSON.stringify({
        id: "ssrf2",
        versions: [{ hash: sample.hash, downloadURL: "https://r2cdn.beatsaver.com/redir.zip" }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "https://r2cdn.beatsaver.com/redir.zip") {
      return new Response(null, { status: 302, headers: { Location: "https://127.0.0.1/secret" } });
    }
    if (url === "https://api.beatsaver.com/maps/id/badhash") {
      return new Response(JSON.stringify({
        id: "badhash",
        versions: [{ hash: "1".repeat(40), downloadURL: "https://r2cdn.beatsaver.com/bad.zip" }],
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (url === "https://r2cdn.beatsaver.com/bad.zip") {
      return new Response(sample.zip as BodyInit, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const callImport = (payload: unknown) =>
    handleBeatSaberPacksRequest(
      new Request("https://ingest.homepage.lyjw.llc/api/ingest/quest/packs/import", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Cf-Access-Jwt-Assertion": token,
        },
        body: JSON.stringify(payload),
      }),
      w.env,
      { fetch: fakeFetch, now: () => 1_770_000_000_500 },
    );

  // SSRF 主机与跨主机重定向全部被 400 拦截。
  assert.equal((await callImport({ id: "ssrf1" })).status, 400);
  assert.equal((await callImport({ id: "ssrf2" })).status, 400);
  // 上游 ZIP 哈希与声明不符返回 400。
  assert.equal((await callImport({ id: "badhash" })).status, 400);
  // 不存在的曲目返回 404。
  assert.equal((await callImport({ id: "404notfound" })).status, 404);
  // 缺少参数或非法参数返回 400。
  assert.equal((await callImport({})).status, 400);
  assert.equal((await callImport({ id: "../evil" })).status, 400);

  // 正常首次导入：下载、验 SHA1、写入 R2 与 manifest、返回 201。
  const imported = await callImport({ id: "1a2b3" });
  assert.equal(imported.status, 201);
  assert.equal(downloadCalls, 1);
  const importedBody = (await json(imported)) as { ok: boolean; data: { hash: string; alreadyExists: boolean; item: { folderName: string; source: string } } };
  assert.equal(importedBody.data.hash, sample.hash);
  assert.equal(importedBody.data.alreadyExists, false);
  assert.equal(importedBody.data.item.folderName, "1a2b3 (Racing Into The Night - Joetastic)");
  assert.equal(importedBody.data.item.source, "beatsaver");

  // 再次导入同一曲目：命中 R2，直接返回 200 alreadyExists: true 且不重复下载。
  const second = await callImport({ id: "1a2b3" });
  assert.equal(second.status, 200);
  assert.equal(downloadCalls, 1);
  assert.equal(((await json(second)) as { data: { alreadyExists: boolean } }).data.alreadyExists, true);
});

test("readBoundedPackBytes 强制有界读取并可处理超过 1 MiB 的大包", async () => {
  const chunk = new Uint8Array(512 * 1024);
  const bigStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(chunk);
      controller.enqueue(chunk);
      controller.enqueue(chunk);
      controller.close();
    },
  });
  const ok = await readBoundedPackBytes(bigStream, 2 * 1024 * 1024);
  assert.equal(ok.byteLength, 3 * 512 * 1024);

  const overStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(100));
      controller.enqueue(new Uint8Array(100));
      controller.close();
    },
  });
  await assert.rejects(readBoundedPackBytes(overStream, 150), /size limit/i);

  // 确认 buildTestZip 空包路径也受限
  const emptyZip = buildTestZip([]);
  assert.ok(emptyZip.byteLength >= 22);
});

test("PUT 解码百分号编码的 X-BeatSaber-Folder 头并保留日文目录名", async () => {
  const bucket = new MemoryR2Bucket();
  const w = world({ packsBucket: bucket as unknown as R2Bucket });
  const sample = buildSampleBeatSaberPack({ songName: "夜に駆ける", artist: "YOASOBI", mapper: "chikinbiskit" });
  const rawFolder = "2698d (夜に駆ける - chikinbiskit)";
  const putRes = await w.send(`/api/ingest/quest/packs/${sample.hash}`, {
    method: "PUT",
    client: QUEST_ONLY,
    headers: { "X-BeatSaber-Folder": encodeURIComponent(rawFolder) },
    body: sample.zip as BodyInit,
  });
  assert.equal(putRes.status, 201);
  const body = (await json(putRes)) as { ok: boolean; data: { item: { folderName: string } } };
  assert.equal(body.data.item.folderName, rawFolder);
});
