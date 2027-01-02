import assert from "node:assert/strict";
import test from "node:test";

import {
  BEATSABER_LIVE_SOCKET_PATH,
  resolveBeatSaberSocketUrl,
  stripCameraSearchParam,
} from "./beatsaber-socket.ts";

test("Beat Saber 实时地址优先复用 workerUrl 解析后端并支持本地与同源回退", () => {
  assert.equal(BEATSABER_LIVE_SOCKET_PATH, "/api/beatsaber/live");
  assert.equal(
    resolveBeatSaberSocketUrl("https://lyjw.me", "https://lyjw.me"),
    "wss://lyjw.me/api/beatsaber/live",
  );
  assert.equal(
    resolveBeatSaberSocketUrl("http://localhost:8788", "http://localhost:3211"),
    "ws://localhost:8788/api/beatsaber/live",
  );
  assert.equal(
    resolveBeatSaberSocketUrl("http://127.0.0.1:8788/", "http://127.0.0.1:3211"),
    "ws://127.0.0.1:8788/api/beatsaber/live",
  );
  assert.equal(
    resolveBeatSaberSocketUrl(undefined, "https://lyjw.me"),
    "wss://lyjw.me/api/beatsaber/live",
  );
  assert.equal(
    resolveBeatSaberSocketUrl("", "http://localhost:3211"),
    "ws://localhost:3211/api/beatsaber/live",
  );
  assert.equal(resolveBeatSaberSocketUrl(undefined, undefined), null);
  assert.equal(resolveBeatSaberSocketUrl("not-a-url", "invalid"), null);
});

test("URL 中带 cam 参数时剥离 cam 并保留其余参数与 hash", () => {
  assert.equal(stripCameraSearchParam("", "/beatsaber"), null);
  assert.equal(stripCameraSearchParam("?foo=1", "/beatsaber"), null);
  assert.equal(stripCameraSearchParam("?cam=first", "/beatsaber"), "/beatsaber");
  assert.equal(
    stripCameraSearchParam("?cam=first&debug=1", "/beatsaber", "#stage"),
    "/beatsaber?debug=1#stage",
  );
  assert.equal(
    stripCameraSearchParam("?a=1&cam=third&cam=first", "/beatsaber"),
    "/beatsaber?a=1",
  );
});
