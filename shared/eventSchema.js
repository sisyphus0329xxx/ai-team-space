import { VALID_MEMBER_IDS } from './roster.js';

export const EVENT_SCHEMA_VERSION = '1.0';
export const DEFAULT_PROJECT_ID = 'proj-ai-team-space';

export const EVENT_CHANNELS = Object.freeze([
  'captain_sync',
  'notion_inbox',
  'approval_gate',
  'budget_guard',
  'mcp_remote',
  'replay',
  'system',
]);

export const EVENT_TYPES = Object.freeze([
  'agent.status_changed',
  'agent.heartbeat',
  'agent.stale_escalated',
  'task.dispatched',
  'task.completed',
  'handoff.created',
  'approval.requested',
  'approval.resolved',
  'approval.expired',
  'budget.usage_recorded',
  'budget.threshold_crossed',
  'budget.override_granted',
  'digest.published',
  'routine.promoted',
  'inbox.submitted',
  'inbox.committed',
]);

export const VALID_AGENT_STATUSES = Object.freeze([
  'IDLE',
  'WORKING',
  'HANDOFF',
  'WAITING_APPROVAL',
  'NEEDS_YOU',
  'BLOCKED',
  'PAUSED_BUDGET',
  'DONE',
]);

const CHANNEL_SET = new Set(EVENT_CHANNELS);
const TYPE_SET = new Set(EVENT_TYPES);
const STATUS_SET = new Set(VALID_AGENT_STATUSES);

function isValidActor(id) {
  return id === 'user' || id === 'system' || VALID_MEMBER_IDS.has(id);
}

/**
 * Create a canonical TeamEvent v1.0 envelope with safe defaults.
 */
export function createTeamEvent(input, now = Date.now()) {
  const ts = typeof input.ts === 'number' ? input.ts : now;
  const eventId =
    input.event_id ||
    `evt-${ts}-${Math.random().toString(36).slice(2, 8)}`;
  const idempotencyKey = input.idempotency_key || eventId;
  return {
    schema_version: input.schema_version ?? EVENT_SCHEMA_VERSION,
    event_id: String(eventId),
    idempotency_key: String(idempotencyKey),
    ts,
    type: input.type,
    channel: input.channel ?? 'captain_sync',
    actor_id: input.actor_id ?? input.member_id ?? 'muse',
    member_id: input.member_id ?? (VALID_MEMBER_IDS.has(input.actor_id) ? input.actor_id : null),
    project_id: input.project_id ?? DEFAULT_PROJECT_ID,
    task_id: input.task_id ?? null,
    trace_id: input.trace_id ?? `tr-${ts}`,
    source_ref: input.source_ref ?? `${input.channel ?? 'captain_sync'}:${eventId}`,
    summary: String(input.summary ?? '').trim() || String(input.type ?? 'event'),
    payload: input.payload && typeof input.payload === 'object' ? { ...input.payload } : {},
  };
}

/**
 * Strictly validate a canonical TeamEvent v1.0 object.
 * Returns { ok: true, event } or { ok: false, errors: string[] }.
 */
export function validateTeamEvent(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Event body must be a JSON object'] };
  }

  if (raw.schema_version !== EVENT_SCHEMA_VERSION) {
    errors.push(`schema_version must be "${EVENT_SCHEMA_VERSION}", got ${JSON.stringify(raw.schema_version)}`);
  }
  if (typeof raw.event_id !== 'string' || raw.event_id.trim().length < 3) {
    errors.push('event_id must be a non-empty string (min 3 chars)');
  }
  if (typeof raw.idempotency_key !== 'string' || raw.idempotency_key.trim().length < 3) {
    errors.push('idempotency_key must be a non-empty string (min 3 chars)');
  }
  if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts) || raw.ts <= 0) {
    errors.push('ts must be a positive epoch timestamp in ms');
  }
  if (!TYPE_SET.has(raw.type)) {
    errors.push(`Unknown event type: ${JSON.stringify(raw.type)}`);
  }
  if (!CHANNEL_SET.has(raw.channel)) {
    errors.push(`Unknown channel: ${JSON.stringify(raw.channel)}`);
  }
  if (!isValidActor(raw.actor_id)) {
    errors.push(`Invalid actor_id: ${JSON.stringify(raw.actor_id)}`);
  }
  if (raw.member_id !== null && raw.member_id !== undefined && !VALID_MEMBER_IDS.has(raw.member_id)) {
    errors.push(`Invalid member_id: ${JSON.stringify(raw.member_id)}`);
  }
  if (typeof raw.project_id !== 'string' || raw.project_id.trim().length === 0) {
    errors.push('project_id must be a non-empty string');
  }
  if (typeof raw.summary !== 'string' || raw.summary.trim().length === 0) {
    errors.push('summary must be a non-empty string');
  }
  if (!raw.payload || typeof raw.payload !== 'object' || Array.isArray(raw.payload)) {
    errors.push('payload must be an object');
  } else {
    // Type-specific payload invariants
    if (raw.type === 'agent.status_changed') {
      if (!VALID_MEMBER_IDS.has(raw.member_id)) {
        errors.push('agent.status_changed requires a valid member_id');
      }
      if (!STATUS_SET.has(raw.payload.status)) {
        errors.push(`agent.status_changed requires valid payload.status, got ${JSON.stringify(raw.payload.status)}`);
      }
    } else if (raw.type === 'agent.heartbeat') {
      if (!VALID_MEMBER_IDS.has(raw.member_id)) {
        errors.push('agent.heartbeat requires a valid member_id');
      }
    } else if (raw.type === 'approval.resolved') {
      if (!raw.payload.approval_id) {
        errors.push('approval.resolved requires payload.approval_id');
      }
      if (!['APPROVED', 'REJECTED', 'CHANGES_REQUESTED'].includes(raw.payload.decision)) {
        errors.push('approval.resolved requires valid payload.decision');
      }
    } else if (raw.type === 'approval.expired') {
      if (!raw.payload.approval_id) {
        errors.push('approval.expired requires payload.approval_id');
      }
      if (raw.payload.decision !== undefined && raw.payload.decision !== 'REJECTED') {
        errors.push('approval.expired payload.decision must be "REJECTED" (never auto-approve)');
      }
    } else if (raw.type === 'budget.usage_recorded') {
      if (typeof raw.payload.tokens !== 'number' || raw.payload.tokens < 0) {
        errors.push('budget.usage_recorded requires non-negative numeric payload.tokens');
      }
    } else if (raw.type === 'inbox.committed') {
      if (raw.actor_id !== 'muse') {
        errors.push('inbox.committed actor_id must be "muse" (single-point Notion write)');
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const event = {
    schema_version: EVENT_SCHEMA_VERSION,
    event_id: raw.event_id.trim(),
    idempotency_key: raw.idempotency_key.trim(),
    ts: raw.ts,
    actor: raw.actor_id,
    kind: raw.type,
    type: raw.type,
    channel: raw.channel,
    actor_id: raw.actor_id,
    member_id: raw.member_id ?? null,
    project_id: raw.project_id.trim(),
    task_id: raw.task_id ? String(raw.task_id) : null,
    trace_id: String(raw.trace_id ?? `tr-${raw.ts}`),
    source_ref: String(raw.source_ref ?? `${raw.channel}:${raw.event_id}`),
    summary: raw.summary.trim(),
    payload: { ...raw.payload },
  };
  if (Number.isInteger(raw.seq) && raw.seq > 0) {
    event.seq = raw.seq;
  }

  return {
    ok: true,
    event,
  };
}

/**
 * Adapter: normalize legacy setActivity payload into canonical TeamEvent v1.0.
 */
export function normalizeLegacyActivity(raw, now = Date.now()) {
  const ts = typeof raw.timestamp === 'number' ? raw.timestamp : now;
  const memberId = String(raw.memberId ?? raw.member_id ?? '');
  const status = String(raw.status ?? 'WORKING');
  const channel = CHANNEL_SET.has(raw.source) ? raw.source : 'captain_sync';
  return createTeamEvent(
    {
      event_id: raw.id || `evt-act-${ts}-${Math.random().toString(36).slice(2, 7)}`,
      idempotency_key: raw.idempotency_key || raw.id || undefined,
      ts,
      type: 'agent.status_changed',
      channel,
      actor_id: raw.actor_id ?? 'muse',
      member_id: memberId,
      project_id: raw.project_id ?? raw.projectId ?? DEFAULT_PROJECT_ID,
      task_id: raw.taskId ?? raw.task_id ?? null,
      source_ref: raw.source_ref ?? `${channel}/setActivity`,
      summary: String(raw.summary ?? '').trim() || '状态更新',
      payload: {
        status,
        legacy_adapter: true,
      },
    },
    ts,
  );
}

export function getEventSchemaDescriptor() {
  return {
    schema_version: EVENT_SCHEMA_VERSION,
    channels: [...EVENT_CHANNELS],
    types: [...EVENT_TYPES],
    agent_statuses: [...VALID_AGENT_STATUSES],
    required_fields: [
      'schema_version',
      'event_id',
      'idempotency_key',
      'ts',
      'type',
      'channel',
      'actor_id',
      'project_id',
      'summary',
      'payload',
    ],
  };
}
