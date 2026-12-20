import { DEFAULT_PROJECT_ID } from './eventSchema.js';

export const STALE_THRESHOLDS_MS = Object.freeze({
  L1_SOFT: 60_000,   // > 60s: stop animation, dim desk
  L2_HARD: 300_000,  // > 5m:失联告警 + escalation event
  OFFLINE: 900_000,  // > 15m: offline archive
});

export const STUCK_THRESHOLD_MS = 90_000; // > 90s while running/WORKING => derived stuck=true

export const FRESHNESS_META = Object.freeze({
  FRESH: { tier: 'FRESH', label: '实时 FRESH', severity: 'ok' },
  STALE_L1: { tier: 'STALE_L1', label: 'STALE-L1 (>60s 停动画)', severity: 'warn' },
  STALE_L2: { tier: 'STALE_L2', label: 'STALE-L2 (>5m 失联告警)', severity: 'alert' },
  OFFLINE: { tier: 'OFFLINE', label: 'OFFLINE (>15m 离线)', severity: 'muted' },
});

/**
 * Layer 1 Business-State transition guard table.
 * Prevents illegal silent state jumps (e.g. PAUSED_BUDGET directly jumping to WORKING without override).
 */
export const ALLOWED_TRANSITIONS = Object.freeze({
  IDLE: new Set(['IDLE', 'WORKING', 'HANDOFF', 'WAITING_APPROVAL', 'NEEDS_YOU', 'BLOCKED', 'PAUSED_BUDGET', 'DONE']),
  WORKING: new Set(['WORKING', 'IDLE', 'HANDOFF', 'WAITING_APPROVAL', 'NEEDS_YOU', 'BLOCKED', 'PAUSED_BUDGET', 'DONE']),
  HANDOFF: new Set(['HANDOFF', 'WORKING', 'IDLE', 'WAITING_APPROVAL', 'NEEDS_YOU', 'BLOCKED', 'PAUSED_BUDGET', 'DONE']),
  WAITING_APPROVAL: new Set(['WAITING_APPROVAL', 'WORKING', 'IDLE', 'BLOCKED', 'NEEDS_YOU', 'PAUSED_BUDGET']),
  NEEDS_YOU: new Set(['NEEDS_YOU', 'WORKING', 'IDLE', 'WAITING_APPROVAL', 'BLOCKED', 'PAUSED_BUDGET']),
  BLOCKED: new Set(['BLOCKED', 'WORKING', 'IDLE', 'NEEDS_YOU', 'WAITING_APPROVAL', 'PAUSED_BUDGET']),
  PAUSED_BUDGET: new Set(['PAUSED_BUDGET', 'IDLE']), // Requires explicit budget override to resume WORKING
  DONE: new Set(['DONE', 'IDLE', 'WORKING', 'HANDOFF', 'WAITING_APPROVAL', 'NEEDS_YOU', 'PAUSED_BUDGET']),
});

export function canTransitionBusinessState(fromStatus, toStatus, options = {}) {
  if (!fromStatus) return true;
  if (fromStatus === 'PAUSED_BUDGET' && toStatus === 'WORKING' && options.budgetOverride === true) {
    return true;
  }
  const allowed = ALLOWED_TRANSITIONS[fromStatus];
  return Boolean(allowed && allowed.has(toStatus));
}

export function assertValidTransition(fromStatus, toStatus, options = {}) {
  if (!canTransitionBusinessState(fromStatus, toStatus, options)) {
    const err = new Error(
      `Illegal state transition: ${fromStatus} -> ${toStatus}` +
        (fromStatus === 'PAUSED_BUDGET' ? ' (requires budget override)' : ''),
    );
    err.statusCode = 409;
    throw err;
  }
}

/**
 * Layer 2 Freshness / Liveness tier purely from real event elapsed age.
 */
export function computeFreshnessTier(ageMs) {
  if (ageMs > STALE_THRESHOLDS_MS.OFFLINE) return 'OFFLINE';
  if (ageMs > STALE_THRESHOLDS_MS.L2_HARD) return 'STALE_L2';
  if (ageMs > STALE_THRESHOLDS_MS.L1_SOFT) return 'STALE_L1';
  return 'FRESH';
}

/**
 * Pure deterministic projection of a single team member from chronological TeamEvent v1.0 list.
 * Separates Layer 1 (businessStatus) from Layer 2 (freshnessTier) so animation NEVER fakes activity.
 */
export function projectMemberState(profile, memberEvents, now) {
  const ordered = [...memberEvents].sort((a, b) => (a.ts - b.ts) || ((a.seq ?? 0) - (b.seq ?? 0)));

  let businessStatus = 'IDLE';
  let summary = '等待真实事件接入';
  let currentTaskId = null;
  let currentProjectId = DEFAULT_PROJECT_ID;
  let lastEvent = null;
  let lastBusinessEvent = null;

  for (const evt of ordered) {
    lastEvent = evt;
    if (evt.project_id) currentProjectId = evt.project_id;
    if (evt.task_id) currentTaskId = evt.task_id;

    // Heartbeat refreshes liveness timestamp WITHOUT clobbering business state
    if (evt.type === 'agent.heartbeat') {
      if (evt.summary) summary = evt.summary;
      continue;
    }

    // Stale escalation audit event should NOT reset liveness freshness back to FRESH
    if (evt.type === 'agent.stale_escalated') {
      continue;
    }

    if (evt.payload && typeof evt.payload.status === 'string') {
      businessStatus = evt.payload.status;
      lastBusinessEvent = evt;
    }
    if (evt.summary) {
      summary = evt.summary;
    }
  }

  // Liveness strictly ignores system stale-escalation records
  const livenessEvents = ordered.filter((e) => e.type !== 'agent.stale_escalated');
  const lastLiveness = livenessEvents[livenessEvents.length - 1] ?? null;
  const lastEventAt = lastLiveness ? lastLiveness.ts : now;
  const ageMs = Math.max(0, now - lastEventAt);
  const staleAgeSec = Math.floor(ageMs / 1000);
  const freshnessTier = computeFreshnessTier(ageMs);
  const isStale = freshnessTier !== 'FRESH';
  const staleSince = isStale ? lastEventAt + STALE_THRESHOLDS_MS.L1_SOFT : null;
  const stuck = businessStatus === 'WORKING' && ageMs > STUCK_THRESHOLD_MS;
  const stuckSince = stuck ? lastEventAt + STUCK_THRESHOLD_MS : null;

  const isWaitingHuman = businessStatus === 'WAITING_APPROVAL' || businessStatus === 'NEEDS_YOU';
  const approvalOverdue = isWaitingHuman && isStale;

  // Effective display status preserves waiting-for-human urgency while marking silent workers STALE
  const status = isStale && !isWaitingHuman ? 'STALE' : businessStatus;

  // Hard rule: ZERO animation once stale, offline, done, blocked, or budget-paused
  const animationActive =
    !isStale &&
    businessStatus !== 'DONE' &&
    businessStatus !== 'BLOCKED' &&
    businessStatus !== 'PAUSED_BUDGET';

  const requiresEscalation =
    (freshnessTier === 'STALE_L2' || freshnessTier === 'OFFLINE') &&
    (businessStatus === 'WORKING' || businessStatus === 'HANDOFF' || isWaitingHuman);

  return {
    profile,
    status,
    rawStatus: businessStatus,
    businessStatus,
    freshnessTier,
    freshnessLabel: FRESHNESS_META[freshnessTier].label,
    freshnessSeverity: FRESHNESS_META[freshnessTier].severity,
    isStale,
    staleSince,
    staleAgeSec,
    stuck,
    stuckSince,
    approvalOverdue,
    requiresEscalation,
    animationActive,
    summary,
    currentTaskId,
    currentProjectId,
    lastEventId: lastLiveness?.event_id ?? null,
    lastEventType: lastLiveness?.type ?? null,
    lastBusinessEventId: lastBusinessEvent?.event_id ?? null,
    lastEventAt,
    lastEventSource: lastLiveness?.channel ?? 'system',
    lastEventNote: lastLiveness
      ? `[v${lastLiveness.schema_version}] ${lastLiveness.type} via ${lastLiveness.channel} (${lastLiveness.source_ref})`
      : '暂无事件',
  };
}
