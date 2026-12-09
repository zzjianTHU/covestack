import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  FolderOpen,
  GitMerge,
  HelpCircle,
  KanbanSquare,
  KeyRound,
  Lightbulb,
  PanelLeftClose,
  Pencil,
  Plus,
  RotateCw,
  Search,
  Settings2,
  Share2,
  ShieldAlert,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type { Goal, Session } from '@coveworker/shared';
import { api } from '../lib/api';
import { resolveRoleVisual } from '../lib/roleVisuals';
import { useCoveStore, type NavTab } from '../store/useCoveStore';
import { AutoUpdateControl } from './AutoUpdateControl';
import { MascotAvatar } from './MascotAvatar';
import { CoveStackLogo } from './ui/CoveStackLogo';

export const Sidebar: React.FC = () => {
  const {
    actor,
    activeNav,
    setActiveNav,
    setAuthModalOpen,
    coopState,
    setCoopModalOpen,
    toggleSidebarCollapsed,
    setCmdPaletteOpen,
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
    activeSessionId,
    draftTask,
    selectSession,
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
    publishedAgents,
    needsYou,
    goals,
    ideas,
    decisions,
    setActiveDecisionModal,
    openIncidents,
    showToast,
  } = useCoveStore();

  const isMember = actor?.kind === 'member';

  const [addingProject, setAddingProject] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);
  const [projName, setProjName] = useState('');
  const [projPath, setProjPath] = useState('');
  const [projPrinciples, setProjPrinciples] = useState('');

  const [managingProject, setManagingProject] = useState<typeof activeProject | null>(null);
  const [editProjName, setEditProjName] = useState('');
  const [editProjPath, setEditProjPath] = useState('');
  const [editProjBranch, setEditProjBranch] = useState('main');
  const [confirmDeleteProj, setConfirmDeleteProj] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});

  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingSessionTitle, setEditingSessionTitle] = useState('');
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [needsYouOpen, setNeedsYouOpen] = useState(true);
  const [collapsedGoalTrees, setCollapsedGoalTrees] = useState<Record<string, boolean>>({});
  const [summonGoalId, setSummonGoalId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    title?: string;
    items: Array<{
      label: string;
      icon?: React.ReactNode;
      danger?: boolean;
      onClick: () => void | Promise<void>;
    }>;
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

  const openContextMenu = (
    e: React.MouseEvent,
    items: Array<{
      label: string;
      icon?: React.ReactNode;
      danger?: boolean;
      onClick: () => void | Promise<void>;
    }>,
    title?: string
  ) => {
    e.preventDefault();
    e.stopPropagation();
    if (items.length === 0) return;
    const menuWidth = 188;
    const menuHeight = items.length * 34 + (title ? 28 : 12);
    const x = Math.min(e.clientX, window.innerWidth - menuWidth - 10);
    const y = Math.min(e.clientY, window.innerHeight - menuHeight - 10);
    setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), title, items });
  };

  const activeProject = projects.find((p) => p.id === activeProjectId) || projects[0];
  const activeSession = sessions.find((s) => s.id === activeSessionId);

  const pendingDecisions = decisions.filter((d) => d.status === 'pending').length;
  const stalledGoals = goals.filter((g) => g.runtimeHealth === 'stalled').length;
  const boardBadge = pendingDecisions + stalledGoals;
  const inboxIdeas = ideas.filter((i) => i.status === 'inbox').length;

  const mergeRequests = needsYou.mergeRequests || [];
  const otherPendingDecisions = (needsYou.pendingDecisions || []).filter(
    (d) => !mergeRequests.some((m) => m.id === d.id)
  );
  const pendingQuestions = needsYou.pendingQuestions || [];
  const needsStalled = needsYou.stalledGoals || [];
  const totalNeedsYou =
    mergeRequests.length +
    otherPendingDecisions.length +
    pendingQuestions.length +
    needsStalled.length;

  const primaryPmoSession = sessions.find((s) => s.pmoRole === 'primary');
  const pmoArchivedShifts = sessions.filter((s) => s.pmoRole === 'archived_readonly');

  const activeMainGoals = goals.filter(
    (g) => g.track !== 'side' && g.track !== 'watcher' && g.status !== 'done'
  );
  const activeSideGoals = goals.filter(
    (g) => (g.track === 'side' || g.track === 'watcher') && g.status !== 'done'
  );
  const doneGoals = goals.filter((g) => g.status === 'done');
  const doneGoalIds = new Set(doneGoals.map((g) => g.id));

  const standaloneActiveSessions = sessions.filter(
    (s) =>
      s.mode !== 'side_ask' &&
      !s.archived &&
      !s.goalId &&
      s.pmoRole !== 'primary' &&
      s.pmoRole !== 'archived_readonly'
  );
  const archivedNonPmoSessions = sessions.filter(
    (s) =>
      s.mode !== 'side_ask' &&
      s.archived &&
      s.pmoRole !== 'archived_readonly' &&
      !(s.goalId && doneGoalIds.has(s.goalId))
  );
  const emptyDraftCount = standaloneActiveSessions.filter(
    (s) => s.title === '新任务' || s.title === '项目启动对话'
  ).length;
  const completedAndArchivedCount =
    doneGoals.length + pmoArchivedShifts.length + archivedNonPmoSessions.length;

  // Member-specific session groups
  const myMemberSessions = isMember
    ? sessions.filter((s) => !s.archived && s.initiatorMemberId === actor?.id)
    : [];
  const teamSharedSessions = isMember
    ? sessions.filter(
        (s) => !s.archived && s.visibility === 'shared' && s.initiatorMemberId !== actor?.id
      )
    : [];

  const activeWorkerCount = workers.reduce((sum, w) => sum + w.activeRunCount, 0);
  const enabledPublishedCount = publishedAgents.filter((a) => a.enabled).length;

  const navItems: {
    id: NavTab;
    label: string;
    icon: React.ReactNode;
    badge?: number;
    badgeTone?: 'amber' | 'neutral';
  }[] = isMember
    ? [
        {
          id: 'board',
          label: '任务看板',
          icon: <KanbanSquare className="h-3.5 w-3.5" />,
        },
      ]
    : [
        {
          id: 'board',
          label: '任务看板',
          icon: <KanbanSquare className="h-3.5 w-3.5" />,
          badge: boardBadge || undefined,
          badgeTone: stalledGoals > 0 || pendingDecisions > 0 ? 'amber' : 'neutral',
        },
      ];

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
      showToast(`已打开项目文件夹「${created.name}」`);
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

  const handleDeleteArchivedSession = async (sess: Session, labelPrefix = '') => {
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
      showToast('已清空全部归档与旧版本');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '清空归档失败');
    }
  };

  const renderMemberSessionPill = (sess: Session, sharedFromTeammate = false) => {
    const isSelected = activeNav === 'chat' && !draftTask && activeSessionId === sess.id;
    const vis = resolveRoleVisual(sess.roleId, roles);
    const subtitle = [
      sess.displayAgentName,
      sess.displayNodeName,
      sharedFromTeammate && sess.initiatorName ? `由 ${sess.initiatorName} 共享` : null,
    ]
      .filter(Boolean)
      .join(' · ');

    return (
      <button
        key={sess.id}
        type="button"
        onClick={() => void selectSession(sess.id)}
        className={`flex w-full items-center gap-2 rounded-2xl px-2.5 py-2 text-left transition ${
          isSelected
            ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
            : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
        }`}
      >
        <MascotAvatar
          avatarKey={vis.avatarKey}
          accentColor={vis.accentColor}
          size={20}
          working={sess.status === 'running'}
        />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12.5px]">{sess.title}</div>
          {subtitle && (
            <div className="truncate text-[10px] opacity-75">{subtitle}</div>
          )}
        </div>
        {sess.visibility === 'shared' && !sharedFromTeammate && (
          <span title="已共享到团队" className="shrink-0 text-blue-400">
            <Share2 className="h-3 w-3" />
          </span>
        )}
      </button>
    );
  };

  const renderGoalTreeItem = (goal: Goal, isSide = false) => {
    const genieSubs = sessions.filter(
      (s) =>
        s.goalId === goal.id &&
        (s.pmoRole === 'task_genie' || s.mode === 'worker') &&
        !s.archived
    );
    const hasSubs = genieSubs.length > 0;
    const isCollapsed = Boolean(collapsedGoalTrees[goal.id]);
    const isMainSelected =
      activeNav === 'chat' &&
      !draftTask &&
      activeSession?.goalId === goal.id &&
      activeSession?.pmoRole !== 'task_genie' &&
      (genieSubs.length <= 1 || activeSession?.pmoRole === 'task_overview');
    const hasStale = (goal.staleStages?.length ?? 0) > 0;
    const hasOpenIncident = openIncidents.some((inc) => inc.goalId === goal.id);

    const stageGenieId =
      goal.assignedRoleId || goal.stageAssignments?.develop || 'role-pmo';
    const vis = resolveRoleVisual(stageGenieId, roles);

    return (
      <div key={goal.id} className="relative">
        <div
          onClick={() => void openTaskCabin(goal.id)}
          onContextMenu={(e) => {
            if (isMember) return;
            openContextMenu(
              e,
              [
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
            );
          }}
          className={`group flex w-full cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1.5 text-left text-[12.5px] transition ${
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

          {stageGenieId ? (
            <MascotAvatar
              avatarKey={vis.avatarKey}
              accentColor={vis.accentColor}
              size={19}
              working={goal.runtimeHealth === 'active'}
            />
          ) : (
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                isSide ? 'bg-emerald-400/70' : 'bg-blue-400/70'
              }`}
            />
          )}

          <span className="min-w-0 flex-1 truncate">{goal.title}</span>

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

          {!isMember && (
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
                  summonGoalId === goal.id
                    ? 'bg-[var(--cw-surface-strong)] text-[var(--cw-text)]'
                    : ''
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
          )}
        </div>

        {/* Summon Genie Popover */}
        {!isMember && summonGoalId === goal.id && (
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

        {/* Indented Genie / Worker Branch Sub-Sessions */}
        {hasSubs && !isCollapsed && (
          <div className="mt-0.5 ml-4.5 space-y-0.5 border-l border-[var(--cw-border-strong)]/70 pl-2.5">
            {genieSubs.map((gs) => {
              const gVis = resolveRoleVisual(gs.roleId, roles);
              const label =
                gs.displayAgentName ||
                roles.find((r) => r.id === gs.roleId)?.name ||
                gs.title.split(' · ')[0]?.trim() ||
                gVis.fallbackName;
              const isSubSelected =
                activeNav === 'chat' && !draftTask && activeSessionId === gs.id;
              return (
                <div
                  key={gs.id}
                  onContextMenu={(e) => {
                    if (isMember) return;
                    openContextMenu(
                      e,
                      [
                        {
                          label: '归档该分支对话',
                          icon: <Archive className="h-3.5 w-3.5" />,
                          onClick: () => archiveSession(gs.id, true),
                        },
                        {
                          label: '删除该分支对话',
                          icon: <Trash2 className="h-3.5 w-3.5" />,
                          danger: true,
                          onClick: () => handleDeleteArchivedSession(gs),
                        },
                      ],
                      label
                    );
                  }}
                  className={`group flex items-center gap-1 rounded-full pr-1 transition ${
                    isSubSelected
                      ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)]'
                      : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => void selectSession(gs.id)}
                    className={`flex min-w-0 flex-1 items-center gap-2 rounded-full px-2.5 py-1 text-left text-[12px] ${
                      isSubSelected ? 'font-medium' : ''
                    }`}
                  >
                    <MascotAvatar
                      avatarKey={gVis.avatarKey}
                      accentColor={gVis.accentColor}
                      size={16}
                      working={gs.status === 'running'}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {label}
                      {gs.displayNodeName ? ` · ${gs.displayNodeName}` : ''}
                    </span>
                    {gs.visibility === 'shared' && (
                      <Share2 className="h-2.5 w-2.5 shrink-0 text-blue-400" />
                    )}
                  </button>
                  {!isMember && (
                    <div className="flex shrink-0 items-center opacity-0 transition group-hover:opacity-100">
                      <button
                        type="button"
                        title="归档该分支对话"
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
                        title="删除该分支对话"
                        onClick={(e) => {
                          e.stopPropagation();
                          void deleteSession(gs.id);
                        }}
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
      </div>
    );
  };

  const isTauriDesktop =
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);

  return (
    <aside
      onContextMenu={(e) => e.preventDefault()}
      className="flex h-full w-[248px] shrink-0 flex-col overflow-hidden border-r border-[var(--cw-border)] bg-[var(--cw-sidebar)] select-none"
    >
      {isTauriDesktop && (
        <div data-tauri-drag-region className="h-7 shrink-0 select-none" />
      )}

      {/* Brand Wordmark + Co-op + Search (⌘K) + Collapse Sidebar (⌘B) */}
      <div className="flex shrink-0 items-center justify-between px-3.5 pt-2 pb-2">
        <button
          type="button"
          onClick={() => setActiveNav('chat')}
          className="flex items-center gap-2 rounded-lg px-1 py-0.5 text-left transition hover:opacity-85"
          aria-label="CoveStack"
        >
          <CoveStackLogo size={20} className="shrink-0 text-[var(--cw-text)]" />
          <span className="text-[13.5px] font-semibold tracking-tight text-[var(--cw-text)]">
            CoveStack
          </span>
        </button>

        <div className="flex items-center gap-0.5">
          {!isMember && (
            <button
              type="button"
              onClick={() => setCoopModalOpen(true)}
              title="联机房间与订阅算力共享"
              className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-[10.5px] font-medium transition ${
                coopState && coopState.mode !== 'offline'
                  ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                  : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  coopState && coopState.pendingApprovals.length > 0
                    ? 'bg-amber-500'
                    : coopState && coopState.mode !== 'offline'
                      ? 'bg-emerald-500'
                      : 'bg-[var(--cw-text-faint)]'
                }`}
              />
              <span>
                {coopState && coopState.mode !== 'offline'
                  ? `${coopState.roomCode || '联机'} · ${
                      coopState.peers.filter((p) => p.online).length || 1
                    }`
                  : '联机'}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setCmdPaletteOpen(true)}
            title="搜索会话与工作区 (⌘K)"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            <Search className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={toggleSidebarCollapsed}
            title="收起侧边栏 (⌘B)"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Clear Labeled Primary Actions + Global Views */}
      <div className="shrink-0 space-y-0.5 px-2.5 pb-1.5">
        <div className="mb-1 flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => startDraftTask('main')}
            className={`flex flex-1 items-center gap-2 rounded-xl px-3 py-1.5 text-[12.5px] font-medium transition ${
              activeNav === 'chat' && draftTask?.track === 'main'
                ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)]'
                : 'text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]'
            }`}
          >
            <Plus className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
            <span>新建任务</span>
          </button>
          {!isMember && (
            <button
              type="button"
              onClick={() => startDraftTask('side')}
              title="新建轻量快任务"
              className={`rounded-xl px-2.5 py-1.5 text-[11px] font-medium transition ${
                activeNav === 'chat' && draftTask?.track === 'side'
                  ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)]'
                  : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
              }`}
            >
              + 快任务
            </button>
          )}
        </div>

        {!isMember && (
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
            <span className="rounded-md bg-[var(--cw-surface-hover)] px-1.5 py-0.5 text-[10px] text-[var(--cw-text-faint)]">
              {enabledPublishedCount > 0
                ? `${roles.length} · 共享 ${enabledPublishedCount}`
                : roles.length}
            </span>
          </button>
        )}

        {navItems.map((item) => {
          const active = activeNav === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveNav(item.id)}
              className={`flex w-full items-center justify-between rounded-xl px-3 py-1.5 text-[12.5px] transition ${
                active
                  ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                  : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
              }`}
            >
              <span className="flex items-center gap-2.5">
                {item.icon}
                <span>{item.label}</span>
              </span>
              {item.badge !== undefined && (
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                    item.badgeTone === 'amber'
                      ? 'bg-amber-500/20 text-amber-500'
                      : 'bg-[var(--cw-surface-hover)] text-[var(--cw-text-muted)]'
                  }`}
                >
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Calm "Needs You" Actionable Inbox Card */}
      {totalNeedsYou > 0 && (
        <div className="mx-2.5 mt-2.5">
          <div className="cw-soft-card border border-amber-500/25 p-2.5 text-xs">
            <button
              type="button"
              onClick={() => setNeedsYouOpen((v) => !v)}
              className="flex w-full items-center justify-between px-1 text-[11px] font-semibold text-amber-500"
            >
              <span className="flex items-center gap-1.5">
                <AlertCircle className="h-3.5 w-3.5" />
                <span>待你处理 ({totalNeedsYou})</span>
              </span>
              {needsYouOpen ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
            </button>

            {needsYouOpen && (
              <div className="mt-1.5 space-y-1">
                {mergeRequests.map((dec) => (
                  <button
                    key={dec.id}
                    type="button"
                    onClick={() => setActiveDecisionModal(dec)}
                    className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left text-[11.5px] text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
                  >
                    <GitMerge className="h-3 w-3 shrink-0 text-emerald-500" />
                    <span className="truncate">{dec.title}</span>
                  </button>
                ))}
                {otherPendingDecisions.map((dec) => (
                  <button
                    key={dec.id}
                    type="button"
                    onClick={() => setActiveDecisionModal(dec)}
                    className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left text-[11.5px] text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
                  >
                    <AlertCircle className="h-3 w-3 shrink-0 text-amber-500" />
                    <span className="truncate">{dec.title}</span>
                  </button>
                ))}
                {pendingQuestions.map((q) => (
                  <button
                    key={q.id}
                    type="button"
                    onClick={() => void selectSession(q.sessionId)}
                    className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left text-[11.5px] text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
                  >
                    <HelpCircle className="h-3 w-3 shrink-0 text-sky-400" />
                    <span className="truncate">
                      澄清：{q.questions[0]?.question || '待你回答'}
                    </span>
                  </button>
                ))}
                {needsStalled.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => void openTaskCabin(g.id)}
                    className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left text-[11.5px] text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
                  >
                    <ShieldAlert className="h-3 w-3 shrink-0 text-amber-500" />
                    <span className="truncate">停滞：{g.title}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Scrollable Codex / Finder Style Workspace Folder Tree */}
      <div className="mt-1 flex-1 space-y-2 overflow-y-auto border-t border-[var(--cw-border)]/70 px-2.5 pt-2.5 pb-2">
        {isMember ? (
          <>
            <div className="mb-1.5 flex items-center justify-between rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs">
              <span className="flex min-w-0 items-center gap-2 font-medium text-[var(--cw-text)]">
                <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-blue-500" />
                <span className="truncate">{activeProject?.name || '协作工作区'}</span>
              </span>
              <span className="shrink-0 text-[10.5px] text-[var(--cw-text-faint)]">
                {enabledPublishedCount} 可用
              </span>
            </div>
            <div>
              <div className="mb-1 flex items-center justify-between px-2.5">
                <span className="text-[10.5px] font-medium text-[var(--cw-text-faint)]">
                  我的任务 ({myMemberSessions.length})
                </span>
              </div>
              {myMemberSessions.length === 0 ? (
                <div className="px-2.5 py-2 text-[11px] text-[var(--cw-text-faint)]">
                  点击上方「新建任务」调用已授权的共享 Genie
                </div>
              ) : (
                <div className="space-y-0.5">
                  {myMemberSessions.map((sess) => renderMemberSessionPill(sess, false))}
                </div>
              )}
            </div>

            {teamSharedSessions.length > 0 && (
              <div>
                <div className="mb-1 flex items-center justify-between px-2.5">
                  <span className="text-[10.5px] font-medium text-[var(--cw-text-faint)]">
                    团队共享 ({teamSharedSessions.length})
                  </span>
                </div>
                <div className="space-y-0.5">
                  {teamSharedSessions.map((sess) => renderMemberSessionPill(sess, true))}
                </div>
              </div>
            )}
          </>
        ) : (
          <div>
            <div className="mb-1.5 flex items-center justify-between px-2">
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
                        const menuItems: Array<{
                          label: string;
                          icon?: React.ReactNode;
                          danger?: boolean;
                          onClick: () => void | Promise<void>;
                        }> = [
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
                            label: '打开此文件夹备忘池',
                            icon: <Lightbulb className="h-3.5 w-3.5" />,
                            onClick: async () => {
                              if (!isCurrent) await selectProject(proj.id);
                              setCollapsedProjects((prev) => ({ ...prev, [proj.id]: false }));
                              setActiveNav('ideas');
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
                          if (activeNav !== 'ideas' && activeNav !== 'board') {
                            setActiveNav('chat');
                          }
                          void selectProject(proj.id);
                        } else if (activeNav !== 'chat' && activeNav !== 'ideas') {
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
                          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text)]" />
                        ) : (
                          <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text-muted)]" />
                        )}
                        <span className="truncate">{proj.name}</span>
                      </div>

                      <div
                        onClick={(e) => e.stopPropagation()}
                        className="hidden shrink-0 items-center gap-0.5 group-hover:flex"
                      >
                        <button
                          type="button"
                          title={`在「${proj.name}」新建任务`}
                          onClick={async () => {
                            if (!isCurrent) {
                              await selectProject(proj.id);
                            }
                            setCollapsedProjects((prev) => ({ ...prev, [proj.id]: false }));
                            startDraftTask('main');
                          }}
                          className="rounded-md p-1 text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface)] hover:text-[var(--cw-text)]"
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          title={`配置「${proj.name}」`}
                          onClick={() => openManageProject(proj)}
                          className="rounded-md p-1 text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface)] hover:text-[var(--cw-text)]"
                        >
                          <Settings2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>

                    {/* In-Place Expanded Workspace Tasks & Sessions */}
                    {isExpanded && (
                      <div className="ml-3.5 space-y-2 border-l border-[var(--cw-border)] pl-2 pt-0.5 pb-1">
                        {/* Primary PMO Workbench inside this Workspace */}
                        <div
                          onClick={() => void openPmoConsole()}
                          onContextMenu={(e) =>
                            openContextMenu(
                              e,
                              [
                                {
                                  label: '新建工作台会话（旧会话归档）',
                                  icon: <RotateCw className="h-3.5 w-3.5" />,
                                  onClick: () => rotatePrimaryPmo(),
                                },
                              ],
                              '主工作台'
                            )
                          }
                          className={`group flex w-full cursor-pointer items-center justify-between rounded-xl px-2.5 py-1.5 text-[12.5px] transition ${
                            activeNav === 'chat' &&
                            !draftTask &&
                            activeSession?.id === primaryPmoSession?.id
                              ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                              : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <MascotAvatar avatarKey="pmo" size={17} />
                            <span className="truncate">主工作台</span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1">
                            {openIncidents.length > 0 && (
                              <span
                                title={`有 ${openIncidents.length} 条专才异常/阻断待主工作台处理`}
                                className="inline-flex min-w-[18px] items-center justify-center rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-500"
                              >
                                {openIncidents.length}
                              </span>
                            )}
                            <button
                              type="button"
                              title="新开工作台会话"
                              onClick={(e) => {
                                e.stopPropagation();
                                void rotatePrimaryPmo();
                              }}
                              className="hidden shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface)] hover:text-[var(--cw-text)] group-hover:inline-flex"
                            >
                              <RotateCw className="h-2.5 w-2.5" />
                              <span>新建</span>
                            </button>
                          </span>
                        </div>

                        {/* Per-Folder Exclusive Memo / Idea Pool */}
                        <button
                          type="button"
                          onClick={() => setActiveNav('ideas')}
                          className={`flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-[12.5px] transition ${
                            activeNav === 'ideas'
                              ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                              : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Lightbulb className="h-3.5 w-3.5 shrink-0 text-amber-500/80" />
                            <span className="truncate">备忘池</span>
                          </span>
                          {inboxIdeas > 0 && (
                            <span className="inline-flex min-w-[18px] items-center justify-center rounded-full bg-[var(--cw-surface-hover)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--cw-text-muted)]">
                              {inboxIdeas}
                            </span>
                          )}
                        </button>

                        {/* Main Quests */}
                        {activeMainGoals.length > 0 && (
                          <div className="space-y-0.5">
                            <div className="px-2 text-[10px] font-medium text-[var(--cw-text-faint)]">
                              分支任务 ({activeMainGoals.length})
                            </div>
                            {activeMainGoals.map((goal) => renderGoalTreeItem(goal, false))}
                          </div>
                        )}

                        {/* Side Quests / Watchers */}
                        {activeSideGoals.length > 0 && (
                          <div className="space-y-0.5">
                            <div className="px-2 text-[10px] font-medium text-[var(--cw-text-faint)]">
                              快任务 ({activeSideGoals.length})
                            </div>
                            {activeSideGoals.map((goal) => renderGoalTreeItem(goal, true))}
                          </div>
                        )}

                        {/* Standalone legacy chats */}
                        {standaloneActiveSessions.length > 0 && (
                          <div className="space-y-0.5">
                            <div className="flex items-center justify-between px-2">
                              <span className="text-[10px] font-medium text-[var(--cw-text-faint)]">
                                对话 ({standaloneActiveSessions.length})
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
                                          onClick: () => handleDeleteArchivedSession(sess),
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
                                      className="min-w-0 flex-1 rounded-lg bg-[var(--cw-bg)]/80 px-2 py-0.5 text-[12px] ring-1 ring-[var(--cw-accent)] outline-none"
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
                                        onClick={() => void deleteSession(sess.id)}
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

                        {/* Done Goals + Archived */}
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
                                        label: '清空全部归档与旧版本',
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
                                title="清空全部归档与旧版本"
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
                                    <Check className="h-3 w-3 shrink-0 text-emerald-500/75" />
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
                                              (s) =>
                                                s.goalId === g.id && s.pmoRole === 'task_overview'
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
                                    activeNav === 'chat' &&
                                    !draftTask &&
                                    activeSessionId === sess.id;
                                  return (
                                    <div
                                      key={sess.id}
                                      onClick={() => void selectSession(sess.id)}
                                      onContextMenu={(e) =>
                                        openContextMenu(
                                          e,
                                          [
                                            {
                                              label: '删除此历史版本',
                                              icon: <Trash2 className="h-3.5 w-3.5" />,
                                              danger: true,
                                              onClick: () =>
                                                handleDeleteArchivedSession(sess, '历史版本'),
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
                                        title="删除此历史版本"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void handleDeleteArchivedSession(sess, '历史版本');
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
                                            onClick: () => handleDeleteArchivedSession(sess),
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
                                        onClick={() => void handleDeleteArchivedSession(sess)}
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
          </div>
        )}
      </div>

      {/* Footer: Clear Labeled Software Update & Settings */}
      {isMember ? (
        <div className="mx-2.5 mt-1 mb-2.5 space-y-1.5">
          <div className="cw-soft-card flex items-center justify-between px-3 py-2.5 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-blue-500/15 text-[11px] font-semibold text-blue-500">
                {(actor?.name || 'M').slice(0, 1).toUpperCase()}
              </div>
              <div className="min-w-0">
                <div className="truncate font-medium text-[var(--cw-text)]">{actor?.name}</div>
                <div className="text-[10px] text-[var(--cw-text-faint)]">
                  协作成员 · {daemonOnline ? '实时已连接' : '重连中'}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setAuthModalOpen(true)}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--cw-surface)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--cw-text-muted)] ring-1 ring-[var(--cw-border)] transition hover:text-[var(--cw-text)]"
            >
              <KeyRound className="h-3 w-3" />
              <span>切换身份</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="shrink-0 pt-1">
          <AutoUpdateControl />
          <div className="mx-2.5 mt-1 mb-2.5 flex items-center gap-1 border-t border-[var(--cw-border)] pt-2">
            <button
              type="button"
              onClick={() =>
                setActiveNav(
                  activeNav === 'skills' || activeNav === 'engines' || activeNav === 'delivery'
                    ? 'chat'
                    : 'engines'
                )
              }
              className={`flex min-w-0 flex-1 items-center justify-between rounded-xl px-3 py-2 text-xs transition ${
                activeNav === 'skills' || activeNav === 'engines' || activeNav === 'delivery'
                  ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                  : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
              }`}
            >
              <span className="flex items-center gap-2">
                <Settings2 className="h-3.5 w-3.5" />
                <span>设置</span>
              </span>
              <span className="truncate text-[10.5px] text-[var(--cw-text-faint)]">
                {activeWorkerCount > 0
                  ? `运行中 ${activeWorkerCount}`
                  : daemonOnline
                    ? '引擎与节点'
                    : '重连中'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setAuthModalOpen(true)}
              title="切换成员凭证视角"
              className="shrink-0 rounded-xl p-2 text-[var(--cw-text-faint)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
            >
              <KeyRound className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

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
                    className="rounded-full bg-[var(--cw-text)] px-4 py-1.5 text-xs font-medium text-[var(--cw-bg)] hover:opacity-90"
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
                <h3 className="text-sm font-semibold">新建项目组</h3>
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
                  <label className="mb-1 block text-[var(--cw-text-muted)]">项目名称</label>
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
                  <label className="mb-1 block text-[var(--cw-text-muted)]">
                    第一性原理（可选）
                  </label>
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
            className="cw-popover fixed z-50 w-47 rounded-xl p-1.5 shadow-lg"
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
