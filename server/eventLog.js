import fs from 'node:fs';
import path from 'node:path';

export const SNAPSHOT_INTERVAL = 500;
export const COMPACTION_KEEP_EVENTS = 2000;

/**
 * Resolve data directory, state.json, events.jsonl, and snapshot.json paths
 * from AI_TEAM_SPACE_DATA (supports either a directory path or a *.json file path).
 */
export function resolveDataPaths(inputPath) {
  if (!inputPath) {
    return {
      dataDir: null,
      persistPath: null,
      eventLogPath: null,
      snapshotPath: null,
    };
  }
  const abs = path.resolve(String(inputPath));
  let isFilePath = abs.toLowerCase().endsWith('.json');
  if (!isFilePath && fs.existsSync(abs)) {
    try {
      isFilePath = fs.statSync(abs).isFile();
    } catch {
      isFilePath = false;
    }
  }
  const dataDir = isFilePath ? path.dirname(abs) : abs;
  const persistPath = isFilePath ? abs : path.join(dataDir, 'state.json');
  return {
    dataDir,
    persistPath,
    eventLogPath: path.join(dataDir, 'events.jsonl'),
    snapshotPath: path.join(dataDir, 'snapshot.json'),
  };
}

/**
 * Append-only JSONL event log with in-memory locking, fsync on append,
 * atomic compaction rewrite, and snapshot persistence.
 */
export class EventLog {
  constructor(options = {}) {
    this.eventLogPath = options.eventLogPath ?? null;
    this.snapshotPath = options.snapshotPath ?? null;
    this.snapshotInterval = options.snapshotInterval ?? SNAPSHOT_INTERVAL;
    this.compactionKeep = options.compactionKeep ?? COMPACTION_KEEP_EVENTS;
    this._queue = Promise.resolve();
    this._syncLocked = false;
  }

  /**
   * Serialize async operations in strict FIFO order using an in-memory mutex queue.
   */
  withLock(fn) {
    const run = this._queue.then(() => fn());
    this._queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Guard synchronous critical sections against re-entrant mutation.
   */
  runLockedSync(fn) {
    if (this._syncLocked) {
      const err = new Error('EventLog lock is already held (re-entrant access blocked)');
      err.statusCode = 409;
      throw err;
    }
    this._syncLocked = true;
    try {
      return fn();
    } finally {
      this._syncLocked = false;
    }
  }

  appendSync(event) {
    if (!this.eventLogPath) return;
    fs.mkdirSync(path.dirname(this.eventLogPath), { recursive: true });
    const line = `${JSON.stringify(event)}\n`;
    const fd = fs.openSync(this.eventLogPath, 'a');
    try {
      fs.writeSync(fd, line, undefined, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  rewriteCompactedSync(events) {
    if (!this.eventLogPath) return;
    fs.mkdirSync(path.dirname(this.eventLogPath), { recursive: true });
    const tmp = `${this.eventLogPath}.tmp`;
    const content = events.length
      ? `${events.map((evt) => JSON.stringify(evt)).join('\n')}\n`
      : '';
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, content, undefined, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.eventLogPath);
  }

  readAllSync() {
    if (!this.eventLogPath || !fs.existsSync(this.eventLogPath)) return [];
    const raw = fs.readFileSync(this.eventLogPath, 'utf8');
    if (!raw.trim()) return [];
    const events = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      events.push(JSON.parse(trimmed));
    }
    return events;
  }

  writeSnapshotSync(data) {
    if (!this.snapshotPath) return;
    fs.mkdirSync(path.dirname(this.snapshotPath), { recursive: true });
    const tmp = `${this.snapshotPath}.tmp`;
    const content = JSON.stringify(data, null, 2);
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, content, undefined, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.snapshotPath);
  }

  readSnapshotSync() {
    if (!this.snapshotPath || !fs.existsSync(this.snapshotPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(this.snapshotPath, 'utf8'));
    } catch {
      return null;
    }
  }
}
