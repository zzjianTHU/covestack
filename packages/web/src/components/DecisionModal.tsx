import React, { useEffect, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Eye,
  GitCompare,
  RotateCcw,
  Send,
  X,
} from 'lucide-react';
import {
  formatDecisionTargetLabel,
  resolveDecisionTargetSession,
  type Decision,
  type Session,
} from '@coveworker/shared';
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

type ResolveStatus = 'approved' | 'rejected' | 'revised' | 'dismissed';

interface DecisionDraft {
  status?: ResolveStatus;
  optionId: string;
  note: string;
  customNoteOnly?: boolean;
}

const EMPTY_DRAFT: DecisionDraft = { optionId: '', note: '' };

function isDraftStaged(draft?: DecisionDraft): boolean {
  if (!draft) return false;
  return Boolean(draft.status || draft.optionId || draft.note.trim());
}

function resolveEffectiveDraft(
  decision: Decision,
  draft: DecisionDraft
): {
  status: ResolveStatus;
  resolvedOptionId?: string;
  resolutionNote?: string;
  customNoteOnly?: boolean;
} {
  const userNote = draft.note.trim();
  const status: ResolveStatus =
    draft.status ||
    (draft.optionId ? 'approved' : userNote ? 'revised' : 'approved');
  const customNoteOnly =
    draft.customNoteOnly ?? (!draft.status && !draft.optionId && Boolean(userNote));
  const resolvedOptionId =
    status === 'dismissed' || status === 'rejected' || customNoteOnly
      ? undefined
      : status === 'approved'
        ? draft.optionId || decision.recommendation || decision.options[0]?.id
        : draft.optionId || undefined;
  return {
    status,
    resolvedOptionId,
    resolutionNote: userNote || undefined,
    customNoteOnly,
  };
}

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
  const [draftsById, setDraftsById] = useState<Record<string, DecisionDraft>>({});
  const [submitting, setSubmitting] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [inspectMode, setInspectMode] = useState<'diff' | 'preview' | null>(null);

  const currentId = activeDecisionModal?.id;

  useEffect(() => {
    setSummaryExpanded(false);
    setInspectMode(null);
  }, [currentId]);

  // Prune drafts for decisions that are no longer pending
  useEffect(() => {
    const pendingIds = new Set(decisions.filter((x) => x.status === 'pending').map((x) => x.id));
    setDraftsById((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => pendingIds.has(k))) return prev;
      const next: Record<string, DecisionDraft> = {};
      for (const k of keys) {
        if (pendingIds.has(k)) next[k] = prev[k];
      }
      return next;
    });
  }, [decisions]);

  if (!activeDecisionModal) return null;
  const d = decisions.find((x) => x.id === activeDecisionModal.id) || activeDecisionModal;
  const risk = RISK_LABELS[d.riskType] || RISK_LABELS.normal;
  const isPending = d.status === 'pending';
  const resolvedBadge = d.status !== 'pending' ? STATUS_LABELS[d.status] : null;
  const pendingList = decisions.filter((x) => x.status === 'pending');
  const pendingIdx = pendingList.findIndex((x) => x.id === d.id);
  const isMultiPending = isPending && pendingList.length > 1;
  const previewTargetSess = isPending
    ? resolveDecisionTargetSession(d, sessions, { activeSessionId })
    : undefined;
  const showCrossSessionTarget = Boolean(
    previewTargetSess && previewTargetSess.id !== activeSessionId
  );

  const currentDraft = draftsById[d.id] || EMPTY_DRAFT;
  const selectedOptionId = currentDraft.optionId;
  const note = currentDraft.note;
  const trimmedNote = note.trim();
  const isCustomNoteOnly = isPending && !selectedOptionId && Boolean(trimmedNote);
  const displayedOptionId = isPending ? selectedOptionId : d.resolvedOptionId || '';

  const stagedEntries = pendingList
    .map((item) => ({ item, draft: draftsById[item.id] }))
    .filter((entry): entry is { item: Decision; draft: DecisionDraft } =>
      isDraftStaged(entry.draft)
    );
  const stagedCount = stagedEntries.length;
  const allPendingStaged = isMultiPending && stagedCount === pendingList.length;

  const updateCurrentDraft = (updater: (prev: DecisionDraft) => DecisionDraft) => {
    setDraftsById((prev) => ({
      ...prev,
      [d.id]: updater(prev[d.id] || EMPTY_DRAFT),
    }));
  };

  const findNextUndecided = (
    draftMap: Record<string, DecisionDraft>,
    afterIndex: number
  ): Decision | null => {
    for (let offset = 1; offset <= pendingList.length; offset += 1) {
      const candidate = pendingList[(afterIndex + offset) % pendingList.length];
      if (!isDraftStaged(draftMap[candidate.id])) {
        return candidate;
      }
    }
    return null;
  };

  const submitBatch = async (
    entries: Array<{ decision: Decision; draft: DecisionDraft }>,
    closeAfter = true
  ) => {
    if (entries.length === 0) return;
    setSubmitting(true);
    try {
      const resolvedItems = entries.map(({ decision, draft }) => ({
        decision,
        resolved: resolveEffectiveDraft(decision, draft),
      }));

      await Promise.all(
        resolvedItems.map(({ decision, resolved }) =>
          api.resolveDecision(decision.id, {
            status: resolved.status,
            resolvedOptionId: resolved.resolvedOptionId,
            resolutionNote: resolved.resolutionNote,
          })
        )
      );
      await refreshBoard();

      const resolvedIds = new Set(resolvedItems.map((x) => x.decision.id));
      setDraftsById((prev) => {
        const next: Record<string, DecisionDraft> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (!resolvedIds.has(k)) next[k] = v;
        }
        return next;
      });

      const remainingPending = pendingList.filter((item) => !resolvedIds.has(item.id));
      if (closeAfter || remainingPending.length === 0) {
        setActiveDecisionModal(null);
      } else {
        setActiveDecisionModal(remainingPending[0]);
      }

      const nonDismissed = resolvedItems.filter((x) => x.resolved.status !== 'dismissed');
      if (nonDismissed.length === 0) {
        showToast(
          resolvedItems.length > 1
            ? `已忽略并关闭 ${resolvedItems.length} 项决策卡`
            : '已忽略并关闭该决策卡'
        );
        return;
      }

      const latestState = useCoveStore.getState();
      const latestSessions = latestState.sessions;
      const latestActiveSessionId = latestState.activeSessionId;

      const groupsByTarget = new Map<
        string,
        {
          target: Session;
          items: Array<{
            decision: Decision;
            resolved: ReturnType<typeof resolveEffectiveDraft>;
          }>;
        }
      >();
      for (const entry of nonDismissed) {
        const target = resolveDecisionTargetSession(entry.decision, latestSessions, {
          activeSessionId: latestActiveSessionId,
          resolvedStatus: entry.resolved.status,
        });
        if (!target) continue;
        const existing = groupsByTarget.get(target.id);
        if (existing) {
          existing.items.push(entry);
        } else {
          groupsByTarget.set(target.id, { target, items: [entry] });
        }
      }

      const targetGroups = Array.from(groupsByTarget.values());
      const targetName =
        targetGroups.length === 1
          ? targetGroups[0].target.pmoRole === 'primary'
            ? 'PMO'
            : formatDecisionTargetLabel(targetGroups[0].target)
          : targetGroups.length > 1
            ? '各对应会话'
            : 'PMO';

      showToast(
        nonDismissed.length > 1
          ? `已统一拍板 ${nonDismissed.length} 项决策，已发送给 ${targetName}`
          : nonDismissed[0].resolved.status === 'approved'
            ? `已拍板放行，${targetName} 正在按你的决定执行`
            : nonDismissed[0].resolved.customNoteOnly
              ? `已按你的意见回复 ${targetName}`
              : nonDismissed[0].resolved.status === 'revised'
                ? `已退回修改，${targetName} 已同步调整方向`
                : '已驳回该提案'
      );

      if (targetGroups.length === 0) return;

      const statusLabelOf = (r: ReturnType<typeof resolveEffectiveDraft>) =>
        r.customNoteOnly
          ? '自定义意见'
          : r.status === 'approved'
            ? '批准执行'
            : r.status === 'revised'
              ? '退回调整'
              : '驳回方案';

      for (const { target, items } of targetGroups) {
        if (items.length === 1) {
          const { decision, resolved } = items[0];
          const chosenObj = resolved.resolvedOptionId
            ? decision.options.find((o) => o.id === resolved.resolvedOptionId)
            : undefined;
          const lines = [
            `【决策卡已拍板：${statusLabelOf(resolved)}】${decision.title}`,
            `decisionId: ${decision.id}`,
            chosenObj ? `选定方案：${chosenObj.label}` : '',
            resolved.resolutionNote ? `补充意见：${resolved.resolutionNote}` : '',
          ].filter(Boolean);
          void sendChat(target.id, { content: lines.join('\n') });
        } else {
          const blocks = items.map(({ decision, resolved }, idx) => {
            const chosenObj = resolved.resolvedOptionId
              ? decision.options.find((o) => o.id === resolved.resolvedOptionId)
              : undefined;
            const lines = [
              `${idx + 1}. [${statusLabelOf(resolved)}] ${decision.title} (decisionId: ${decision.id})`,
              chosenObj ? `   选定方案：${chosenObj.label}` : '',
              resolved.resolutionNote ? `   补充意见：${resolved.resolutionNote}` : '',
            ].filter(Boolean);
            return lines.join('\n');
          });
          const content = `【批量决策已拍板（共 ${items.length} 项）】\n${blocks.join('\n')}`;
          void sendChat(target.id, { content });
        }
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '操作失败');
    } finally {
      setSubmitting(false);
    }
  };

  // Single-item immediate resolve OR stage-and-advance in multi-decision mode
  const handleAction = async (
    status: ResolveStatus,
    options?: { customNoteOnly?: boolean }
  ) => {
    const nextDraft: DecisionDraft = {
      ...currentDraft,
      status,
      optionId:
        status === 'dismissed' || status === 'rejected' || options?.customNoteOnly
          ? ''
          : status === 'approved'
            ? currentDraft.optionId || d.recommendation || d.options[0]?.id || ''
            : currentDraft.optionId,
      customNoteOnly: options?.customNoteOnly,
    };

    if (!isMultiPending) {
      await submitBatch([{ decision: d, draft: nextDraft }], true);
      return;
    }

    const updatedMap: Record<string, DecisionDraft> = {
      ...draftsById,
      [d.id]: nextDraft,
    };
    setDraftsById(updatedMap);

    const nextUndecided = findNextUndecided(updatedMap, pendingIdx);
    if (nextUndecided) {
      setActiveDecisionModal(nextUndecided);
      return;
    }

    // All pending items now have a decision! Ready for unified submit (or user can review & click submit).
    showToast(`全部 ${pendingList.length} 项已选好，点击「统一发出」一次性提交`);
  };

  const handleBatchSubmitAll = async () => {
    // Include currently viewed item too if it wasn't explicitly staged yet and nothing else was staged
    const mapToSubmit: Record<string, DecisionDraft> = { ...draftsById };
    if (!isDraftStaged(mapToSubmit[d.id]) && stagedCount === 0) {
      mapToSubmit[d.id] = {
        ...currentDraft,
        status: isCustomNoteOnly ? 'revised' : 'approved',
        optionId: isCustomNoteOnly
          ? ''
          : currentDraft.optionId || d.recommendation || d.options[0]?.id || '',
        customNoteOnly: isCustomNoteOnly,
      };
    }
    const entries = pendingList
      .map((item) => ({ decision: item, draft: mapToSubmit[item.id] }))
      .filter((x): x is { decision: Decision; draft: DecisionDraft } => isDraftStaged(x.draft));
    await submitBatch(entries, true);
  };

  return (
    <>
      <div className="cw-popover cw-modal-pop flex max-h-[58vh] w-full flex-col overflow-hidden rounded-2xl">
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
            {showCrossSessionTarget && previewTargetSess && (
              <span
                title={`拍板结果将自动回传给「${formatDecisionTargetLabel(previewTargetSess)}」，不会发送到当前子窗口`}
                className="shrink-0 rounded-md border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-400"
              >
                回传至：{formatDecisionTargetLabel(previewTargetSess)}
              </span>
            )}
            {resolvedBadge && (
              <span
                className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${resolvedBadge.color}`}
              >
                {resolvedBadge.label}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {isMultiPending && pendingIdx >= 0 && (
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

        {/* Multi-Decision Batch Stepper Bar */}
        {isMultiPending && (
          <div className="flex items-center gap-1.5 overflow-x-auto border-b border-[var(--cw-border)]/70 bg-[var(--cw-card-soft)]/55 px-3.5 py-1.5 text-[11px]">
            <span className="shrink-0 text-[10.5px] text-[var(--cw-text-faint)]">
              已定 {stagedCount}/{pendingList.length}：
            </span>
            {pendingList.map((item, idx) => {
              const draft = draftsById[item.id];
              const staged = isDraftStaged(draft);
              const isCurrent = item.id === d.id;
              const effStatus = staged && draft ? resolveEffectiveDraft(item, draft).status : null;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveDecisionModal(item)}
                  className={`inline-flex max-w-[160px] shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 transition ${
                    isCurrent
                      ? 'border-blue-500/60 bg-blue-500/12 font-medium text-[var(--cw-text)]'
                      : staged
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500 hover:bg-emerald-500/15'
                        : 'border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                  }`}
                >
                  {staged ? (
                    <Check
                      className={`h-3 w-3 shrink-0 ${
                        effStatus === 'rejected'
                          ? 'text-rose-400'
                          : effStatus === 'dismissed'
                            ? 'text-[var(--cw-text-faint)]'
                            : 'text-emerald-500'
                      }`}
                    />
                  ) : (
                    <span className="font-mono text-[10px] opacity-75">{idx + 1}</span>
                  )}
                  <span className="truncate">{item.title}</span>
                </button>
              );
            })}
          </div>
        )}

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
                    updateCurrentDraft((prev) => {
                      const nextOpt = prev.optionId === opt.id ? '' : opt.id;
                      return {
                        ...prev,
                        optionId: nextOpt,
                        status: nextOpt ? 'approved' : undefined,
                        customNoteOnly: false,
                      };
                    })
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
              onChange={(e) =>
                updateCurrentDraft((prev) => ({
                  ...prev,
                  note: e.target.value,
                }))
              }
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
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--cw-border)] px-3.5 py-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={submitting}
                title="静默关闭该决策卡，不通知 PMO"
                onClick={() => void handleAction('dismissed')}
                className={`rounded-lg px-2 py-1 text-[11.5px] transition disabled:opacity-50 ${
                  currentDraft.status === 'dismissed'
                    ? 'bg-[var(--cw-surface-hover)] font-medium text-[var(--cw-text)]'
                    : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                }`}
              >
                {isMultiPending ? '标为忽略' : '忽略关闭'}
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleAction('rejected')}
                className={`rounded-lg px-2 py-1 text-[11.5px] text-rose-400 transition disabled:opacity-50 ${
                  currentDraft.status === 'rejected'
                    ? 'bg-rose-500/15 font-medium'
                    : 'hover:bg-rose-500/10'
                }`}
              >
                {isMultiPending ? '标为驳回' : '驳回'}
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleAction('revised')}
                className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-[11.5px] transition disabled:opacity-50 ${
                  currentDraft.status === 'revised'
                    ? 'border-amber-500/40 bg-amber-500/12 text-amber-500'
                    : 'border-[var(--cw-border-strong)] hover:bg-[var(--cw-surface-hover)]'
                }`}
              >
                <RotateCcw className="h-3 w-3" />
                <span>{isMultiPending ? '退回调整' : '退回调整'}</span>
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              {isMultiPending ? (
                <>
                  {!allPendingStaged && (
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() =>
                        void handleAction(
                          isCustomNoteOnly ? 'revised' : 'approved',
                          isCustomNoteOnly ? { customNoteOnly: true } : undefined
                        )
                      }
                      className="flex items-center gap-1 rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)] disabled:opacity-50"
                    >
                      <span>
                        {isCustomNoteOnly
                          ? '定好意见 · 下一项'
                          : selectedOptionId
                            ? '定好此项 · 下一项'
                            : '选推荐 · 下一项'}
                      </span>
                      <ChevronRight className="h-3 w-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={submitting || (stagedCount === 0 && !selectedOptionId && !trimmedNote)}
                    onClick={() => void handleBatchSubmitAll()}
                    className={`flex items-center gap-1 rounded-lg px-3 py-1 text-[11.5px] font-medium text-white transition disabled:opacity-45 ${
                      allPendingStaged
                        ? 'bg-blue-600 hover:bg-blue-500'
                        : 'bg-blue-600/85 hover:bg-blue-600'
                    }`}
                  >
                    <Send className="h-3 w-3" />
                    <span>
                      {allPendingStaged
                        ? `统一发出全部决策 (${pendingList.length}/${pendingList.length})`
                        : `统一发出 (${stagedCount}/${pendingList.length})`}
                    </span>
                  </button>
                </>
              ) : isCustomNoteOnly ? (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleAction('revised', { customNoteOnly: true })}
                  className="flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-1 text-[11.5px] font-medium text-white transition hover:bg-blue-500 disabled:opacity-50"
                >
                  <CheckCircle2 className="h-3 w-3" />
                  按我的意见发送
                </button>
              ) : (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleAction('approved')}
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
