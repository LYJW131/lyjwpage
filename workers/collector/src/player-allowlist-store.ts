export type AllowlistSql = {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
};

export type PlayerAllowlistSnapshot = {
  initialized: boolean;
  entries: Record<string, number>;
};

const NUMERIC_ADAM_ID_RE = /^\d{1,20}$/;

export const PLAYER_ALLOWLIST_TTL_MS = 48 * 60 * 60 * 1000;
export const PLAYER_ALLOWLIST_MAX_ENTRIES = 2_000;

export class PlayerAllowlistStore {
  private readonly sql: AllowlistSql;
  private ready = false;

  constructor(sql: AllowlistSql) {
    this.sql = sql;
  }

  private ensureSchema(): void {
    if (this.ready) return;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS player_allowlist (adam_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS player_allowlist_expires_at ON player_allowlist (expires_at)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS player_allowlist_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)",
    );
    this.ready = true;
  }

  record(ids: readonly string[], now = Date.now()): number {
    const valid = new Set<string>();
    for (const raw of ids) {
      const id = raw.trim();
      if (id && id !== "0" && NUMERIC_ADAM_ID_RE.test(id)) valid.add(id);
    }
    if (valid.size === 0) return 0;

    this.ensureSchema();
    this.sql.exec("DELETE FROM player_allowlist WHERE expires_at <= ?", now);

    const targetExpiry = now + PLAYER_ALLOWLIST_TTL_MS;
    for (const id of valid) {
      this.sql.exec(
        "INSERT INTO player_allowlist (adam_id, expires_at) VALUES (?, ?) " +
          "ON CONFLICT(adam_id) DO UPDATE SET expires_at = MAX(expires_at, excluded.expires_at)",
        id,
        targetExpiry,
      );
    }

    this.sql.exec(
      "INSERT INTO player_allowlist_meta (key, value) VALUES ('initialized', 1) " +
        "ON CONFLICT(key) DO UPDATE SET value = 1",
    );

    this.sql.exec(
      "DELETE FROM player_allowlist WHERE adam_id NOT IN (" +
        "SELECT adam_id FROM player_allowlist ORDER BY expires_at DESC LIMIT ?" +
        ")",
      PLAYER_ALLOWLIST_MAX_ENTRIES,
    );

    return valid.size;
  }

  snapshot(now = Date.now()): PlayerAllowlistSnapshot {
    this.ensureSchema();
    const meta = this.sql
      .exec("SELECT value FROM player_allowlist_meta WHERE key = 'initialized'")
      .toArray();
    const initialized = Number(meta[0]?.value) === 1;
    if (!initialized) return { initialized: false, entries: {} };

    const rows = this.sql
      .exec(
        "SELECT adam_id, expires_at FROM player_allowlist WHERE expires_at > ?",
        now,
      )
      .toArray();
    const entries: Record<string, number> = {};
    for (const row of rows) {
      if (typeof row.adam_id === "string" && typeof row.expires_at === "number") {
        entries[row.adam_id] = row.expires_at;
      }
    }
    return { initialized: true, entries };
  }
}
