import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { readAppleMusicCredentials } from "@shared/apple-music-auth";
import { CREDENTIAL_KEYS } from "@shared/credentials";

import { installCollectorPorts } from "./ports";
import type { Env } from "./env";
import { bindEnv, unbindEnvForTests } from "./runtime";
import { MemoryKv } from "./testing/memory-kv";

installCollectorPorts();

afterEach(() => {
  unbindEnvForTests();
});

test("the music user token is read from the credentials KV with the reason when absent", async () => {
  const credentials = new MemoryKv();
  bindEnv({ CREDENTIALS: credentials.asKv() } as Env);
  assert.deepEqual(await readAppleMusicCredentials(), { ok: false, reason: "never-pushed" });
  await credentials.put(CREDENTIAL_KEYS.appleMusic, JSON.stringify({ musicUserToken: "user-token", receivedAt: 1 }));
  assert.deepEqual(await readAppleMusicCredentials(), { ok: true, credentials: { musicUserToken: "user-token", receivedAt: 1 } });
});
