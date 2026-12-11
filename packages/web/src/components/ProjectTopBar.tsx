import React, { useEffect, useState } from 'react';
import {
  FolderOpen,
  KanbanSquare,
  Layers,
  Lightbulb,
  MessageSquare,
  Moon,
  MoreHorizontal,
  PanelRight,
  Rocket,
  RotateCw,
  Split,
  Sun,
} from 'lucide-react';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';
import { MascotAvatar } from './MascotAvatar';

export const ProjectTopBar: React.FC = () => {
  const {
    theme,
    toggleTheme,
    surfaceStyle,
    toggleSurfaceStyle,
    activeNav,
    setActiveNav,
    projects,
    activeProjectId,
    sessions,
    scratchSessions,
    activeSessionId,
    draftTask,
    goals,
    decisions,
    ideas,
    roles,
    sendingSessionIds,
    streamingBySession,
    rightPaneOpen,
    setRightPaneOpen,
    rotatePrimaryPmo,
    openPmoConsole,
    selectSession,
    startDraftTask,
    refreshBoard,
    showToast,
  } = useCoveStore();

  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  const activeProject = projects.find((p) => p.id === activeProjectId) || projects[0];
  const scratchSession = scratchSessions.find((s) => s.id === activeSessionId);
  const projectSession = sessions.find((s) => s.id === activeSessionId);
  const session = draftTask ? undefined : scratchSession || projectSession;

  const isScratchView =
    activeNav === 'chat' &&
    (draftTask ? draftTask.targetProjectId === null : Boolean(scratchSession));

  const activeGoal =
    !draftTask && !isScratchView && session?.goalId
      ? goals.find((g) => g.id === session.goalId)
      : undefined;
  const overviewSession = activeGoal
    ? sessions.find((s) => s.goalId === activeGoal.id && s.pmoRole === 'task_overview') ||
      sessions.find((s) => s.goalId === activeGoal.id)
    : undefined;

  const isPmoConsole =
    !draftTask &&
    !isScratchView &&
    (session?.pmoRole === 'primary' || session?.pmoRole === 'archived_readonly');
  const isReadOnlyShift =
    !draftTask && !isScratchView && session?.pmoRole === 'archived_readonly';
  const isTaskGenieSub = !draftTask && !isScratchView && session?.pmoRole === 'task_genie';
  const subSessionRole =
    isTaskGenieSub && session?.roleId
      ? roles.find((r) => r.id === session.roleId)
      : undefined;

  const streaming = draftTask || !activeSessionId ? null : streamingBySession[activeSessionId];
  const isSending = draftTask
    ? Boolean(sendingSessionIds.__draft__)
    : activeSessionId
      ? Boolean(sendingSessionIds[activeSessionId]) ||
        session?.status === 'running' ||
        Boolean(streaming)
      : false;

  const pendingDecisions = decisions.filter((d) => d.status === 'pending').length;
  const stalledGoals = goals.filter((g) => g.runtimeHealth === 'stalled').length;
  const boardBadge = pendingDecisions + stalledGoals;
  const inboxIdeas = ideas.filter((i) => i.status === 'inbox').length;

  useEffect(() => {
    setMoreMenuOpen(false);
  }, [activeSessionId, activeNav, draftTask]);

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
      className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-[var(--cw-border)]/70 px-5"
    >
      {/* Left: Project / Scratch Context + Breadcrumb */}
      <div className="flex min-w-0 flex-1 items-center gap-2 text-[13px]">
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
                  onClick={() => overviewSession && void selectSession(overviewSession.id)}
                  className={`max-w-[240px] truncate transition ${
                    isTaskGenieSub
                      ? 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                      : 'font-medium text-[var(--cw-text)]'
                  }`}
                >
                  {activeGoal.title}
                </button>
                {isTaskGenieSub && subSessionRole && (
                  <>
                    <span className="text-[var(--cw-text-faint)]">/</span>
                    <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-[var(--cw-text)]">
                      <MascotAvatar
                        avatarKey={subSessionRole.avatarKey}
                        accentColor={subSessionRole.accentColor}
                        size={17}
                      />
                      <span>{subSessionRole.name}</span>
                    </span>
                  </>
                )}
              </>
            )}

            {activeNav === 'chat' && !activeGoal && !draftTask && session && (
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

      {/* Right: Contextual Actions + Style / Theme + Right Pane */}
      <div className="flex flex-1 shrink-0 items-center justify-end gap-2">
        <div className="cw-floating-pill relative inline-flex items-center gap-0.5 rounded-full p-1">
          {activeNav === 'chat' && isPmoConsole && !isReadOnlyShift && (
            <button
              type="button"
              onClick={() => void rotatePrimaryPmo()}
              title="PMO 换班"
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
            >
              <RotateCw className="h-3.5 w-3.5" />
              <span>换班</span>
            </button>
          )}

          {activeNav === 'chat' && isReadOnlyShift && (
            <button
              type="button"
              onClick={() => void openPmoConsole()}
              className="rounded-full bg-blue-600 px-2.5 py-1 text-[11.5px] font-medium text-white transition hover:bg-blue-500"
            >
              回到当班
            </button>
          )}

          {activeNav === 'chat' && activeGoal && (
            <button
              type="button"
              title="更多任务操作"
              onClick={() => setMoreMenuOpen((v) => !v)}
              className="rounded-full p-1.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
          )}

          {activeNav === 'chat' &&
            ((isPmoConsole && !isReadOnlyShift) || isReadOnlyShift || activeGoal) && (
              <span className="mx-0.5 h-3.5 w-px bg-[var(--cw-border-strong)]" />
            )}

          <button
            type="button"
            onClick={toggleSurfaceStyle}
            title={
              surfaceStyle === 'glass'
                ? '界面风格：玻璃拟态（点击切换极简黑白灰）'
                : '界面风格：极简黑白灰（点击切换玻璃拟态）'
            }
            className={`rounded-full p-1.5 transition ${
              surfaceStyle === 'minimal'
                ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)]'
                : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={toggleTheme}
            title={theme === 'dark' ? '切换浅色' : '切换暗色'}
            className="rounded-full p-1.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            {theme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>

          {moreMenuOpen && activeGoal && (
            <div className="cw-popover absolute top-full right-0 z-30 mt-2 w-40 rounded-2xl p-1.5 text-[11.5px]">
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
        </div>

        {activeNav === 'chat' && (
          <div className="cw-floating-pill inline-flex items-center rounded-full p-1">
            <button
              type="button"
              onClick={() => setRightPaneOpen(!rightPaneOpen)}
              title={rightPaneOpen ? '收起右侧抽屉' : '打开右侧抽屉'}
              className={`rounded-full p-1.5 transition ${
                rightPaneOpen
                  ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)]'
                  : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
              }`}
            >
              <PanelRight className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    </header>
  );
};
