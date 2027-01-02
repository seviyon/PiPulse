import type { DatabaseSync } from 'node:sqlite';

/**
 * Ordered schema migrations. Migration N brings a database from
 * `PRAGMA user_version` N-1 to N; each runs in its own transaction.
 * Append new ones — never edit one that has shipped.
 */
const migrations: ((db: DatabaseSync) => void)[] = [
  // 1: the baseline schema. IF NOT EXISTS because databases created before
  // versioning existed already have these tables at user_version 0.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS metrics (
        ts     INTEGER NOT NULL,
        metric TEXT NOT NULL,
        value  REAL,
        PRIMARY KEY (metric, ts)
      );
      CREATE TABLE IF NOT EXISTS metrics_rollup (
        ts         INTEGER NOT NULL,
        metric     TEXT NOT NULL,
        resolution TEXT NOT NULL,
        avg        REAL,
        min        REAL,
        max        REAL,
        PRIMARY KEY (metric, resolution, ts)
      );
    `);
  },
  // 2: rollups record how many samples each bucket averages, so coarser
  // levels can weight finer ones correctly. The old (metric, ts) index
  // duplicated the primary key; the rollup job and pruning query by time
  // across all metrics, which needs ts-leading indexes instead.
  (db) => {
    db.exec(`
      ALTER TABLE metrics_rollup ADD COLUMN count INTEGER NOT NULL DEFAULT 1;
      DROP INDEX IF EXISTS idx_metrics_metric_ts;
      CREATE INDEX idx_metrics_ts ON metrics(ts);
      CREATE INDEX idx_rollup_resolution_ts ON metrics_rollup(resolution, ts);
    `);
  },
  // 3: daily rollups move from UTC days to the server's local days, built
  // from 1-minute rollups, and record in rollup_progress where they stopped
  // (a local day's end depends on the timezone it was cut in, so the newest
  // row can't say). Daily rows that minute data overlaps are dropped and
  // rebuilt on local days; older ones have no finer data left, so they stay
  // on their UTC days rather than being lost.
  //
  // Minute data starts partway through a day (pruning cuts mid-day), so the
  // rebuild takes hourly rows up to where minute data takes over; otherwise,
  // once hourly retention passed, daily history would keep a partial day
  // forever. It starts where the newest kept UTC day ends, so no hour is
  // counted twice, and stops at the last local midnight minute data has
  // reached. If minute data starts in a day that hasn't ended, the rebuild
  // still takes that day's hours before it, and housekeeping merges the
  // rest in at midnight. The day helpers and merge are inlined, not imported
  // from rollup.ts, because a shipped migration must not change behaviour
  // when that does.
  (db) => {
    db.exec(`
      CREATE TABLE rollup_progress (
        resolution TEXT PRIMARY KEY,
        until      INTEGER NOT NULL
      );
    `);
    const MIN = 60_000;
    const HOUR = 60 * MIN;
    const DAY = 24 * HOUR;
    const one = (sql: string) => (db.prepare(sql).get() as { ts: number | null }).ts;
    const setProgress = (until: number) =>
      db.prepare("INSERT INTO rollup_progress (resolution, until) VALUES ('1d', ?)").run(until);

    const firstMinute = one("SELECT MIN(ts) AS ts FROM metrics_rollup WHERE resolution = '1m'");
    if (firstMinute === null) {
      const newestDay = one("SELECT MAX(ts) AS ts FROM metrics_rollup WHERE resolution = '1d'");
      if (newestDay !== null) setProgress(newestDay + DAY);
      return;
    }
    db.prepare("DELETE FROM metrics_rollup WHERE resolution = '1d' AND ts > ?").run(
      firstMinute - DAY
    );

    const localDayStart = (ts: number) => {
      const date = new Date(ts);
      return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    };
    const nextLocalDay = (dayStart: number) => {
      const date = new Date(dayStart);
      return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
    };
    const newestDay = one("SELECT MAX(ts) AS ts FROM metrics_rollup WHERE resolution = '1d'");
    const firstHour = one("SELECT MIN(ts) AS ts FROM metrics_rollup WHERE resolution = '1h'");
    const newestHour = one("SELECT MAX(ts) AS ts FROM metrics_rollup WHERE resolution = '1h'");
    const lastMinute = one("SELECT MAX(ts) AS ts FROM metrics_rollup WHERE resolution = '1m'")!;

    // Kept UTC days cover [ts, ts + 24h); a kept day always ends before
    // minute data begins.
    const start =
      newestDay !== null
        ? newestDay + DAY
        : localDayStart(Math.min(firstMinute, firstHour ?? firstMinute));
    // Hourly rows stand in for minutes up to the end of the hour holding the
    // first minute row (its earlier minutes were pruned), provided that hour
    // has closed; if it hasn't, none of its minutes were pruned.
    const firstFullHour = Math.ceil(firstMinute / HOUR) * HOUR;
    const hoursUntil =
      newestHour !== null && newestHour + HOUR >= firstFullHour ? firstFullHour : firstMinute;
    // Minute rows only exist for closed minutes, so all of them are final.
    const minutesUntil = lastMinute + MIN;
    const end = Math.min(Math.max(localDayStart(minutesUntil), hoursUntil), minutesUntil);
    if (start >= end) {
      if (newestDay !== null) setProgress(start);
      return;
    }

    const rebuild = db.prepare(
      `INSERT INTO metrics_rollup (ts, metric, resolution, avg, min, max, count)
       SELECT ?, metric, '1d', SUM(avg * count) / SUM(count), MIN(min), MAX(max), SUM(count)
       FROM metrics_rollup
       WHERE (resolution = '1h' AND ts >= ? AND ts < ?) OR (resolution = '1m' AND ts >= ? AND ts < ?)
       GROUP BY metric
       ON CONFLICT (metric, resolution, ts) DO UPDATE SET
         avg = (avg * count + excluded.avg * excluded.count) / (count + excluded.count),
         min = MIN(min, excluded.min),
         max = MAX(max, excluded.max),
         count = count + excluded.count`
    );
    for (let from = start; from < end;) {
      const day = localDayStart(from);
      const to = Math.min(nextLocalDay(day), end);
      rebuild.run(day, from, Math.min(hoursUntil, to), Math.max(from, hoursUntil), to);
      from = to;
    }
    setProgress(end);
  },
  // 4: alerts raised and cleared by the alert engine (packages/alerts). At
  // most one open alert per rule and metric: a "*" rule watches every
  // metric, so two silent metrics are two alerts. Housekeeping prunes
  // cleared alerts after a year.
  (db) => {
    db.exec(`
      CREATE TABLE alerts (
        id         INTEGER PRIMARY KEY,
        rule_id    TEXT NOT NULL,
        metric     TEXT NOT NULL,
        severity   TEXT NOT NULL,
        message    TEXT NOT NULL,
        value      REAL,
        raised_at  INTEGER NOT NULL,
        cleared_at INTEGER,
        cleared_by TEXT
      );
      CREATE UNIQUE INDEX idx_alerts_open ON alerts(rule_id, metric) WHERE cleared_at IS NULL;
      CREATE INDEX idx_alerts_raised ON alerts(raised_at);
    `);
  },
  // 5: operator settings saved from the Settings page (5b-1: retention).
  // Key/value with JSON values, so later settings need no migration.
  (db) => {
    db.exec(`
      CREATE TABLE settings (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  },
  // 6: 5b-2. acknowledged_at marks an open alert as seen until it clears;
  // rule_hash fingerprints the rule that raised it, so an alert whose rule
  // was edited in the browser is closed as 'rule_changed' and re-raised
  // under the new rule. Both NULL on alerts raised before this migration.
  (db) => {
    db.exec(`
      ALTER TABLE alerts ADD COLUMN acknowledged_at INTEGER;
      ALTER TABLE alerts ADD COLUMN rule_hash TEXT;
    `);
  },
  // 7: 5b-3. The notifications outbox: one row per alert event and webhook,
  // delivered in order per webhook and retried until sent or given up.
  // payload is the rendered body, frozen at the event; failed_at is the
  // latest failed attempt, kept after a later success for the status line.
  (db) => {
    db.exec(`
      CREATE TABLE notifications (
        id         INTEGER PRIMARY KEY,
        webhook_id TEXT NOT NULL,
        alert_id   INTEGER NOT NULL,
        event      TEXT NOT NULL,
        rule_id    TEXT NOT NULL,
        metric     TEXT NOT NULL,
        payload    TEXT NOT NULL,
        status     TEXT NOT NULL DEFAULT 'pending',
        attempts   INTEGER NOT NULL DEFAULT 0,
        next_at    INTEGER NOT NULL,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        sent_at    INTEGER,
        failed_at  INTEGER
      );
      CREATE INDEX idx_notifications_queue ON notifications(webhook_id, status, id);
    `);
  },
  // 8: notification queue hardening. started_at is set before every delivery
  // attempt and never cleared: a row with it may have reached the receiver.
  // failed_kind says why a row failed ('rejected' by a permanent HTTP answer,
  // 'abandoned' after the retry window). webhook_state is per webhook what the
  // sender remembers across restarts (degraded, needs attention, probe time,
  // lifetime counts); webhook_summary_counts is what compaction took out of
  // the queue and has not yet reported, per rule, for the recovery summary;
  // detail holds a pending summary row's own counts so a later compaction can
  // add to it. Rows that were already attempted are marked started, and so is the oldest
  // pending row of every webhook (the one the old sender may have had in flight when it
  // stopped, and it never wrote a marker), so an upgrade never treats a possibly delivered
  // row as untouched. A webhook with attempted rows pending was retrying: it starts degraded,
  // from its earliest attempt.
  (db) => {
    db.exec(`
      ALTER TABLE notifications ADD COLUMN started_at INTEGER;
      ALTER TABLE notifications ADD COLUMN failed_kind TEXT;
      ALTER TABLE notifications ADD COLUMN detail TEXT;
      CREATE TABLE webhook_state (
        webhook_id         TEXT PRIMARY KEY,
        degraded_since     INTEGER,
        needs_attention    INTEGER NOT NULL DEFAULT 0,
        reason             TEXT,
        next_probe_at      INTEGER,
        opened_and_cleared INTEGER NOT NULL DEFAULT 0,
        cleared            INTEGER NOT NULL DEFAULT 0,
        rejected           INTEGER NOT NULL DEFAULT 0,
        abandoned          INTEGER NOT NULL DEFAULT 0,
        dropped            INTEGER NOT NULL DEFAULT 0,
        last_summary_at    INTEGER
      );
      CREATE TABLE webhook_summary_counts (
        webhook_id TEXT NOT NULL,
        kind       TEXT NOT NULL,
        rule_id    TEXT NOT NULL,
        n          INTEGER NOT NULL,
        PRIMARY KEY (webhook_id, kind, rule_id)
      );
      UPDATE notifications SET started_at = COALESCE(sent_at, failed_at, created_at) WHERE attempts > 0;
      UPDATE notifications SET failed_kind = 'abandoned' WHERE status = 'failed' AND attempts > 0;
      INSERT INTO webhook_state (webhook_id, degraded_since)
        SELECT webhook_id, MIN(started_at) FROM notifications
        WHERE status = 'pending' AND attempts > 0 GROUP BY webhook_id;
      UPDATE notifications SET started_at = created_at
        WHERE status = 'pending' AND started_at IS NULL
          AND id IN (SELECT MIN(id) FROM notifications WHERE status = 'pending' GROUP BY webhook_id);
    `);
  }
];

export const SCHEMA_VERSION = migrations.length;

const userVersion = (db: DatabaseSync) =>
  (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

const tooNew = (current: number) =>
  new Error(
    `Database schema version ${current} is from a newer PiPulse (this one supports ${SCHEMA_VERSION}); upgrade PiPulse instead`
  );

/**
 * Brings `db` up to SCHEMA_VERSION. Throws on a database from a newer PiPulse. Safe when several
 * processes open the same file at once (for instance an old and a new container on one volume): each step takes
 * the write lock first and reads the version again under it, so a process that lost the race finds
 * the work done instead of running a migration a second time.
 */
export function migrate(db: DatabaseSync): void {
  const current = userVersion(db);
  if (current > SCHEMA_VERSION) throw tooNew(current);
  if (current === SCHEMA_VERSION) return; // nothing to write: no lock needed (or possible, if read-only)
  for (;;) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const version = userVersion(db);
      if (version > SCHEMA_VERSION) throw tooNew(version);
      if (version === SCHEMA_VERSION) {
        db.exec('COMMIT');
        return;
      }
      migrations[version]!(db);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}
