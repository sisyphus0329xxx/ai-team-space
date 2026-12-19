import { DRILL_SCENARIOS } from '/shared/replayEngine.js';
import { escapeHtml } from './office.js';

export function renderReplayBar(replayState) {
  if (!replayState.active) return '';

  const total = replayState.frames.length;
  const idx = replayState.frameIndex;
  const current = replayState.frames[idx];
  const lastEvt = current?.events?.[current.events.length - 1];

  const scenarioBtns = DRILL_SCENARIOS.map(
    (s) => `
      <button type="button"
        class="chip-btn ${replayState.sourceId === s.id ? 'active' : ''}"
        data-action="replay-load-drill"
        data-scenario-id="${escapeHtml(s.id)}">
        ${escapeHtml(s.name)}
      </button>
    `,
  ).join('');

  const speedBtns = [0.5, 1, 2, 4]
    .map(
      (spd) => `
      <button type="button"
        class="btn-xs ${replayState.speed === spd ? 'btn-primary' : ''}"
        data-action="replay-speed"
        data-speed="${spd}">
        ${spd}x
      </button>
    `,
    )
    .join('');

  const dotsHtml = replayState.frames
    .map((f, i) => {
      const hasAlert = (f.events ?? []).some(
        (e) =>
          e.type === 'budget.threshold_crossed' ||
          e.type === 'agent.stale_escalated' ||
          e.type === 'approval.requested',
      );
      return `
        <button type="button"
          class="replay-dot ${i === idx ? 'is-current' : ''} ${hasAlert ? 'is-alert' : ''}"
          data-action="replay-seek"
          data-frame-index="${i}"
          title="${escapeHtml(f.label)}">
          ${i + 1}
        </button>
      `;
    })
    .join('');

  return `
    <section class="replay-bar" aria-label="演练回放控制台">
      <div class="replay-bar-top">
        <div class="replay-banner-title">
          <span class="replay-badge">🎬 REPLAY 回放中（只读隔离快照，不影响实时状态）</span>
          <strong>${escapeHtml(replayState.title)}</strong>
        </div>
        <button type="button" class="btn-reject" data-action="exit-replay">退出回放 · 恢复实时</button>
      </div>

      <div class="replay-scenarios">
        <button type="button"
          class="chip-btn ${replayState.sourceId === 'live' ? 'active' : ''}"
          data-action="replay-load-live">
          实时事件时间轴
        </button>
        ${scenarioBtns}
      </div>

      <div class="replay-controls">
        <div class="btn-row">
          <button type="button" class="btn-xs" data-action="replay-step" data-delta="-1" ${idx <= 0 ? 'disabled' : ''}>⏮ 上一帧</button>
          <button type="button" class="btn-primary" data-action="replay-toggle-play">
            ${replayState.playing ? '⏸ 暂停' : '▶ 播放'}
          </button>
          <button type="button" class="btn-xs" data-action="replay-step" data-delta="1" ${idx >= total - 1 ? 'disabled' : ''}>⏭ 下一帧</button>
        </div>

        <input type="range"
          class="replay-slider"
          min="0"
          max="${Math.max(0, total - 1)}"
          value="${idx}"
          data-replay-slider="true"
          aria-label="回放时间轴滑块" />

        <div class="btn-row">
          <span class="mono-dim">帧 ${total > 0 ? idx + 1 : 0}/${total}</span>
          ${speedBtns}
        </div>
      </div>

      <div class="replay-dots">${dotsHtml}</div>

      ${
        current
          ? `
        <div class="replay-frame-caption">
          <span class="tag-blue">${escapeHtml(current.label)}</span>
          <span>${escapeHtml(lastEvt?.summary ?? '时间推进检查点（无新事件，观察 STALE 状态演进）')}</span>
          <span class="mono-dim">${new Date(current.evalAt).toLocaleTimeString()}</span>
        </div>`
          : ''
      }
    </section>
  `;
}
