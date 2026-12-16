import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Laptop,
  Link2,
  MessageSquare,
  Pencil,
  Plus,
  Radio,
  RotateCw,
  Settings2,
  ShieldAlert,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type { Goal, Project, Session } from '@coveworker/shared';
import { api } from '../lib/api';
import { compareGoalsByOrder, partitionGoalSubagents } from '../lib/goalOrder';
import { useCoveStore } from '../store/useCoveStore';
import { AutoUpdateControl } from './AutoUpdateControl';
import { GoalStatusIcon } from './GoalStatusIcon';
import { MascotAvatar } from './MascotAvatar';

interface ContextMenuItem {
  label: string;
  icon?: React.ReactNode;
  danger?: boolean;
  onClick: () => void | Promise<void>;
}

export const Sidebar: React.FC = () => {
  const {
    activeNav,
    setActiveNav,
    daemonOnline,
    workers,
    projects,
    activeProjectId,
    selectProject,
    updateProject,
    deleteProject,
    bootstrap,
    refreshBoard,
    sessions,
    scratchSessions,
    activeSessionId,
    activeGoalOverviewId,
    draftTask,
    selectSession,
    openGoalOverview,
    openPmoConsole,
    openTaskCabin,
    startDraftTask,
    rotatePrimaryPmo,
    summonTaskGenie,
    renameSession,
    archiveSession,
    deleteSession,
    cleanupEmptySessions,
    roles,
    goals,
    activeRuns,
    openIncidents,
    unreadReportCounts,
    activeHostId,
    remoteHosts,
    peerWorkers,
    switchHost,
    removeRemoteHostProfile,
    openPairModal,
    showToast,
  } = useCoveStore();

  const [hostMenuOpen, setHostMenuOpen] = useState(false);

  const [addingProject, setAddingProject] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);
  const [projName, setProjName] = useState('');
  const [projPath, setProjPath] = useState('');
  const [projPrinciples, setProjPrinciples] = useState('');

  const [managingProject, setManagingProject] = useState<Project | null>(null);
  const [editProjName, setEditProjName] = useState('');
  const [editProjPath, setEditProjPath] = useState('');
  const [editProjBranch, setEditProjBranch] = useState('main');
  const [confirmDeleteProj, setConfirmDeleteProj] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});

  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingSessionTitle, setEditingSessionTitle] = useState('');
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [scratchArchivedOpen, setScratchArchivedOpen] = useState(false);
  const [collapsedGoalTrees, setCollapsedGoalTrees] = useState<Record<string, boolean>>({});
  const [expandedHistoryGoals, setExpandedHistoryGoals] = useState<Record<string, boolean>>({});
  const [summonGoalId, setSummonGoalId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    title?: string;
    items: ContextMenuItem[];
  } | null>(null);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null);
    };
    window.addEventListener('click', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [contextMenu]);

  const openContextMenu = (e: React.MouseEvent, items: ContextMenuItem[], title?: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (items.length === 0) return;
    const menuWidth = 196;
    const menuHeight = items.length * 34 + (title ? 28 : 12);
    const x = Math.min(e.clientX, window.innerWidth - menuWidth - 10);
    const y = Math.min(e.clientY, window.innerHeight - menuHeight - 10);
    setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), title, items });
  };

  const activeProject = projects.find((p) => p.id === activeProjectId) || projects[0];
  const activeSession =
    scratchSessions.find((s) => s.id === activeSessionId) ||
    sessions.find((s) => s.id === activeSessionId);

  const primaryPmoSession = sessions.find((s) => s.pmoRole === 'primary');
  const pmoArchivedShifts = sessions.filter((s) => s.pmoRole === 'archived_readonly');

  const activeMainGoals = goals
    .filter((g) => g.track !== 'side' && g.track !== 'watcher' && g.status !== 'done')
    .sort(compareGoalsByOrder);
  const activeSideGoals = goals
    .filter((g) => (g.track === 'side' || g.track === 'watcher') && g.status !== 'done')
    .sort(compareGoalsByOrder);
  const doneGoals = goals.filter((g) => g.status === 'done').sort(compareGoalsByOrder);
  const doneGoalIds = new Set(doneGoals.map((g) => g.id));

  const standaloneActiveSessions = sessions.filter(
    (s) =>
      s.mode !== 'side_ask' &&
      !s.archived &&
      !s.goalId &&
      s.pmoRole !== 'primary' &&
      s.pmoRole !== 'archived_readonly' &&
      s.pmoRole !== 'task_genie'
  );
  const archivedNonPmoSessions = sessions.filter(
    (s) =>
      s.mode !== 'side_ask' &&
      s.archived &&
      s.pmoRole !== 'archived_readonly' &&
      s.pmoRole !== 'task_genie' &&
      !(s.goalId && doneGoalIds.has(s.goalId))
  );
  const emptyDraftCount = standaloneActiveSessions.filter(
    (s) => s.title === '新任务' || s.title === '项目启动对话'
  ).length;
  const completedAndArchivedCount =
    doneGoals.length + pmoArchivedShifts.length + archivedNonPmoSessions.length;

  const activeWorkerCount = workers.reduce((sum, w) => sum + w.activeRunCount, 0);
  const onlinePeerCount = peerWorkers.filter((p) => p.status === 'online').length;
  const activeScratchSessions = scratchSessions.filter((s) => !s.archived && s.mode !== 'side_ask');
  const archivedScratchSessions = scratchSessions.filter((s) => s.archived && s.mode !== 'side_ask');

  const handleQuickOpenFolder = async () => {
    if (pickingFolder) return;
    setPickingFolder(true);
    try {
      const picked = await api.pickFolder();
      if (picked.cancelled || !picked.path) return;
      const existing = projects.find((p) => p.repoPath === picked.path);
      if (existing) {
        await selectProject(existing.id);
        showToast(`已切换到「${existing.name}」`);
        return;
      }
      const created = await api.createProject({
        name: picked.name || picked.path.split('/').pop() || '未命名项目',
        repoPath: picked.path,
        defaultBranch: picked.defaultBranch || 'main',
        firstPrinciples: '',
      });
      await bootstrap();
      await selectProject(created.id);
      showToast(`已打开工作区「${created.name}」`);
    } catch {
      setAddingProject(true);
    } finally {
      setPickingFolder(false);
    }
  };

  const handlePickFolderForEdit = async () => {
    if (pickingFolder) return;
    setPickingFolder(true);
    try {
      const picked = await api.pickFolder();
      if (picked.cancelled || !picked.path) return;
      setEditProjPath(picked.path);
      if (picked.defaultBranch) setEditProjBranch(picked.defaultBranch);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '无法打开文件夹选择器');
    } finally {
      setPickingFolder(false);
    }
  };

  const handleAddProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projName.trim() || !projPath.trim()) return;
    try {
      const created = await api.createProject({
        name: projName.trim(),
        repoPath: projPath.trim(),
        firstPrinciples: projPrinciples.trim(),
      });
      setAddingProject(false);
      setProjName('');
      setProjPath('');
      setProjPrinciples('');
      await bootstrap();
      await selectProject(created.id);
      showToast(`已接入仓库「${created.name}」`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '添加项目失败');
    }
  };

  const openManageProject = (target = activeProject) => {
    if (!target) return;
    setEditProjName(target.name);
    setEditProjPath(target.repoPath);
    setEditProjBranch(target.defaultBranch || 'main');
    setConfirmDeleteProj(false);
    setManagingProject(target);
  };

  const handleSaveProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!managingProject || !editProjName.trim() || !editProjPath.trim()) return;
    try {
      await updateProject(managingProject.id, {
        name: editProjName.trim(),
        repoPath: editProjPath.trim(),
        defaultBranch: editProjBranch.trim() || 'main',
      });
      setManagingProject(null);
      showToast('工作区配置已更新');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新工作区失败');
    }
  };

  const handleDeleteProject = async () => {
    if (!managingProject) return;
    try {
      const removedName = managingProject.name;
      await deleteProject(managingProject.id);
      setManagingProject(null);
      showToast(`已移除工作区「${removedName}」`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '移除工作区失败');
    }
  };

  const handleCommitRename = async (sessionId: string) => {
    const trimmed = editingSessionTitle.trim();
    setEditingSessionId(null);
    if (!trimmed) return;
    try {
      await renameSession(sessionId, trimmed);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '重命名失败');
    }
  };

  const handleCleanupEmpty = async () => {
    try {
      const removed = await cleanupEmptySessions();
      showToast(removed > 0 ? `已清理 ${removed} 个空任务草稿` : '暂无可清理的重复空任务');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '清理空任务失败');
    }
  };

  const handleDeleteGoalCleanly = async (goal: Goal) => {
    try {
      const childGoalSessions = sessions.filter((s) => s.goalId === goal.id);
      await api.deleteGoal(goal.id);
      await Promise.all(childGoalSessions.map((s) => deleteSession(s.id).catch(() => {})));
      await Promise.all([refreshBoard(), selectProject(activeProjectId)]);
      showToast(`已删除「${goal.title}」`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除任务失败');
    }
  };

  const handleDeleteSessionWithToast = async (sess: Session, labelPrefix = '') => {
    try {
      await deleteSession(sess.id);
      showToast(`已删除${labelPrefix}「${sess.title}」`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除会话失败');
    }
  };

  const handleClearAllArchived = async () => {
    try {
      for (const g of doneGoals) {
        const childGoalSessions = sessions.filter((s) => s.goalId === g.id);
        await api.deleteGoal(g.id).catch(() => {});
        await Promise.all(childGoalSessions.map((s) => deleteSession(s.id).catch(() => {})));
      }
      await Promise.all(
        [...pmoArchivedShifts, ...archivedNonPmoSessions].map((s) =>
          deleteSession(s.id).catch(() => {})
        )
      );
      await refreshBoard();
      setArchivedOpen(false);
      showToast('已清空全部归档与旧班会话');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '清空归档失败');
    }
  };

  const renderGoalTreeItem = (goal: Goal) => {
    const genieSubs = sessions.filter(
      (s) => s.goalId === goal.id && s.pmoRole === 'task_genie' && !s.archived
    );
    const hasSubs = genieSubs.length > 0;
    const isCollapsed = Boolean(collapsedGoalTrees[goal.id]);
    const runningSessionIds = new Set(
      activeRuns
        .filter((r) => r.goalId === goal.id && (r.status === 'running' || r.status === 'queued'))
        .map((r) => r.sessionId)
    );
    const runningSubCount = genieSubs.filter(
      (s) => s.status === 'running' || runningSessionIds.has(s.id)
    ).length;
    const isGoalWorking = runningSubCount > 0 || goal.runtimeHealth === 'active';
    const isMainSelected =
      activeNav === 'chat' &&
      !draftTask &&
      (activeGoalOverviewId === goal.id ||
        (!activeGoalOverviewId &&
          activeSession?.goalId === goal.id &&
          activeSession?.pmoRole !== 'task_genie'));
    const hasStale = (goal.staleStages?.length ?? 0) > 0;
    const hasOpenIncident = openIncidents.some((inc) => inc.goalId === goal.id);

    return (
      <div key={goal.id} className="relative">
        <div
          onClick={() => {
            openGoalOverview(goal.id);
            if (hasSubs && isCollapsed) {
              setCollapsedGoalTrees((prev) => ({ ...prev, [goal.id]: false }));
            }
          }}
          onContextMenu={(e) =>
            openContextMenu(
              e,
              [
                {
                  label: '查看任务状态',
                  icon: <Activity className="h-3.5 w-3.5" />,
                  onClick: () => openGoalOverview(goal.id),
                },
                {
                  label: '召唤 Genie 子会话',
                  icon: <Plus className="h-3.5 w-3.5" />,
                  onClick: () => setSummonGoalId(goal.id),
                },
                {
                  label: '完成并归档',
                  icon: <Check className="h-3.5 w-3.5" />,
                  onClick: async () => {
                    await api.updateGoal(goal.id, { status: 'done' });
                    await Promise.all([refreshBoard(), selectProject(activeProjectId)]);
                    showToast(`已完成并归档「${goal.title}」`);
                  },
                },
                {
                  label: '删除任务',
                  icon: <Trash2 className="h-3.5 w-3.5" />,
                  danger: true,
                  onClick: () => handleDeleteGoalCleanly(goal),
                },
              ],
              goal.title
            )
          }
          className={`group flex w-full cursor-pointer items-center gap-1.5 rounded-xl px-2 py-1.5 text-left text-[12.5px] transition ${
            isMainSelected
              ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
              : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
          }`}
        >
          {hasSubs && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setCollapsedGoalTrees((prev) => ({ ...prev, [goal.id]: !prev[goal.id] }));
              }}
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
            >
              {isCollapsed ? (
                <ChevronRight className="h-3 w-3" />
              ) : (
                <ChevronDown className="h-3 w-3" />
              )}
            </button>
          )}

          <GoalStatusIcon goal={goal} isWorking={isGoalWorking} size="sm" />

          <span className="min-w-0 flex-1 truncate">{goal.title}</span>

          {runningSubCount > 0 && isCollapsed && (
            <span
              title={`${runningSubCount} 位专才执行中`}
              className="inline-flex min-w-[16px] shrink-0 items-center justify-center rounded-full bg-emerald-500/18 px-1 py-0.2 font-mono text-[9.5px] font-semibold text-emerald-400"
            >
              {runningSubCount}
            </span>
          )}
          {(goal.runtimeHealth === 'stalled' ||
            goal.status === 'needs_decision' ||
            hasOpenIncident) && (
            <span
              title={
                hasOpenIncident
                  ? '该任务有专才异常/阻断待 PMO 关注'
                  : '需要拍板或已停滞'
              }
              className={`h-1.5 w-1.5 shrink-0 animate-pulse rounded-full ${
                hasOpenIncident ? 'bg-rose-400' : 'bg-amber-400'
              }`}
            />
          )}
          {hasStale && (
            <span title="存在需复测阶段" className="shrink-0 text-amber-400">
              <ShieldAlert className="h-3 w-3" />
            </span>
          )}

          <div
            onClick={(e) => e.stopPropagation()}
            className={`shrink-0 items-center gap-0.5 ${
              summonGoalId === goal.id ? 'flex' : 'hidden group-hover:flex'
            }`}
          >
            <button
              type="button"
              title="召唤 Genie 子会话"
              onClick={() => {
                setSummonGoalId((prev) => (prev === goal.id ? null : goal.id));
              }}
              className={`flex h-5 w-5 items-center justify-center rounded-full text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-strong)] hover:text-[var(--cw-text)] ${
                summonGoalId === goal.id ? 'bg-[var(--cw-surface-strong)] text-[var(--cw-text)]' : ''
              }`}
            >
              <Plus className="h-3 w-3" />
            </button>
            <button
              type="button"
              title="完成并归档"
              onClick={async () => {
                try {
                  await api.updateGoal(goal.id, { status: 'done' });
                  await Promise.all([refreshBoard(), selectProject(activeProjectId)]);
                  showToast(`已完成并归档「${goal.title}」`);
                } catch (err) {
                  showToast(err instanceof Error ? err.message : '完成任务失败');
                }
              }}
              className="flex h-5 w-5 items-center justify-center rounded-full text-[var(--cw-text-faint)] transition hover:bg-emerald-500/15 hover:text-emerald-500"
            >
              <Check className="h-3 w-3" />
            </button>
            <button
              type="button"
              title="删除任务"
              onClick={() => void handleDeleteGoalCleanly(goal)}
              className="flex h-5 w-5 items-center justify-center rounded-full text-[var(--cw-text-faint)] transition hover:bg-rose-500/15 hover:text-rose-400"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          </div>
        </div>

        {/* Summon Genie Popover */}
        {summonGoalId === goal.id && (
          <div className="cw-popover absolute top-full right-1 z-40 mt-1 w-48 rounded-2xl p-1.5">
            <div className="mb-1 flex items-center justify-between px-2 py-0.5 text-[10px] font-medium text-[var(--cw-text-faint)]">
              <span>召唤 Genie 子会话</span>
              <button
                type="button"
                onClick={() => setSummonGoalId(null)}
                className="rounded-full p-0.5 hover:bg-[var(--cw-surface-hover)]"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </div>
            <div className="max-h-52 space-y-0.5 overflow-y-auto">
              {roles
                .filter((r) => !r.isCoordinator)
                .map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => {
                      setSummonGoalId(null);
                      setCollapsedGoalTrees((prev) => ({ ...prev, [goal.id]: false }));
                      void summonTaskGenie(goal.id, r.id);
                    }}
                    className="flex w-full items-center gap-2 rounded-full px-2.5 py-1.5 text-left text-[11.5px] text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
                  >
                    <MascotAvatar
                      avatarKey={r.avatarKey}
                      accentColor={r.accentColor}
                      size={17}
                    />
                    <span className="truncate">{r.name}</span>
                  </button>
                ))}
            </div>
          </div>
        )}

        {/* Indented Genie Sub-Sessions (active + latest per role visible; natural depth-2 nesting; older same-role sessions folded) */}
        {hasSubs && !isCollapsed && (() => {
          const { primarySubs, olderSubs, nestedByParentId } = partitionGoalSubagents(
            genieSubs,
            activeNav === 'chat' && !draftTask && !activeGoalOverviewId
              ? activeSessionId
              : undefined,
            runningSessionIds
          );
          const historyOpen = Boolean(expandedHistoryGoals[goal.id]);

          const renderSubRow = (gs: Session, isHistory = false, depth = 0): React.ReactNode => {
            const matchedRole = roles.find((r) => r.id === gs.roleId);
            const fallbackBase = roles.find((r) => r.isCoordinator) || roles[0];
            if (!matchedRole && !fallbackBase) return null;
            const gRole = matchedRole || {
              ...fallbackBase,
              name: gs.title.split(' · ')[0]?.trim() || '临时专家',
            };
            const isSubSelected =
              activeNav === 'chat' &&
              !draftTask &&
              !activeGoalOverviewId &&
              activeSessionId === gs.id;
            const isSubRunning = gs.status === 'running' || runningSessionIds.has(gs.id);
            const nestedChildren = nestedByParentId.get(gs.id) ?? [];
            return (
              <div key={gs.id}>
                <div
                  onContextMenu={(e) =>
                    openContextMenu(
                      e,
                      [
                        {
                          label: '归档该 Genie 对话',
                          icon: <Archive className="h-3.5 w-3.5" />,
                          onClick: () => archiveSession(gs.id, true),
                        },
                        {
                          label: '删除该 Genie 对话',
                          icon: <Trash2 className="h-3.5 w-3.5" />,
                          danger: true,
                          onClick: () => handleDeleteSessionWithToast(gs),
                        },
                      ],
                      gRole.name
                    )
                  }
                  className={`group flex items-center gap-1 rounded-xl pr-1 transition ${
                    isSubSelected
                      ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)]'
                      : isHistory
                        ? 'text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                        : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => void selectSession(gs.id)}
                    className={`flex min-w-0 flex-1 items-center gap-2 rounded-xl px-2 py-1 text-left text-[12px] ${
                      isSubSelected ? 'font-medium' : ''
                    }`}
                  >
                    <MascotAvatar
                      avatarKey={gRole.avatarKey}
                      accentColor={gRole.accentColor}
                      size={depth > 0 ? 14 : 16}
                      working={isSubRunning}
                    />
                    <span className="min-w-0 flex-1 truncate">{gRole.name}</span>
                    {nestedChildren.length > 0 && (
                      <span
                        title={`协同 ${nestedChildren.length} 位子专才`}
                        className="shrink-0 rounded-full bg-blue-500/14 px-1.5 py-0.2 text-[9px] font-medium text-blue-400"
                      >
                        +{nestedChildren.length}
                      </span>
                    )}
                    {!matchedRole && (
                      <span className="shrink-0 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-medium text-amber-500">
                        临时
                      </span>
                    )}
                    {isSubRunning && (
                      <span className="cw-live-dot h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                    )}
                  </button>
                  <div className="flex shrink-0 items-center opacity-0 transition group-hover:opacity-100">
                    <button
                      type="button"
                      title="归档该 Genie 对话"
                      onClick={(e) => {
                        e.stopPropagation();
                        void archiveSession(gs.id, true);
                      }}
                      className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-strong)] hover:text-[var(--cw-text)]"
                    >
                      <Archive className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      title="删除该 Genie 对话"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteSessionWithToast(gs);
                      }}
                      className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-rose-500/15 hover:text-rose-400"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
                {nestedChildren.length > 0 && (
                  <div className="mt-0.5 ml-3.5 space-y-0.5 border-l border-[var(--cw-border)]/70 pl-2">
                    {nestedChildren.map((child) => renderSubRow(child, isHistory, depth + 1))}
                  </div>
                )}
              </div>
            );
          };

          return (
            <div className="mt-0.5 ml-4 space-y-0.5 border-l border-[var(--cw-border-strong)]/70 pl-2">
              {primarySubs.map((gs) => renderSubRow(gs, false, 0))}
              {olderSubs.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedHistoryGoals((prev) => ({
                        ...prev,
                        [goal.id]: !prev[goal.id],
                      }))
                    }
                    className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-[10.5px] text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text-muted)]"
                  >
                    <ChevronRight
                      className={`h-3 w-3 transition-transform duration-150 ${
                        historyOpen ? 'rotate-90' : ''
                      }`}
                    />
                    <span>历史子会话 ({olderSubs.length})</span>
                  </button>
                  {historyOpen && olderSubs.map((gs) => renderSubRow(gs, true, 0))}
                </>
              )}
            </div>
          );
        })()}
      </div>
    );
  };

  const isTauriDesktop =
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

  return (
    <aside
      onContextMenu={(e) => e.preventDefault()}
      className={`cw-floating-sidebar m-2.5 mr-0 flex w-[256px] shrink-0 flex-col overflow-hidden rounded-[22px] select-none ${
        isTauriDesktop ? 'mt-8 h-[calc(100%-42px)]' : 'h-[calc(100%-20px)]'
      }`}
    >
      {/* Brand Wordmark + Workspace Folder Actions */}
      <div className="px-3.5 pt-3.5 pb-2">
        <div className="flex items-center justify-between px-1">
          <div className="flex items-center" aria-label="CoveStack">
            <svg
              viewBox="0 0 164 16"
              className="h-[12px] w-auto text-[var(--cw-text)] opacity-90"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.65"
              strokeLinecap="butt"
              strokeLinejoin="miter"
              role="img"
              aria-label="COVESTACK"
            >
              {/* C */}
              <path d="M12.5 2.5H4.5L1.5 5.5V10.5L4.5 13.5H12.5" />
              {/* O */}
              <path d="M22.5 2.5H30.5L33.5 5.5V10.5L30.5 13.5H22.5L19.5 10.5V5.5L22.5 2.5Z" />
              {/* V */}
              <path d="M40.5 2L46.5 14L52.5 2" />
              {/* E */}
              <path d="M69.5 2.5H59.5V13.5H69.5M59.5 8H67.5" />
              {/* S */}
              <path d="M88.5 2.5H79.5L77.5 4.5V6.5L79.5 8H86.5L88.5 9.5V11.5L86.5 13.5H77.5" />
              {/* T */}
              <path d="M95 2.5H107M101 2.5V14" />
              {/* A */}
              <path d="M112.5 14L118.5 2L124.5 14" />
              {/* C */}
              <path d="M142.5 2.5H134.5L131.5 5.5V10.5L134.5 13.5H142.5" />
              {/* K */}
              <path d="M150 2V14M161 2L151.5 8L161.5 14" />
            </svg>
          </div>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => void handleQuickOpenFolder()}
              disabled={pickingFolder}
              title="打开项目文件夹"
              className="rounded-full p-1.5 text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)] disabled:opacity-40"
            >
              <FolderPlus className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Primary Global CTA + Global Genies */}
      <div className="space-y-1 px-2.5">
        <button
          type="button"
          onClick={() => startDraftTask('main', null, activeProjectId)}
          className={`flex w-full items-center gap-2 rounded-xl border px-3 py-1.5 text-[12.5px] font-medium transition ${
            activeNav === 'chat' && draftTask
              ? 'border-[var(--cw-border-strong)] bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)] shadow-xs'
              : 'border-[var(--cw-border)] bg-[var(--cw-surface)]/70 text-[var(--cw-text)] hover:border-[var(--cw-border-strong)] hover:bg-[var(--cw-surface-hover)]'
          }`}
        >
          <Plus className="h-3.5 w-3.5 text-[var(--cw-accent)]" />
          <span>新对话 / 新任务</span>
        </button>

        {/* Genies Team Wall (Global across projects) */}
        <button
          type="button"
          onClick={() => setActiveNav('roles')}
          className={`flex w-full items-center justify-between rounded-xl px-3 py-1.5 text-[12.5px] transition ${
            activeNav === 'roles'
              ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
              : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
          }`}
        >
          <span className="flex items-center gap-2.5">
            <Users className="h-3.5 w-3.5" />
            <span>Genies</span>
          </span>
          {roles.length > 0 && (
            <span className="rounded-md bg-[var(--cw-surface-hover)] px-1.5 py-0.5 text-[10px] text-[var(--cw-text-faint)]">
              {roles.length}
            </span>
          )}
        </button>
      </div>

      {/* Scrollable Finder / Codex Style Workspace Folder Tree */}
      <div className="mt-2 flex-1 space-y-2 overflow-y-auto border-t border-[var(--cw-border)]/70 px-2.5 pt-2.5 pb-2">
        {/* Compact Multi-Node Switcher */}
        <div className="relative flex items-center justify-between gap-1 px-1">
          <button
            type="button"
            onClick={() =>
              remoteHosts.length > 0
                ? setHostMenuOpen((v) => !v)
                : openPairModal('host')
            }
            className="inline-flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)]/70 px-2 py-1 text-[11px] font-medium text-[var(--cw-text)] transition hover:border-[var(--cw-border-strong)] hover:bg-[var(--cw-surface-hover)]"
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                daemonOnline ? 'bg-emerald-400' : 'bg-rose-400'
              }`}
            />
            {activeHostId === 'local' ? (
              <>
                <Laptop className="h-3 w-3 shrink-0 text-[var(--cw-text-muted)]" />
                <span className="truncate">本机</span>
              </>
            ) : (
              <>
                <Radio className="h-3 w-3 shrink-0 text-sky-400" />
                <span className="truncate">
                  {remoteHosts.find((h) => h.id === activeHostId)?.name || '远程节点'}
                </span>
              </>
            )}
            {remoteHosts.length > 0 && (
              <ChevronDown className="ml-auto h-3 w-3 shrink-0 text-[var(--cw-text-faint)]" />
            )}
          </button>
          <button
            type="button"
            onClick={() => openPairModal('cli')}
            title="借用远端算力"
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)]/70 px-2 py-1 text-[10.5px] font-medium text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]"
          >
            <Link2 className="h-3 w-3" />
            <span>{onlinePeerCount > 0 ? `联机 · ${onlinePeerCount}` : '联机'}</span>
          </button>

          {hostMenuOpen && (
            <div className="cw-popover absolute top-8 left-1 right-1 z-40 rounded-xl p-1 text-xs shadow-xl">
              <button
                type="button"
                onClick={() => {
                  setHostMenuOpen(false);
                  void switchHost('local');
                }}
                className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[11.5px] ${
                  activeHostId === 'local'
                    ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                    : 'hover:bg-[var(--cw-surface-hover)]'
                }`}
              >
                <span className="flex items-center gap-1.5">
                  <Laptop className="h-3 w-3" />
                  <span>本机工作台</span>
                </span>
                {activeHostId === 'local' && <Check className="h-3 w-3" />}
              </button>
              {remoteHosts.map((h) => (
                <div
                  key={h.id}
                  className={`flex items-center justify-between gap-1 rounded-lg px-2 py-1.5 text-[11.5px] ${
                    activeHostId === h.id
                      ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                      : 'hover:bg-[var(--cw-surface-hover)]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setHostMenuOpen(false);
                      void switchHost(h.id);
                    }}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    <Radio className="h-3 w-3 shrink-0 text-sky-400" />
                    <span className="truncate">{h.name}</span>
                  </button>
                  <button
                    type="button"
                    title="移除该远程配置"
                    onClick={(e) => {
                      e.stopPropagation();
                      setHostMenuOpen(false);
                      void removeRemoteHostProfile(h.id);
                    }}
                    className="rounded p-0.5 text-[var(--cw-text-faint)] hover:text-rose-400"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between px-2">
          <span className="text-[11px] font-medium text-[var(--cw-text-faint)]">
            工作区 ({projects.length})
          </span>
          <button
            type="button"
            disabled={pickingFolder}
            onClick={() => void handleQuickOpenFolder()}
            title="添加本地文件夹作为工作区"
            className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)] disabled:opacity-40"
          >
            <Plus className="h-3 w-3" />
            <span>添加</span>
          </button>
        </div>

        <div className="space-y-1">
          {projects.map((proj) => {
            const isCurrent = proj.id === activeProjectId;
            const isExpanded = isCurrent && !collapsedProjects[proj.id];

            return (
              <div key={proj.id} className="space-y-0.5">
                {/* 1-Click Direct Workspace Folder Row */}
                <div
                  title={proj.repoPath}
                  onContextMenu={(e) => {
                    const menuItems: ContextMenuItem[] = [
                      {
                        label: '新建任务',
                        icon: <Plus className="h-3.5 w-3.5" />,
                        onClick: async () => {
                          if (!isCurrent) await selectProject(proj.id);
                          setCollapsedProjects((prev) => ({ ...prev, [proj.id]: false }));
                          startDraftTask('main');
                        },
                      },
                      {
                        label: '工作区设置…',
                        icon: <Settings2 className="h-3.5 w-3.5" />,
                        onClick: () => openManageProject(proj),
                      },
                    ];
                    if (projects.length > 1) {
                      menuItems.push({
                        label: '移除此工作区',
                        icon: <Trash2 className="h-3.5 w-3.5" />,
                        danger: true,
                        onClick: async () => {
                          await deleteProject(proj.id);
                          showToast(`已移除工作区「${proj.name}」`);
                        },
                      });
                    }
                    openContextMenu(e, menuItems, proj.name);
                  }}
                  onClick={() => {
                    if (!isCurrent) {
                      setCollapsedProjects((prev) => ({ ...prev, [proj.id]: false }));
                      if (
                        activeNav !== 'chat' &&
                        activeNav !== 'board' &&
                        activeNav !== 'ideas'
                      ) {
                        setActiveNav('chat');
                      }
                      void selectProject(proj.id);
                    } else if (
                      activeNav !== 'chat' &&
                      activeNav !== 'board' &&
                      activeNav !== 'ideas'
                    ) {
                      setCollapsedProjects((prev) => ({ ...prev, [proj.id]: false }));
                      void openPmoConsole();
                    } else {
                      setCollapsedProjects((prev) => ({
                        ...prev,
                        [proj.id]: !prev[proj.id],
                      }));
                    }
                  }}
                  className={`group flex w-full cursor-pointer items-center justify-between gap-1.5 rounded-xl px-2 py-1.5 text-[12.5px] transition ${
                    isCurrent
                      ? 'bg-[var(--cw-surface-hover)]/75 font-semibold text-[var(--cw-text)]'
                      : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]/60 hover:text-[var(--cw-text)]'
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    {isExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text-faint)]" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text-faint)]" />
                    )}
                    {isCurrent ? (
                      <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--cw-accent)]" />
                    ) : (
                      <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text-muted)]" />
                    )}
                    <span className="truncate">{proj.name}</span>
                  </div>

                  <div
                    onClick={(e) => e.stopPropagation()}
                    className={`shrink-0 items-center gap-0.5 ${
                      isCurrent ? 'flex' : 'hidden group-hover:flex'
                    }`}
                  >
                    <button
                      type="button"
                      title={`在「${proj.name}」新建任务`}
                      onClick={async () => {
                        if (!isCurrent) {
                          await selectProject(proj.id);
                        }
                        setCollapsedProjects((prev) => ({ ...prev, [proj.id]: false }));
                        startDraftTask('main', null, proj.id);
                      }}
                      className="rounded-md p-1 text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface)] hover:text-[var(--cw-text)]"
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      title={`配置「${proj.name}」`}
                      onClick={() => openManageProject(proj)}
                      className={`rounded-md p-1 text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface)] hover:text-[var(--cw-text)] ${
                        isCurrent ? 'opacity-0 group-hover:opacity-100' : ''
                      }`}
                    >
                      <Settings2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>

                {/* In-Place Expanded Workspace Tasks & Sessions */}
                {isExpanded && (
                  <div className="ml-3 space-y-2 border-l border-[var(--cw-border)] pl-2 pt-0.5 pb-1">
                    {/* Primary PMO Command Console inside this Workspace */}
                    <div
                      onClick={() => void openPmoConsole()}
                      onContextMenu={(e) =>
                        openContextMenu(
                          e,
                          [
                            {
                              label: 'PMO 换班（归档当前班次）',
                              icon: <RotateCw className="h-3.5 w-3.5" />,
                              onClick: () => rotatePrimaryPmo(),
                            },
                          ],
                          'PMO 指挥台'
                        )
                      }
                      className={`group flex w-full cursor-pointer items-center justify-between rounded-xl px-2 py-1.5 text-[12.5px] transition ${
                        activeNav === 'chat' &&
                        !draftTask &&
                        !activeGoalOverviewId &&
                        activeSession?.id === primaryPmoSession?.id
                          ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                          : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <MascotAvatar avatarKey="pmo" size={18} interactive />
                        <span className="truncate">PMO 指挥台</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1">
                        {(() => {
                          const pmoUnread = primaryPmoSession
                            ? unreadReportCounts[primaryPmoSession.id] ?? 0
                            : 0;
                          const badgeCount = Math.max(openIncidents.length, pmoUnread);
                          if (badgeCount <= 0) return null;
                          const isUrgent = openIncidents.length > 0;
                          return (
                            <span
                              title={
                                isUrgent
                                  ? `有 ${openIncidents.length} 条专才异常/阻断、${pmoUnread} 条未读汇报待 PMO 关注`
                                  : `有 ${pmoUnread} 条子 Agent 未读汇报待 PMO 阅`
                              }
                              className={`cw-badge-pop inline-flex min-w-[18px] items-center justify-center rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                                isUrgent
                                  ? 'animate-pulse bg-rose-500/20 text-rose-500'
                                  : 'bg-blue-500/18 text-blue-500'
                              }`}
                            >
                              {badgeCount}
                            </span>
                          );
                        })()}
                      </span>
                    </div>

                    {/* Main Quests */}
                    {activeMainGoals.length > 0 && (
                      <div className="space-y-0.5">
                        <div className="px-2 text-[10px] font-medium text-[var(--cw-text-faint)]">
                          主线任务 ({activeMainGoals.length})
                        </div>
                        {activeMainGoals.map((goal) => renderGoalTreeItem(goal))}
                      </div>
                    )}

                    {/* Side Quests / Watchers */}
                    {activeSideGoals.length > 0 && (
                      <div className="space-y-0.5">
                        <div className="px-2 text-[10px] font-medium text-[var(--cw-text-faint)]">
                          支线 ({activeSideGoals.length})
                        </div>
                        {activeSideGoals.map((goal) => renderGoalTreeItem(goal))}
                      </div>
                    )}

                    {/* Standalone legacy chats */}
                    {standaloneActiveSessions.length > 0 && (
                      <div className="space-y-0.5">
                        <div className="flex items-center justify-between px-2">
                          <span className="text-[10px] font-medium text-[var(--cw-text-faint)]">
                            其他对话 ({standaloneActiveSessions.length})
                          </span>
                          {emptyDraftCount > 0 && (
                            <button
                              type="button"
                              onClick={() => void handleCleanupEmpty()}
                              className="rounded-full px-1.5 py-0.5 text-[10px] text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                            >
                              清理
                            </button>
                          )}
                        </div>
                        {standaloneActiveSessions.map((sess) => {
                          const isSelected =
                            activeNav === 'chat' &&
                            !draftTask &&
                            !activeGoalOverviewId &&
                            activeSessionId === sess.id;
                          const isRenaming = editingSessionId === sess.id;
                          return (
                            <div
                              key={sess.id}
                              onClick={() => {
                                if (!isRenaming) void selectSession(sess.id);
                              }}
                              onContextMenu={(e) =>
                                openContextMenu(
                                  e,
                                  [
                                    {
                                      label: '重命名',
                                      icon: <Pencil className="h-3.5 w-3.5" />,
                                      onClick: () => {
                                        setEditingSessionId(sess.id);
                                        setEditingSessionTitle(sess.title);
                                      },
                                    },
                                    {
                                      label: '归档',
                                      icon: <Archive className="h-3.5 w-3.5" />,
                                      onClick: () => archiveSession(sess.id, true),
                                    },
                                    {
                                      label: '删除对话',
                                      icon: <Trash2 className="h-3.5 w-3.5" />,
                                      danger: true,
                                      onClick: () => handleDeleteSessionWithToast(sess),
                                    },
                                  ],
                                  sess.title
                                )
                              }
                              className={`group flex w-full cursor-pointer items-center gap-2 rounded-xl px-2 py-1.5 text-left text-[12px] transition ${
                                isSelected
                                  ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                                  : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                              }`}
                            >
                              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--cw-text-faint)]/40" />
                              {isRenaming ? (
                                <input
                                  autoFocus
                                  value={editingSessionTitle}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={(e) => setEditingSessionTitle(e.target.value)}
                                  onBlur={() => void handleCommitRename(sess.id)}
                                  onKeyDown={(e) => {
                                    const nativeEv = e.nativeEvent as KeyboardEvent;
                                    if (nativeEv.isComposing || nativeEv.keyCode === 229) {
                                      return;
                                    }
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      void handleCommitRename(sess.id);
                                    } else if (e.key === 'Escape') {
                                      setEditingSessionId(null);
                                    }
                                  }}
                                  className="min-w-0 flex-1 rounded-lg bg-[var(--cw-bg)]/80 px-2 py-0.5 text-[12px] outline-none ring-1 ring-[var(--cw-accent)]"
                                />
                              ) : (
                                <span className="min-w-0 flex-1 truncate">{sess.title}</span>
                              )}
                              {!isRenaming && (
                                <div
                                  onClick={(e) => e.stopPropagation()}
                                  className="hidden shrink-0 items-center gap-0.5 group-hover:flex"
                                >
                                  <button
                                    type="button"
                                    title="重命名"
                                    onClick={() => {
                                      setEditingSessionId(sess.id);
                                      setEditingSessionTitle(sess.title);
                                    }}
                                    className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-strong)] hover:text-[var(--cw-text)]"
                                  >
                                    <Pencil className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    title="归档"
                                    onClick={() => void archiveSession(sess.id, true)}
                                    className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-strong)] hover:text-[var(--cw-text)]"
                                  >
                                    <Archive className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    title="删除"
                                    onClick={() => void handleDeleteSessionWithToast(sess)}
                                    className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-rose-500/15 hover:text-rose-400"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Done Goals + Archived + Archived PMO Shifts */}
                    {completedAndArchivedCount > 0 && (
                      <div>
                        <div className="group flex items-center justify-between pr-1">
                          <button
                            type="button"
                            onClick={() => setArchivedOpen((v) => !v)}
                            onContextMenu={(e) =>
                              openContextMenu(
                                e,
                                [
                                  {
                                    label: '清空全部归档与旧班次',
                                    icon: <Trash2 className="h-3.5 w-3.5" />,
                                    danger: true,
                                    onClick: () => handleClearAllArchived(),
                                  },
                                ],
                                `已完成 / 归档 (${completedAndArchivedCount})`
                              )
                            }
                            className="flex min-w-0 flex-1 items-center gap-1 px-2 py-1 text-[10.5px] font-medium text-[var(--cw-text-faint)] hover:text-[var(--cw-text-muted)]"
                          >
                            {archivedOpen ? (
                              <ChevronDown className="h-3 w-3 shrink-0" />
                            ) : (
                              <ChevronRight className="h-3 w-3 shrink-0" />
                            )}
                            <span className="truncate">
                              已完成 / 归档 ({completedAndArchivedCount})
                            </span>
                          </button>
                          <button
                            type="button"
                            title="清空全部归档与旧班次"
                            onClick={() => void handleClearAllArchived()}
                            className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--cw-text-faint)] transition hover:bg-rose-500/12 hover:text-rose-500 ${
                              archivedOpen ? 'inline-flex' : 'hidden group-hover:inline-flex'
                            }`}
                          >
                            清空
                          </button>
                        </div>

                        {archivedOpen && (
                          <div className="mt-0.5 space-y-0.5">
                            {doneGoals.map((g) => (
                              <div
                                key={g.id}
                                onClick={() => void openTaskCabin(g.id)}
                                onContextMenu={(e) =>
                                  openContextMenu(
                                    e,
                                    [
                                      {
                                        label: '恢复到进行中',
                                        icon: <ArchiveRestore className="h-3.5 w-3.5" />,
                                        onClick: async () => {
                                          await api.updateGoal(g.id, { status: 'developing' });
                                          const goalSess = sessions.find(
                                            (s) =>
                                              s.goalId === g.id && s.pmoRole === 'task_overview'
                                          );
                                          if (goalSess?.archived) {
                                            await archiveSession(goalSess.id, false);
                                          }
                                          await refreshBoard();
                                          showToast(`已恢复「${g.title}」`);
                                        },
                                      },
                                      {
                                        label: '删除任务',
                                        icon: <Trash2 className="h-3.5 w-3.5" />,
                                        danger: true,
                                        onClick: () => handleDeleteGoalCleanly(g),
                                      },
                                    ],
                                    g.title
                                  )
                                }
                                className="group flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1 text-left text-[11.5px] text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text-muted)]"
                              >
                                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400/70" />
                                <span className="min-w-0 flex-1 truncate">{g.title}</span>
                                <div
                                  onClick={(e) => e.stopPropagation()}
                                  className="hidden shrink-0 items-center gap-0.5 group-hover:flex"
                                >
                                  <button
                                    type="button"
                                    title="恢复到进行中"
                                    onClick={async () => {
                                      try {
                                        await api.updateGoal(g.id, { status: 'developing' });
                                        const goalSess = sessions.find(
                                          (s) => s.goalId === g.id && s.pmoRole === 'task_overview'
                                        );
                                        if (goalSess?.archived) {
                                          await archiveSession(goalSess.id, false);
                                        }
                                        await refreshBoard();
                                        showToast(`已恢复「${g.title}」`);
                                      } catch (err) {
                                        showToast(
                                          err instanceof Error ? err.message : '恢复任务失败'
                                        );
                                      }
                                    }}
                                    className="rounded-full p-1 hover:bg-[var(--cw-surface-strong)] hover:text-[var(--cw-text)]"
                                  >
                                    <ArchiveRestore className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    title="删除任务"
                                    onClick={() => void handleDeleteGoalCleanly(g)}
                                    className="rounded-full p-1 hover:bg-rose-500/15 hover:text-rose-400"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                </div>
                              </div>
                            ))}

                            {pmoArchivedShifts.map((sess) => {
                              const isShiftSelected =
                                activeNav === 'chat' && !draftTask && activeSessionId === sess.id;
                              return (
                                <div
                                  key={sess.id}
                                  onClick={() => void selectSession(sess.id)}
                                  onContextMenu={(e) =>
                                    openContextMenu(
                                      e,
                                      [
                                        {
                                          label: '删除此旧班会话',
                                          icon: <Trash2 className="h-3.5 w-3.5" />,
                                          danger: true,
                                          onClick: () =>
                                            handleDeleteSessionWithToast(sess, '旧班会话'),
                                        },
                                      ],
                                      `旧班 · ${sess.title}`
                                    )
                                  }
                                  className={`group flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1 text-left text-[11.5px] transition ${
                                    isShiftSelected
                                      ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                                      : 'text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text-muted)]'
                                  }`}
                                >
                                  <span className="shrink-0 rounded bg-[var(--cw-surface-hover)] px-1.5 text-[9.5px]">
                                    旧班
                                  </span>
                                  <span className="min-w-0 flex-1 truncate">{sess.title}</span>
                                  <button
                                    type="button"
                                    title="删除此旧班会话"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleDeleteSessionWithToast(sess, '旧班会话');
                                    }}
                                    className="hidden shrink-0 rounded-full p-1 text-[var(--cw-text-faint)] transition hover:bg-rose-500/15 hover:text-rose-400 group-hover:inline-flex"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                </div>
                              );
                            })}

                            {archivedNonPmoSessions.map((sess) => (
                              <div
                                key={sess.id}
                                onClick={() => void selectSession(sess.id)}
                                onContextMenu={(e) =>
                                  openContextMenu(
                                    e,
                                    [
                                      {
                                        label: '恢复会话',
                                        icon: <ArchiveRestore className="h-3.5 w-3.5" />,
                                        onClick: () => archiveSession(sess.id, false),
                                      },
                                      {
                                        label: '删除会话',
                                        icon: <Trash2 className="h-3.5 w-3.5" />,
                                        danger: true,
                                        onClick: () => handleDeleteSessionWithToast(sess),
                                      },
                                    ],
                                    sess.title
                                  )
                                }
                                className="group flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1 text-left text-[11.5px] text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text-muted)]"
                              >
                                <span className="min-w-0 flex-1 truncate">{sess.title}</span>
                                <div
                                  onClick={(e) => e.stopPropagation()}
                                  className="hidden shrink-0 items-center gap-0.5 group-hover:flex"
                                >
                                  <button
                                    type="button"
                                    title="恢复"
                                    onClick={() => void archiveSession(sess.id, false)}
                                    className="rounded-full p-1 hover:bg-[var(--cw-surface-strong)] hover:text-[var(--cw-text)]"
                                  >
                                    <ArchiveRestore className="h-3 w-3" />
                                  </button>
                                  <button
                                    type="button"
                                    title="删除"
                                    onClick={() => void handleDeleteSessionWithToast(sess)}
                                    className="rounded-full p-1 hover:bg-rose-500/15 hover:text-rose-400"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Standalone Uncategorized Scratch Chats */}
        {(activeScratchSessions.length > 0 || archivedScratchSessions.length > 0) && (
          <div className="border-t border-[var(--cw-border)]/60 pt-2.5">
            <div className="mb-1 flex items-center justify-between px-2">
              <span className="text-[11px] font-medium text-[var(--cw-text-faint)]">
                独立对话 ({activeScratchSessions.length})
              </span>
              <button
                type="button"
                onClick={() => startDraftTask('main', null, null)}
                title="新建独立对话（不归属项目）"
                className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
              >
                <Plus className="h-3 w-3" />
                <span>新建</span>
              </button>
            </div>

            <div className="space-y-0.5">
              {activeScratchSessions.map((sess) => {
                const isSelected =
                  activeNav === 'chat' && !draftTask && activeSessionId === sess.id;
                const isRenaming = editingSessionId === sess.id;
                return (
                  <div
                    key={sess.id}
                    onClick={() => {
                      if (!isRenaming) void selectSession(sess.id);
                    }}
                    onContextMenu={(e) =>
                      openContextMenu(
                        e,
                        [
                          {
                            label: '重命名',
                            icon: <Pencil className="h-3.5 w-3.5" />,
                            onClick: () => {
                              setEditingSessionId(sess.id);
                              setEditingSessionTitle(sess.title);
                            },
                          },
                          {
                            label: '归档',
                            icon: <Archive className="h-3.5 w-3.5" />,
                            onClick: () => archiveSession(sess.id, true),
                          },
                          {
                            label: '删除对话',
                            icon: <Trash2 className="h-3.5 w-3.5" />,
                            danger: true,
                            onClick: () => handleDeleteSessionWithToast(sess),
                          },
                        ],
                        sess.title
                      )
                    }
                    className={`group flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12px] transition ${
                      isSelected
                        ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                        : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                    }`}
                  >
                    <MessageSquare className="h-3.5 w-3.5 shrink-0 opacity-70" />
                    {isRenaming ? (
                      <input
                        autoFocus
                        value={editingSessionTitle}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setEditingSessionTitle(e.target.value)}
                        onBlur={() => void handleCommitRename(sess.id)}
                        onKeyDown={(e) => {
                          const nativeEv = e.nativeEvent as KeyboardEvent;
                          if (nativeEv.isComposing || nativeEv.keyCode === 229) {
                            return;
                          }
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void handleCommitRename(sess.id);
                          } else if (e.key === 'Escape') {
                            setEditingSessionId(null);
                          }
                        }}
                        className="min-w-0 flex-1 rounded-lg bg-[var(--cw-bg)]/80 px-2 py-0.5 text-[12px] outline-none ring-1 ring-[var(--cw-accent)]"
                      />
                    ) : (
                      <span className="min-w-0 flex-1 truncate">{sess.title}</span>
                    )}
                    {sess.status === 'running' && (
                      <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400" />
                    )}
                    {!isRenaming && (
                      <div
                        onClick={(e) => e.stopPropagation()}
                        className="hidden shrink-0 items-center gap-0.5 group-hover:flex"
                      >
                        <button
                          type="button"
                          title="重命名"
                          onClick={() => {
                            setEditingSessionId(sess.id);
                            setEditingSessionTitle(sess.title);
                          }}
                          className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-strong)] hover:text-[var(--cw-text)]"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          title="归档"
                          onClick={() => void archiveSession(sess.id, true)}
                          className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-strong)] hover:text-[var(--cw-text)]"
                        >
                          <Archive className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          title="删除"
                          onClick={() => void handleDeleteSessionWithToast(sess)}
                          className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-rose-500/15 hover:text-rose-400"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {archivedScratchSessions.length > 0 && (
              <div className="mt-1">
                <button
                  type="button"
                  onClick={() => setScratchArchivedOpen((v) => !v)}
                  className="flex w-full items-center gap-1 px-2 py-1 text-[10.5px] font-medium text-[var(--cw-text-faint)] hover:text-[var(--cw-text-muted)]"
                >
                  {scratchArchivedOpen ? (
                    <ChevronDown className="h-3 w-3 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3 w-3 shrink-0" />
                  )}
                  <span>已归档 ({archivedScratchSessions.length})</span>
                </button>
                {scratchArchivedOpen && (
                  <div className="mt-0.5 space-y-0.5">
                    {archivedScratchSessions.map((sess) => (
                      <div
                        key={sess.id}
                        onClick={() => void selectSession(sess.id)}
                        className="group flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-1 text-left text-[11.5px] text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text-muted)]"
                      >
                        <span className="min-w-0 flex-1 truncate">{sess.title}</span>
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="hidden shrink-0 items-center gap-0.5 group-hover:flex"
                        >
                          <button
                            type="button"
                            title="恢复"
                            onClick={() => void archiveSession(sess.id, false)}
                            className="rounded-full p-1 hover:bg-[var(--cw-surface-strong)] hover:text-[var(--cw-text)]"
                          >
                            <ArchiveRestore className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            title="删除"
                            onClick={() => void handleDeleteSessionWithToast(sess)}
                            className="rounded-full p-1 hover:bg-rose-500/15 hover:text-rose-400"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom-Left Compact Daemon Status Card */}
      <div
        onClick={() => setActiveNav('engines')}
        title="查看本机 CLI 引擎状态"
        className="cw-soft-card mx-2.5 mb-2 mt-1 cursor-pointer px-3 py-2 text-[11px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)]"
      >
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1.5 font-medium text-[var(--cw-text)]">
            <span
              className={`h-2 w-2 rounded-full ${
                daemonOnline
                  ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]'
                  : 'bg-rose-400'
              }`}
            />
            <span>{daemonOnline ? 'Daemon 在线' : '重连中'}</span>
          </span>
          <span className="flex items-center gap-1 text-[10.5px] text-[var(--cw-text-faint)]">
            <Activity className="h-3 w-3 text-emerald-400" />
            <span>{activeWorkerCount > 0 ? `协同 ${activeWorkerCount}` : '待命'}</span>
          </span>
        </div>
      </div>

      {/* Bottom-Left Auto-Update Trigger */}
      <AutoUpdateControl />

      {/* Bottom-Left Settings Trigger */}
      <div className="mx-2.5 mb-2.5">
        <button
          type="button"
          onClick={() =>
            setActiveNav(
              activeNav === 'appearance' ||
                activeNav === 'skills' ||
                activeNav === 'engines' ||
                activeNav === 'delivery' ||
                activeNav === 'remote'
                ? 'chat'
                : 'appearance'
            )
          }
          className={`flex w-full items-center gap-2 rounded-xl px-3 py-2 text-xs transition ${
            activeNav === 'appearance' ||
            activeNav === 'skills' ||
            activeNav === 'engines' ||
            activeNav === 'delivery' ||
            activeNav === 'remote'
              ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-sm'
              : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
          }`}
        >
          <Settings2 className="h-3.5 w-3.5" />
          <span>设置</span>
        </button>
      </div>

      {/* Manage Target Project Modal */}
      {managingProject &&
        createPortal(
          <div
            onClick={(e) => {
              if (e.target === e.currentTarget) setManagingProject(null);
            }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
          >
            <form
              onSubmit={handleSaveProject}
              className="cw-popover cw-modal-pop w-full max-w-md rounded-2xl p-5"
            >
              <div className="mb-4 flex items-center justify-between">
                <h3 className="text-sm font-semibold">工作区配置</h3>
                <button
                  type="button"
                  onClick={() => setManagingProject(null)}
                  className="rounded-full p-1 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="space-y-3 text-xs">
                <div>
                  <label className="mb-1 block text-[var(--cw-text-muted)]">工作区名称</label>
                  <input
                    required
                    value={editProjName}
                    onChange={(e) => setEditProjName(e.target.value)}
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 outline-none focus:border-[var(--cw-accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[var(--cw-text-muted)]">本地文件夹路径</label>
                  <div className="flex items-center gap-2">
                    <input
                      required
                      value={editProjPath}
                      onChange={(e) => setEditProjPath(e.target.value)}
                      className="min-w-0 flex-1 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                    />
                    <button
                      type="button"
                      disabled={pickingFolder}
                      onClick={() => void handlePickFolderForEdit()}
                      className="shrink-0 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 text-[11px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)] disabled:opacity-40"
                    >
                      选择…
                    </button>
                  </div>
                </div>
                <div>
                  <label className="mb-1 block text-[var(--cw-text-muted)]">默认分支</label>
                  <input
                    value={editProjBranch}
                    onChange={(e) => setEditProjBranch(e.target.value)}
                    placeholder="main"
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                  />
                </div>
              </div>
              <div className="mt-5 flex items-center justify-between gap-2">
                {projects.length > 1 ? (
                  confirmDeleteProj ? (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleDeleteProject()}
                        className="rounded-full bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500"
                      >
                        确认移除
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteProj(false)}
                        className="rounded-full px-2.5 py-1.5 text-xs text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteProj(true)}
                      className="rounded-full px-2.5 py-1.5 text-xs text-rose-400 hover:bg-rose-500/10"
                    >
                      移除工作区
                    </button>
                  )
                ) : (
                  <span className="text-[11px] text-[var(--cw-text-faint)]">至少保留 1 个工作区</span>
                )}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setManagingProject(null)}
                    className="rounded-full px-3 py-1.5 text-xs text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="rounded-full bg-blue-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
                  >
                    保存
                  </button>
                </div>
              </div>
            </form>
          </div>,
          document.body
        )}

      {/* Add Project Modal */}
      {addingProject &&
        createPortal(
          <div
            onClick={(e) => {
              if (e.target === e.currentTarget) setAddingProject(false);
            }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
          >
            <form
              onSubmit={handleAddProject}
              className="cw-popover cw-modal-pop w-full max-w-md rounded-2xl p-5"
            >
              <div className="mb-4 flex items-center justify-between">
                <h3 className="text-sm font-semibold">新建工作区</h3>
                <button
                  type="button"
                  onClick={() => setAddingProject(false)}
                  className="rounded-full p-1 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="space-y-3 text-xs">
                <div>
                  <label className="mb-1 block text-[var(--cw-text-muted)]">工作区名称</label>
                  <input
                    required
                    value={projName}
                    onChange={(e) => setProjName(e.target.value)}
                    placeholder="例如：My SaaS App"
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 outline-none focus:border-[var(--cw-accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[var(--cw-text-muted)]">本地仓库路径</label>
                  <input
                    required
                    value={projPath}
                    onChange={(e) => setProjPath(e.target.value)}
                    placeholder="/Users/charles/Desktop/my-project"
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[var(--cw-text-muted)]">第一性原理（可选）</label>
                  <textarea
                    rows={3}
                    value={projPrinciples}
                    onChange={(e) => setProjPrinciples(e.target.value)}
                    placeholder="例如：首屏加载 < 1s；写库必须带迁移脚本"
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 outline-none focus:border-[var(--cw-accent)]"
                  />
                </div>
              </div>
              <div className="mt-5 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setAddingProject(false)}
                  className="rounded-full px-3 py-1.5 text-xs text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="rounded-full bg-blue-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
                >
                  绑定
                </button>
              </div>
            </form>
          </div>,
          document.body
        )}

      {/* Right-Click Context Menu Portal */}
      {contextMenu &&
        createPortal(
          <div
            style={{ left: contextMenu.x, top: contextMenu.y }}
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
            className="cw-popover cw-modal-pop fixed z-50 w-48 rounded-xl p-1.5 shadow-lg"
          >
            {contextMenu.title && (
              <div className="mb-1 truncate border-b border-[var(--cw-border)] px-2.5 pb-1 text-[10.5px] font-medium text-[var(--cw-text-faint)]">
                {contextMenu.title}
              </div>
            )}
            <div className="space-y-0.5">
              {contextMenu.items.map((item, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => {
                    setContextMenu(null);
                    void item.onClick();
                  }}
                  className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition ${
                    item.danger
                      ? 'text-rose-500 hover:bg-rose-500/12'
                      : 'text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]'
                  }`}
                >
                  {item.icon && <span className="shrink-0">{item.icon}</span>}
                  <span className="truncate">{item.label}</span>
                </button>
              ))}
            </div>
          </div>,
          document.body
        )}
    </aside>
  );
};
