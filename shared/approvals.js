export const OWNER_ONLY_CATEGORIES = Object.freeze([
  'spend',
  'publish',
  'send',
  'install',
  'permission',
]);

export const OWNER_ONLY_CATEGORY_SET = new Set(OWNER_ONLY_CATEGORIES);

export const LEGACY_APPROVAL_CATEGORIES = Object.freeze([
  'MONEY',
  'PUBLISH',
  'DELETE',
  'AUTH',
  'FREE_PII',
]);

export const ALL_APPROVAL_CATEGORIES = Object.freeze([
  ...LEGACY_APPROVAL_CATEGORIES,
  ...OWNER_ONLY_CATEGORIES,
]);

export const LEGACY_TO_OWNER_ONLY_CATEGORY = Object.freeze({
  MONEY: 'spend',
  PUBLISH: 'publish',
  DELETE: 'permission',
  AUTH: 'permission',
  FREE_PII: 'send',
});

export const APPROVAL_EXPIRY_MS = 24 * 60 * 60 * 1000;

const LEGACY_SET = new Set(LEGACY_APPROVAL_CATEGORIES);
const CRITICAL_CATEGORIES = new Set(['MONEY', 'DELETE', 'spend', 'permission', 'install']);

/**
 * Normalize either a legacy uppercase approval category (MONEY/PUBLISH/DELETE/AUTH/FREE_PII)
 * or a Phase 1 owner-only lowercase category (spend/publish/send/install/permission).
 * Preserves legacy uppercase casing when supplied in legacy form so existing UI/tests stay green.
 */
export function normalizeApprovalCategory(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Approval category must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Approval category is required' };
  }

  const upper = trimmed.toUpperCase();
  const lower = trimmed.toLowerCase();

  let category = null;
  let ownerOnlyCategory = null;

  if (LEGACY_SET.has(upper)) {
    category = upper;
    ownerOnlyCategory = LEGACY_TO_OWNER_ONLY_CATEGORY[upper];
  } else if (OWNER_ONLY_CATEGORY_SET.has(lower)) {
    category = lower;
    ownerOnlyCategory = lower;
  } else {
    return {
      ok: false,
      error: `Invalid hard-gate approval category: ${trimmed}`,
    };
  }

  return {
    ok: true,
    category,
    ownerOnlyCategory,
    ownerOnly: true,
    riskLevel: CRITICAL_CATEGORIES.has(category) ? 'CRITICAL' : 'HIGH',
  };
}

/**
 * Match an approval record against a category filter (case-insensitive across both legacy and owner-only categories).
 */
export function matchesApprovalCategory(approval, filterCategory) {
  if (!filterCategory || filterCategory === 'ALL') return true;
  const target = String(filterCategory).trim().toLowerCase();
  const legacyOrCat = String(approval?.category ?? '').trim().toLowerCase();
  const ownerOnly = String(approval?.ownerOnlyCategory ?? '').trim().toLowerCase();
  return legacyOrCat === target || ownerOnly === target;
}
