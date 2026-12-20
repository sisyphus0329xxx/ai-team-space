export const TASK_STATES = Object.freeze([
  'queued',
  'running',
  'needs_owner',
  'done',
  'failed',
]);

const TASK_STATE_SET = new Set(TASK_STATES);

export const LEGACY_TO_TASK_STATE = Object.freeze({
  QUEUED: 'queued',
  PENDING: 'queued',
  TODO: 'queued',
  IDLE: 'queued',
  BACKLOG: 'queued',
  IN_PROGRESS: 'running',
  RUNNING: 'running',
  WORKING: 'running',
  ACTIVE: 'running',
  HANDOFF: 'running',
  WAITING_APPROVAL: 'needs_owner',
  NEEDS_OWNER: 'needs_owner',
  NEEDS_YOU: 'needs_owner',
  BLOCKED: 'needs_owner',
  PAUSED_BUDGET: 'needs_owner',
  DELIVERED: 'done',
  DONE: 'done',
  COMPLETED: 'done',
  FAILED: 'failed',
  ERROR: 'failed',
  REJECTED: 'failed',
  EXPIRED: 'failed',
  CANCELLED: 'failed',
  CANCELED: 'failed',
});

export const TASK_STATE_TO_LEGACY = Object.freeze({
  queued: 'QUEUED',
  running: 'IN_PROGRESS',
  needs_owner: 'WAITING_APPROVAL',
  done: 'DELIVERED',
  failed: 'FAILED',
});

/**
 * Normalize a legacy task status or simplified Workbench task state
 * into one of queued | running | needs_owner | done | failed.
 */
export function normalizeTaskState(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (TASK_STATE_SET.has(lower)) return lower;
  const upper = trimmed.toUpperCase();
  return LEGACY_TO_TASK_STATE[upper] ?? null;
}

export function toLegacyTaskStatus(state) {
  const normalized = normalizeTaskState(state);
  if (!normalized) return null;
  return TASK_STATE_TO_LEGACY[normalized];
}

/**
 * Return an additive copy of a task preserving legacy `status` while adding simplified `state`.
 */
export function enrichTask(task) {
  if (!task || typeof task !== 'object') return task;
  const state = normalizeTaskState(task.state ?? task.status) ?? 'queued';
  return {
    ...task,
    state,
  };
}
