import assert from "node:assert/strict";
import test from "node:test";
import { FakeStorage, installTestStorage } from "@shared/testing/fake-storage";
import { withRequestState } from "@shared/request-state";
import { INGEST_SOURCES, prepareIngest } from "@shared/ingest/prepare";
import type { PreparedQuestReport } from "@shared/ingest/quest";
import { questMirror, questNow, QUEST_STALE_MS, type QuestPlaying, type QuestPresence } from "@shared/quest";
import { commitPreparedIngest } from "./ingest-handlers";
import { collectIngestEffects } from "./ingest-effects";

const NOW = 1_800_000_000_000;
const game: QuestPlaying = {
  name: "Beat Saber",
  platform: "meta_quest",
  details: null,
  state: null,
  startedAt: NOW,
  applicationId: "123",
  parentApplicationId: null,
  largeImageUrl: null,
};
const inSong: QuestPlaying = { ...game, details: "Isolated Saber", state: "ExpertPlus" };
const report = (observedAt = NOW, playing: QuestPlaying | null = game, receivedAt = observedAt): PreparedQuestReport => ({
  source: "quest",
  receivedAt,
  presence: { observedAt, receivedAt, playing },
});

test("Quest HTTP prepare is retired: quest is absent from INGEST_SOURCES and PreparedQuestReport is core-internal", async () => {
  assert.equal(INGEST_SOURCES.has("quest"), false);
  await assert.rejects(
    prepareIngest("quest", { version: 1, presence: { observedAt: NOW, playing: game } }, NOW),
    /Unknown ingest source/,
  );
  const command = report();
  assert.deepEqual(structuredClone(command), command);
  assert.equal(command.source, "quest");
  assert.equal("discordStatus" in command.presence, false);
});

test("Quest commit persists heartbeats, keeps playing across song end until app exit, ignores old reports and only pushes state changes", async () => {
  installTestStorage(new FakeStorage());
  try {
    const commit = (command: PreparedQuestReport) => withRequestState(() =>
      collectIngestEffects(() => commitPreparedIngest(command)),
    );
    const tagsOf = (result: Awaited<ReturnType<typeof commit>>) => result.effects.flatMap((x) => (x.kind === "tags" ? x.tags : []));

    const first = await commit(report(NOW, game));
    assert.equal(first.ok, true);
    assert.equal(first.effects.filter((x) => x.kind === "event").length, 1);
    assert.deepEqual(tagsOf(first), ["quest-now"], "应用进前台：首页的卡片要出现");

    const heartbeat = await commit(report(NOW + 20_000, game));
    assert.equal(heartbeat.effects.length, 0, "前台心跳不重复推送或失效首屏");
    assert.equal((await questMirror.get())?.observedAt, NOW + 20_000);

    const songStarted = await commit(report(NOW + 40_000, inSong));
    assert.equal(songStarted.effects.filter((x) => x.kind === "event").length, 1);
    assert.deepEqual(tagsOf(songStarted), [], "进曲仍在玩：只推内容更新，不重刷首屏布局标签");

    // 单曲结束回菜单不等于退出应用：playing 仍为 Beat Saber，首页卡片保持显示。
    const songEnded = await commit(report(NOW + 60_000, game));
    assert.equal(songEnded.effects.filter((x) => x.kind === "event").length, 1);
    assert.deepEqual(tagsOf(songEnded), [], "单曲结束回菜单仍在游戏：不收起首页卡片");
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber");

    await commit(report(NOW, null, NOW + 70_000));
    assert.equal((await questMirror.get())?.playing?.name, "Beat Saber", "旧 observedAt 不覆盖较新状态");

    // 只有应用退后台 / 退出 / 断线清理后 playing 才置空，收起首页卡片。
    const exited = await commit(report(NOW + 80_000, null));
    assert.equal(exited.effects.filter((x) => x.kind === "event").length, 1);
    assert.deepEqual(tagsOf(exited), ["quest-now"], "退出应用：首页的卡片要收起");
    assert.equal((await questMirror.get())?.playing, null);

    const recovered = await commit(report(NOW + 80_000 + QUEST_STALE_MS, game));
    assert.equal(recovered.effects.filter((x) => x.kind === "event").length, 1);
    assert.deepEqual(tagsOf(recovered), ["quest-now"]);
  } finally { installTestStorage(null); }
});

test("Quest current state distinguishes no data, known idle and stale activity without leaking removed fields", () => {
  assert.equal(questNow(null, NOW).available, false);
  const presence: QuestPresence = { observedAt: NOW, receivedAt: NOW, playing: null };
  assert.equal(questNow(presence, NOW).available, true);
  assert.deepEqual(questNow(presence, NOW + QUEST_STALE_MS), { observedAt: NOW, receivedAt: NOW, playing: null, available: false });
  assert.equal(questNow({ ...presence, observedAt: NOW - QUEST_STALE_MS }, NOW).available, false);
  const legacyStored = { ...presence, discordStatus: "online" } as unknown as QuestPresence;
  assert.equal("discordStatus" in questNow(legacyStored, NOW), false, "历史存储里的旧字段不泄露到公开 QuestNow");
});
