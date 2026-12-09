import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  Eye,
  FileCode2,
  GitBranch,
  GitCompare,
  HelpCircle,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { decisionSummary, mergeRequest } from '../lib/decisionSummary';
import { useCoveStore } from '../store/useCoveStore';

interface DecisionModalProps {
  /** Render inline inside ChatWorkspace bottom composer slot so zero chat lines are ever covered */
  inline?: boolean;
  /** Optional composer element rendered underneath when inline card is collapsed */
  composerFallback?: React.ReactNode;
}

export const DecisionModal: React.FC<DecisionModalProps> = ({
  inline = false,
  composerFallback = null,
}) => {
  const {
    activeDecisionModal,
    setActiveDecisionModal,
    activeSessionId,
    sessions,
    sendChat,
    refreshBoard,
    refreshCoopState,
    showToast,
  } = useCoveStore();

  const [selectedOptionId, setSelectedOptionId] = useState<string>('');
  const [customMode, setCustomMode] = useState(false);
  const [note, setNote] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const [detailExpanded, setDetailExpanded] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [viewMode, setViewMode] = useState<'options' | 'diff' | 'preview'>('options');
  const customInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setSelectedOptionId('');
    setCustomMode(false);
    setNote('');
    setCollapsed(false);
    setDetailExpanded(false);
    setViewMode('options');
  }, [activeDecisionModal?.id]);

  if (!activeDecisionModal) return null;
  const d = activeDecisionModal;
  const defaultOptionId =
    (d.options.some((o) => o.id === d.recommendation) ? d.recommendation : d.options[0]?.id) || '';
  const chosenOption = customMode ? defaultOptionId : selectedOptionId || defaultOptionId;
  const parsedMerge = mergeRequest(d.summary);
  const summaryText = parsedMerge ? '' : decisionSummary(d.summary).trim();

  const handleResolve = async (status: 'approved' | 'rejected' | 'revised') => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await api.resolveDecision(d.id, {
        status,
        resolvedOptionId: chosenOption || undefined,
        resolutionNote: note.trim() || undefined,
      });
      const isCoopMergeDecision = d.options.some((o) => o.id === 'merge_main');
      await refreshBoard();
      if (isCoopMergeDecision) {
        await refreshCoopState();
      }
      const chosenObj = d.options.find((o) => o.id === chosenOption);
      const userNote = note.trim();
      setActiveDecisionModal(null);
      setNote('');
      setSelectedOptionId('');
      setCustomMode(false);
      showToast(
        status === 'approved'
          ? isCoopMergeDecision && chosenOption === 'merge_main'
            ? 'PMO 已审核通过并合并隔离分支到主分支'
            : '已确认方案，正在继续推进'
          : status === 'revised'
            ? '已发送修改意见，正在调整方案'
            : '已跳过该方案'
      );

      if (!isCoopMergeDecision) {
        const targetSess =
          sessions.find((s) => s.id === activeSessionId && s.pmoRole !== 'archived_readonly') ||
          sessions.find((s) => s.pmoRole === 'primary');
        if (targetSess) {
          const statusText =
            status === 'approved' ? '批准执行' : status === 'revised' ? '按意见调整' : '暂不执行';
          const lines = [
            `【拍板确认：${statusText}】${d.title}`,
            `decisionId: ${d.id}`,
            !customMode && chosenObj ? `选定方案：${chosenObj.label}` : '',
            userNote ? `补充意见：${userNote}` : '',
          ].filter(Boolean);
          void sendChat(targetSess.id, { content: lines.join('\n') });
        }
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '提交失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePrimarySubmit = () => {
    if (customMode) {
      if (!note.trim()) {
        customInputRef.current?.focus();
        return;
      }
      void handleResolve('revised');
      return;
    }
    void handleResolve('approved');
  };

  const otherIndex = d.options.length + 1;

  // Collapsed 1-line compact bar (allows viewing/using composer freely underneath)
  if (collapsed) {
    const bar = (
      <div className="cw-composer-shell pointer-events-auto mx-auto flex w-full max-w-3xl items-center justify-between gap-3 rounded-2xl px-4 py-2.5 text-xs">
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <HelpCircle className="h-4 w-4 shrink-0 text-[var(--cw-text-muted)]" />
          <span className="truncate font-medium text-[var(--cw-text)]">{d.title}</span>
          <span className="shrink-0 text-[11px] text-[var(--cw-text-faint)]">点击展开确认</span>
        </button>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            title="展开"
            className="rounded-full p-1 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            <ChevronUp className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setActiveDecisionModal(null)}
            title="稍后处理"
            className="rounded-full p-1 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
    );

    return inline ? (
      <div className="space-y-2.5">
        {bar}
        {composerFallback}
      </div>
    ) : (
      <div className="pointer-events-none fixed right-0 bottom-4 left-[266px] z-40 px-4 sm:px-6">
        {bar}
      </div>
    );
  }

  const card = (
    <div
      onKeyDown={(e) => {
        const targetTag = (e.target as HTMLElement)?.tagName;
        if (targetTag === 'INPUT' || targetTag === 'TEXTAREA') {
          if (e.key === 'Enter' && !e.shiftKey && !(e.nativeEvent as KeyboardEvent).isComposing) {
            e.preventDefault();
            handlePrimarySubmit();
          }
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          handlePrimarySubmit();
        } else if (/^[1-9]$/.test(e.key)) {
          const idx = Number(e.key) - 1;
          if (idx < d.options.length) {
            setCustomMode(false);
            setSelectedOptionId(d.options[idx].id);
          } else if (idx === d.options.length) {
            setCustomMode(true);
            requestAnimationFrame(() => customInputRef.current?.focus());
          }
        }
      }}
      tabIndex={-1}
      className="cw-composer-shell pointer-events-auto mx-auto w-full max-w-3xl rounded-[22px] px-5 py-3.5 text-xs outline-none"
    >
      {/* Top Question Header Row */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <HelpCircle className="h-4 w-4 shrink-0 text-[var(--cw-text-muted)]" />
            <h3 className="text-[13.5px] font-semibold tracking-tight text-[var(--cw-text)]">
              {d.title}
            </h3>

            {(d.diffPreview || d.previewUrl) && (
              <div className="flex items-center gap-1 pl-1">
                {viewMode !== 'options' && (
                  <button
                    type="button"
                    onClick={() => setViewMode('options')}
                    className="rounded-md bg-[var(--cw-card-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--cw-text)]"
                  >
                    返回选项
                  </button>
                )}
                {d.diffPreview && viewMode !== 'diff' && (
                  <button
                    type="button"
                    onClick={() => setViewMode('diff')}
                    className="inline-flex items-center gap-1 rounded-md bg-[var(--cw-card-soft)] px-2 py-0.5 text-[11px] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]"
                  >
                    <GitCompare className="h-3 w-3" />
                    <span>查看 Diff</span>
                  </button>
                )}
                {d.previewUrl && viewMode !== 'preview' && (
                  <button
                    type="button"
                    onClick={() => setViewMode('preview')}
                    className="inline-flex items-center gap-1 rounded-md bg-[var(--cw-card-soft)] px-2 py-0.5 text-[11px] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]"
                  >
                    <Eye className="h-3 w-3" />
                    <span>预览</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Optional Compact 1-Line Summary Hint (Expandable on Click, Never Bulky) */}
          {viewMode === 'options' && parsedMerge && (
            <div className="mt-1.5 flex flex-wrap items-center gap-2 pl-6 text-[11.5px] text-[var(--cw-text-muted)]">
              <span>发起人：{parsedMerge.initiator}</span>
              <span className="inline-flex items-center gap-1 rounded-md bg-[var(--cw-card-soft)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--cw-text)]">
                <GitBranch className="h-3 w-3 text-emerald-500" />
                <span>{parsedMerge.branch}</span>
              </span>
              {parsedMerge.filesChanged.length > 0 && (
                <span className="inline-flex items-center gap-1 text-[11px]">
                  <FileCode2 className="h-3 w-3" />
                  <span>{parsedMerge.filesChanged.length} 个变更文件</span>
                </span>
              )}
            </div>
          )}

          {viewMode === 'options' && !parsedMerge && summaryText && (
            <p
              onClick={() => setDetailExpanded((v) => !v)}
              title={detailExpanded ? '点击收起说明' : '点击展开完整说明'}
              className={`mt-1 cursor-pointer pl-6 text-[12px] leading-relaxed text-[var(--cw-text-muted)] ${
                detailExpanded ? 'whitespace-pre-wrap' : 'line-clamp-1'
              }`}
            >
              {summaryText}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            title="收起为底栏小条"
            className="rounded-full p-1 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            <ChevronDown className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setActiveDecisionModal(null)}
            title="关闭（稍后可在左侧待你处理中打开）"
            className="rounded-full p-1 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Body: Compact Numbered Options OR Compact Diff/Preview */}
      {viewMode === 'diff' && d.diffPreview ? (
        <pre className="mt-2.5 max-h-56 overflow-auto rounded-xl border border-[var(--cw-border)] bg-[var(--cw-code-bg)] p-3 font-mono text-[11px] leading-relaxed text-[var(--cw-text)]">
          {d.diffPreview}
        </pre>
      ) : viewMode === 'preview' && d.previewUrl ? (
        <div className="mt-2.5 h-64 overflow-hidden rounded-xl border border-[var(--cw-border)] bg-white">
          <iframe src={d.previewUrl} className="h-full w-full" title="Decision Preview" />
        </div>
      ) : (
        <div className="mt-2.5 max-h-60 space-y-0.5 overflow-y-auto">
          {d.options.map((opt, idx) => {
            const isSelected = !customMode && chosenOption === opt.id;
            const isRec = opt.id === d.recommendation;
            const hasRecText = /推荐|recommended/i.test(opt.label);

            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setCustomMode(false);
                  setSelectedOptionId(opt.id);
                }}
                className={`flex w-full items-start gap-2.5 rounded-xl px-2.5 py-1.5 text-left transition ${
                  isSelected
                    ? 'bg-[var(--cw-active-pill)] text-[var(--cw-text)]'
                    : 'text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]'
                }`}
              >
                <span
                  className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] text-[11px] transition ${
                    isSelected
                      ? 'bg-[var(--cw-text)] font-semibold text-[var(--cw-bg)]'
                      : 'bg-[var(--cw-card-soft)] font-medium text-[var(--cw-text-muted)]'
                  }`}
                >
                  {idx + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] leading-snug">
                    {isRec && !hasRecText && (
                      <span className="mr-1 font-medium text-[var(--cw-text)]">(推荐)</span>
                    )}
                    <span className={isSelected ? 'font-medium' : ''}>{opt.label}</span>
                    {opt.consequence && (
                      <span className="ml-1.5 text-[12px] font-normal text-[var(--cw-text-muted)]">
                        — {opt.consequence}
                      </span>
                    )}
                  </div>
                </div>
              </button>
            );
          })}

          {/* Row N + 1: Inline "Other (write your answer)" Row + Bottom-Right Action Pills */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div
              onClick={() => {
                setCustomMode(true);
                requestAnimationFrame(() => customInputRef.current?.focus());
              }}
              className={`flex min-w-[220px] flex-1 cursor-text items-center gap-2.5 rounded-xl px-2.5 py-1.5 transition ${
                customMode
                  ? 'bg-[var(--cw-active-pill)]'
                  : 'hover:bg-[var(--cw-surface-hover)]'
              }`}
            >
              <span
                className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] text-[11px] transition ${
                  customMode
                    ? 'bg-[var(--cw-text)] font-semibold text-[var(--cw-bg)]'
                    : 'bg-[var(--cw-card-soft)] font-medium text-[var(--cw-text-muted)]'
                }`}
              >
                {otherIndex}
              </span>
              <input
                ref={customInputRef}
                value={note}
                onFocus={() => setCustomMode(true)}
                onChange={(e) => {
                  setCustomMode(true);
                  setNote(e.target.value);
                }}
                placeholder="其他想法（直接输入补充或修改要求）"
                className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--cw-text)] placeholder:text-[var(--cw-text-faint)] outline-none"
              />
            </div>

            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleResolve('rejected')}
                className="rounded-full px-3 py-1.5 text-[12px] font-medium text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)] disabled:opacity-40"
              >
                跳过
              </button>
              <button
                type="button"
                disabled={submitting || (customMode && !note.trim())}
                onClick={handlePrimarySubmit}
                className="inline-flex items-center gap-1.5 rounded-full bg-[var(--cw-text)] px-4 py-1.5 text-[12px] font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-35"
              >
                <span>{submitting ? '提交中' : '确认'}</span>
                <CornerDownLeft className="h-3.5 w-3.5 opacity-80" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  if (inline) {
    return card;
  }

  return (
    <div className="pointer-events-none fixed right-0 bottom-4 left-[266px] z-40 px-4 sm:px-6">
      {card}
    </div>
  );
};
