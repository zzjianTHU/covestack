import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Eye,
  GitCompare,
  RotateCcw,
  X,
} from 'lucide-react';
import type { Decision } from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';

const RISK_LABELS: Record<Decision['riskType'], { label: string; color: string }> = {
  normal: {
    label: '常规确认',
    color: 'border border-[var(--cw-border)] bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]',
  },
  frontend_ux: {
    label: '前端体验审阅',
    color: 'border border-[var(--cw-border)] bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]',
  },
  high_risk_guard: {
    label: '先问清单拦截',
    color: 'border border-amber-500/25 bg-amber-500/10 text-amber-500',
  },
  review_limit: {
    label: '审查超 2 轮裁决',
    color: 'border border-orange-500/25 bg-orange-500/10 text-orange-400',
  },
  db_destructive: {
    label: '破坏性数据库变更',
    color: 'border border-rose-500/25 bg-rose-500/10 text-rose-400',
  },
};

const STATUS_LABELS: Record<Exclude<Decision['status'], 'pending'>, { label: string; color: string }> = {
  approved: { label: '已批准', color: 'border border-emerald-500/20 bg-emerald-500/10 text-emerald-500' },
  revised: { label: '已回复', color: 'border border-amber-500/20 bg-amber-500/10 text-amber-500' },
  rejected: { label: '已驳回', color: 'border border-rose-500/20 bg-rose-500/10 text-rose-400' },
  dismissed: { label: '已忽略', color: 'border border-[var(--cw-border)] bg-[var(--cw-card-soft)] text-[var(--cw-text-faint)]' },
};

export const DecisionPopover: React.FC = () => {
  const {
    activeDecisionModal,
    setActiveDecisionModal,
    decisions,
    activeSessionId,
    sessions,
    sendChat,
    refreshBoard,
    showToast,
  } = useCoveStore();
  const [selectedOptionId, setSelectedOptionId] = useState<string>('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [inspectMode, setInspectMode] = useState<'diff' | 'preview' | null>(null);

  const currentId = activeDecisionModal?.id;

  useEffect(() => {
    setSelectedOptionId('');
    setNote('');
    setSummaryExpanded(false);
    setInspectMode(null);
  }, [currentId]);

  if (!activeDecisionModal) return null;
  const d = decisions.find((x) => x.id === activeDecisionModal.id) || activeDecisionModal;
  const risk = RISK_LABELS[d.riskType] || RISK_LABELS.normal;
  const isPending = d.status === 'pending';
  const resolvedBadge = d.status !== 'pending' ? STATUS_LABELS[d.status] : null;
  const pendingList = decisions.filter((x) => x.status === 'pending');
  const pendingIdx = pendingList.findIndex((x) => x.id === d.id);
  const trimmedNote = note.trim();
  const isCustomNoteOnly = isPending && !selectedOptionId && Boolean(trimmedNote);
  const displayedOptionId = isPending ? selectedOptionId : d.resolvedOptionId || '';

  const handleResolve = async (
    status: 'approved' | 'rejected' | 'revised' | 'dismissed',
    options?: { customNoteOnly?: boolean }
  ) => {
    setSubmitting(true);
    try {
      const effectiveOptionId =
        status === 'dismissed' || status === 'rejected' || options?.customNoteOnly
          ? undefined
          : status === 'approved'
            ? selectedOptionId || d.recommendation || d.options[0]?.id
            : selectedOptionId || undefined;
      const userNote = note.trim();
      await api.resolveDecision(d.id, {
        status,
        resolvedOptionId: effectiveOptionId,
        resolutionNote: userNote || undefined,
      });
      await refreshBoard();
      const chosenObj = effectiveOptionId
        ? d.options.find((o) => o.id === effectiveOptionId)
        : undefined;
      setActiveDecisionModal(null);
      setNote('');
      setSelectedOptionId('');
      showToast(
        status === 'dismissed'
          ? '已忽略并关闭该决策卡'
          : status === 'approved'
            ? '已拍板放行，PMO 正在按你的决定执行'
            : options?.customNoteOnly
              ? '已按你的意见回复 PMO'
              : status === 'revised'
                ? '已退回修改，PMO 已同步调整方向'
                : '已驳回该提案'
      );

      // Dismiss silently closes the card without waking the AI or spending tokens
      if (status === 'dismissed') {
        return;
      }

      // Automatically hand the decision result back to the active PMO session
      const targetSess =
        sessions.find((s) => s.id === activeSessionId && s.pmoRole !== 'archived_readonly') ||
        sessions.find((s) => s.pmoRole === 'primary');
      if (targetSess) {
        const statusText = options?.customNoteOnly
          ? '自定义意见'
          : status === 'approved'
            ? '批准执行'
            : status === 'revised'
              ? '退回调整'
              : '驳回方案';
        const lines = [
          `【决策卡已拍板：${statusText}】${d.title}`,
          `decisionId: ${d.id}`,
          chosenObj ? `选定方案：${chosenObj.label}` : '',
          userNote ? `补充意见：${userNote}` : '',
        ].filter(Boolean);
        void sendChat(targetSess.id, { content: lines.join('\n') });
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '操作失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="cw-popover cw-modal-pop flex max-h-[52vh] w-full flex-col overflow-hidden rounded-2xl">
        {/* Compact Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--cw-border)] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                isPending
                  ? 'bg-amber-500 ring-[3px] ring-amber-500/18'
                  : 'bg-[var(--cw-text-faint)]/45'
              }`}
            />
            <h3 className="truncate text-[13px] font-semibold tracking-[-0.01em]" title={d.title}>
              {d.title}
            </h3>
            <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${risk.color}`}>
              {risk.label}
            </span>
            {resolvedBadge && (
              <span
                className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${resolvedBadge.color}`}
              >
                {resolvedBadge.label}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {pendingList.length > 1 && pendingIdx >= 0 && (
              <div className="mr-1 inline-flex items-center gap-0.5 rounded-full border border-[var(--cw-border)] bg-[var(--cw-surface)] px-1 py-0.5 text-[10.5px] text-[var(--cw-text-muted)]">
                <button
                  type="button"
                  title="上一项待拍板"
                  onClick={() =>
                    setActiveDecisionModal(
                      pendingList[(pendingIdx - 1 + pendingList.length) % pendingList.length]
                    )
                  }
                  className="rounded-full p-0.5 transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <ChevronLeft className="h-3 w-3" />
                </button>
                <span className="px-1 font-mono text-[10px]">
                  {pendingIdx + 1}/{pendingList.length}
                </span>
                <button
                  type="button"
                  title="下一项待拍板"
                  onClick={() =>
                    setActiveDecisionModal(pendingList[(pendingIdx + 1) % pendingList.length])
                  }
                  className="rounded-full p-0.5 transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <ChevronRight className="h-3 w-3" />
                </button>
              </div>
            )}

            {d.diffPreview && (
              <button
                type="button"
                onClick={() => setInspectMode('diff')}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
              >
                <GitCompare className="h-3 w-3" />
                Diff
              </button>
            )}

            {d.previewUrl && (
              <button
                type="button"
                onClick={() => setInspectMode('preview')}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
              >
                <Eye className="h-3 w-3" />
                预览
              </button>
            )}

            <button
              type="button"
              onClick={() => setActiveDecisionModal(null)}
              title={isPending ? '收起' : '关闭'}
              className="rounded-lg p-1 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
            >
              {isPending ? <ChevronDown className="h-3.5 w-3.5" /> : <X className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 space-y-2.5 overflow-y-auto px-3.5 py-2.5 text-xs">
          {/* Compact Summary */}
          {d.summary && (
            <div>
              <p
                className={`text-[11.5px] leading-relaxed text-[var(--cw-text-muted)] ${
                  !summaryExpanded && d.summary.length > 120 ? 'line-clamp-2' : ''
                }`}
              >
                {d.summary}
              </p>
              {d.summary.length > 120 && (
                <button
                  type="button"
                  onClick={() => setSummaryExpanded((v) => !v)}
                  className="-ml-1 mt-1 inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[11px] font-medium text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <span>{summaryExpanded ? '收起' : '展开全文'}</span>
                  <ChevronDown
                    className={`h-3 w-3 transition-transform duration-200 ${
                      summaryExpanded ? 'rotate-180' : ''
                    }`}
                    strokeWidth={1.75}
                  />
                </button>
              )}
            </div>
          )}

          {/* Compact Options List */}
          <div className="space-y-1.5">
            {d.options.map((opt, idx) => {
              const isRec = opt.id === d.recommendation;
              const isSelected = displayedOptionId === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={!isPending}
                  onClick={() =>
                    setSelectedOptionId((prev) => (prev === opt.id ? '' : opt.id))
                  }
                  className={`w-full rounded-xl border px-3 py-2 text-left transition ${
                    isSelected
                      ? 'border-blue-500/70 bg-blue-500/10'
                      : 'border-[var(--cw-border)] bg-[var(--cw-surface)] hover:border-[var(--cw-border-strong)]'
                  } disabled:cursor-default`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold ${
                          isSelected
                            ? 'bg-blue-500 text-white'
                            : 'border border-[var(--cw-border-strong)] text-[var(--cw-text-muted)]'
                        }`}
                      >
                        {idx + 1}
                      </span>
                      <span className="text-[12.5px] font-medium text-[var(--cw-text)]">
                        {opt.label}
                      </span>
                    </div>
                    {isRec && (
                      <span className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-400">
                        推荐
                      </span>
                    )}
                  </div>
                  {opt.consequence && (
                    <p className="mt-0.5 pl-6 text-[11px] leading-snug text-[var(--cw-text-muted)]">
                      {opt.consequence}
                    </p>
                  )}
                </button>
              );
            })}
          </div>

          {/* Single-line Note */}
          {isPending ? (
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="自由意见（可直接填写后提交，不必勾选上方预设选项）"
              className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/50 px-3 py-1.5 text-[11.5px] outline-none placeholder:text-[var(--cw-text-faint)] focus:border-blue-500"
            />
          ) : (
            d.resolutionNote && (
              <div className="rounded-xl bg-[var(--cw-card-soft)] px-3 py-1.5 text-[11px] text-[var(--cw-text-muted)]">
                补充意见：{d.resolutionNote}
              </div>
            )
          )}
        </div>

        {/* Footer Actions (only when pending) */}
        {isPending && (
          <div className="flex items-center justify-between gap-2 border-t border-[var(--cw-border)] px-3.5 py-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={submitting}
                title="静默关闭该决策卡，不通知 PMO"
                onClick={() => void handleResolve('dismissed')}
                className="rounded-lg px-2 py-1 text-[11.5px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)] disabled:opacity-50"
              >
                忽略关闭
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleResolve('rejected')}
                className="rounded-lg px-2 py-1 text-[11.5px] text-rose-400 transition hover:bg-rose-500/10 disabled:opacity-50"
              >
                驳回
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleResolve('revised')}
                className="flex items-center gap-1 rounded-lg border border-[var(--cw-border-strong)] px-2.5 py-1 text-[11.5px] transition hover:bg-[var(--cw-surface-hover)] disabled:opacity-50"
              >
                <RotateCcw className="h-3 w-3" />
                退回调整
              </button>
              {isCustomNoteOnly ? (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleResolve('revised', { customNoteOnly: true })}
                  className="flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-1 text-[11.5px] font-medium text-white transition hover:bg-blue-500 disabled:opacity-50"
                >
                  <CheckCircle2 className="h-3 w-3" />
                  按我的意见发送
                </button>
              ) : (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleResolve('approved')}
                  className="flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-1 text-[11.5px] font-medium text-white transition hover:bg-blue-500 disabled:opacity-50"
                >
                  <CheckCircle2 className="h-3 w-3" />
                  {selectedOptionId ? '批准所选方案' : '批准推荐方案'}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* On-demand Diff / Preview Inspect Overlay (sibling to avoid transform containment) */}
      {inspectMode && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
          onClick={() => setInspectMode(null)}
        >
          <div
            className="cw-popover flex max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--cw-border)] px-5 py-3">
              <div className="flex items-center gap-2 text-xs font-semibold">
                {inspectMode === 'diff' ? (
                  <>
                    <GitCompare className="h-3.5 w-3.5 text-sky-400" />
                    <span>差异预览 · {d.title}</span>
                  </>
                ) : (
                  <>
                    <Eye className="h-3.5 w-3.5 text-sky-400" />
                    <span>界面预览 · {d.title}</span>
                  </>
                )}
              </div>
              <button
                type="button"
                onClick={() => setInspectMode(null)}
                className="rounded-lg p-1 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-auto p-4">
              {inspectMode === 'diff' && d.diffPreview && (
                <pre className="overflow-x-auto rounded-xl border border-[var(--cw-border)] bg-black/40 p-4 font-mono text-[11px] leading-relaxed">
                  {d.diffPreview}
                </pre>
              )}
              {inspectMode === 'preview' && d.previewUrl && (
                <div className="h-[65vh] overflow-hidden rounded-xl border border-[var(--cw-border)] bg-white">
                  <iframe src={d.previewUrl} className="h-full w-full" title="Decision Preview" />
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};

export const DecisionModal: React.FC = () => {
  const { activeNav, activeDecisionModal } = useCoveStore();

  if (!activeDecisionModal || activeNav === 'chat') return null;

  return (
    <div className="fixed bottom-5 left-1/2 z-40 w-[min(42rem,calc(100vw-2rem))] -translate-x-1/2">
      <DecisionPopover />
    </div>
  );
};
