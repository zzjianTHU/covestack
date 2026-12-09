import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  GitBranch,
  GitCompare,
  GitMerge,
  Globe,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Monitor,
  MousePointerClick,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  Share2,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';
import type {
  DiffLineAnnotation,
  WorktreeDiff,
  WorktreeFileDiff,
  WorktreeFileManifest,
} from '@coveworker/shared';
import { api } from '../lib/api';
import { decisionSummary } from '../lib/decisionSummary';
import { useCoveStore } from '../store/useCoveStore';
import { MarkdownContent } from './MarkdownContent';
import { GlassSelect } from './ui/GlassSelect';

const PREVIEW_PORT_PRESETS = [3000, 5173, 8080];

const FILE_STATUS_STYLE: Record<
  'M' | 'A' | 'D' | 'R' | 'U',
  { label: string; cls: string }
> = {
  M: { label: 'M', cls: 'bg-blue-500/15 text-blue-500' },
  A: { label: 'A', cls: 'bg-emerald-500/15 text-emerald-500' },
  D: { label: 'D', cls: 'bg-rose-500/15 text-rose-500' },
  R: { label: 'R', cls: 'bg-violet-500/15 text-violet-500' },
  U: { label: 'U', cls: 'bg-amber-500/15 text-amber-500' },
};

function withDesignModeParam(rawUrl: string, enabled: boolean): string {
  if (!rawUrl) return '';
  if (!rawUrl.startsWith('/api/preview/')) return rawUrl;
  try {
    const parsed = new URL(rawUrl, window.location.origin);
    if (enabled) {
      parsed.searchParams.set('designMode', '1');
    } else {
      parsed.searchParams.delete('designMode');
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return rawUrl;
  }
}

export const RightContextPane: React.FC = () => {
  const {
    theme,
    actor,
    rightPaneOpen,
    setRightPaneOpen,
    rightPaneTab,
    setRightPaneTab,
    reviewSubTab,
    setReviewSubTab,
    reviewWorktreeId,
    setReviewWorktreeId,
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
    nodes,
    pendingAnnotations,
    saveAnnotations,
    submitAnnotations,
    addPickedUiElement,
    requestSessionMerge,
    toggleShareSession,
    compactSession,
    ensureSideAskSession,
    mergeWorktreeLocal,
    handoffNextStage,
    sendChat,
    setActiveDecisionModal,
    refreshBoard,
    showToast,
  } = useCoveStore();

  const isMember = actor?.kind === 'member';
  const isLight = theme === 'light';

  const [paneWidth, setPaneWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem('cove-right-pane-width') || 380);
    return Number.isFinite(saved) && saved >= 320 ? saved : 380;
  });
  const [isResizing, setIsResizing] = useState(false);

  // File-Tree + Hunk Diff State
  const [manifest, setManifest] = useState<WorktreeFileManifest | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState<string>('');
  const [fileDiff, setFileDiff] = useState<WorktreeFileDiff | null>(null);
  const [fallbackDiff, setFallbackDiff] = useState<WorktreeDiff | null>(null);
  const [loadingManifest, setLoadingManifest] = useState(false);
  const [loadingFileDiff, setLoadingFileDiff] = useState(false);
  const [fileListOpen, setFileListOpen] = useState(true);

  // Inline Line Annotation Editor State
  const [activeCommentTarget, setActiveCommentTarget] = useState<{
    filePath: string;
    line: number;
    side: 'new' | 'old';
    snippet: string;
    editingIndex?: number;
  } | null>(null);
  const [commentText, setCommentText] = useState('');
  const [submittingFeedback, setSubmittingFeedback] = useState(false);
  const [requestingMerge, setRequestingMerge] = useState(false);

  // Preview & Design-Mode Element Picker State
  const [previewViewport, setPreviewViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [previewUrl, setPreviewUrl] = useState('');
  const [previewDraft, setPreviewDraft] = useState('');
  const [previewKey, setPreviewKey] = useState(0);
  const [designMode, setDesignMode] = useState(false);
  const [sideInput, setSideInput] = useState('');

  const project = projects.find((p) => p.id === activeProjectId);
  const session = draftTask ? undefined : sessions.find((s) => s.id === activeSessionId);
  const role = roles.find((r) => r.id === (session?.roleId || 'role-pmo'));
  const engine = engines.find((e) => e.id === role?.primaryEngineId);
  const execNode = session?.execNodeId
    ? nodes.find((n) => n.id === session.execNodeId)
    : undefined;
  const linkedGoal = session?.goalId ? goals.find((g) => g.id === session.goalId) : undefined;
  const activeWorktrees = worktrees.filter((w) => w.status === 'active');
  const taskWorktreeId = session?.worktreeId || linkedGoal?.worktreeId || '';
  const currentWorktree =
    activeWorktrees.find((w) => w.id === (reviewWorktreeId || taskWorktreeId)) ||
    (linkedGoal ? null : activeWorktrees[0] || null);

  // Determine which writable session owns currentWorktree for sending annotations back
  const targetFeedbackSession = useMemo(() => {
    if (!currentWorktree || !actor) return undefined;
    if (
      session &&
      session.worktreeId === currentWorktree.id &&
      (actor.kind === 'owner' || session.initiatorMemberId === actor.id)
    ) {
      return session;
    }
    return sessions.find(
      (s) =>
        s.worktreeId === currentWorktree.id &&
        !s.archived &&
        (actor.kind === 'owner' || s.initiatorMemberId === actor.id)
    );
  }, [currentWorktree, session, sessions, actor]);

  const canAnnotate = Boolean(targetFeedbackSession);
  const currentDraft = currentWorktree
    ? pendingAnnotations[currentWorktree.id] || {
        annotations: [],
        generalNote: '',
        clientRequestId: '',
      }
    : { annotations: [], generalNote: '', clientRequestId: '' };

  const pendingDecisions = decisions.filter((d) => d.status === 'pending');

  useEffect(() => {
    const configured = project?.deliveryProfile?.previewUrl?.trim() || '';
    if (!isMember && configured) {
      setPreviewUrl(configured);
      setPreviewDraft(configured);
    } else {
      setPreviewUrl('');
      setPreviewDraft('');
    }
  }, [project?.id, project?.deliveryProfile?.previewUrl, isMember]);

  useEffect(() => {
    setReviewWorktreeId('');
    setActiveCommentTarget(null);
  }, [activeSessionId, linkedGoal?.id]);

  // Listen for picked DOM elements from /api/preview/...?designMode=1
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      const data = ev.data as
        | {
            type?: string;
            payload?: {
              selector?: string;
              tagName?: string;
              htmlSnippet?: string;
              textPreview?: string;
              computedStyles?: Record<string, string>;
            };
          }
        | undefined;
      if (data?.type !== 'cove:picked-element' || !data.payload?.selector) return;
      const sid = activeSessionId || '__draft__';
      const tag = (data.payload.tagName || 'div').toLowerCase();
      addPickedUiElement({
        sessionId: sid,
        selector: data.payload.selector,
        tagName: tag,
        htmlSnippet: data.payload.htmlSnippet || '',
        textPreview: data.payload.textPreview || '',
        computedStyles: data.payload.computedStyles || {},
      });
      showToast(`已拾取页面元素 <${tag}>，可在输入框直接描述修改意见`);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [activeSessionId, addPickedUiElement, showToast]);

  useEffect(() => {
    if (!isResizing) return;
    const onMove = (e: MouseEvent) => {
      const maxWidth = Math.max(460, Math.floor(window.innerWidth * 0.72));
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

  const loadWorktreeManifest = async (wtId: string) => {
    if (!wtId) return;
    setLoadingManifest(true);
    setFallbackDiff(null);
    try {
      const mf = await api.getWorktreeFiles(wtId);
      setManifest(mf);
      const nextPath =
        mf.files.some((f) => f.path === selectedFilePath) && selectedFilePath
          ? selectedFilePath
          : mf.files[0]?.path || '';
      setSelectedFilePath(nextPath);
      if (!nextPath) {
        setFileDiff(null);
      }
    } catch {
      // Fallback to legacy unified diff if needed
      setManifest(null);
      setFileDiff(null);
      try {
        const legacy = await api.getWorktreeDiff(wtId);
        setFallbackDiff(legacy);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '读取工作树变更失败');
      }
    } finally {
      setLoadingManifest(false);
    }
  };

  const loadSelectedFileDiff = async (wtId: string, filePath: string) => {
    if (!wtId || !filePath) {
      setFileDiff(null);
      return;
    }
    setLoadingFileDiff(true);
    try {
      const fd = await api.getWorktreeFileDiff(wtId, filePath);
      setFileDiff(fd);
    } catch (err) {
      setFileDiff(null);
      showToast(err instanceof Error ? err.message : '读取文件 Diff 失败');
    } finally {
      setLoadingFileDiff(false);
    }
  };

  useEffect(() => {
    if (rightPaneOpen && rightPaneTab === 'review' && reviewSubTab === 'diff' && currentWorktree) {
      void loadWorktreeManifest(currentWorktree.id);
    }
  }, [rightPaneOpen, rightPaneTab, reviewSubTab, currentWorktree?.id]);

  useEffect(() => {
    if (
      rightPaneOpen &&
      rightPaneTab === 'review' &&
      reviewSubTab === 'diff' &&
      currentWorktree &&
      selectedFilePath &&
      manifest?.worktreeId === currentWorktree.id
    ) {
      void loadSelectedFileDiff(currentWorktree.id, selectedFilePath);
    }
  }, [rightPaneOpen, rightPaneTab, reviewSubTab, currentWorktree?.id, selectedFilePath, manifest?.worktreeId]);

  if (!rightPaneOpen) return null;

  const isProxyPreview = previewUrl.startsWith('/api/preview/');
  const effectiveIframeSrc = isProxyPreview
    ? withDesignModeParam(previewUrl, designMode)
    : previewUrl;

  const isSelfOrigin =
    Boolean(previewUrl) &&
    !isProxyPreview &&
    (previewUrl === window.location.origin ||
      previewUrl.startsWith(window.location.origin + '/') ||
      previewUrl.replace('127.0.0.1', 'localhost') ===
        window.location.origin.replace('127.0.0.1', 'localhost'));

  const isExpanded = paneWidth >= 560;

  const toggleExpandWidth = () => {
    const next = isExpanded
      ? 380
      : Math.min(920, Math.max(600, Math.floor(window.innerWidth * 0.54)));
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
      setManifest(null);
      setFileDiff(null);
      setFallbackDiff(null);
      showToast('已清理工作树');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '清理失败');
    }
  };

  const handleOpenPreviewPort = (port: number) => {
    const targetUrl = currentWorktree
      ? `/api/preview/${encodeURIComponent(currentWorktree.id)}/${port}/`
      : `http://localhost:${port}`;
    setPreviewDraft(targetUrl);
    setPreviewUrl(targetUrl);
    setPreviewKey((k) => k + 1);
  };

  const handlePreviewFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = previewDraft.trim();
    if (!raw) return;
    // Allow shorthand ":5173" or "5173" when currentWorktree exists
    const portOnly = /^:?(\d{2,5})(\/.*)?$/.exec(raw);
    if (portOnly && currentWorktree) {
      const port = Number(portOnly[1]);
      const suffix = portOnly[2] || '/';
      const proxied = `/api/preview/${encodeURIComponent(currentWorktree.id)}/${port}${suffix}`;
      setPreviewDraft(proxied);
      setPreviewUrl(proxied);
      setPreviewKey((k) => k + 1);
      return;
    }
    setPreviewUrl(raw);
    setPreviewKey((k) => k + 1);
  };

  const handleSaveLineComment = () => {
    if (!currentWorktree || !activeCommentTarget || !commentText.trim()) return;
    const item: DiffLineAnnotation = {
      filePath: activeCommentTarget.filePath,
      startLine: activeCommentTarget.line,
      side: activeCommentTarget.side,
      snippet: activeCommentTarget.snippet,
      comment: commentText.trim(),
    };
    const nextList = [...currentDraft.annotations];
    if (
      activeCommentTarget.editingIndex !== undefined &&
      nextList[activeCommentTarget.editingIndex]
    ) {
      nextList[activeCommentTarget.editingIndex] = item;
    } else {
      nextList.push(item);
    }
    saveAnnotations(currentWorktree.id, nextList, currentDraft.generalNote);
    setActiveCommentTarget(null);
    setCommentText('');
  };

  const handleRemoveAnnotation = (idx: number) => {
    if (!currentWorktree) return;
    const nextList = currentDraft.annotations.filter((_, i) => i !== idx);
    saveAnnotations(currentWorktree.id, nextList, currentDraft.generalNote);
  };

  const handleSendAllAnnotations = async () => {
    if (!currentWorktree || !targetFeedbackSession || submittingFeedback) return;
    setSubmittingFeedback(true);
    try {
      await submitAnnotations(targetFeedbackSession.id, currentWorktree.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '发回代码批注失败');
    } finally {
      setSubmittingFeedback(false);
    }
  };

  const handleRequestMergeClick = async () => {
    if (!targetFeedbackSession || requestingMerge) return;
    setRequestingMerge(true);
    try {
      await requestSessionMerge(targetFeedbackSession.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '提交合入申请失败');
    } finally {
      setRequestingMerge(false);
    }
  };

  const handleDownloadPatch = async (wtId: string, branchName: string) => {
    try {
      const snap = await api.getWorktreePatch(wtId);
      if (!snap.patch) {
        showToast('当前分支暂无可导出的代码改动');
        return;
      }
      const blob = new Blob([snap.patch], { type: 'text/x-patch;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const safeBranch = (branchName || wtId).replace(/[^a-zA-Z0-9._-]+/g, '-');
      a.href = url;
      a.download = `${safeBranch}.patch`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast(`已导出 ${snap.filesChanged.length} 个变更文件的 Git 补丁`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出补丁失败');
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
                ? 'h-20 bg-blue-400'
                : 'bg-[var(--cw-border-strong)] opacity-0 group-hover:opacity-100'
            }`}
          />
        </div>

        {isResizing && (
          <div className="cw-popover pointer-events-none fixed top-14 right-6 z-50 rounded-full px-2.5 py-1 font-mono text-[11px] font-medium text-blue-400">
            {paneWidth}px
          </div>
        )}

        {/* Segmented Pill Header */}
        <div className="flex shrink-0 items-center gap-1.5 px-3 pt-3 pb-2">
          <div
            className={`grid min-w-0 flex-1 ${
              isMember ? 'grid-cols-2' : 'grid-cols-3'
            } rounded-full bg-[var(--cw-surface-hover)] p-0.5 text-[11.5px]`}
          >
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
              {currentDraft.annotations.length > 0
                ? ` (${currentDraft.annotations.length})`
                : ''}
            </button>
            {!isMember && (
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
            )}
          </div>

          <button
            type="button"
            onClick={toggleExpandWidth}
            title={isExpanded ? '还原宽度' : '加宽审阅画布'}
            className="shrink-0 rounded-full p-1.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            {isExpanded ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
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
            <section className="cw-soft-card space-y-2 p-3.5">
              <div className="text-[10.5px] font-medium text-[var(--cw-text-faint)]">运行环境</div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--cw-text-muted)]">负责 Genie</span>
                <span className="truncate font-medium">
                  {session?.displayAgentName || role?.name || 'PMO'}
                  {!isMember && (engine?.name || role?.primaryEngineId)
                    ? ` · ${engine?.name || role?.primaryEngineId}`
                    : ''}
                </span>
              </div>
              {(session?.displayNodeName || execNode) && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--cw-text-muted)]">算力节点</span>
                  <span className="truncate font-medium">
                    {session?.displayNodeName || execNode?.name}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--cw-text-muted)]">项目</span>
                <span className="truncate font-mono text-[11px]" title={project?.repoPath || undefined}>
                  {project?.name || '未选择'}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="shrink-0 text-[var(--cw-text-muted)]">工作树</span>
                {currentWorktree ? (
                  <div className="flex min-w-0 items-center gap-1">
                    <span className="inline-flex max-w-[175px] items-center gap-1 truncate rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10.5px] text-emerald-500">
                      <GitBranch className="h-3 w-3 shrink-0" />
                      <span className="truncate">{currentWorktree.branchName}</span>
                    </span>
                    {!isMember && (
                      <button
                        type="button"
                        onClick={() => void handleCleanupWorktree(currentWorktree.id)}
                        title="清理工作树"
                        className="shrink-0 rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-rose-500/10 hover:text-rose-400"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                ) : (
                  <span className="text-[var(--cw-text-faint)]">主干只读</span>
                )}
              </div>
              {session &&
                (actor?.kind === 'owner' || session.initiatorMemberId === actor?.id) && (
                  <div className="flex items-center justify-between gap-2 border-t border-[var(--cw-border)] pt-2">
                    <span className="text-[var(--cw-text-muted)]">可见范围</span>
                    <button
                      type="button"
                      onClick={() =>
                        void toggleShareSession(session.id, session.visibility !== 'shared')
                      }
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                        session.visibility === 'shared'
                          ? 'bg-blue-500/15 text-blue-500 hover:bg-blue-500/25'
                          : 'bg-[var(--cw-surface)] text-[var(--cw-text-muted)] ring-1 ring-[var(--cw-border)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      <Share2 className="h-3 w-3" />
                      <span>
                        {session.visibility === 'shared' ? '已共享到团队' : '仅自己可见'}
                      </span>
                    </button>
                  </div>
                )}
            </section>

            {/* Token Usage */}
            <section className="cw-soft-card p-3.5">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-[10.5px] font-medium text-[var(--cw-text-faint)]">
                  {linkedGoal ? '本任务 Token 消耗' : '本会话 Token 消耗'}
                </span>
                {session && !isMember && (
                  <button
                    type="button"
                    onClick={() => void compactSession(session.id)}
                    className="rounded-full bg-[var(--cw-surface-strong)] px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--cw-text)] shadow-xs transition hover:opacity-85"
                  >
                    压缩上下文
                  </button>
                )}
              </div>
              <div className="flex items-baseline justify-between">
                <span className="font-mono text-sm font-semibold tabular-nums text-[var(--cw-text)]">
                  {tokenUsed >= 1000 ? `${(tokenUsed / 1000).toFixed(1)}k` : tokenUsed}{' '}
                  <span className="text-[10.5px] font-normal text-[var(--cw-text-faint)]">
                    tokens
                  </span>
                </span>
                {session?.baseCommitSha && (
                  <span className="font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                    基线 {session.baseCommitSha.slice(0, 7)}
                  </span>
                )}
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
                {!isMember && (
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
                )}
                {!isMember && (linkedGoal.staleStages?.length ?? 0) > 0 && (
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
                    <p className="mt-1 line-clamp-2 whitespace-pre-line text-[11px] text-[var(--cw-text-muted)]">
                      {decisionSummary(d.summary)}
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
                  type="button"
                  onClick={() => setReviewSubTab('diff')}
                  className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition ${
                    reviewSubTab === 'diff'
                      ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                      : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]'
                  }`}
                >
                  <GitCompare className="h-3 w-3" />
                  <span>代码 Diff</span>
                </button>
                <button
                  type="button"
                  onClick={() => setReviewSubTab('preview')}
                  className={`flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] transition ${
                    reviewSubTab === 'preview'
                      ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                      : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]'
                  }`}
                >
                  <Eye className="h-3 w-3" />
                  <span>实时预览</span>
                </button>
              </div>
              {manifest?.baseCommitSha && (
                <span className="font-mono text-[10px] text-[var(--cw-text-faint)]">
                  {manifest.baseCommitSha.slice(0, 7)} →{' '}
                  {(manifest.headCommitSha || manifest.baseCommitSha).slice(0, 7)}
                </span>
              )}
            </div>

            {reviewSubTab === 'preview' ? (
              <div className="flex flex-1 flex-col overflow-hidden px-3.5 pt-1 pb-3.5">
                <form
                  onSubmit={handlePreviewFormSubmit}
                  className="mb-2 flex flex-wrap items-center gap-1.5"
                >
                  <input
                    value={previewDraft}
                    onChange={(e) => setPreviewDraft(e.target.value)}
                    placeholder={
                      currentWorktree
                        ? '输入端口如 :5173（走隔离沙箱代理）'
                        : 'http://localhost:5173'
                    }
                    className="min-w-[130px] flex-1 rounded-full bg-[var(--cw-card-soft)] px-3 py-1.5 font-mono text-[11px] outline-none focus:ring-1 focus:ring-blue-500/50"
                  />
                  <button
                    type="submit"
                    className="shrink-0 rounded-lg bg-[var(--cw-text)] px-3 py-1.5 text-[11px] font-medium text-[var(--cw-bg)] hover:opacity-90"
                  >
                    打开
                  </button>

                  {isProxyPreview && (
                    <button
                      type="button"
                      onClick={() => {
                        setDesignMode((v) => !v);
                        setPreviewKey((k) => k + 1);
                      }}
                      title="开启后点击预览画面任意组件，即可将 DOM 选择器带入对话输入框"
                      className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition ${
                        designMode
                          ? 'bg-[var(--cw-text)] text-[var(--cw-bg)] shadow-xs'
                          : 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      <MousePointerClick className="h-3 w-3" />
                      <span>点选元素</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() =>
                      setPreviewViewport((v) => (v === 'desktop' ? 'mobile' : 'desktop'))
                    }
                    title="切换桌面 / 手机视口"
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
                        title="刷新预览"
                        className="shrink-0 rounded-full p-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                      </button>
                      <a
                        href={effectiveIframeSrc}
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
                      {isSelfOrigin
                        ? '已阻止嵌套预览工作台自身'
                        : currentWorktree
                          ? `预览分支 ${currentWorktree.branchName} 的开发端口`
                          : '选择或输入前端开发端口'}
                    </div>
                    <p className="mt-1 max-w-[230px] text-[11px] text-[var(--cw-text-faint)]">
                      {currentWorktree
                        ? '通过沙箱代理安全访问本机或远程 SSH 工作树服务，并支持点选页面元素交给 Agent 修改'
                        : '启动本地开发服务后点击下方端口一键载入'}
                    </p>
                    <div className="mt-3.5 flex flex-wrap justify-center gap-1.5">
                      {PREVIEW_PORT_PRESETS.map((port) => (
                        <button
                          key={port}
                          type="button"
                          onClick={() => handleOpenPreviewPort(port)}
                          className="rounded-full bg-[var(--cw-surface)] px-3 py-1 font-mono text-[11px] text-[var(--cw-text-muted)] ring-1 ring-[var(--cw-border)] transition hover:text-[var(--cw-text)]"
                        >
                          :{port}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-1 items-start justify-center overflow-auto rounded-2xl border border-[var(--cw-border)] bg-white/95 shadow-xs">
                    <iframe
                      key={`${previewKey}:${designMode ? 'pick' : 'view'}`}
                      src={effectiveIframeSrc}
                      title="CoveStack Sandboxed Preview"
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
              /* INTERACTIVE FILE-TREE + HUNK DIFF + INLINE ANNOTATIONS */
              <div className="flex flex-1 flex-col overflow-hidden px-3.5 pt-1 pb-3">
                {/* Worktree Selector + Merge / Request Merge */}
                <div className="mb-2 flex items-center gap-1.5">
                  <GlassSelect
                    className="min-w-0 flex-1"
                    size="sm"
                    value={currentWorktree?.id || ''}
                    onChange={(val) => {
                      setReviewWorktreeId(val);
                      setSelectedFilePath('');
                      setActiveCommentTarget(null);
                    }}
                    placeholder="暂无活跃工作树"
                    options={
                      activeWorktrees.length > 0
                        ? activeWorktrees.map((w) => ({
                            value: w.id,
                            label: w.branchName,
                            subLabel: `基线：${w.baseBranch}${
                              w.baseCommitSha ? ` @ ${w.baseCommitSha.slice(0, 7)}` : ''
                            }`,
                          }))
                        : [{ value: '', label: '暂无活跃工作树' }]
                    }
                  />
                  {currentWorktree && (
                    <>
                      <button
                        type="button"
                        onClick={() => void loadWorktreeManifest(currentWorktree.id)}
                        title="刷新变更文件"
                        className="shrink-0 rounded-full p-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${
                            loadingManifest || loadingFileDiff ? 'animate-spin' : ''
                          }`}
                        />
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          void handleDownloadPatch(currentWorktree.id, currentWorktree.branchName)
                        }
                        title="导出标准 Git .patch 补丁（可直接 git apply 到任意本地仓库）"
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-2 py-1 text-[11px] font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
                      >
                        <Download className="h-3 w-3" />
                        <span>.patch</span>
                      </button>

                      {!isMember ? (
                        <button
                          type="button"
                          onClick={() => void mergeWorktreeLocal(currentWorktree.id)}
                          title={
                            currentWorktree.execNodeId &&
                            !currentWorktree.execNodeId.startsWith('local-')
                              ? '将远程 SSH 工作树改动拉回并合并到本机当前分支'
                              : '合并回主工作区'
                          }
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--cw-text)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-bg)] transition hover:opacity-90"
                        >
                          <GitMerge className="h-3 w-3" />
                          <span>合并</span>
                        </button>
                      ) : (
                        canAnnotate && (
                          <button
                            type="button"
                            disabled={requestingMerge}
                            onClick={() => void handleRequestMergeClick()}
                            title="提交给管理员审阅合入"
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--cw-text)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-40"
                          >
                            <GitMerge className="h-3 w-3" />
                            <span>{requestingMerge ? '提交中' : '申请合入'}</span>
                          </button>
                        )
                      )}
                    </>
                  )}
                </div>

                {!currentWorktree ? (
                  <div className="cw-soft-card flex flex-1 items-center justify-center p-5 text-center text-[11px] text-[var(--cw-text-faint)]">
                    当前会话尚未产生隔离工作树变更
                  </div>
                ) : manifest && manifest.files.length > 0 ? (
                  <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
                    {/* Collapsible File Manifest Card */}
                    <div className="cw-soft-card shrink-0 overflow-hidden border border-[var(--cw-border)]">
                      <button
                        type="button"
                        onClick={() => setFileListOpen((v) => !v)}
                        className="flex w-full items-center justify-between px-3 py-2 text-[11px]"
                      >
                        <span className="flex items-center gap-1.5 font-medium text-[var(--cw-text)]">
                          {fileListOpen ? (
                            <ChevronDown className="h-3 w-3 text-[var(--cw-text-faint)]" />
                          ) : (
                            <ChevronRight className="h-3 w-3 text-[var(--cw-text-faint)]" />
                          )}
                          <span>{manifest.totalFiles} 个变更文件</span>
                        </span>
                        <span className="font-mono tabular-nums text-[10.5px]">
                          <span className="text-emerald-500">+{manifest.totalInsertions}</span>{' '}
                          <span className="text-rose-500">-{manifest.totalDeletions}</span>
                        </span>
                      </button>

                      {fileListOpen && (
                        <div className="max-h-36 space-y-0.5 overflow-y-auto border-t border-[var(--cw-border)] p-1.5">
                          {manifest.files.map((f) => {
                            const st = FILE_STATUS_STYLE[f.status] || FILE_STATUS_STYLE.M;
                            const isSelected = selectedFilePath === f.path;
                            const parts = f.path.split('/');
                            const baseName = parts.pop() || f.path;
                            const dirPath = parts.join('/');
                            const fileNoteCount = currentDraft.annotations.filter(
                              (a) => a.filePath === f.path
                            ).length;

                            return (
                              <button
                                key={f.path}
                                type="button"
                                onClick={() => {
                                  setSelectedFilePath(f.path);
                                  setActiveCommentTarget(null);
                                }}
                                className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition ${
                                  isSelected
                                    ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)]'
                                    : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                                }`}
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  <span
                                    className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded font-mono text-[9.5px] font-semibold ${st.cls}`}
                                  >
                                    {st.label}
                                  </span>
                                  <span className="truncate font-mono text-[11px] font-medium">
                                    {baseName}
                                  </span>
                                  {dirPath && (
                                    <span className="truncate font-mono text-[10px] opacity-60">
                                      {dirPath}
                                    </span>
                                  )}
                                </div>

                                <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] tabular-nums">
                                  {fileNoteCount > 0 && (
                                    <span className="rounded-full bg-blue-500/15 px-1.5 py-0.2 text-[9.5px] font-medium text-blue-500">
                                      {fileNoteCount} 批注
                                    </span>
                                  )}
                                  {f.insertions > 0 && (
                                    <span className="text-emerald-500">+{f.insertions}</span>
                                  )}
                                  {f.deletions > 0 && (
                                    <span className="text-rose-500">-{f.deletions}</span>
                                  )}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {/* Unified Hunk Code Viewer with Inline Line Annotations */}
                    <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-code-bg)]">
                      <div className="flex shrink-0 items-center justify-between border-b border-[var(--cw-border)] px-3 py-1.5 text-[10.5px]">
                        <span className="flex min-w-0 items-center gap-1.5 truncate font-mono text-[var(--cw-text)]">
                          <FileCode2 className="h-3 w-3 shrink-0 text-blue-400" />
                          <span className="truncate">{selectedFilePath}</span>
                        </span>
                        {canAnnotate && (
                          <span className="shrink-0 text-[10px] text-[var(--cw-text-faint)]">
                            点击代码行可添加批注
                          </span>
                        )}
                      </div>

                      <div className="flex-1 overflow-auto font-mono text-[11px] leading-[1.6]">
                        {loadingFileDiff ? (
                          <div className="p-6 text-center font-sans text-[11px] text-[var(--cw-text-faint)]">
                            正在加载代码变更片段…
                          </div>
                        ) : fileDiff?.isBinary ? (
                          <div className="p-6 text-center font-sans text-[11px] text-[var(--cw-text-muted)]">
                            二进制文件变更，已通过无损补丁追踪
                          </div>
                        ) : fileDiff && fileDiff.hunks.length > 0 ? (
                          fileDiff.hunks.map((hunk, hIdx) => (
                            <div key={`${hunk.header}-${hIdx}`}>
                              <div className="bg-blue-500/8 px-3 py-1 text-[10px] text-blue-500">
                                {hunk.header}
                              </div>
                              {hunk.lines.map((ln, lIdx) => {
                                const side: 'new' | 'old' = ln.type === 'del' ? 'old' : 'new';
                                const lineNum =
                                  (side === 'new' ? ln.newLine : ln.oldLine) ??
                                  ln.newLine ??
                                  ln.oldLine ??
                                  lIdx + 1;
                                const isCommentingHere =
                                  activeCommentTarget?.filePath === fileDiff.path &&
                                  activeCommentTarget.line === lineNum &&
                                  activeCommentTarget.side === side &&
                                  activeCommentTarget.editingIndex === undefined;

                                const matchingAnnotations = currentDraft.annotations
                                  .map((ann, idx) => ({ ann, idx }))
                                  .filter(
                                    ({ ann }) =>
                                      ann.filePath === fileDiff.path &&
                                      ann.startLine === lineNum &&
                                      (ann.side || 'new') === side
                                  );

                                const rowCls =
                                  ln.type === 'add'
                                    ? isLight
                                      ? 'bg-emerald-500/12 text-emerald-900'
                                      : 'bg-emerald-500/12 text-emerald-300'
                                    : ln.type === 'del'
                                      ? isLight
                                        ? 'bg-rose-500/12 text-rose-900'
                                        : 'bg-rose-500/12 text-rose-300'
                                      : 'text-[var(--cw-text)]';

                                return (
                                  <React.Fragment key={`${hIdx}-${lIdx}`}>
                                    <div
                                      onClick={() => {
                                        if (!canAnnotate) return;
                                        setActiveCommentTarget({
                                          filePath: fileDiff.path,
                                          line: lineNum,
                                          side,
                                          snippet: ln.content,
                                        });
                                        setCommentText('');
                                      }}
                                      className={`group flex items-stretch ${
                                        canAnnotate ? 'cursor-pointer hover:brightness-95' : ''
                                      } ${rowCls}`}
                                    >
                                      <span className="w-8 shrink-0 select-none pr-1 text-right text-[10px] tabular-nums text-[var(--cw-text-faint)]">
                                        {ln.oldLine ?? ''}
                                      </span>
                                      <span className="w-8 shrink-0 select-none pr-1.5 text-right text-[10px] tabular-nums text-[var(--cw-text-faint)]">
                                        {ln.newLine ?? ''}
                                      </span>
                                      <span className="flex w-5 shrink-0 select-none items-center justify-center">
                                        {canAnnotate ? (
                                          <span className="hidden h-4 w-4 items-center justify-center rounded bg-blue-600 text-white group-hover:inline-flex">
                                            <Plus className="h-2.5 w-2.5" />
                                          </span>
                                        ) : null}
                                        <span
                                          className={
                                            canAnnotate ? 'group-hover:hidden' : undefined
                                          }
                                        >
                                          {ln.type === 'add'
                                            ? '+'
                                            : ln.type === 'del'
                                              ? '-'
                                              : ' '}
                                        </span>
                                      </span>
                                      <pre className="m-0 flex-1 whitespace-pre pr-3 font-mono">
                                        {ln.content || ' '}
                                      </pre>
                                    </div>

                                    {/* Saved Annotations on This Line */}
                                    {matchingAnnotations.map(({ ann, idx }) => {
                                      const isEditingThis =
                                        activeCommentTarget?.editingIndex === idx;
                                      if (isEditingThis) return null;
                                      return (
                                        <div
                                          key={`ann-${idx}`}
                                          className="mx-3 my-1.5 flex items-start justify-between gap-2 rounded-xl border border-blue-500/30 bg-[var(--cw-surface)] px-3 py-2 font-sans text-[11.5px] text-[var(--cw-text)] shadow-xs"
                                        >
                                          <div className="min-w-0 flex-1">
                                            <div className="text-[10px] font-medium text-blue-500">
                                              第 {ann.startLine} 行批注
                                            </div>
                                            <div className="mt-0.5 whitespace-pre-wrap leading-relaxed">
                                              {ann.comment}
                                            </div>
                                          </div>
                                          {canAnnotate && (
                                            <div className="flex shrink-0 items-center gap-0.5">
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  setActiveCommentTarget({
                                                    filePath: ann.filePath,
                                                    line: ann.startLine,
                                                    side: ann.side || 'new',
                                                    snippet: ann.snippet || ln.content,
                                                    editingIndex: idx,
                                                  });
                                                  setCommentText(ann.comment);
                                                }}
                                                className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                                                title="编辑批注"
                                              >
                                                <Pencil className="h-3 w-3" />
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() => handleRemoveAnnotation(idx)}
                                                className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-rose-500/15 hover:text-rose-400"
                                                title="移除批注"
                                              >
                                                <Trash2 className="h-3 w-3" />
                                              </button>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}

                                    {/* Inline Frosted Comment Editor */}
                                    {(isCommentingHere ||
                                      matchingAnnotations.some(
                                        ({ idx }) => activeCommentTarget?.editingIndex === idx
                                      )) && (
                                      <div className="mx-3 my-1.5 space-y-2 rounded-2xl border border-blue-500/40 bg-[var(--cw-surface)] p-3 font-sans text-xs shadow-sm">
                                        <div className="flex items-center justify-between text-[10.5px] font-medium text-blue-500">
                                          <span>
                                            第 {lineNum} 行修改意见 ({fileDiff.path})
                                          </span>
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setActiveCommentTarget(null);
                                              setCommentText('');
                                            }}
                                            className="rounded-full p-0.5 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)]"
                                          >
                                            <X className="h-3 w-3" />
                                          </button>
                                        </div>
                                        <textarea
                                          autoFocus
                                          rows={2}
                                          value={commentText}
                                          onChange={(e) => setCommentText(e.target.value)}
                                          onKeyDown={(e) => {
                                            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                                              e.preventDefault();
                                              handleSaveLineComment();
                                            } else if (e.key === 'Escape') {
                                              setActiveCommentTarget(null);
                                            }
                                          }}
                                          placeholder="写下希望 Genie 在此处如何调整（⌘+Enter 保存）…"
                                          className="w-full resize-none rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/55 px-2.5 py-1.5 text-xs text-[var(--cw-text)] outline-none focus:border-blue-500"
                                        />
                                        <div className="flex justify-end gap-1.5">
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setActiveCommentTarget(null);
                                              setCommentText('');
                                            }}
                                            className="rounded-full px-2.5 py-1 text-[11px] text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                                          >
                                            取消
                                          </button>
                                          <button
                                            type="button"
                                            disabled={!commentText.trim()}
                                            onClick={handleSaveLineComment}
                                            className="rounded-full bg-blue-600 px-3 py-1 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-40"
                                          >
                                            保存批注
                                          </button>
                                        </div>
                                      </div>
                                    )}
                                  </React.Fragment>
                                );
                              })}
                            </div>
                          ))
                        ) : (
                          <div className="p-6 text-center font-sans text-[11px] text-[var(--cw-text-faint)]">
                            该文件暂无文本行差异
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Floating Bottom Annotation Dispatch Bar */}
                    {currentDraft.annotations.length > 0 && canAnnotate && (
                      <div className="cw-glass shrink-0 space-y-2 rounded-2xl border border-blue-500/35 p-3">
                        <div className="flex items-center justify-between">
                          <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-blue-500">
                            <MessageSquarePlus className="h-3.5 w-3.5" />
                            <span>已添加 {currentDraft.annotations.length} 条行级批注</span>
                          </span>
                          <button
                            type="button"
                            onClick={() => saveAnnotations(currentWorktree.id, [], '')}
                            className="rounded-full px-2 py-0.5 text-[10.5px] text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-rose-400"
                          >
                            清空
                          </button>
                        </div>
                        <input
                          value={currentDraft.generalNote}
                          onChange={(e) =>
                            saveAnnotations(
                              currentWorktree.id,
                              currentDraft.annotations,
                              e.target.value
                            )
                          }
                          placeholder="可选：补充一句整体修改方向…"
                          className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--cw-text)] outline-none focus:border-blue-500"
                        />
                        <button
                          type="button"
                          disabled={submittingFeedback}
                          onClick={() => void handleSendAllAnnotations()}
                          className="flex w-full items-center justify-center gap-1.5 rounded-full bg-blue-600 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-blue-500 disabled:opacity-40"
                        >
                          <Send className="h-3 w-3" />
                          <span>
                            {submittingFeedback
                              ? '正在发回原工作舱…'
                              : `发回给 ${targetFeedbackSession?.displayAgentName || 'Genie'} 按批注修改`}
                          </span>
                        </button>
                      </div>
                    )}
                  </div>
                ) : fallbackDiff ? (
                  <div className="flex-1 overflow-auto rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-code-bg)] p-3 font-mono text-[11px] leading-relaxed">
                    <div className="mb-2 text-[var(--cw-text-muted)]">
                      {fallbackDiff.filesChanged} 文件 · +{fallbackDiff.insertions} / -
                      {fallbackDiff.deletions}
                    </div>
                    {(fallbackDiff.diffText || fallbackDiff.statusText)
                      .split('\n')
                      .map((line, i) => (
                        <div
                          key={i}
                          className={
                            line.startsWith('+') && !line.startsWith('+++')
                              ? isLight
                                ? 'bg-emerald-500/12 text-emerald-900'
                                : 'bg-emerald-500/12 text-emerald-300'
                              : line.startsWith('-') && !line.startsWith('---')
                                ? isLight
                                  ? 'bg-rose-500/12 text-rose-900'
                                  : 'bg-rose-500/12 text-rose-300'
                                : 'text-[var(--cw-text)]'
                          }
                        >
                          {line || ' '}
                        </div>
                      ))}
                  </div>
                ) : (
                  <div className="cw-soft-card flex flex-1 items-center justify-center p-5 text-center text-[11px] text-[var(--cw-text-faint)]">
                    {loadingManifest ? '正在扫描工作树变更…' : '工作树当前干净，暂无待审阅变更'}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* SIDE-ASK TAB */}
        {!isMember && rightPaneTab === 'side_ask' && (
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
