import { validateTeamEvent, EVENT_SCHEMA_VERSION } from '../shared/eventSchema.js';

/**
 * Append-only Unified Event Bus with strict v1.0 schema validation,
 * idempotency deduplication, query filtering, and pub/sub notifications.
 */
export class EventBus {
  constructor(initialEvents = []) {
    this.log = [];
    this.idempotencyIndex = new Map();
    this.eventIdIndex = new Map();
    this.deduplicatedCount = 0;
    this.subscribers = new Set();

    for (const raw of initialEvents) {
      this.publish(raw, { silent: true });
    }
  }

  subscribe(handler) {
    this.subscribers.add(handler);
    return () => this.subscribers.delete(handler);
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
    const existingByIdem = this.idempotencyIndex.get(evt.idempotency_key);
    if (existingByIdem) {
      this.deduplicatedCount += 1;
      return { accepted: true, deduplicated: true, event: existingByIdem };
    }
    const existingById = this.eventIdIndex.get(evt.event_id);
    if (existingById) {
      this.deduplicatedCount += 1;
      return { accepted: true, deduplicated: true, event: existingById };
    }

    this.log.push(evt);
    this.idempotencyIndex.set(evt.idempotency_key, evt);
    this.eventIdIndex.set(evt.event_id, evt);

    if (!options.silent) {
      for (const handler of this.subscribers) {
        handler(evt);
      }
    }

    return { accepted: true, deduplicated: false, event: evt };
  }

  getAll() {
    return [...this.log];
  }

  query(filters = {}) {
    let items = this.log;
    if (filters.type) items = items.filter((e) => e.type === filters.type);
    if (filters.channel) items = items.filter((e) => e.channel === filters.channel);
    if (filters.memberId) items = items.filter((e) => e.member_id === filters.memberId);
    if (filters.projectId) items = items.filter((e) => e.project_id === filters.projectId);
    if (typeof filters.sinceTs === 'number') {
      items = items.filter((e) => e.ts >= filters.sinceTs);
    }
    const ordered = [...items].sort((a, b) => b.ts - a.ts);
    const limit = typeof filters.limit === 'number' && filters.limit > 0 ? filters.limit : 100;
    return ordered.slice(0, limit);
  }

  getMeta() {
    return {
      schemaVersion: EVENT_SCHEMA_VERSION,
      totalEvents: this.log.length,
      deduplicatedCount: this.deduplicatedCount,
    };
  }
}
