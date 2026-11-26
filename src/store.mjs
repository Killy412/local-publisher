// Release run metadata stored in a local SQLite database (Node's built-in node:sqlite, Node >= 22.13).
// Logs stay as plain files under data/logs; only their run metadata lives here.

// node:sqlite still emits a one-time ExperimentalWarning on Node 22; keep it out of the service logs.
const originalEmitWarning = process.emitWarning;
process.emitWarning = function emitWarning(warning, ...rest) {
  const message = typeof warning === 'string' ? warning : warning?.message;
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type;
  if (type === 'ExperimentalWarning' && /SQLite/i.test(String(message))) return;
  return originalEmitWarning.call(process, warning, ...rest);
};

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch (err) {
  throw new Error(
    `发布记录存储需要 Node.js 22.13 及以上版本（内置 node:sqlite），当前为 ${process.version}：${err.message}`
  );
}

const SCHEMA_VERSION = 1;

function rowToRun(row) {
  return row ? JSON.parse(row.data) : null;
}

export function openRunStore(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id          TEXT PRIMARY KEY,
      target_id   TEXT NOT NULL,
      env         TEXT,
      status      TEXT NOT NULL,
      started_at  TEXT NOT NULL,
      finished_at TEXT,
      data        TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_runs_started ON runs (started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runs_target_started ON runs (target_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runs_status ON runs (status);
  `);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);

  const upsertStmt = db.prepare(`
    INSERT INTO runs (id, target_id, env, status, started_at, finished_at, data)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      target_id = excluded.target_id, env = excluded.env, status = excluded.status,
      started_at = excluded.started_at, finished_at = excluded.finished_at, data = excluded.data
  `);
  const insertIgnoreStmt = db.prepare(`
    INSERT OR IGNORE INTO runs (id, target_id, env, status, started_at, finished_at, data)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const getStmt = db.prepare('SELECT data FROM runs WHERE id = ?');
  const runningStmt = db.prepare("SELECT data FROM runs WHERE status = 'running'");
  const expiredStmt = db.prepare("SELECT id FROM runs WHERE started_at < ? AND status <> 'running'");
  const deleteStmt = db.prepare('DELETE FROM runs WHERE id = ?');
  const countStmt = db.prepare('SELECT COUNT(*) AS n FROM runs');

  const params = (run) => [
    String(run.id),
    String(run.targetId || ''),
    run.env ?? null,
    String(run.status || 'unknown'),
    String(run.startedAt || new Date(0).toISOString()),
    run.finishedAt ?? null,
    JSON.stringify(run),
  ];

  function transaction(fn) {
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  return {
    saveRun(run) {
      upsertStmt.run(...params(run));
    },

    getRun(id) {
      return rowToRun(getStmt.get(String(id)));
    },

    listRuns({ targetId, status, env, limit = 50 } = {}) {
      const where = [];
      const args = [];
      if (targetId) { where.push('target_id = ?'); args.push(String(targetId)); }
      if (status) { where.push('status = ?'); args.push(String(status)); }
      if (env) { where.push('env = ?'); args.push(String(env)); }
      const n = Math.max(1, Math.min(Number(limit) || 50, 1000));
      const sql = `SELECT data FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC LIMIT ${n}`;
      return db.prepare(sql).all(...args).map(rowToRun);
    },

    listRunning() {
      return runningStmt.all().map(rowToRun);
    },

    count() {
      return countStmt.get().n;
    },

    // Insert runs that are not stored yet (used for the one-time runs.json migration).
    importRuns(runs) {
      return transaction(() => {
        let inserted = 0;
        for (const run of runs) {
          if (!run || !run.id) continue;
          inserted += Number(insertIgnoreStmt.run(...params(run)).changes || 0);
        }
        return inserted;
      });
    },

    // Delete finished runs started before cutoffIso; returns the deleted run ids.
    deleteRunsBefore(cutoffIso) {
      return transaction(() => {
        const ids = expiredStmt.all(String(cutoffIso)).map((r) => r.id);
        for (const id of ids) deleteStmt.run(id);
        return ids;
      });
    },

    close() {
      db.close();
    },
  };
}
