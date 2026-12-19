import fs from 'node:fs';
import path from 'node:path';
import { TEAM_ROSTER, VALID_MEMBER_IDS } from '../shared/roster.js';
import { createInitialSeed } from './seed.js';

export const STALE_THRESHOLD_MS = 60_000;
export const MAX_DIGEST_ITEMS = 3;

const VALID_RAW_STATUSES = new Set(['IDLE', 'WORKING', 'WAITING_APPROVAL', 'NEEDS_YOU', 'DONE']);

export class TeamSpaceStore {
  constructor(options = {}) {
    this.persistPath = options.persistPath;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.listeners = new Set();
    this.events = [];
    this.approvals = [];
    this.tasks = [];
    this.handoffs = [];
    this.digest = [];
    this.routines = [];
    this.notionInbox = [];
    this.loadOrSeed();
  }

  loadOrSeed() {
    if (this.persistPath && fs.existsSync(this.persistPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8'));
        this.events = parsed.events ?? [];
        this.approvals = parsed.approvals ?? [];
        this.tasks = parsed.tasks ?? [];
        this.handoffs = parsed.handoffs ?? [];
        this.digest = (parsed.digest ?? []).slice(0, MAX_DIGEST_ITEMS);
        this.routines = parsed.routines ?? [];
        this.notionInbox = parsed.notionInbox ?? [];
        return;
      } catch {
        // Fallback to initial seed
      }
    }
    const seed = createInitialSeed(this.nowFn());
    this.events = seed.events;
    this.approvals = seed.approvals;
    this.tasks = seed.tasks;
    this.handoffs = seed.handoffs;
    this.digest = seed.digest.slice(0, MAX_DIGEST_ITEMS);
    this.routines = seed.routines;
    this.notionInbox = seed.notionInbox;
    this.persist();
  }

  persist() {
    if (!this.persistPath) return;
    fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
    const tmp = `${this.persistPath}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        {
          events: this.events,
          approvals: this.approvals,
          tasks: this.tasks,
          handoffs: this.handoffs,
          digest: this.digest,
          routines: this.routines,
          notionInbox: this.notionInbox,
        },
        null,
        2,
      ),
      'utf-8',
    );
    fs.renameSync(tmp, this.persistPath);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify() {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  setActivity(input) {
    if (!VALID_MEMBER_IDS.has(input.memberId)) {
      throw new Error(`Unknown memberId: ${input.memberId}`);
    }
    const status = input.status ?? 'WORKING';
    if (!VALID_RAW_STATUSES.has(status)) {
      throw new Error(`Invalid status: ${status}`);
    }
    const now = typeof input.timestamp === 'number' ? input.timestamp : this.nowFn();
    const event = {
      id: `evt-${now}-${Math.random().toString(36).slice(2, 7)}`,
      memberId: input.memberId,
      status,
      summary: String(input.summary ?? '').trim() || '状态更新',
      taskId: input.taskId || undefined,
      source: input.source || 'captain_sync',
      timestamp: now,
    };
    this.events.push(event);
    this.persist();
    this.notify();
    return event;
  }

  resolveApproval(approvalId, decision, note = '') {
    const item = this.approvals.find((a) => a.id === approvalId);
    if (!item) {
      const err = new Error(`Approval not found: ${approvalId}`);
      err.statusCode = 404;
      throw err;
    }
    if (item.status !== 'PENDING') {
      const err = new Error(`Approval already resolved: ${item.status}`);
      err.statusCode = 409;
      throw err;
    }
    const now = this.nowFn();
    item.status = decision;
    item.resolvedAt = now;
    item.resolvedBy = 'user';
    item.resolutionNote = note;

    const task = this.tasks.find((t) => t.id === item.taskId);
    if (task) {
      task.status = decision === 'APPROVED' ? 'IN_PROGRESS' : 'WAITING_APPROVAL';
      task.updatedAt = now;
    }

    this.events.push({
      id: `evt-apr-${now}-${Math.random().toString(36).slice(2, 6)}`,
      memberId: item.requesterId,
      status: decision === 'APPROVED' ? 'WORKING' : 'IDLE',
      summary:
        decision === 'APPROVED'
          ? `审批已通过：${item.title}`
          : `审批已拒绝：${item.title}${note ? `（${note}）` : ''}`,
      taskId: item.taskId,
      source: 'approval_gate',
      timestamp: now,
    });

    this.persist();
    this.notify();
    return item;
  }

  submitNotionInbox(input) {
    if (!VALID_MEMBER_IDS.has(input.authorId)) {
      throw new Error(`Unknown authorId: ${input.authorId}`);
    }
    const now = this.nowFn();
    const item = {
      id: `inbox-${now}-${Math.random().toString(36).slice(2, 6)}`,
      authorId: input.authorId,
      title: String(input.title ?? '').trim() || '未命名草稿',
      excerpt: String(input.excerpt ?? ''),
      targetPage: String(input.targetPage ?? 'Rain的工作空间'),
      submittedAt: now,
      status: 'PENDING_MUSE',
    };
    this.notionInbox.unshift(item);
    this.events.push({
      id: `evt-inbox-${now}`,
      memberId: input.authorId,
      status: 'DONE',
      summary: `已投递至 Notion 只读收件箱：${item.title}`,
      source: 'notion_inbox',
      timestamp: now,
    });
    this.persist();
    this.notify();
    return item;
  }

  commitNotionInbox(itemId, actorId) {
    if (actorId !== 'muse') {
      const err = new Error('Notion 单点写入门禁：仅队长 Muse 可验收并写入 Notion 总库');
      err.statusCode = 403;
      throw err;
    }
    const item = this.notionInbox.find((i) => i.id === itemId);
    if (!item) {
      const err = new Error(`Inbox item not found: ${itemId}`);
      err.statusCode = 404;
      throw err;
    }
    const now = this.nowFn();
    item.status = 'COMMITTED';
    item.committedBy = 'muse';
    item.committedAt = now;
    this.events.push({
      id: `evt-commit-${now}`,
      memberId: 'muse',
      status: 'WORKING',
      summary: `Muse 单点写入 Notion：${item.title}（署名归因：${item.authorId}）`,
      source: 'notion_inbox',
      timestamp: now,
    });
    this.persist();
    this.notify();
    return item;
  }

  promoteRoutine(routineId) {
    const routine = this.routines.find((r) => r.id === routineId);
    if (!routine) {
      const err = new Error(`Routine not found: ${routineId}`);
      err.statusCode = 404;
      throw err;
    }
    if (routine.manualRuns < 3) {
      const err = new Error(
        `Routine 晋升门禁拦截：需手动跑通至少 3 次（当前 ${routine.manualRuns} 次）`,
      );
      err.statusCode = 400;
      throw err;
    }
    routine.promoted = true;
    this.persist();
    this.notify();
    return routine;
  }

  getSnapshot(atTime) {
    const now = atTime ?? this.nowFn();
    const latestByMember = new Map();
    for (const evt of this.events) {
      const prev = latestByMember.get(evt.memberId);
      if (!prev || evt.timestamp >= prev.timestamp) {
        latestByMember.set(evt.memberId, evt);
      }
    }

    const members = TEAM_ROSTER.map((profile) => {
      const last = latestByMember.get(profile.id);
      const lastEventAt = last ? last.timestamp : now;
      const ageMs = Math.max(0, now - lastEventAt);
      const staleAgeSec = Math.floor(ageMs / 1000);
      const rawStatus = last ? last.status : 'IDLE';
      const isStale = ageMs > STALE_THRESHOLD_MS;
      const status = isStale ? 'STALE' : rawStatus;
      const animationActive = !isStale && status !== 'DONE';

      return {
        profile,
        status,
        rawStatus,
        summary: last ? last.summary : '等待真实事件接入',
        currentTaskId: last?.taskId ?? null,
        lastEventAt,
        lastEventSource: last?.source ?? 'system',
        lastEventNote: last
          ? `${last.source} @ ${new Date(last.timestamp).toISOString()}`
          : '暂无事件',
        staleAgeSec,
        isStale,
        animationActive,
      };
    });

    const pendingApprovals = this.approvals.filter((a) => a.status === 'PENDING');
    const latestDelivery =
      this.tasks.find((t) => t.status === 'DELIVERED')?.title ?? '暂无交付';

    const widget = {
      updatedAt: now,
      pendingApprovals: pendingApprovals.length,
      activeMembers: members.filter((m) => m.status === 'WORKING').length,
      staleMembers: members.filter((m) => m.isStale).length,
      latestDelivery,
      topAlert: pendingApprovals[0]?.title ?? null,
    };

    return {
      serverTime: now,
      staleThresholdSec: STALE_THRESHOLD_MS / 1000,
      members,
      approvals: [...this.approvals],
      tasks: [...this.tasks],
      handoffs: [...this.handoffs],
      digest: this.digest.slice(0, MAX_DIGEST_ITEMS),
      routines: [...this.routines],
      notionInbox: [...this.notionInbox],
      recentEvents: [...this.events].slice(-50).reverse(),
      widget,
    };
  }
}
