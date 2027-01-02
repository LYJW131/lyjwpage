import assert from "node:assert/strict";
import test from "node:test";

import type { RoomBroadcastMessage } from "@shared/beatsaber-protocol";
import { questMirror } from "@shared/quest";
import { installTestStorage } from "@shared/testing/fake-storage";

import { PUBLISHER_SILENCE_MS, REANNOUNCE_SETTLE_MS, RECONNECT_GRACE_MS } from "./beatsaber-lifecycle";
import { createBeatSaberHarness, sessionStartMsg } from "./testing/beatsaber-harness";

for (const cause of ["background", "grace", "silence", "menu-alarm", "menu-heartbeat"] as const) {
  test(`房间休眠后 ${cause} 仅向在线观众通知一次退场`, async () => {
    const h = createBeatSaberHarness();
    installTestStorage(h.stateStorage);
    try {
      let room = h.makeController();
      const viewer = h.addSocket("viewer");
      const publisher = h.addSocket("publisher");
      const presence = (active: boolean) => JSON.stringify({ type: "presence", data: { active } });
      await room.onWatchConnect(viewer);
      await room.onIngestConnect(publisher);
      await room.onMessage(publisher, presence(true));
      await room.onMessage(publisher, sessionStartMsg("cold-exit", h.now()));
      await room.onMessage(publisher, JSON.stringify({
        type: "state",
        data: { sessionId: "cold-exit", type: "pause", songTime: 5, atMs: h.now() },
      }));
      await h.flush();
      room = h.makeController();
      if (cause === "background") {
        await room.onMessage(publisher, presence(false));
      } else if (cause === "grace") {
        await room.onClose(publisher, 1006);
        h.advance(RECONNECT_GRACE_MS + 1);
      } else if (cause === "silence") {
        h.advance(PUBLISHER_SILENCE_MS + 1);
      } else {
        await room.onMessage(publisher, presence(true));
        assert.equal(publisher.closeCode, 1012);
        const reconnected = h.addSocket("publisher");
        await room.onIngestConnect(reconnected);
        await room.onMessage(reconnected, presence(true));
        h.advance(REANNOUNCE_SETTLE_MS + 1);
        if (cause === "menu-heartbeat") await room.onMessage(reconnected, presence(true));
      }
      await room.onAlarm();
      await h.flush();
      await h.makeController().onAlarm();
      await h.flush();
      const ends = (viewer.sentJson as RoomBroadcastMessage[]).flatMap((message) =>
        message.type === "state" && message.data.status === "ended" ? [message.data.event] : [],
      );
      assert.deepEqual(ends.map(({ sessionId, type, reason }) => [sessionId, type, reason]), [["cold-exit", "end", "quit"]]);
      assert.equal(viewer.sentBinary.length, 0);
      const playing = (await questMirror.get())?.playing;
      if (cause.startsWith("menu")) {
        assert.equal(playing?.name, "Beat Saber");
        assert.equal(playing.details, null);
      } else {
        assert.equal(playing, null);
      }
    } finally {
      installTestStorage(null);
    }
  });
}
