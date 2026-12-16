import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  ExternalLink,
  Eye,
  GitBranch,
  GitCompare,
  GitMerge,
  Globe,
  Maximize2,
  Minimize2,
  Monitor,
  RefreshCw,
  Send,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';
import type { WorktreeDiff } from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';
import { DomainMemoryPanel } from './DomainMemoryPanel';
import { MarkdownContent } from './MarkdownContent';
import { GlassSelect } from './ui/GlassSelect';

const QUICK_PREVIEW_PORTS = [
  { label: ':3000', url: 'http://localhost:3000' },
  { label: ':5173', url: 'http://localhost:5173' },
  { label: ':8080', url: 'http://localhost:8080' },
];

export const RightContextPane: React.FC = () => {
  const {
    rightPaneOpen,
    setRightPaneOpen,
    rightPaneTab,
    setRightPaneTab,
    projects,
    activeProjectId,
    sessions,
    activeSessionId,
    draftTask,
    sideAskSessionId,
    messagesBySession,
    streamingBySession,
    sendingSessionIds,
    goals,
    decisions,
    worktrees,
    roles,
    engines,
    compactSession,
    compactingSessionIds,
    ensureSideAskSession,
    mergeWorktreeLocal,
    handoffNextStage,
    sendChat,
    setActiveDecisionModal,
    refreshBoard,
    showToast,
  } = useCoveStore();

  const [paneWidth, setPaneWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('cove-right-pane-width') || 340);
    return Number.isFinite(saved) && saved >= 320 ? saved : 340;
  });
  const [isResizing, setIsResizing] = useState(false);

  const [diffData, setDiffData] = useState<WorktreeDiff | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [selectedWtId, setSelectedWtId] = useState<string>('');
  const [reviewSubTab, setReviewSubTab] = useState<'preview' | 'diff'>('preview');
  const [previewViewport, setPreviewViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [previewUrl, setPreviewUrl] = useState('');
  const [previewDraft, setPreviewDraft] = useState('');
  const [previewKey, setPreviewKey] = useState(0);
  const [sideInput, setSideInput] = useState('');

  const project = projects.find((p) => p.id === activeProjectId);
  const session = draftTask ? undefined : sessions.find((s) => s.id === activeSessionId);
  const role = roles.find((r) => r.id === (session?.roleId || 'role-pmo'));
  const engine = engines.find((e) => e.id === role?.primaryEngineId);
  const linkedGoal = session?.goalId ? goals.find((g) => g.id === session.goalId) : undefined;
  const activeWorktrees = worktrees.filter((w) => w.status === 'active');
  const taskWorktreeId = linkedGoal?.worktreeId || session?.worktreeId;
  const currentWorktree =
    activeWorktrees.find((w) => w.id === (selectedWtId || taskWorktreeId)) ||
    (linkedGoal ? null : activeWorktrees[0] || null);

  const pendingDecisions = decisions.filter((d) => d.status === 'pending');

  useEffect(() => {
    const configured = project?.deliveryProfile?.previewUrl?.trim() || '';
    setPreviewUrl(configured);
    setPreviewDraft(configured);
  }, [project?.id, project?.deliveryProfile?.previewUrl]);

  useEffect(() => {
    if (!isResizing) return;
    const onMove = (e: MouseEvent) => {
      const maxWidth = Math.max(460, Math.floor(window.innerWidth * 0.7));
      const next = Math.min(maxWidth, Math.max(320, window.innerWidth - e.clientX - 10));
      setPaneWidth(next);
    };
    const onUp = () => {
      setIsResizing(false);
      setPaneWidth((latest) => {
        localStorage.setItem('cove-right-pane-width', String(latest));
        return latest;
      });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [isResizing]);

  const loadDiff = async (wtId: string) => {
    if (!wtId) return;
    setLoadingDiff(true);
    try {
      const diff = await api.getWorktreeDiff(wtId);
      setDiffData(diff);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '读取 Diff 失败');
    } finally {
      setLoadingDiff(false);
    }
  };

  useEffect(() => {
    setSelectedWtId('');
  }, [activeSessionId, linkedGoal?.id]);

  useEffect(() => {
    if (rightPaneTab === 'review' && reviewSubTab === 'diff' && currentWorktree) {
      void loadDiff(currentWorktree.id);
    }
  }, [rightPaneTab, reviewSubTab, currentWorktree?.id]);

  if (!rightPaneOpen) return null;

  const isSelfOrigin =
    Boolean(previewUrl) &&
    (previewUrl === window.location.origin ||
      previewUrl.startsWith(window.location.origin + '/') ||
      previewUrl.replace('127.0.0.1', 'localhost') ===
        window.location.origin.replace('127.0.0.1', 'localhost'));

  const isExpanded = paneWidth >= 560;

  const toggleExpandWidth = () => {
    const next = isExpanded
      ? 340
      : Math.min(900, Math.max(580, Math.floor(window.innerWidth * 0.52)));
    setPaneWidth(next);
    localStorage.setItem('cove-right-pane-width', String(next));
  };

  const tokenUsed = session?.tokenUsed ?? 0;

  const sideMessages = sideAskSessionId ? messagesBySession[sideAskSessionId] || [] : [];
  const sideStreaming = sideAskSessionId ? streamingBySession[sideAskSessionId] : null;
  const sideSending = sideAskSessionId ? Boolean(sendingSessionIds[sideAskSessionId]) : false;

  const handleSideAsk = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sideInput.trim() || sideSending) return;
    const text = sideInput.trim();
    setSideInput('');
    const sid = await ensureSideAskSession();
    await sendChat(sid, { content: text, permissionPreset: 'read_only' });
  };

  const handleCleanupWorktree = async (wtId: string) => {
    try {
      await api.cleanupWorktree(wtId, false);
      await refreshBoard();
      setDiffData(null);
      showToast('已清理工作树');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '清理失败');
    }
  };

  return (
    <aside
      data-testid="right-context-pane"
      className="cw-floating-drawer relative m-2.5 ml-0 flex h-[calc(100%-20px)] shrink-0 flex-col overflow-hidden rounded-[22px]"
      style={{ width: `${paneWidth}px` }}
    >
      {/* Drag Resize Handle */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整右侧抽屉宽度"
        data-testid="right-pane-resizer"
        onMouseDown={(e) => {
          e.preventDefault();
          setIsResizing(true);
        }}
        className="group absolute top-4 bottom-4 left-0 z-30 flex w-2.5 cursor-col-resize items-center justify-center"
      >
        <div
          className={`h-10 w-1 rounded-full transition-all ${
            isResizing
              ? 'h-20 bg-blue-400 shadow-[0_0_12px_rgba(96,165,250,0.85)]'
              : 'bg-[var(--cw-border-strong)] opacity-0 group-hover:opacity-100'
          }`}
        />
      </div>

      {/* Live Width Readout Pill during Drag */}
      {isResizing && (
        <div className="cw-popover pointer-events-none fixed top-14 right-6 z-50 rounded-full px-2.5 py-1 font-mono text-[11px] font-medium text-blue-400">
          {paneWidth}px
        </div>
      )}

      {/* Compact Segmented Pill Header (Zero 320px Clipping) */}
      <div className="flex shrink-0 items-center gap-1.5 px-3 pt-3 pb-2">
        <div className="grid min-w-0 flex-1 grid-cols-3 rounded-full bg-[var(--cw-surface-hover)] p-0.5 text-[11.5px]">
          <button
            type="button"
            onClick={() => setRightPaneTab('overview')}
            className={`truncate whitespace-nowrap rounded-full py-1 text-center transition ${
              rightPaneTab === 'overview'
                ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
            }`}
          >
            概览
          </button>
          <button
            type="button"
            onClick={() => setRightPaneTab('review')}
            className={`truncate whitespace-nowrap rounded-full py-1 text-center transition ${
              rightPaneTab === 'review'
                ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
            }`}
          >
            审阅
          </button>
          <button
            type="button"
            onClick={() => setRightPaneTab('side_ask')}
            className={`truncate whitespace-nowrap rounded-full py-1 text-center transition ${
              rightPaneTab === 'side_ask'
                ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
            }`}
          >
            侧边问
          </button>
        </div>

        <button
          type="button"
          onClick={toggleExpandWidth}
          title={isExpanded ? '还原宽度' : '加宽抽屉'}
          className="shrink-0 rounded-full p-1.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
        >
          {isExpanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
        </button>
        <button
          type="button"
          onClick={() => setRightPaneOpen(false)}
          title="收起抽屉"
          className="shrink-0 rounded-full p-1.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* OVERVIEW TAB */}
      {rightPaneTab === 'overview' && (
        <div
          className={`flex-1 space-y-3.5 overflow-y-auto px-3.5 pt-1 pb-4 text-xs ${
            isResizing ? 'pointer-events-none select-none' : ''
          }`}
        >
          {/* Environment */}
          <section className="cw-soft-card space-y-2 p-3.5">
            <div className="text-[10.5px] font-medium text-[var(--cw-text-faint)]">运行环境</div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--cw-text-muted)]">引擎</span>
              <span className="truncate font-medium">
                {role?.name || 'PMO'} · {engine?.name || role?.primaryEngineId}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--cw-text-muted)]">项目</span>
              <span className="truncate font-mono text-[11px]" title={project?.repoPath}>
                {project?.name || '未选择'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-[var(--cw-text-muted)]">工作树</span>
              {currentWorktree ? (
                <div className="flex min-w-0 items-center gap-1">
                  <span className="inline-flex max-w-[160px] items-center gap-1 truncate rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10.5px] text-emerald-500">
                    <GitBranch className="h-3 w-3 shrink-0" />
                    <span className="truncate">{currentWorktree.branchName}</span>
                  </span>
                  <button
                    onClick={() => void handleCleanupWorktree(currentWorktree.id)}
                    title="清理工作树"
                    className="shrink-0 rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-rose-500/10 hover:text-rose-400"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ) : (
                <span className="text-[var(--cw-text-faint)]">主干只读</span>
              )}
            </div>
          </section>

          {/* Task / Session Real Token Usage */}
          <section className="cw-soft-card p-3.5">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[10.5px] font-medium text-[var(--cw-text-faint)]">
                {linkedGoal ? '本任务 Token 消耗' : '本会话 Token 消耗'}
              </span>
              {session && (
                <button
                  disabled={Boolean(compactingSessionIds[session.id]) || session.status === 'running'}
                  onClick={() => void compactSession(session.id)}
                  className="rounded-full bg-[var(--cw-surface-strong)] px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--cw-text)] shadow-xs transition hover:opacity-85 disabled:opacity-50"
                >
                  {compactingSessionIds[session.id] ? '压缩中…' : '压缩上下文'}
                </button>
              )}
            </div>
            <div className="flex items-baseline justify-between">
              <span className="font-mono text-sm font-semibold tabular-nums text-[var(--cw-text)]">
                {tokenUsed >= 1000 ? `${(tokenUsed / 1000).toFixed(1)}k` : tokenUsed}{' '}
                <span className="text-[10.5px] font-normal text-[var(--cw-text-faint)]">tokens</span>
              </span>
              <span className="text-[10.5px] text-[var(--cw-text-faint)]">
                已压缩 {session?.compactionCount ?? 0} 次
              </span>
            </div>
          </section>

          {/* Linked Goal or First Principles */}
          {linkedGoal ? (
            <section className="cw-soft-card space-y-2.5 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium">{linkedGoal.title}</span>
                <span
                  className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] ${
                    linkedGoal.runtimeHealth === 'stalled'
                      ? 'bg-amber-500/20 text-amber-500'
                      : linkedGoal.runtimeHealth === 'active'
                        ? 'bg-emerald-500/20 text-emerald-500'
                        : 'bg-[var(--cw-surface-hover)] text-[var(--cw-text-muted)]'
                  }`}
                >
                  {linkedGoal.runtimeHealth === 'stalled'
                    ? '已停滞'
                    : linkedGoal.runtimeHealth === 'active'
                      ? '运行中'
                      : linkedGoal.status}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ['plan', '规划'],
                    ['develop', '开发'],
                    ['test', '测试'],
                    ['accept', '验收'],
                  ] as const
                ).map(([key, label]) => {
                  const isStale = linkedGoal.staleStages?.includes(key);
                  const gRoleId =
                    linkedGoal.stageAssignments?.[key] ??
                    (key === 'develop' ? linkedGoal.assignedRoleId : null);
                  const gRole = gRoleId ? roles.find((r) => r.id === gRoleId) : undefined;
                  return (
                    <span
                      key={key}
                      className={`rounded-full px-2 py-0.5 text-[10.5px] ${
                        isStale
                          ? 'bg-amber-500/15 text-amber-500'
                          : 'bg-[var(--cw-surface)] text-[var(--cw-text-muted)]'
                      }`}
                    >
                      {label}
                      {gRole ? `·${gRole.name}` : ''}
                    </span>
                  );
                })}
              </div>
              {(linkedGoal.staleStages?.length ?? 0) > 0 && (
                <button
                  type="button"
                  onClick={() => void handoffNextStage(linkedGoal.id)}
                  className="w-full rounded-full bg-amber-500/20 py-1.5 text-[11px] font-medium text-amber-500 hover:bg-amber-500/30"
                >
                  一键复测
                </button>
              )}
            </section>
          ) : (
            project?.firstPrinciples && (
              <section className="cw-soft-card p-3.5">
                <div className="mb-1.5 text-[10.5px] font-medium text-[var(--cw-text-faint)]">
                  第一性原理
                </div>
                <p className="whitespace-pre-wrap text-[11px] leading-relaxed text-[var(--cw-text-muted)]">
                  {project.firstPrinciples}
                </p>
              </section>
            )
          )}

          {/* Project Domain Memory Cards */}
          {activeProjectId && <DomainMemoryPanel projectId={activeProjectId} />}

          {/* Pending Decisions */}
          {pendingDecisions.length > 0 && (
            <section className="space-y-2">
              <div className="px-1 text-[10.5px] font-medium text-[var(--cw-text-faint)]">
                待拍板 ({pendingDecisions.length})
              </div>
              {pendingDecisions.map((d) => (
                <div
                  key={d.id}
                  onClick={() => setActiveDecisionModal(d)}
                  className="cursor-pointer rounded-2xl bg-amber-500/12 p-3 transition hover:bg-amber-500/18"
                >
                  <div className="flex items-center gap-1.5 font-medium text-amber-500">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{d.title}</span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-[11px] text-[var(--cw-text-muted)]">
                    {d.summary}
                  </p>
                </div>
              ))}
            </section>
          )}
        </div>
      )}

      {/* REVIEW & PREVIEW TAB */}
      {rightPaneTab === 'review' && (
        <div
          className={`flex flex-1 flex-col overflow-hidden text-xs ${
            isResizing ? 'pointer-events-none select-none' : ''
          }`}
        >
          <div className="flex items-center justify-between px-3.5 py-1.5">
            <div className="flex items-center gap-1">
              <button
                onClick={() => setReviewSubTab('preview')}
                className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition ${
                  reviewSubTab === 'preview'
                    ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                    : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]'
                }`}
              >
                <Eye className="h-3 w-3" />
                预览
              </button>
              <button
                onClick={() => setReviewSubTab('diff')}
                className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition ${
                  reviewSubTab === 'diff'
                    ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                    : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]'
                }`}
              >
                <GitCompare className="h-3 w-3" />
                Diff
              </button>
            </div>
            <span className="font-mono text-[10px] text-[var(--cw-text-faint)]">{paneWidth}px</span>
          </div>

          {reviewSubTab === 'preview' ? (
            <div className="flex flex-1 flex-col overflow-hidden px-3.5 pt-1 pb-3.5">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setPreviewUrl(previewDraft.trim());
                  setPreviewKey((k) => k + 1);
                }}
                className="mb-2.5 flex items-center gap-1.5"
              >
                <input
                  value={previewDraft}
                  onChange={(e) => setPreviewDraft(e.target.value)}
                  placeholder="http://localhost:5173"
                  className="min-w-0 flex-1 rounded-full bg-[var(--cw-card-soft)] px-3 py-1.5 font-mono text-[11px] outline-none focus:ring-1 focus:ring-blue-500/50"
                />
                <button
                  type="submit"
                  className="shrink-0 rounded-full bg-blue-600 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-blue-500"
                >
                  打开
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setPreviewViewport((v) => (v === 'desktop' ? 'mobile' : 'desktop'))
                  }
                  title="切换桌面 / 手机"
                  className="shrink-0 rounded-full p-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  {previewViewport === 'desktop' ? (
                    <Monitor className="h-3.5 w-3.5" />
                  ) : (
                    <Smartphone className="h-3.5 w-3.5" />
                  )}
                </button>
                {previewUrl && !isSelfOrigin && (
                  <>
                    <button
                      type="button"
                      onClick={() => setPreviewKey((k) => k + 1)}
                      title="刷新"
                      className="shrink-0 rounded-full p-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                    </button>
                    <a
                      href={previewUrl}
                      target="_blank"
                      rel="noreferrer"
                      title="新标签打开"
                      className="shrink-0 rounded-full p-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  </>
                )}
              </form>

              {!previewUrl || isSelfOrigin ? (
                <div className="cw-soft-card flex flex-1 flex-col items-center justify-center p-6 text-center">
                  <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-2xl bg-blue-500/12 text-blue-500">
                    <Globe className="h-5 w-5" />
                  </div>
                  <div className="text-[12.5px] font-medium">
                    {isSelfOrigin ? '已阻止嵌套预览自身' : '输入前端预览地址'}
                  </div>
                  <div className="mt-3 flex flex-wrap justify-center gap-1.5">
                    {QUICK_PREVIEW_PORTS.map((preset) => (
                      <button
                        key={preset.url}
                        type="button"
                        onClick={() => {
                          setPreviewDraft(preset.url);
                          setPreviewUrl(preset.url);
                          setPreviewKey((k) => k + 1);
                        }}
                        className="rounded-full bg-[var(--cw-surface)] px-3 py-1 font-mono text-[11px] text-[var(--cw-text-muted)] shadow-xs transition hover:text-[var(--cw-text)]"
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="flex flex-1 items-start justify-center overflow-auto rounded-2xl bg-white/95 shadow-xs">
                  <iframe
                    key={previewKey}
                    src={previewUrl}
                    title="CoveWorker Frontend Preview"
                    className={`h-full transition-all ${
                      isResizing ? 'pointer-events-none select-none' : ''
                    }`}
                    style={{
                      width: previewViewport === 'mobile' ? '375px' : '100%',
                    }}
                  />
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-1 flex-col overflow-hidden px-3.5 pt-1 pb-3.5">
              <div className="mb-2 flex items-center gap-1.5">
                <GlassSelect
                  className="min-w-0 flex-1"
                  size="sm"
                  value={currentWorktree?.id || ''}
                  onChange={(val) => setSelectedWtId(val)}
                  placeholder="暂无活跃工作树"
                  options={
                    activeWorktrees.length > 0
                      ? activeWorktrees.map((w) => ({
                          value: w.id,
                          label: w.branchName,
                          subLabel: `基线：${w.baseBranch}`,
                        }))
                      : [{ value: '', label: '暂无活跃工作树' }]
                  }
                />
                {currentWorktree && (
                  <>
                    <button
                      onClick={() => void loadDiff(currentWorktree.id)}
                      title="刷新 Diff"
                      className="shrink-0 rounded-full p-1.5 hover:bg-[var(--cw-surface-hover)]"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${loadingDiff ? 'animate-spin' : ''}`} />
                    </button>
                    <button
                      onClick={() => void mergeWorktreeLocal(currentWorktree.id)}
                      title="合并到主工作区"
                      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
                    >
                      <GitMerge className="h-3 w-3" />
                      合并
                    </button>
                  </>
                )}
              </div>

              {diffData ? (
                <div className="flex-1 overflow-auto rounded-2xl bg-slate-950/85 p-3 font-mono text-[11px] leading-relaxed">
                  <div className="mb-2 text-slate-400">
                    {diffData.filesChanged} 文件 · +{diffData.insertions} / -{diffData.deletions}
                  </div>
                  {(diffData.diffText || diffData.statusText).split('\n').map((line, i) => (
                    <div
                      key={i}
                      className={
                        line.startsWith('+') && !line.startsWith('+++')
                          ? 'bg-emerald-500/10 text-emerald-300'
                          : line.startsWith('-') && !line.startsWith('---')
                            ? 'bg-rose-500/10 text-rose-300'
                            : 'text-slate-300'
                      }
                    >
                      {line || ' '}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="cw-soft-card flex flex-1 items-center justify-center p-5 text-center text-[11px] text-[var(--cw-text-faint)]">
                  暂无待审阅的工作树变更
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* SIDE-ASK TAB */}
      {rightPaneTab === 'side_ask' && (
        <div
          className={`flex flex-1 flex-col overflow-hidden text-xs ${
            isResizing ? 'pointer-events-none select-none' : ''
          }`}
        >
          <div className="flex-1 space-y-2.5 overflow-y-auto px-3.5 py-3">
            {sideMessages.length === 0 && !sideStreaming && (
              <div className="pt-10 text-center text-[11px] text-[var(--cw-text-faint)]">
                独立只读侧边问，不打断主线任务
              </div>
            )}
            {sideMessages.map((m) => (
              <div
                key={m.id}
                className={`rounded-2xl px-3 py-2 leading-relaxed ${
                  m.senderType === 'user'
                    ? 'ml-6 bg-[var(--cw-user-bubble)]'
                    : 'cw-soft-card'
                }`}
              >
                {m.senderType === 'user' ? (
                  m.content
                ) : (
                  <MarkdownContent content={m.content} className="text-xs" />
                )}
              </div>
            ))}
            {sideStreaming && (
              <div className="cw-soft-card px-3 py-2 leading-relaxed">
                <MarkdownContent content={sideStreaming.text || '…'} className="text-xs" />
              </div>
            )}
          </div>
          <form onSubmit={handleSideAsk} className="p-3">
            <div className="flex items-center gap-2 rounded-full bg-[var(--cw-card-soft)] px-3 py-1.5">
              <input
                value={sideInput}
                onChange={(e) => setSideInput(e.target.value)}
                placeholder="顺便问一句..."
                className="min-w-0 flex-1 bg-transparent text-xs outline-none"
              />
              <button
                type="submit"
                disabled={sideSending || !sideInput.trim()}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-40"
              >
                <Send className="h-3 w-3" />
              </button>
            </div>
          </form>
        </div>
      )}
    </aside>
  );
};
