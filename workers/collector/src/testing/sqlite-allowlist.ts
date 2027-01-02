import { DatabaseSync } from "node:sqlite";

import type { PlayerAllowlistNamespace } from "../player-allowlist";
import { PlayerAllowlistStore, type AllowlistSql } from "../player-allowlist-store";

export function sqliteAllowlistNamespace() {
  const db = new DatabaseSync(":memory:");
  const sql: AllowlistSql = {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const isSelect = /^\s*select\b/i.test(query);
      if (isSelect) {
        const rows = stmt.all(...(bindings as (string | number | null)[])).map((row) => ({ ...row })) as Record<string, unknown>[];
        return { toArray: () => rows };
      }
      stmt.run(...(bindings as (string | number | null)[]));
      return { toArray: () => [] };
    },
  };
  const store = new PlayerAllowlistStore(sql);
  let snapshotCalls = 0;
  let recordCalls = 0;
  const ns: PlayerAllowlistNamespace = {
    getByName: () => ({
      recordPlayableTracks: (ids: string[], now?: number) => {
        recordCalls += 1;
        return store.record(ids, now);
      },
      playerAllowlistSnapshot: (now?: number) => {
        snapshotCalls += 1;
        return store.snapshot(now);
      },
    }),
  };
  return {
    ns,
    store,
    counts: () => ({ snapshotCalls, recordCalls }),
  };
}
