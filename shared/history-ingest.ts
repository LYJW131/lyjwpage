import type { ActivityReport } from "@shared/activity";
import type { PlayerEvent } from "@shared/ingest/player";
import type { PlayerDevice } from "@shared/player-store";
import type { ParsedAgentLimits } from "@shared/agent-limits-parse";
import type { ReportedWorkouts, ServerStatus } from "@shared/types";

export interface HistoryStatement {
  bind(...values: unknown[]): HistoryStatement;
}
export interface HistoryDb {
  prepare(sql: string): HistoryStatement;
  batch(statements: HistoryStatement[]): Promise<unknown>;
}

const SITE_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export function siteDay(at: number): string {
  return SITE_DAY.format(new Date(at));
}

const HOUR_MS = 60 * 60 * 1000;

const UPSERT_WORKOUT = `INSERT INTO workouts(id, activity_type, started_at, ended_at, seconds_from_gmt, duration_s,
    distance_m, energy_kcal, avg_hr_bpm, max_hr_bpm, elevation_m, indoor, received_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET activity_type = excluded.activity_type, started_at = excluded.started_at,
    ended_at = excluded.ended_at, seconds_from_gmt = excluded.seconds_from_gmt, duration_s = excluded.duration_s,
    distance_m = excluded.distance_m, energy_kcal = excluded.energy_kcal, avg_hr_bpm = excluded.avg_hr_bpm,
    max_hr_bpm = excluded.max_hr_bpm, elevation_m = excluded.elevation_m, indoor = excluded.indoor,
    received_at = excluded.received_at
  WHERE excluded.received_at >= workouts.received_at`;

export function workoutStatements(db: HistoryDb, payload: ReportedWorkouts): HistoryStatement[] {
  return payload.items.map((item) => db.prepare(UPSERT_WORKOUT).bind(
    item.id,
    item.activityType,
    item.startedAt,
    item.endedAt,
    item.secondsFromGMT,
    item.durationSeconds,
    item.distanceMeters,
    item.activeEnergyKcal,
    item.averageHeartRateBpm,
    item.maximumHeartRateBpm,
    item.elevationAscendedMeters,
    item.indoor == null ? null : item.indoor ? 1 : 0,
    payload.pushedAt,
  ));
}

const UPSERT_ACTIVITY_DAY = `INSERT INTO activity_days(date, seconds_from_gmt, move_kcal, move_goal_kcal,
    exercise_minutes, exercise_goal_minutes, stand_hours, stand_goal_hours, steps, distance_m, flights_climbed, received_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(date) DO UPDATE SET seconds_from_gmt = excluded.seconds_from_gmt, move_kcal = excluded.move_kcal,
    move_goal_kcal = excluded.move_goal_kcal, exercise_minutes = excluded.exercise_minutes,
    exercise_goal_minutes = excluded.exercise_goal_minutes, stand_hours = excluded.stand_hours,
    stand_goal_hours = excluded.stand_goal_hours, steps = excluded.steps, distance_m = excluded.distance_m,
    flights_climbed = excluded.flights_climbed, received_at = excluded.received_at
  WHERE excluded.received_at >= activity_days.received_at`;

export function activityDayStatements(db: HistoryDb, report: ActivityReport): HistoryStatement[] {
  const current = report.current;
  if (!current) return [];
  const rings = current.activity;
  return [db.prepare(UPSERT_ACTIVITY_DAY).bind(
    rings.date,
    rings.secondsFromGMT,
    rings.moveKcal,
    rings.moveGoalKcal,
    rings.exerciseMinutes,
    rings.exerciseGoalMinutes,
    rings.standHours,
    rings.standGoalHours,
    rings.steps,
    rings.distanceMeters,
    rings.flightsClimbed,
    current.receivedAt,
  )];
}

const UPSERT_LIMIT = `INSERT INTO limit_snapshots(date, agent, limit_key, label, limit_group, window_minutes,
    used_percent, resets_at, plan, received_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(date, agent, limit_key) DO UPDATE SET label = excluded.label, limit_group = excluded.limit_group,
    window_minutes = excluded.window_minutes, used_percent = excluded.used_percent, resets_at = excluded.resets_at,
    plan = excluded.plan, received_at = excluded.received_at
  WHERE excluded.received_at >= limit_snapshots.received_at`;

const UPSERT_LIMIT_HOUR = `INSERT INTO limit_hours(agent, limit_key, hour_at, window_minutes, used_percent, resets_at, received_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(agent, limit_key, hour_at) DO UPDATE SET window_minutes = excluded.window_minutes,
    used_percent = excluded.used_percent, resets_at = excluded.resets_at, received_at = excluded.received_at
  WHERE excluded.received_at >= limit_hours.received_at`;

// 一行是某限额在一个 UTC 整点内的最后一次读数；状态核心从 StateHub 归档时按行写，日表取当天最晚的那行。
export type LimitHourRow = {
  agent: string;
  key: string;
  hourAt: number;
  label: string | null;
  group: string | null;
  windowMinutes: number | null;
  usedPercent: number;
  resetsAt: number | null;
  plan: string | null;
  receivedAt: number;
};

export function limitHourRows(limits: ParsedAgentLimits, receivedAt: number): LimitHourRow[] {
  const hourAt = Math.floor(receivedAt / HOUR_MS) * HOUR_MS;
  return limits.agents.flatMap((row) => {
    if (row.accounts?.length) {
      return row.accounts.flatMap((account) =>
        account.limits.map((limit) => ({
          agent: row.id,
          key: account.id === "default" ? limit.key : `${account.id}:${limit.key}`,
          hourAt,
          label: account.id === "default" ? limit.label : (limit.label ? `${account.label} · ${limit.label}` : account.label),
          group: limit.group,
          windowMinutes: limit.windowMinutes,
          usedPercent: limit.usedPercent,
          resetsAt: limit.resetsAt,
          plan: account.plan?.tier ?? null,
          receivedAt,
        })),
      );
    }
    return row.limits.map((limit) => ({
      agent: row.id,
      key: limit.key,
      hourAt,
      label: limit.label,
      group: limit.group,
      windowMinutes: limit.windowMinutes,
      usedPercent: limit.usedPercent,
      resetsAt: limit.resetsAt,
      plan: row.plan?.tier ?? null,
      receivedAt,
    }));
  });
}

export function limitStatements(db: HistoryDb, rows: readonly LimitHourRow[]): HistoryStatement[] {
  return rows.flatMap((row) => [
    db.prepare(UPSERT_LIMIT).bind(
      siteDay(row.receivedAt),
      row.agent,
      row.key,
      row.label,
      row.group,
      row.windowMinutes,
      row.usedPercent,
      row.resetsAt,
      row.plan,
      row.receivedAt,
    ),
    db.prepare(UPSERT_LIMIT_HOUR).bind(
      row.agent,
      row.key,
      row.hourAt,
      row.windowMinutes,
      row.usedPercent,
      row.resetsAt,
      row.receivedAt,
    ),
  ]);
}

const UPSERT_SERVER_HOUR = `INSERT INTO server_hours(host, hour_at, samples, cpu_percent_sum, cpu_percent_max,
    load1_sum, load1_max, memory_used_bytes_sum, memory_total_bytes, rx_bytes_per_sec_max, tx_bytes_per_sec_max,
    traffic_cycle_start, traffic_rx_bytes, traffic_tx_bytes, uptime_seconds, last_observed_at)
  VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(host, hour_at) DO UPDATE SET samples = samples + 1,
    cpu_percent_sum = cpu_percent_sum + excluded.cpu_percent_sum,
    cpu_percent_max = MAX(cpu_percent_max, excluded.cpu_percent_max),
    load1_sum = load1_sum + excluded.load1_sum,
    load1_max = MAX(load1_max, excluded.load1_max),
    memory_used_bytes_sum = memory_used_bytes_sum + excluded.memory_used_bytes_sum,
    memory_total_bytes = excluded.memory_total_bytes,
    rx_bytes_per_sec_max = MAX(rx_bytes_per_sec_max, excluded.rx_bytes_per_sec_max),
    tx_bytes_per_sec_max = MAX(tx_bytes_per_sec_max, excluded.tx_bytes_per_sec_max),
    traffic_cycle_start = excluded.traffic_cycle_start,
    traffic_rx_bytes = excluded.traffic_rx_bytes,
    traffic_tx_bytes = excluded.traffic_tx_bytes,
    uptime_seconds = excluded.uptime_seconds,
    last_observed_at = excluded.last_observed_at
  WHERE excluded.last_observed_at > server_hours.last_observed_at`;

// 拒绝乱序旧样本是去重的代价：未逐条记账时，无法将旧样本与重放区分。
export function serverHourStatements(db: HistoryDb, status: ServerStatus): HistoryStatement[] {
  const hourAt = Math.floor(status.observedAt / HOUR_MS) * HOUR_MS;
  return [db.prepare(UPSERT_SERVER_HOUR).bind(
    status.hostname,
    hourAt,
    status.cpuUsagePercent,
    status.cpuUsagePercent,
    status.load1,
    status.load1,
    status.memoryUsedBytes,
    status.memoryTotalBytes,
    status.networkRxBytesPerSec,
    status.networkTxBytesPerSec,
    status.traffic?.cycleStart ?? null,
    status.traffic?.rxBytes ?? null,
    status.traffic?.txBytes ?? null,
    Math.round(status.uptimeSeconds),
    status.observedAt,
  )];
}

// 主键按来源与事件自身的时刻、名称、曲目：exporter 遇到 503 会整批重发，重发的行原样忽略。
const INSERT_LISTENING_EVENT = `INSERT OR IGNORE INTO listening_events(source, time_unix_nano, event, track_id, occurred_at,
    track_name, artist_name, album_name, duration_ms, position_ms, heard_ms, service_name, service_version, attributes, received_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export function playerEventStatements(db: HistoryDb, device: PlayerDevice, events: PlayerEvent[], receivedAt: number): HistoryStatement[] {
  return events.map((event) => db.prepare(INSERT_LISTENING_EVENT).bind(
    device,
    event.timeUnixNano,
    event.event,
    event.trackId,
    event.occurredAt,
    event.trackName,
    event.artistName,
    event.albumName,
    event.durationMs,
    event.positionMs,
    event.heardMs,
    event.serviceName,
    event.serviceVersion,
    JSON.stringify(event.attributes),
    receivedAt,
  ));
}

export async function runHistory(db: HistoryDb, statements: HistoryStatement[]): Promise<void> {
  if (!statements.length) return;
  await db.batch(statements);
}
