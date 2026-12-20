import {
  createTeamEvent,
  EVENT_CHANNELS,
  EVENT_TYPES,
  VALID_AGENT_STATUSES,
} from '../shared/eventSchema.js';
import { VALID_MEMBER_IDS } from '../shared/roster.js';
import { ALL_APPROVAL_CATEGORIES } from '../shared/approvals.js';
import { TASK_STATES } from '../shared/taskStates.js';

const APPROVAL_CATEGORIES = ALL_APPROVAL_CATEGORIES;

export const MCP_TOOLS = Object.freeze([
  {
    name: 'get_state',
    title: 'Get Workspace State',
    description:
      'Read the live AI Team Space snapshot derived from real EventBus v1.0 events (7 members with layered STALE freshness, token budget breaker, pending approvals, tasks, widget summary, and optional recent events).',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectId: {
          type: 'string',
          description: 'Optional project filter (e.g. "proj-ai-team-space", "proj-sisyphus-ai", "proj-brand-rain", or "ALL").',
        },
        memberId: {
          type: 'string',
          description: 'Optional member ID filter (muse, gemini, antigravity, claude, chatgpt, grok, doubao).',
        },
        includeEvents: {
          type: 'boolean',
          description: 'Whether to include recent EventBus entries (default true).',
        },
        eventLimit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum number of recent events to return (default 15, max 50).',
        },
      },
    },
  },
  {
    name: 'post_event',
    title: 'Post Canonical TeamEvent v1.0',
    description:
      'Publish a canonical TeamEvent v1.0 envelope to the append-only EventBus with strict schema validation, idempotency deduplication, FSM transition guard, and 100% token budget circuit breaker enforcement. Non-captain tokens cannot spoof another actor_id/member_id or commit Notion inbox items.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'summary'],
      properties: {
        type: {
          type: 'string',
          enum: [...EVENT_TYPES],
          description: 'Canonical TeamEvent v1.0 event type.',
        },
        summary: {
          type: 'string',
          description: 'Human-readable event summary derived from real work.',
        },
        member_id: {
          type: ['string', 'null'],
          description: 'Target member ID (defaults to authenticated caller; non-captains may only target self).',
        },
        memberId: {
          type: ['string', 'null'],
          description: 'Alias for member_id.',
        },
        actor_id: {
          type: 'string',
          description: 'Actor ID (defaults to authenticated caller; non-captains may only act as self).',
        },
        actorId: {
          type: 'string',
          description: 'Alias for actor_id.',
        },
        project_id: {
          type: 'string',
          description: 'Project ID (defaults to proj-ai-team-space).',
        },
        projectId: {
          type: 'string',
          description: 'Alias for project_id.',
        },
        task_id: {
          type: ['string', 'null'],
          description: 'Optional linked task ID.',
        },
        taskId: {
          type: ['string', 'null'],
          description: 'Alias for task_id.',
        },
        channel: {
          type: 'string',
          enum: [...EVENT_CHANNELS],
          description: 'Source channel (defaults to "mcp_remote").',
        },
        idempotency_key: {
          type: 'string',
          description: 'Optional idempotency key to prevent duplicate writes on retry.',
        },
        idempotencyKey: {
          type: 'string',
          description: 'Alias for idempotency_key.',
        },
        event_id: {
          type: 'string',
          description: 'Optional explicit event ID.',
        },
        source_ref: {
          type: 'string',
          description: 'Optional source reference string.',
        },
        ts: {
          type: 'number',
          description: 'Optional epoch timestamp in ms.',
        },
        schema_version: {
          type: 'string',
          description: 'Schema version (must be "1.0" if explicitly provided).',
        },
        payload: {
          type: 'object',
          description: 'Structured event payload matching the event type invariants.',
        },
      },
    },
  },
  {
    name: 'set_activity',
    title: 'Set Member Activity',
    description:
      'Update a team member business status and live activity summary via the canonical TeamEvent v1.0 legacy adapter. Enforces per-member anti-spoofing, FSM transition guards, and 100% token budget circuit breaker.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['status', 'summary'],
      properties: {
        status: {
          type: 'string',
          enum: [...VALID_AGENT_STATUSES],
          description: 'New business status (e.g. WORKING, IDLE, HANDOFF, DONE, BLOCKED, NEEDS_YOU, WAITING_APPROVAL).',
        },
        summary: {
          type: 'string',
          description: 'Concise factual summary of current activity.',
        },
        memberId: {
          type: 'string',
          description: 'Target member ID (defaults to authenticated caller; only captain muse may update other members).',
        },
        member_id: {
          type: 'string',
          description: 'Alias for memberId.',
        },
        projectId: {
          type: 'string',
          description: 'Optional project ID.',
        },
        project_id: {
          type: 'string',
          description: 'Alias for projectId.',
        },
        taskId: {
          type: 'string',
          description: 'Optional linked task ID.',
        },
        task_id: {
          type: 'string',
          description: 'Alias for taskId.',
        },
        idempotency_key: {
          type: 'string',
          description: 'Optional idempotency key.',
        },
      },
    },
  },
  {
    name: 'request_approval',
    title: 'Request Hard-Gate Approval',
    description:
      'Submit a hard-gate approval request for irreversible owner-only actions (spend/publish/send/install/permission and legacy MONEY/PUBLISH/DELETE/AUTH/FREE_PII). Creates a PENDING approval item (24h expiry, never auto-approved) and transitions the requester to WAITING_APPROVAL.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['category', 'title', 'summary'],
      properties: {
        category: {
          type: 'string',
          enum: [...APPROVAL_CATEGORIES],
          description: 'Hard-gate category requiring human sign-off (owner-only: spend/publish/send/install/permission; legacy: MONEY/PUBLISH/DELETE/AUTH/FREE_PII).',
        },
        title: {
          type: 'string',
          description: 'Short decision title.',
        },
        summary: {
          type: 'string',
          description: 'Why human approval is required and key facts.',
        },
        requesterId: {
          type: 'string',
          description: 'Requester member ID (defaults to authenticated caller; non-captains cannot spoof).',
        },
        requester_id: {
          type: 'string',
          description: 'Alias for requesterId.',
        },
        projectId: {
          type: 'string',
          description: 'Optional project ID.',
        },
        project_id: {
          type: 'string',
          description: 'Alias for projectId.',
        },
        taskId: {
          type: 'string',
          description: 'Optional linked task ID.',
        },
        task_id: {
          type: 'string',
          description: 'Alias for taskId.',
        },
        idempotency_key: {
          type: 'string',
          description: 'Optional idempotency key; duplicates return the original approval without creating a duplicate.',
        },
        idempotencyKey: {
          type: 'string',
          description: 'Alias for idempotency_key.',
        },
        irreversibleImpact: {
          type: 'string',
          description: 'What cannot be undone once executed.',
        },
        rollbackPoint: {
          type: 'string',
          description: 'Fallback or rollback point if rejected/aborted.',
        },
        evidenceRef: {
          type: 'string',
          description: 'Evidence reference (file, test log, or doc).',
        },
      },
    },
  },
  {
    name: 'list_tasks',
    title: 'List Team Tasks',
    description:
      'Query tasks in the AI Team Space ledger with optional project, owner ("ME" resolves to authenticated member), simplified state ("queued", "running", "needs_owner", "done", "failed") or legacy status ("ALL", "OPEN", "IN_PROGRESS", "WAITING_APPROVAL", "DELIVERED"), search, and limit filters.',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectId: {
          type: 'string',
          description: 'Optional project filter or "ALL".',
        },
        project_id: {
          type: 'string',
          description: 'Alias for projectId.',
        },
        ownerId: {
          type: 'string',
          description: 'Optional owner member ID, "ALL", or "ME" (authenticated caller).',
        },
        owner_id: {
          type: 'string',
          description: 'Alias for ownerId.',
        },
        state: {
          type: 'string',
          enum: [...TASK_STATES, 'ALL'],
          description: 'Optional simplified task state filter (queued, running, needs_owner, done, failed, or ALL).',
        },
        status: {
          type: 'string',
          description: 'Optional status filter: ALL, OPEN, IN_PROGRESS, WAITING_APPROVAL, DELIVERED, or simplified state.',
        },
        search: {
          type: 'string',
          description: 'Optional case-insensitive substring search across id, title, summary, evidence.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum tasks to return (default 50, max 100).',
        },
      },
    },
  },
]);

const TOOL_NAMES = new Set(MCP_TOOLS.map((t) => t.name));

function normalizeArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) return {};
  if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    const err = new Error('Tool arguments must be a JSON object');
    err.statusCode = 400;
    err.rpcCode = -32602;
    throw err;
  }
  return rawArgs;
}

function handleGetState(args, { store, principal }) {
  const projectId = args.projectId ?? args.project_id;
  const memberId = args.memberId ?? args.member_id;
  const includeEvents = args.includeEvents !== false;
  const rawLimit = Number(args.eventLimit ?? 15);
  const eventLimit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(50, Math.floor(rawLimit)))
    : 15;

  if (memberId !== undefined && memberId !== null && memberId !== 'ALL') {
    if (!VALID_MEMBER_IDS.has(String(memberId))) {
      const err = new Error(`Invalid memberId: ${memberId}`);
      err.statusCode = 400;
      err.code = 'INVALID_MEMBER';
      throw err;
    }
  }

  const snapshot = store.getSnapshot(
    projectId && projectId !== 'ALL' ? { projectId: String(projectId) } : undefined,
  );

  const members =
    memberId && memberId !== 'ALL'
      ? snapshot.members.filter((m) => m.profile.id === String(memberId))
      : snapshot.members;

  return {
    caller: {
      memberId: principal.memberId,
      memberName: principal.memberName,
      role: principal.role,
    },
    serverTime: snapshot.serverTime,
    activeProjectId: snapshot.activeProjectId ?? 'ALL',
    staleBreakdown: snapshot.staleBreakdown,
    ownerOnlyCategories: snapshot.ownerOnlyCategories,
    taskStates: snapshot.taskStates,
    budget: snapshot.budget,
    widget: snapshot.widget,
    eventBusMeta: snapshot.eventBusMeta,
    pendingApprovals: snapshot.approvals.filter((a) => a.status === 'PENDING'),
    members,
    tasksCount: snapshot.tasks.length,
    projects: snapshot.projects,
    ...(includeEvents ? { recentEvents: snapshot.recentEvents.slice(0, eventLimit) } : {}),
  };
}

function handlePostEvent(args, { store, auth, principal }) {
  const actorId = String(args.actor_id ?? args.actorId ?? principal.memberId);
  const hasExplicitNullMember = args.member_id === null || args.memberId === null;
  const memberId = hasExplicitNullMember
    ? null
    : String(args.member_id ?? args.memberId ?? principal.memberId);

  if (principal.role !== 'captain' && actorId !== principal.memberId) {
    const err = new Error(
      `权限拦截：成员 ${principal.memberId} 不可冒用 actor_id=${actorId}（仅队长 Muse 可跨成员同步）`,
    );
    err.statusCode = 403;
    err.code = 'FORBIDDEN_IMPERSONATION';
    throw err;
  }

  if (memberId !== null) {
    auth.assertMemberAccess(principal, memberId, 'member_id');
  }

  if (args.type === 'inbox.committed' && principal.role !== 'captain') {
    const err = new Error('Notion 单点写入门禁：仅队长 Muse 可发布 inbox.committed');
    err.statusCode = 403;
    err.code = 'FORBIDDEN_NOTION_WRITE';
    throw err;
  }

  const canonical = createTeamEvent(
    {
      schema_version: args.schema_version,
      event_id: args.event_id,
      idempotency_key: args.idempotency_key ?? args.idempotencyKey,
      ts: args.ts,
      type: args.type,
      channel: args.channel ?? 'mcp_remote',
      actor_id: actorId,
      member_id: memberId,
      project_id: args.project_id ?? args.projectId,
      task_id: args.task_id ?? args.taskId ?? null,
      source_ref: args.source_ref ?? `mcp_remote:${principal.memberId}`,
      summary: args.summary,
      payload: args.payload ?? {},
    },
    store.nowFn(),
  );

  const result = store.publishEvent(canonical);
  return {
    accepted: result.accepted,
    deduplicated: result.deduplicated,
    event: result.event,
    member: memberId ? store.getMemberProjection(memberId) : null,
    budget: store.getBudgetState(),
  };
}

function handleSetActivity(args, { store, auth, principal }) {
  const memberId = String(args.memberId ?? args.member_id ?? principal.memberId);
  auth.assertMemberAccess(principal, memberId, 'memberId');

  const event = store.setActivity({
    memberId,
    status: args.status,
    summary: args.summary,
    projectId: args.projectId ?? args.project_id,
    taskId: args.taskId ?? args.task_id,
    idempotency_key: args.idempotency_key,
    actor_id: principal.memberId,
    source: 'mcp_remote',
    source_ref: `mcp_remote/set_activity:${principal.memberId}`,
  });

  return {
    event,
    member: store.getMemberProjection(memberId),
    budget: store.getBudgetState(),
  };
}

function handleRequestApproval(args, { store, auth, principal }) {
  const requesterId = String(args.requesterId ?? args.requester_id ?? principal.memberId);
  auth.assertMemberAccess(principal, requesterId, 'requesterId');

  const { approval, deduplicated } = store.createApprovalWithMeta({
    category: args.category,
    title: args.title,
    summary: args.summary,
    requesterId,
    projectId: args.projectId ?? args.project_id,
    taskId: args.taskId ?? args.task_id,
    idempotency_key: args.idempotency_key ?? args.idempotencyKey,
    irreversibleImpact: args.irreversibleImpact,
    rollbackPoint: args.rollbackPoint,
    evidenceRef: args.evidenceRef,
  });

  return {
    approval,
    deduplicated,
    pendingCount: store.queryApprovals({ status: 'PENDING' }).length,
    member: store.getMemberProjection(requesterId),
  };
}

function handleListTasks(args, { store, principal }) {
  const projectId = args.projectId ?? args.project_id;
  let ownerId = args.ownerId ?? args.owner_id;
  if (typeof ownerId === 'string' && ownerId.toUpperCase() === 'ME') {
    ownerId = principal.memberId;
  }
  if (ownerId !== undefined && ownerId !== null && ownerId !== 'ALL') {
    if (!VALID_MEMBER_IDS.has(String(ownerId))) {
      const err = new Error(`Invalid ownerId: ${ownerId}`);
      err.statusCode = 400;
      err.code = 'INVALID_MEMBER';
      throw err;
    }
  }

  const filters = {
    projectId: projectId ? String(projectId) : 'ALL',
    ownerId: ownerId ? String(ownerId) : 'ALL',
    ...(args.state !== undefined ? { state: String(args.state) } : {}),
    status: args.status ? String(args.status).toUpperCase() : 'ALL',
    search: args.search ? String(args.search) : '',
    limit: args.limit,
  };

  return {
    filters,
    ...store.queryTasks(filters),
  };
}

export function executeMcpTool(name, rawArgs, context) {
  if (!TOOL_NAMES.has(name)) {
    const err = new Error(`Unknown MCP tool: ${name}`);
    err.statusCode = 400;
    err.rpcCode = -32602;
    throw err;
  }

  const args = normalizeArgs(rawArgs);
  const { auth, principal } = context;
  if (typeof auth.assertToolScope === 'function') {
    auth.assertToolScope(principal, name);
  }
  auth.recordToolCall(principal.memberId, name);

  switch (name) {
    case 'get_state':
      return handleGetState(args, context);
    case 'post_event':
      return handlePostEvent(args, context);
    case 'set_activity':
      return handleSetActivity(args, context);
    case 'request_approval':
      return handleRequestApproval(args, context);
    case 'list_tasks':
      return handleListTasks(args, context);
    default: {
      const err = new Error(`Unknown MCP tool: ${name}`);
      err.statusCode = 400;
      err.rpcCode = -32602;
      throw err;
    }
  }
}
