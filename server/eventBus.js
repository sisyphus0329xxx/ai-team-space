import { validateTeamEvent, EVENT_SCHEMA_VERSION } from '../shared/eventSchema.js';
import {
  COMPACTION_KEEP_EVENTS,
  EventLog,
  SNAPSHOT_INTERVAL,
} from './eventLog.js';

/**
 * Append-only Unified Event Bus with strict v1.0 schema validation,
 * monotonic seq assignment under in-memory lock, idempotency deduplication,
 * fsync JSONL persistence, snapshots, compaction/resync, replay, and pub/sub.
 */
export class EventBus {
  constructor(initialEvents = [], options = {}) {
    this.log = [];
    this.idempotencyIndex = new Map();
    this.eventIdIndex = new Map();
    this.deduplicatedCount = 0;
    this.subscribers = new Set();

    this.eventLog =
      options.eventLog ??
      new EventLog({
        snapshotInterval: options.snapshotInterval ?? SNAPSHOT_INTERVAL,
        compactionKeep: options.compactionKeep ?? COMPACTION_KEEP_EVENTS,
      });
    this.snapshotInterval = options.snapshotInterval ?? this.eventLog.snapshotInterval ?? SNAPSHOT_INTERVAL;
    this.compactionKeep = options.compactionKeep ?? this.eventLog.compactionKeep ?? COMPACTION_KEEP_EVENTS;
    this.onSnapshot = typeof options.onSnapshot === 'function' ? options.onSnapshot : null;
    this.onCompact = typeof options.onCompact === 'function' ? options.onCompact : null;

    this.lastSeq = Number.isInteger(options.initialLastSeq) && options.initialLastSeq > 0
      ? options.initialLastSeq
      : 0;
    this.compactedThroughSeq =
      Number.isInteger(options.initialCompactedThroughSeq) && options.initialCompactedThroughSeq > 0
        ? options.initialCompactedThroughSeq
        : 0;
    this.lastSnapshotSeq =
      Number.isInteger(options.initialLastSnapshotSeq) && options.initialLastSnapshotSeq > 0
        ? options.initialLastSnapshotSeq
        : 0;
    this.snapshotCount = 0;
    this.compactionCount = 0;

    const hydrate = Boolean(options.hydrateOnly);
    for (const raw of initialEvents) {
      this.publish(raw, { silent: true, hydrate });
    }
  }

  subscribe(handler) {
    this.subscribers.add(handler);
    return () => this.subscribers.delete(handler);
  }

  /**
   * Look up an already-accepted event by idempotency_key or event_id without mutating the bus.
   */
  findDuplicate(rawEvent) {
    if (!rawEvent || typeof rawEvent !== 'object') return null;
    const idem = typeof rawEvent.idempotency_key === 'string' ? rawEvent.idempotency_key.trim() : '';
    if (idem && this.idempotencyIndex.has(idem)) {
      return this.idempotencyIndex.get(idem);
    }
    const eventId = typeof rawEvent.event_id === 'string' ? rawEvent.event_id.trim() : '';
    if (eventId && this.eventIdIndex.has(eventId)) {
      return this.eventIdIndex.get(eventId);
    }
    return null;
  }

  publish(rawEvent, options = {}) {
    const result = validateTeamEvent(rawEvent);
    if (!result.ok) {
      const err = new Error(`Invalid TeamEvent schema: ${result.errors.join('; ')}`);
      err.statusCode = 400;
      err.details = result.errors;
      throw err;
    }

    const evt = result.event;
    let storedEvent = null;
    let deduplicated = false;

    this.eventLog.runLockedSync(() => {
      const existingByIdem = this.idempotencyIndex.get(evt.idempotency_key);
      if (existingByIdem) {
        this.deduplicatedCount += 1;
        storedEvent = existingByIdem;
        deduplicated = true;
        return;
      }
      const existingById = this.eventIdIndex.get(evt.event_id);
      if (existingById) {
        this.deduplicatedCount += 1;
        storedEvent = existingById;
        deduplicated = true;
        return;
      }

      let seq;
      if (options.hydrate && Number.isInteger(rawEvent.seq) && rawEvent.seq > 0) {
        seq = rawEvent.seq;
        this.lastSeq = Math.max(this.lastSeq, seq);
      } else {
        this.lastSeq += 1;
        seq = this.lastSeq;
      }

      storedEvent = {
        ...evt,
        seq,
        ts: evt.ts,
        actor: evt.actor_id,
        kind: evt.type,
        task_id: evt.task_id,
        payload: evt.payload,
      };

      this.log.push(storedEvent);
      this.idempotencyIndex.set(storedEvent.idempotency_key, storedEvent);
      this.eventIdIndex.set(storedEvent.event_id, storedEvent);

      if (!options.hydrate) {
        this.eventLog.appendSync(storedEvent);
        if (this.snapshotInterval > 0 && storedEvent.seq % this.snapshotInterval === 0) {
          this.lastSnapshotSeq = storedEvent.seq;
          this.snapshotCount += 1;
          this.onSnapshot?.(storedEvent.seq, { reason: 'interval' });
        }
        if (this.compactionKeep > 0 && this.log.length > this.compactionKeep) {
          this._compactLocked();
        }
      }
    });

    if (!deduplicated && !options.silent) {
      for (const handler of this.subscribers) {
        handler(storedEvent);
      }
    }

    return { accepted: true, deduplicated, event: storedEvent };
  }

  async publishAsync(rawEvent, options = {}) {
    return this.eventLog.withLock(() => this.publish(rawEvent, options));
  }

  _compactLocked() {
    if (this.compactionKeep <= 0 || this.log.length <= this.compactionKeep) {
      return false;
    }
    const dropCount = this.log.length - this.compactionKeep;
    const dropped = this.log.slice(0, dropCount);
    this.log = this.log.slice(dropCount);

    const lastDroppedSeq = dropped[dropped.length - 1].seq;
    this.compactedThroughSeq = Math.max(this.compactedThroughSeq, lastDroppedSeq);
    this.compactionCount += 1;

    this.onCompact?.(dropped, this.compactedThroughSeq);

    this.lastSnapshotSeq = Math.max(this.lastSnapshotSeq, this.lastSeq);
    this.onSnapshot?.(this.lastSeq, { reason: 'compaction' });
    this.eventLog.rewriteCompactedSync(this.log);
    return true;
  }

  compact() {
    return this.eventLog.runLockedSync(() => this._compactLocked());
  }

  getEarliestSeq() {
    if (this.log.length > 0) return this.log[0].seq;
    return this.compactedThroughSeq > 0 ? this.compactedThroughSeq + 1 : 0;
  }

  replaySince(sinceSeq, filters = {}) {
    const normalizedSince = Number.isInteger(sinceSeq) && sinceSeq >= 0 ? sinceSeq : 0;
    const resyncRequired =
      this.compactedThroughSeq > 0 && normalizedSince < this.compactedThroughSeq;
    const earliestSeq = this.getEarliestSeq();

    if (resyncRequired) {
      return {
        resyncRequired: true,
        since: normalizedSince,
        compactedThroughSeq: this.compactedThroughSeq,
        earliestSeq,
        lastSeq: this.lastSeq,
        events: [],
      };
    }

    let items = this.log.filter((e) => e.seq > normalizedSince);
    const kindFilter = filters.type ?? filters.kind;
    if (kindFilter) items = items.filter((e) => e.type === kindFilter || e.kind === kindFilter);
    if (filters.channel) items = items.filter((e) => e.channel === filters.channel);
    if (filters.memberId) items = items.filter((e) => e.member_id === filters.memberId);
    if (filters.projectId) items = items.filter((e) => e.project_id === filters.projectId);

    const ordered = [...items].sort((a, b) => a.seq - b.seq);
    const hasLimit = typeof filters.limit === 'number' && Number.isFinite(filters.limit) && filters.limit > 0;
    const events = hasLimit ? ordered.slice(0, Math.floor(filters.limit)) : ordered;

    return {
      resyncRequired: false,
      since: normalizedSince,
      compactedThroughSeq: this.compactedThroughSeq,
      earliestSeq,
      lastSeq: this.lastSeq,
      events,
    };
  }

  getAll() {
    return [...this.log];
  }

  query(filters = {}) {
    let items = this.log;
    const kindFilter = filters.type ?? filters.kind;
    if (kindFilter) items = items.filter((e) => e.type === kindFilter || e.kind === kindFilter);
    if (filters.channel) items = items.filter((e) => e.channel === filters.channel);
    if (filters.memberId) items = items.filter((e) => e.member_id === filters.memberId);
    if (filters.projectId) items = items.filter((e) => e.project_id === filters.projectId);
    if (typeof filters.sinceTs === 'number') {
      items = items.filter((e) => e.ts >= filters.sinceTs);
    }
    const ordered = [...items].sort((a, b) => (b.ts - a.ts) || ((b.seq ?? 0) - (a.seq ?? 0)));
    const limit = typeof filters.limit === 'number' && filters.limit > 0 ? filters.limit : 100;
    return ordered.slice(0, limit);
  }

  getMeta() {
    return {
      schemaVersion: EVENT_SCHEMA_VERSION,
      totalEvents: this.lastSeq,
      retainedEvents: this.log.length,
      deduplicatedCount: this.deduplicatedCount,
      lastSeq: this.lastSeq,
      earliestSeq: this.getEarliestSeq(),
      compactedThroughSeq: this.compactedThroughSeq,
      snapshotInterval: this.snapshotInterval,
      compactionKeep: this.compactionKeep,
      lastSnapshotSeq: this.lastSnapshotSeq,
      snapshotCount: this.snapshotCount,
      compactionCount: this.compactionCount,
    };
  }
}
