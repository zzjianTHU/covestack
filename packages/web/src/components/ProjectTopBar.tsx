import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  FolderOpen,
  Inbox,
  KanbanSquare,
  Lightbulb,
  Loader2,
  MessageSquare,
  Minimize2,
  MoreHorizontal,
  PanelRight,
  Rocket,
  RotateCw,
  Split,
} from 'lucide-react';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';
import { GoalStatusIcon } from './GoalStatusIcon';
import { MascotAvatar } from './MascotAvatar';

export const ProjectTopBar: React.FC = () => {
  const {
    activeNav,
    setActiveNav,
    projects,
    activeProjectId,
    sessions,
    scratchSessions,
    activeSessionId,
    activeGoalOverviewId,
    draftTask,
    goals,
    decisions,
    ideas,
    roles,
    sendingSessionIds,
    compactingSessionIds,
    rotatingPmo,
    streamingBySession,
    reportsBySession,
    unreadReportCounts,
    reportInboxOpen,
    reportInboxAutoOpenSuppressed,
    setReportInboxOpen,
    refreshSessionReports,
    rightPaneOpen,
    setRightPaneOpen,
    compactSession,
    rotatePrimaryPmo,
    openPmoConsole,
    openGoalOverview,
    startDraftTask,
    refreshBoard,
    showToast,
  } = useCoveStore();

  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [inboxPulse, setInboxPulse] = useState<'none' | 'receive' | 'urgent' | 'digest'>('none');

  const utilityAnchorRef = useRef<HTMLDivElement>(null);
  const prevUnreadCountRef = useRef<number | null>(null);
  const prevUnreadSessionRef = useRef<string | null>(null);
  const lastAutoOpenedUnreadIdRef = useRef<string | null>(null);

  const activeProject = projects.find((p) => p.id === activeProjectId) || projects[0];
  const scratchSession = scratchSessions.find((s) => s.id === activeSessionId);
  const projectSession = sessions.find((s) => s.id === activeSessionId);
  const session = draftTask ? undefined : scratchSession || projectSession;

  const isGoalOverviewView =
    activeNav === 'chat' && !draftTask && Boolean(activeGoalOverviewId);
  const isScratchView =
    activeNav === 'chat' &&
    !isGoalOverviewView &&
    (draftTask ? draftTask.targetProjectId === null : Boolean(scratchSession));

  const activeGoal =
    !draftTask && !isScratchView
      ? isGoalOverviewView
        ? goals.find((g) => g.id === activeGoalOverviewId)
        : session?.goalId
          ? goals.find((g) => g.id === session.goalId)
          : undefined
      : undefined;

  const isPmoConsole =
    !draftTask &&
    !isScratchView &&
    !isGoalOverviewView &&
    (session?.pmoRole === 'primary' || session?.pmoRole === 'archived_readonly');
  const isReadOnlyShift =
    !draftTask &&
    !isScratchView &&
    !isGoalOverviewView &&
    session?.pmoRole === 'archived_readonly';
  const isTaskGenieSub =
    !draftTask && !isScratchView && !isGoalOverviewView && session?.pmoRole === 'task_genie';
  const subSessionRole =
    isTaskGenieSub && session?.roleId
      ? roles.find((r) => r.id === session.roleId)
      : undefined;

  const streaming =
    draftTask || isGoalOverviewView || !activeSessionId
      ? null
      : streamingBySession[activeSessionId];
  const isSending = draftTask
    ? Boolean(sendingSessionIds.__draft__)
    : isGoalOverviewView
      ? false
      : activeSessionId
        ? Boolean(sendingSessionIds[activeSessionId]) ||
          session?.status === 'running' ||
          Boolean(streaming)
        : false;

  const pendingDecisions = decisions.filter((d) => d.status === 'pending').length;
  const stalledGoals = goals.filter((g) => g.runtimeHealth === 'stalled').length;
  const boardBadge = pendingDecisions + stalledGoals;
  const inboxIdeas = ideas.filter((i) => i.status === 'inbox').length;

  const isCompacting = Boolean(
    !isGoalOverviewView && activeSessionId && compactingSessionIds[activeSessionId]
  );
  const canManageContext =
    activeNav === 'chat' && !draftTask && !isGoalOverviewView && !isReadOnlyShift && Boolean(session);

  const supportsReportInbox = Boolean(
    activeNav === 'chat' &&
      !draftTask &&
      !isScratchView &&
      !isGoalOverviewView &&
      session &&
      (session.pmoRole === 'primary' || session.pmoRole === 'task_overview')
  );
  const activeSessionReports =
    supportsReportInbox && session ? reportsBySession[session.id] || [] : [];
  const activeUnreadReports = activeSessionReports.filter((r) => r.status === 'unread');
  const activeUnreadCount =
    supportsReportInbox && session
      ? unreadReportCounts[session.id] ?? activeUnreadReports.length
      : 0;
  const hasUrgentUnread = activeUnreadReports.some(
    (r) => r.kind === 'blocker' || r.kind === 'error'
  );
  const latestUnreadId = activeUnreadReports[0]?.id ?? null;

  useEffect(() => {
    if (supportsReportInbox && session && !reportsBySession[session.id]) {
      void refreshSessionReports(session.id);
    }
  }, [supportsReportInbox, session, reportsBySession, refreshSessionReports]);

  // Auto-open docked ReportInboxPane when new unread reports arrive (unless user manually collapsed it or right drawer is open)
  // + trigger lightweight receive / digest pulse on the top-right pill
  useEffect(() => {
    if (!supportsReportInbox || !session) {
      prevUnreadCountRef.current = null;
      prevUnreadSessionRef.current = null;
      lastAutoOpenedUnreadIdRef.current = null;
      return;
    }

    const sessionChanged = prevUnreadSessionRef.current !== session.id;
    const prevCount = sessionChanged ? null : prevUnreadCountRef.current;
    prevUnreadSessionRef.current = session.id;
    prevUnreadCountRef.current = activeUnreadCount;

    if (sessionChanged) {
      lastAutoOpenedUnreadIdRef.current = null;
    }

    // Pulse animation on count increase (receive) or decrease (PMO read/digest)
    let pulseTimer: number | undefined;
    if (prevCount !== null && activeUnreadCount > prevCount) {
      setInboxPulse(hasUrgentUnread ? 'urgent' : 'receive');
      pulseTimer = window.setTimeout(() => setInboxPulse('none'), 900);
    } else if (prevCount !== null && activeUnreadCount < prevCount) {
      setInboxPulse('digest');
      pulseTimer = window.setTimeout(() => setInboxPulse('none'), 950);
    }

    // Keep lastAutoOpenedUnreadIdRef synced while open so resolving reportsBySession doesn't phantom-reopen
    if (reportInboxOpen && latestUnreadId) {
      lastAutoOpenedUnreadIdRef.current = latestUnreadId;
    }

    // Auto-expand docked rail when there is an unread report that hasn't been auto-opened yet,
    // user didn't fold it, and the right context drawer isn't currently occupying the right slot
    const unreadSignalKey = latestUnreadId || (activeUnreadCount > 0 ? `count:${activeUnreadCount}` : null);
    if (
      activeUnreadCount > 0 &&
      unreadSignalKey &&
      !reportInboxAutoOpenSuppressed &&
      !reportInboxOpen &&
      !rightPaneOpen &&
      lastAutoOpenedUnreadIdRef.current !== unreadSignalKey
    ) {
      lastAutoOpenedUnreadIdRef.current = unreadSignalKey;
      setReportInboxOpen(true, 'auto');
    }

    if (activeUnreadCount === 0) {
      lastAutoOpenedUnreadIdRef.current = null;
    }

    return () => {
      if (pulseTimer) window.clearTimeout(pulseTimer);
    };
  }, [
    supportsReportInbox,
    session,
    activeUnreadCount,
    hasUrgentUnread,
    latestUnreadId,
    reportInboxAutoOpenSuppressed,
    reportInboxOpen,
    rightPaneOpen,
    setReportInboxOpen,
  ]);

  useEffect(() => {
    setMoreMenuOpen(false);
    setContextMenuOpen(false);
  }, [activeSessionId, activeGoalOverviewId, activeNav, draftTask]);

  useEffect(() => {
    if (!contextMenuOpen && !moreMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        (contextMenuOpen || moreMenuOpen) &&
        utilityAnchorRef.current &&
        !utilityAnchorRef.current.contains(target)
      ) {
        setContextMenuOpen(false);
        setMoreMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [contextMenuOpen, moreMenuOpen]);

  const handleToggleGoalTrack = async () => {
    if (!activeGoal) return;
    const nextTrack = activeGoal.track === 'side' ? 'main' : 'side';
    try {
      await api.updateGoal(activeGoal.id, { track: nextTrack });
      await refreshBoard();
      showToast(nextTrack === 'main' ? '已升格为主线任务' : '已转为支线快任务');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '切换任务轨道失败');
    }
  };

  return (
    <header
      data-tauri-drag-region
      className="relative z-30 flex h-13 shrink-0 items-center justify-between gap-3 border-b border-[var(--cw-border)]/70 px-5"
    >
      {/* Left: Project / Scratch Context + Breadcrumb */}
      <div
        data-tauri-drag-region
        className="flex min-w-0 flex-1 items-center gap-2 text-[13px]"
      >
        {isScratchView ? (
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--cw-card-soft)] px-2.5 py-1 text-[12px] font-medium text-[var(--cw-text)]">
              <MessageSquare className="h-3.5 w-3.5 text-[var(--cw-accent)]" />
              <span>独立对话</span>
            </span>
            {!draftTask && session && (
              <>
                <span className="text-[var(--cw-text-faint)]">/</span>
                <span className="truncate font-medium text-[var(--cw-text)]">
                  {session.title}
                </span>
              </>
            )}
            {isSending && (
              <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-blue-400" />
            )}
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => {
                if (activeNav !== 'chat') setActiveNav('chat');
              }}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 text-[12.5px] font-semibold text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
              title={activeProject?.repoPath}
            >
              <FolderOpen className="h-3.5 w-3.5 text-[var(--cw-accent)]" />
              <span className="max-w-[160px] truncate">
                {activeProject?.name || '当前工作区'}
              </span>
            </button>

            {activeNav === 'chat' && activeGoal && (
              <>
                <span className="text-[var(--cw-text-faint)]">/</span>
                <button
                  type="button"
                  onClick={() => openGoalOverview(activeGoal.id)}
                  className={`inline-flex max-w-[260px] items-center gap-1.5 truncate transition ${
                    isTaskGenieSub
                      ? 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                      : 'font-medium text-[var(--cw-text)]'
                  }`}
                  title="查看任务状态总览"
                >
                  <GoalStatusIcon goal={activeGoal} size="sm" />
                  <span className="truncate">{activeGoal.title}</span>
                </button>
                {isTaskGenieSub && subSessionRole && (
                  <>
                    <span className="text-[var(--cw-text-faint)]">/</span>
                    <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-[var(--cw-text)]">
                      <MascotAvatar
                        avatarKey={subSessionRole.avatarKey}
                        accentColor={subSessionRole.accentColor}
                        size={18}
                        working={isSending}
                      />
                      <span>{subSessionRole.name}</span>
                    </span>
                  </>
                )}
              </>
            )}

            {activeNav === 'chat' && !activeGoal && !isGoalOverviewView && !draftTask && session && (
              <>
                <span className="text-[var(--cw-text-faint)]">/</span>
                <span className="max-w-[200px] truncate text-[var(--cw-text-muted)]">
                  {session.title}
                </span>
                {isReadOnlyShift && (
                  <span className="rounded-full bg-[var(--cw-card-soft)] px-2 py-0.5 text-[10px] text-[var(--cw-text-muted)]">
                    只读
                  </span>
                )}
              </>
            )}

            {activeNav === 'chat' && isSending && (
              <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-blue-400" />
            )}
          </div>
        )}
      </div>

      {/* Center: Project 3-View Segmented Switcher (Hidden in Standalone Scratch Mode) */}
      {!isScratchView && (
        <div className="cw-floating-pill inline-flex shrink-0 items-center gap-0.5 rounded-full p-1 text-[12px]">
          <button
            type="button"
            onClick={() => {
              if (
                !draftTask &&
                activeSessionId &&
                scratchSessions.some((s) => s.id === activeSessionId)
              ) {
                void openPmoConsole();
              } else {
                setActiveNav('chat');
              }
            }}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 transition ${
              activeNav === 'chat'
                ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
            }`}
          >
            <MessageSquare className="h-3.5 w-3.5" />
            <span>对话</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveNav('board')}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 transition ${
              activeNav === 'board'
                ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
            }`}
          >
            <KanbanSquare className="h-3.5 w-3.5" />
            <span>看板</span>
            {boardBadge > 0 && (
              <span className="rounded-full bg-amber-500/20 px-1.5 py-0.2 text-[10px] font-semibold text-amber-500">
                {boardBadge}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveNav('ideas')}
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 transition ${
              activeNav === 'ideas'
                ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
            }`}
          >
            <Lightbulb className="h-3.5 w-3.5" />
            <span>灵感</span>
            {inboxIdeas > 0 && (
              <span className="rounded-full bg-[var(--cw-surface-hover)] px-1.5 py-0.2 text-[10px] text-[var(--cw-text-muted)]">
                {inboxIdeas}
              </span>
            )}
          </button>
        </div>
      )}

      {/* Right: Unified Single-Row Top-Right Toolbar (Report Inbox + Context + Drawer) */}
      <div
        data-tauri-drag-region
        className="flex flex-1 shrink-0 items-center justify-end gap-2"
      >
        {supportsReportInbox && session && (
          <button
            type="button"
            onClick={() => {
              setContextMenuOpen(false);
              setMoreMenuOpen(false);
              setReportInboxOpen(!reportInboxOpen, 'user');
            }}
            title={
              reportInboxOpen
                ? '收起右侧汇报栏'
                : reportInboxAutoOpenSuppressed
                  ? '子 Agent 汇报栏（已手动收起；点击展开并恢复新汇报自动展开）'
                  : '子 Agent 汇报栏（有未处理汇报时自动在右侧展开）'
            }
            className={`cw-floating-pill inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[11.5px] transition ${
              inboxPulse === 'urgent'
                ? 'cw-inbox-urgent'
                : inboxPulse === 'receive'
                  ? 'cw-inbox-receive'
                  : inboxPulse === 'digest'
                    ? 'cw-inbox-digest'
                    : ''
            } ${
              reportInboxOpen
                ? 'border-[var(--cw-accent)]/50 bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)] ring-1 ring-[var(--cw-accent)]/35'
                : activeUnreadCount > 0
                  ? 'border-[var(--cw-border-strong)] text-[var(--cw-text)] hover:bg-[var(--cw-surface-strong)]'
                  : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
            }`}
          >
            {inboxPulse === 'digest' && activeUnreadCount === 0 ? (
              <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" strokeWidth={2.5} />
            ) : activeUnreadCount > 0 ? (
              <span
                className={`h-2 w-2 shrink-0 animate-pulse rounded-full ${
                  hasUrgentUnread
                    ? 'bg-amber-500 ring-[3px] ring-amber-500/20'
                    : 'bg-blue-500 ring-[3px] ring-blue-500/20'
                }`}
              />
            ) : (
              <Inbox className="h-3.5 w-3.5 shrink-0 opacity-80" />
            )}

            <span className="font-medium">汇报</span>

            {activeUnreadCount > 0 ? (
              <span
                key={`pill-unread-${activeUnreadCount}`}
                className={`cw-badge-pop inline-flex min-w-[18px] items-center justify-center rounded-full px-1.5 py-0.2 font-mono text-[10px] font-semibold ${
                  hasUrgentUnread
                    ? 'bg-amber-500/18 text-amber-500'
                    : 'bg-blue-500/18 text-blue-500'
                }`}
              >
                {activeUnreadCount}
              </span>
            ) : inboxPulse === 'digest' ? (
              <span className="text-[10px] font-medium text-emerald-400">已读</span>
            ) : activeSessionReports.length > 0 ? (
              <span className="font-mono text-[10.5px] opacity-70">
                {activeSessionReports.length}
              </span>
            ) : null}
          </button>
        )}

        {activeNav === 'chat' &&
          (canManageContext || isReadOnlyShift || Boolean(activeGoal) || !isGoalOverviewView) && (
            <div
              ref={utilityAnchorRef}
              className="cw-floating-pill relative inline-flex h-8 items-center gap-0.5 rounded-full px-1"
            >
              {canManageContext && (
                <button
                  type="button"
                  disabled={isCompacting || rotatingPmo}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    setContextMenuOpen((v) => !v);
                  }}
                  title="上下文压缩与班次交接"
                  className="inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-[11.5px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)] disabled:opacity-60"
                >
                  {isCompacting || rotatingPmo ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Minimize2 className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {rotatingPmo ? '交接换班中…' : isCompacting ? '压缩中…' : '上下文'}
                  </span>
                  {!isCompacting && !rotatingPmo && (
                    <ChevronDown className="h-3 w-3 opacity-65" />
                  )}
                </button>
              )}

              {contextMenuOpen && canManageContext && session && (
                <div className="cw-popover cw-modal-pop absolute top-full right-0 z-30 mt-2 w-60 rounded-2xl p-1.5 text-[11.5px]">
                  <button
                    type="button"
                    disabled={isSending || isCompacting || rotatingPmo}
                    onClick={() => {
                      setContextMenuOpen(false);
                      void compactSession(session.id);
                    }}
                    className="flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)] disabled:opacity-45"
                  >
                    <Minimize2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--cw-accent)]" />
                    <div className="min-w-0">
                      <div className="font-medium">压缩当前上下文</div>
                      <div className="text-[10.5px] text-[var(--cw-text-faint)]">
                        Agent 提炼摘要并重置冗余记忆，保留对话流
                      </div>
                    </div>
                  </button>
                  {isPmoConsole && (
                    <button
                      type="button"
                      disabled={isSending || isCompacting || rotatingPmo}
                      onClick={() => {
                        setContextMenuOpen(false);
                        void rotatePrimaryPmo();
                      }}
                      className="mt-0.5 flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)] disabled:opacity-45"
                    >
                      <RotateCw className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--cw-text-muted)]" />
                      <div className="min-w-0">
                        <div className="font-medium">归档并新开指挥台</div>
                        <div className="text-[10.5px] text-[var(--cw-text-faint)]">
                          生成交接备忘录，旧班次归档只读（换班）
                        </div>
                      </div>
                    </button>
                  )}
                </div>
              )}

              {isReadOnlyShift && (
                <button
                  type="button"
                  onClick={() => void openPmoConsole()}
                  className="h-6 rounded-full bg-blue-600 px-2.5 text-[11.5px] font-medium text-white transition hover:bg-blue-500"
                >
                  回到当班
                </button>
              )}

              {activeGoal && (
                <button
                  type="button"
                  title="更多任务操作"
                  onClick={() => {
                    setContextMenuOpen(false);
                    setMoreMenuOpen((v) => !v);
                  }}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-full text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>
              )}

              {moreMenuOpen && activeGoal && (
                <div className="cw-popover cw-modal-pop absolute top-full right-0 z-30 mt-2 w-40 rounded-2xl p-1.5 text-[11.5px]">
                  <button
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      void handleToggleGoalTrack();
                    }}
                    className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                  >
                    <Rocket className="h-3.5 w-3.5" />
                    <span>{activeGoal.track === 'side' ? '升格为主线' : '转为支线'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      startDraftTask('side', activeGoal.id, activeProjectId);
                    }}
                    className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                  >
                    <Split className="h-3.5 w-3.5" />
                    <span>拆出支线</span>
                  </button>
                </div>
              )}

              {!isGoalOverviewView && (canManageContext || isReadOnlyShift || Boolean(activeGoal)) && (
                <span className="mx-0.5 h-3.5 w-px bg-[var(--cw-border)]" />
              )}

              {!isGoalOverviewView && (
                <button
                  type="button"
                  onClick={() => setRightPaneOpen(!rightPaneOpen)}
                  title={rightPaneOpen ? '收起右侧抽屉' : '打开右侧抽屉'}
                  className={`inline-flex h-6 w-6 items-center justify-center rounded-full transition ${
                    rightPaneOpen
                      ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)]'
                      : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                  }`}
                >
                  <PanelRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}
      </div>
    </header>
  );
};
