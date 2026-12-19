/**
 * Deterministic Quick-Read Workstation Aura mapper.
 * Maps real (businessStatus, freshnessTier, animationActive) -> color aura, glow class,
 * colorblind-safe glyph, and animation policy (strictly disabled on STALE/PAUSED/OFFLINE).
 */
export const AURA_TOKENS = Object.freeze({
  CRITICAL_RED: {
    key: 'CRITICAL_RED',
    className: 'aura-crimson',
    color: '#f43f5e',
    glow: 'rgba(244, 63, 94, 0.55)',
    glyph: '⛔',
    label: '熔断/失联告警',
    priority: 1,
    isAlert: true,
  },
  ATTENTION_AMBER: {
    key: 'ATTENTION_AMBER',
    className: 'aura-amber',
    color: '#fbbf24',
    glow: 'rgba(251, 191, 36, 0.55)',
    glyph: '⚡',
    label: '待你拍板/举手',
    priority: 2,
    isAlert: true,
  },
  ACTIVE_EMERALD: {
    key: 'ACTIVE_EMERALD',
    className: 'aura-emerald',
    color: '#34d399',
    glow: 'rgba(52, 211, 153, 0.48)',
    glyph: '●',
    label: '实时工作中',
    priority: 3,
    isAlert: false,
  },
  DONE_TEAL: {
    key: 'DONE_TEAL',
    className: 'aura-teal',
    color: '#2dd4bf',
    glow: 'rgba(45, 212, 191, 0.4)',
    glyph: '✓',
    label: '近期已交付',
    priority: 4,
    isAlert: false,
  },
  IDLE_SLATE: {
    key: 'IDLE_SLATE',
    className: 'aura-slate',
    color: '#64748b',
    glow: 'rgba(100, 116, 139, 0.22)',
    glyph: '☾',
    label: '空闲待命',
    priority: 5,
    isAlert: false,
  },
  STALE_DIM: {
    key: 'STALE_DIM',
    className: 'aura-stale-dim',
    color: '#475569',
    glow: 'rgba(71, 85, 105, 0.0)',
    glyph: '⏸',
    label: '陈旧熄灯(停动画)',
    priority: 6,
    isAlert: false,
  },
});

export const AURA_LEGEND = Object.freeze([
  AURA_TOKENS.ACTIVE_EMERALD,
  AURA_TOKENS.ATTENTION_AMBER,
  AURA_TOKENS.CRITICAL_RED,
  AURA_TOKENS.DONE_TEAL,
  AURA_TOKENS.IDLE_SLATE,
  AURA_TOKENS.STALE_DIM,
]);

export function resolveWorkstationAura(member) {
  const biz = member.businessStatus ?? member.rawStatus ?? member.status;
  const tier = member.freshnessTier ?? (member.isStale ? 'STALE_L1' : 'FRESH');
  const isStale = tier !== 'FRESH';

  // 1. Hard critical states: budget circuit pause, blocked, or L2 hard stale escalation
  if (biz === 'PAUSED_BUDGET' || biz === 'BLOCKED' || tier === 'STALE_L2') {
    return {
      ...AURA_TOKENS.CRITICAL_RED,
      pulseMode: 'static-alert',
      animationAllowed: false,
    };
  }

  // 2. Waiting on human decision (amber beacon; stops pulsing if stale so zero fake animation)
  if (biz === 'WAITING_APPROVAL' || biz === 'NEEDS_YOU') {
    return {
      ...AURA_TOKENS.ATTENTION_AMBER,
      pulseMode: isStale ? 'static' : 'beacon',
      animationAllowed: !isStale,
    };
  }

  // 3. Soft stale or offline -> extinguish aura completely (no fake activity glow)
  if (isStale) {
    return {
      ...AURA_TOKENS.STALE_DIM,
      pulseMode: 'none',
      animationAllowed: false,
    };
  }

  // 4. Fresh working / handoff -> steady emerald breathing aura
  if (biz === 'WORKING' || biz === 'HANDOFF') {
    return {
      ...AURA_TOKENS.ACTIVE_EMERALD,
      pulseMode: 'breathe',
      animationAllowed: true,
    };
  }

  // 5. Fresh done -> crisp teal completion ring
  if (biz === 'DONE') {
    return {
      ...AURA_TOKENS.DONE_TEAL,
      pulseMode: 'static',
      animationAllowed: false,
    };
  }

  // 6. Fresh idle -> calm slate
  return {
    ...AURA_TOKENS.IDLE_SLATE,
    pulseMode: 'static',
    animationAllowed: false,
  };
}
