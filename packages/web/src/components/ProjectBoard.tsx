import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Compass,
  Download,
  Edit3,
  Eye,
  EyeOff,
  FileText,
  GitBranch,
  GitMerge,
  KanbanSquare,
  ListTree,
  MessageSquarePlus,
  Plus,
  Rocket,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AcceptanceMode,
  Goal,
  GoalCheckpointStatus,
  GoalDependencyKind,
  GoalHorizon,
  GoalStageKey,
  GoalStatus,
  Role,
} from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';
import { DependencyWaveView } from './DependencyWaveView';
import { MascotAvatar } from './MascotAvatar';
import { GlassSelect } from './ui/GlassSelect';

const LANES: {
  id: string;
  label: string;
  statuses: GoalStatus[];
  accent: string;
}[] = [
  { id: 'decision', label: '需要我决策', statuses: ['needs_decision'], accent: 'text-amber-500' },
  { id: 'dev', label: '正在开发', statuses: ['developing'], accent: 'text-blue-500' },
  {
    id: 'test',
    label: '等待 / 正在测试',
    statuses: ['awaiting_test', 'testing'],
    accent: 'text-cyan-500',
  },
  { id: 'accept', label: '等待验收', statuses: ['awaiting_acceptance'], accent: 'text-violet-500' },
  { id: 'todo', label: '尚未开始', statuses: ['not_started'], accent: 'text-slate-500' },
  { id: 'done', label: '已完成', statuses: ['done'], accent: 'text-emerald-500' },
];

const HORIZON_SECTIONS: {
  id: GoalHorizon;
  label: string;
  subtitle: string;
  dotColor: string;
}[] = [
  { id: 'near', label: '近期目标', subtitle: '当前核心迭代与闭环验证', dotColor: '#3b82f6' },
  { id: 'mid', label: '中期目标', subtitle: '稳定性、配额路由与协同拓展', dotColor: '#8b5cf6' },
  { id: 'far', label: '远期目标', subtitle: '多设备远程算力与团队扩展', dotColor: '#06b6d4' },
];

const HORIZON_LABEL: Record<GoalHorizon, string> = {
  near: '近期目标',
  mid: '中期目标',
  far: '远期目标',
};

const STAGE_STEPS: { key: string; label: string; stageKey?: GoalStageKey }[] = [
  { key: 'not_started', label: '规划', stageKey: 'plan' },
  { key: 'developing', label: '开发', stageKey: 'develop' },
  { key: 'testing', label: '测试', stageKey: 'test' },
  { key: 'awaiting_acceptance', label: '验收', stageKey: 'accept' },
  { key: 'done', label: '已完成' },
];

const COLLAB_STAGES: { key: GoalStageKey; label: string }[] = [
  { key: 'plan', label: '规划' },
  { key: 'develop', label: '开发' },
  { key: 'test', label: '测试' },
  { key: 'accept', label: '审查' },
];

function resolveStageGenie(
  goal: Goal,
  stageKey: GoalStageKey,
  roleMap: Map<string, Role>
): Role | undefined {
  const id =
    goal.stageAssignments?.[stageKey] ?? (stageKey === 'develop' ? goal.assignedRoleId : null);
  return id ? roleMap.get(id) : undefined;
}

function getStageIndex(status: GoalStatus): number {
  switch (status) {
    case 'not_started':
      return 0;
    case 'developing':
    case 'needs_decision':
      return 1;
    case 'awaiting_test':
    case 'testing':
      return 2;
    case 'awaiting_acceptance':
      return 3;
    case 'done':
      return 4;
    default:
      return 0;
  }
}

function getGoalUrgencyRank(g: Goal): number {
  if (g.status === 'done') return 3;
  if (g.status === 'needs_decision' || g.runtimeHealth === 'stalled') return 0;
  if (
    g.status === 'developing' ||
    g.status === 'testing' ||
    g.status === 'awaiting_test' ||
    g.status === 'awaiting_acceptance' ||
    g.runtimeHealth === 'active'
  ) {
    return 1;
  }
  return 2; // not_started
}

function isGoalInProgress(g: Goal): boolean {
  return (
    g.status !== 'done' &&
    (g.status === 'developing' ||
      g.status === 'testing' ||
      g.status === 'awaiting_test' ||
      g.status === 'awaiting_acceptance' ||
      g.status === 'needs_decision' ||
      g.runtimeHealth === 'active' ||
      g.runtimeHealth === 'stalled')
  );
}

function formatAge(ts?: number | null): string {
  if (!ts) return '待同步';
  const sec = Math.max(1, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}s 前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m 前`;
  return `${Math.floor(min / 60)}h 前`;
}

/** Animated SVG Heartbeat ECG waveform for active/stalled goals. */
const HeartbeatWave: React.FC<{ health: Goal['runtimeHealth'] }> = ({ health }) => {
  const isActive = health === 'active';
  const isStalled = health === 'stalled';
  const stroke = isStalled ? '#f59e0b' : isActive ? '#34d399' : '#64748b';

  return (
    <svg width="78" height="22" viewBox="0 0 78 22" className="shrink-0 overflow-visible" fill="none">
      {/* Subtle baseline */}
      <path d="M0 12 H78" stroke={stroke} strokeOpacity="0.2" strokeWidth="1" />
      {isStalled ? (
        <path
          d="M0 12 H24 L27 9 L30 15 L33 12 H78"
          stroke={stroke}
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeDasharray="4 3"
        />
      ) : (
        <path
          d="M0 12 H18 L22 12 L25 5 L29 19 L33 2 L37 16 L40 12 H60 L64 8 L67 14 L70 12 H78"
          stroke={stroke}
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={isActive ? 'cw-ecg-line' : ''}
        />
      )}
    </svg>
  );
};

/** Luminous flowing activity stream bar showing PMO <-> Agent <-> Worktree pulse. */
const LiveAgentStreamBar: React.FC<{
  goal: Goal;
  role?: Role;
  nextRole?: Role;
  liveText?: string;
}> = ({ goal, role, nextRole, liveText }) => {
  const isStalled = goal.runtimeHealth === 'stalled';
  const text =
    liveText ||
    (isStalled
      ? '超过阈值未收到工具输出心跳，建议介入排查或重启任务'
      : '正在隔离工作树内持续读取代码、修改模块并回传进度流…');

  return (
    <div
      className={`mt-3 overflow-hidden rounded-xl border px-3 py-2 text-[11px] ${
        isStalled
          ? 'border-amber-500/35 bg-amber-500/10 text-amber-400'
          : 'border-emerald-500/25 bg-emerald-500/[0.06] text-[var(--cw-text-muted)]'
      }`}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <HeartbeatWave health={goal.runtimeHealth} />
          <span
            className={`font-medium ${
              isStalled ? 'text-amber-400' : 'text-emerald-400'
            }`}
          >
            {isStalled ? '心跳停滞告警' : '实时心跳与信息流'}
          </span>
          <span className="text-[10px] opacity-75">· {formatAge(goal.lastHeartbeatAt)}</span>
        </div>
        <span className="font-mono text-[10px] opacity-80">
          PMO ━━▶ {role?.name || 'Genie'}{' '}
          {nextRole && nextRole.id !== role?.id ? `→ 接棒 ${nextRole.name}` : '━━▶ 工作树'}
        </span>
      </div>

      {/* Luminous streaming conduit */}
      <div className="relative mb-1.5 h-1 w-full overflow-hidden rounded-full bg-[var(--cw-border)]">
        <div
          className={`h-full w-2/5 rounded-full ${
            isStalled
              ? 'bg-amber-400/70'
              : 'cw-flow-packet bg-gradient-to-r from-transparent via-emerald-400 to-cyan-400'
          }`}
        />
      </div>

      <div className="truncate text-[11px] leading-snug">
        <span className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-current align-middle" />
        {text}
      </div>
    </div>
  );
};

export const ProjectBoard: React.FC = () => {
  const {
    projects,
    activeProjectId,
    goals,
    dependencies,
    decisions,
    sessions,
    activeRuns,
    worktreeCollisions,
    worktrees,
    roles,
    engines,
    coopState,
    setCoopModalOpen,
    refreshCoopState,
    openWorktreeReview,
    goalActivityByGoalId,
    refreshBoard,
    setActiveDecisionModal,
    openTaskCabin,
    selectSession,
    createNewTaskSession,
    setActiveNav,
    showToast,
  } = useCoveStore();

  const project = projects.find((p) => p.id === activeProjectId);
  const [boardView, setBoardView] = useState<'timeline' | 'kanban' | 'topology'>('timeline');
  const [newDepFromId, setNewDepFromId] = useState('');
  const [newDepKind, setNewDepKind] = useState<GoalDependencyKind>('blocks');
  const [editingPrinciples, setEditingPrinciples] = useState(false);
  const [principlesExpanded, setPrinciplesExpanded] = useState(false);
  const [principlesDraft, setPrinciplesDraft] = useState('');
  const [horizonFilter, setHorizonFilter] = useState<'all' | GoalHorizon>('all');
  const [onlyStalled, setOnlyStalled] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const [expandedDoneSections, setExpandedDoneSections] = useState<Record<string, boolean>>({});
  const [runningDeliveryGoalId, setRunningDeliveryGoalId] = useState<string | null>(null);

  const [addingGoal, setAddingGoal] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newHorizon, setNewHorizon] = useState<GoalHorizon>('near');
  const [newAcceptance, setNewAcceptance] = useState<AcceptanceMode>('ai_auto');

  const [selectedGoal, setSelectedGoal] = useState<Goal | null>(null);
  const [selectedDescExpanded, setSelectedDescExpanded] = useState(false);
  const [selectedCapsule, setSelectedCapsule] = useState<{
    factsLayer: string;
    fileMap: string[];
    verifiedCommands: string[];
  } | null>(null);

  useEffect(() => {
    setSelectedDescExpanded(false);
    setSelectedCapsule(null);
    if (!selectedGoal) return;
    let cancelled = false;
    void api
      .getTaskCapsule(selectedGoal.id)
      .then((cap) => {
        if (!cancelled) {
          setSelectedCapsule({
            factsLayer: cap.factsLayer || '',
            fileMap: cap.fileMap || [],
            verifiedCommands: cap.verifiedCommands || [],
          });
        }
      })
      .catch(() => {
        if (!cancelled) setSelectedCapsule(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedGoal?.id]);

  useEffect(() => {
    setPrinciplesDraft(project?.firstPrinciples || '');
  }, [project?.id, project?.firstPrinciples]);

  const roleMap = new Map(roles.map((r) => [r.id, r]));
  const pendingDecisionsByGoal = new Map(
    decisions
      .filter((d) => d.status === 'pending' && d.goalId)
      .map((d) => [d.goalId!, d])
  );

  const STATUS_BADGE: Record<GoalStatus, { label: string; cls: string }> = {
    not_started: { label: '未开始', cls: 'bg-slate-500/15 text-slate-400' },
    developing: { label: '推进中', cls: 'bg-blue-500/15 text-blue-400' },
    awaiting_test: { label: '待测试', cls: 'bg-cyan-500/15 text-cyan-400' },
    testing: { label: '测试中', cls: 'bg-cyan-500/15 text-cyan-400' },
    awaiting_acceptance: { label: '待验收', cls: 'bg-violet-500/15 text-violet-400' },
    needs_decision: { label: '待拍板', cls: 'bg-amber-500/20 text-amber-400' },
    done: { label: '已完成', cls: 'bg-emerald-500/15 text-emerald-400' },
  };

  const getGoalParticipants = (g: Goal) => {
    const goalSessions = sessions.filter((s) => s.goalId === g.id && !s.archived);
    const overviewSess = goalSessions.find((s) => s.pmoRole === 'task_overview');
    const subSessions = goalSessions.filter((s) => s.pmoRole === 'task_genie');
    const runningRunBySession = new Set(
      activeRuns
        .filter((r) => r.goalId === g.id && (r.status === 'running' || r.status === 'queued'))
        .map((r) => r.sessionId)
    );
    const stalledRunBySession = new Set(
      activeRuns.filter((r) => r.goalId === g.id && r.status === 'stalled').map((r) => r.sessionId)
    );
    return { overviewSess, subSessions, runningRunBySession, stalledRunBySession };
  };

  const isPeerBoardMode =
    Boolean(coopState && coopState.mode === 'peer' && coopState.remoteBoardSnapshot);
  const effectiveGoals = isPeerBoardMode
    ? coopState!.remoteBoardSnapshot!.goals
    : goals;
  const coopAssignmentByGoal = new Map(
    (coopState?.assignments || []).map((a) => [a.goalId, a])
  );
  const readyLocalEngine = engines.find(
    (e) => e.id !== 'mock' && e.envVars?.COVE_PEER_AGENT !== '1' && e.healthStatus === 'ok'
  );

  const filteredGoals = effectiveGoals.filter((g) => {
    if (horizonFilter !== 'all' && g.horizon !== horizonFilter) return false;
    if (onlyStalled && g.runtimeHealth !== 'stalled') return false;
    return true;
  });
  const totalDoneCount = filteredGoals.filter((g) => g.status === 'done').length;

  const toggleShowDone = () => {
    setShowDone((prev) => {
      const next = !prev;
      setExpandedDoneSections({});
      return next;
    });
  };

  const handleSavePrinciples = async () => {
    if (!project) return;
    await api.updatePrinciples(project.id, principlesDraft);
    setEditingPrinciples(false);
    await refreshBoard();
    showToast('第一性原理已更新并同步至 PMO 上下文');
  };

  const handleExportMd = async () => {
    if (!project) return;
    await api.exportBoard(project.id);
    showToast('已单向导出看板快照至仓库 .cove/BOARD.md');
  };

  const handleCreateGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!project || !newTitle.trim()) return;
    await api.createGoal({
      projectId: project.id,
      title: newTitle.trim(),
      description: newDesc.trim(),
      horizon: newHorizon,
      acceptanceMode: newAcceptance,
    });
    setAddingGoal(false);
    setNewTitle('');
    setNewDesc('');
    await refreshBoard();
    showToast('新目标已加入看板');
  };

  const handleRunDeliveryGate = async (
    goal: Goal,
    dryRun = true,
    onStarted?: () => void
  ) => {
    if (!dryRun) {
      const confirmed = window.confirm(
        `确认对目标「${goal.title}」执行正式交付？\n\n通过 DB 拦截与红队审查后，将按项目配置执行 PR 推送/合并、发布与冒烟检查。`
      );
      if (!confirmed) return;
    }
    onStarted?.();
    setRunningDeliveryGoalId(goal.id);
    try {
      const run = await api.triggerDeliveryRun(goal.projectId, {
        goalId: goal.id,
        worktreeId: goal.worktreeId || undefined,
        dryRun,
      });
      await refreshBoard();
      if (run.stage === 'blocked') {
        showToast('交付门禁拦截到风险项，已生成拍板卡片');
      } else if (run.stage === 'failed') {
        showToast(run.smokeStatus || '交付门禁执行失败');
      } else {
        showToast(
          dryRun
            ? `门禁预检完成（阶段：${run.stage}）`
            : `正式交付完成（阶段：${run.stage}）`
        );
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '门禁执行失败');
    } finally {
      setRunningDeliveryGoalId(null);
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {worktreeCollisions.length > 0 && (
        <details className="shrink-0 px-6 py-2 text-sm text-amber-500">
          <summary>合流预警 · {worktreeCollisions.length} 个文件被多个工作树修改</summary>
          <ul className="max-h-28 overflow-auto">
            {worktreeCollisions.map(({ file, worktreeIds }) => (
              <li key={file}>{file}（{worktreeIds.map(id => worktrees.find(wt => wt.id === id)?.branchName ?? id).join('、')}）</li>
            ))}
          </ul>
        </details>
      )}
      {/* Header & First Principles Card */}
      <div className="shrink-0 border-b border-[var(--cw-border)] px-6 py-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-base font-semibold tracking-tight">项目看板</h1>
              <span className="rounded-full bg-blue-500/15 px-2 py-0.5 text-[10.5px] font-medium text-blue-400">
                {project?.name}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-[var(--cw-text-muted)]">
              运行态与实时信息流由 Daemon 心跳自动驱动，支持按「时间轴」「阶段」与「依赖拓扑」三视角巡检
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {/* Triple View Switcher */}
            <div className="flex items-center rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setBoardView('timeline')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 transition ${
                  boardView === 'timeline'
                    ? 'bg-blue-600 font-medium text-white shadow-xs'
                    : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                }`}
              >
                <ListTree className="h-3.5 w-3.5" />
                时间轴视图
              </button>
              <button
                type="button"
                onClick={() => setBoardView('kanban')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 transition ${
                  boardView === 'kanban'
                    ? 'bg-blue-600 font-medium text-white shadow-xs'
                    : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                }`}
              >
                <KanbanSquare className="h-3.5 w-3.5" />
                阶段看板
              </button>
              <button
                type="button"
                onClick={() => setBoardView('topology')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 transition ${
                  boardView === 'topology'
                    ? 'bg-blue-600 font-medium text-white shadow-xs'
                    : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                }`}
              >
                <GitBranch className="h-3.5 w-3.5" />
                依赖拓扑
              </button>
            </div>

            <button
              onClick={() => void handleExportMd()}
              className="flex items-center gap-1.5 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]"
            >
              <Download className="h-3.5 w-3.5" />
              导出 BOARD.md
            </button>
            <button
              onClick={() => setAddingGoal(true)}
              className="flex items-center gap-1.5 rounded-xl bg-blue-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
            >
              <Plus className="h-3.5 w-3.5" />
              新增目标
            </button>
          </div>
        </div>

        {/* First Principles Anchor Card */}
        <div className="cw-glass rounded-2xl p-4">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-blue-400">
              <Compass className="h-3.5 w-3.5" />
              项目第一性原理（不可动摇基准）
            </span>
            {editingPrinciples ? (
              <div className="flex items-center gap-1.5 text-xs">
                <button
                  onClick={() => setEditingPrinciples(false)}
                  className="rounded px-2 py-0.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                >
                  取消
                </button>
                <button
                  onClick={() => void handleSavePrinciples()}
                  className="inline-flex items-center gap-1 rounded bg-blue-600 px-2.5 py-0.5 text-white hover:bg-blue-500"
                >
                  <Check className="h-3 w-3" />
                  保存
                </button>
              </div>
            ) : (
              <button
                onClick={() => setEditingPrinciples(true)}
                className="inline-flex items-center gap-1 text-[11px] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]"
              >
                <Edit3 className="h-3 w-3" />
                编辑
              </button>
            )}
          </div>
          {editingPrinciples ? (
            <textarea
              rows={3}
              value={principlesDraft}
              onChange={(e) => setPrinciplesDraft(e.target.value)}
              className="w-full rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-bg)]/60 p-2.5 text-xs leading-relaxed outline-none"
            />
          ) : (
            <div>
              <div
                className={`relative whitespace-pre-wrap text-xs leading-relaxed text-[var(--cw-text-muted)] ${
                  principlesExpanded ? 'max-h-[50vh] overflow-y-auto pr-1' : 'max-h-[3.6em] overflow-hidden'
                }`}
              >
                {project?.firstPrinciples || '尚未填写项目第一性原理，点击右上角编辑。'}
                {!principlesExpanded && (project?.firstPrinciples?.length ?? 0) > 120 && (
                  <div className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t from-[var(--cw-surface)] to-transparent" />
                )}
              </div>
              {(project?.firstPrinciples?.length ?? 0) > 120 && (
                <button
                  type="button"
                  onClick={() => setPrinciplesExpanded((v) => !v)}
                  className="mt-1 inline-flex items-center gap-0.5 text-[11px] text-blue-400 hover:underline"
                >
                  {principlesExpanded ? '收起' : '展开全文'}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Co-op Room Active Banner & File Collision Alert */}
        {coopState && coopState.mode !== 'offline' && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3.5 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono font-semibold text-[var(--cw-text)]">
                {coopState.roomCode}
              </span>
              <span className="text-[var(--cw-text-muted)]">
                {isPeerBoardMode
                  ? `镜像显示房主「${coopState.hostName || 'Host'}」的项目看板 · 可直接认领任务并用本机引擎沙箱执行`
                  : `联机房间已开启（在线 ${coopState.peers.filter((p) => p.online).length} 人）· 远端补丁统一经本机 PMO 审核后合并`}
              </span>
              {coopState.collisions.length > 0 && (
                <span className="rounded-md bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-500">
                  重叠修改预警：{coopState.collisions.map((c) => c.filePath).join(', ')}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setCoopModalOpen(true)}
              className="rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]"
            >
              管理联机与算力
            </button>
          </div>
        )}

        {/* Filters */}
        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
          {(
            [
              { id: 'all', label: '全部阶段' },
              { id: 'near', label: '近期目标' },
              { id: 'mid', label: '中期目标' },
              { id: 'far', label: '远期目标' },
            ] as const
          ).map((h) => (
            <button
              key={h.id}
              onClick={() => setHorizonFilter(h.id)}
              className={`rounded-full px-3 py-1 transition ${
                horizonFilter === h.id
                  ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] ring-1 ring-[var(--cw-border-strong)]'
                  : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]'
              }`}
            >
              {h.label}
            </button>
          ))}
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            {totalDoneCount > 0 && (
              <button
                type="button"
                onClick={toggleShowDone}
                className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 transition ${
                  showDone
                    ? 'bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/35'
                    : 'bg-[var(--cw-surface)] text-[var(--cw-text-muted)] ring-1 ring-[var(--cw-border)] hover:text-[var(--cw-text)]'
                }`}
              >
                {showDone ? (
                  <Eye className="h-3 w-3" />
                ) : (
                  <EyeOff className="h-3 w-3 opacity-75" />
                )}
                <span>{showDone ? `显示已完成 (${totalDoneCount})` : `已收起已完成 (${totalDoneCount})`}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setOnlyStalled((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-full px-3 py-1 transition ${
                onlyStalled
                  ? 'bg-amber-500/20 text-amber-500 ring-1 ring-amber-400/40'
                  : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]'
              }`}
            >
              <AlertTriangle className="h-3 w-3" />
              仅看停滞告警
            </button>
          </div>
        </div>
      </div>

      {/* VIEW 1: TIMELINE ROADMAP VIEW (Near -> Mid -> Far + Live Heartbeat & Stream) */}
      {boardView === 'timeline' && (
        <div className="flex-1 overflow-y-auto px-6 py-5">
          <div className="mx-auto max-w-5xl space-y-8">
            {HORIZON_SECTIONS.filter(
              (sec) => horizonFilter === 'all' || horizonFilter === sec.id
            ).map((sec) => {
              const secGoals = filteredGoals.filter((g) => g.horizon === sec.id);
              const doneCount = secGoals.filter((g) => g.status === 'done').length;
              const sectionDoneOpen = showDone || Boolean(expandedDoneSections[sec.id]);
              const sortedSecGoals = [...secGoals].sort(
                (a, b) => getGoalUrgencyRank(a) - getGoalUrgencyRank(b)
              );
              const visibleSecGoals = sectionDoneOpen
                ? sortedSecGoals
                : sortedSecGoals.filter((g) => g.status !== 'done');
              return (
                <section key={sec.id} className="relative pl-6">
                  {/* Vertical Timeline Spine */}
                  <div
                    aria-hidden
                    className="absolute top-2 bottom-0 left-[9px] w-px bg-gradient-to-b from-blue-500/60 via-[var(--cw-border-strong)] to-transparent"
                  />
                  {/* Horizon Node */}
                  <div
                    className="absolute top-1.5 left-0 flex h-5 w-5 items-center justify-center rounded-full border border-[var(--cw-border-strong)] bg-[var(--cw-bg)]"
                  >
                    <span
                      className="h-2.5 w-2.5 rounded-full"
                      style={{
                        backgroundColor: sec.dotColor,
                        boxShadow: `0 0 10px ${sec.dotColor}88`,
                      }}
                    />
                  </div>

                  <div className="mb-3 flex items-baseline justify-between">
                    <div className="flex items-baseline gap-2.5">
                      <h2 className="text-sm font-semibold">{sec.label}</h2>
                      <span className="text-[11px] text-[var(--cw-text-faint)]">
                        {sec.subtitle}
                      </span>
                    </div>
                    <span className="text-[11px] font-medium text-[var(--cw-text-muted)]">
                      已完成 {doneCount} / {secGoals.length}
                    </span>
                  </div>

                  {secGoals.length === 0 ? (
                    <div className="rounded-2xl border border-dashed border-[var(--cw-border)] py-5 text-center text-xs text-[var(--cw-text-faint)]">
                      该时间段暂无排期目标
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {visibleSecGoals.map((g) => {
                        const isDone = g.status === 'done';
                        const assigned = g.assignedRoleId ? roleMap.get(g.assignedRoleId) : undefined;
                        const dec = pendingDecisionsByGoal.get(g.id);
                        const stageIdx = getStageIndex(g.status);
                        const isLiveWorking =
                          g.status === 'developing' ||
                          g.status === 'testing' ||
                          g.runtimeHealth === 'active' ||
                          g.runtimeHealth === 'stalled';
                        const liveActivity = goalActivityByGoalId[g.id];
                        const statusInfo = STATUS_BADGE[g.status] || STATUS_BADGE.not_started;
                        const { overviewSess, subSessions, runningRunBySession, stalledRunBySession } =
                          getGoalParticipants(g);
                        const leadRunning = Boolean(
                          (overviewSess &&
                            (overviewSess.status === 'running' ||
                              runningRunBySession.has(overviewSess.id))) ||
                            (g.runtimeHealth === 'active' && subSessions.length === 0)
                        );
                        const leadStalled = Boolean(
                          (overviewSess && stalledRunBySession.has(overviewSess.id)) ||
                            g.runtimeHealth === 'stalled'
                        );

                        return (
                          <div
                            key={g.id}
                            onClick={() => void openTaskCabin(g.id)}
                            title="点击直接进入该任务的 Lead 协作会话"
                            className={`cw-glass cursor-pointer rounded-2xl p-3.5 transition hover:border-[var(--cw-border-strong)] ${
                              isDone ? 'opacity-55 saturate-50 hover:opacity-90' : ''
                            }`}
                          >
                            <div className="flex flex-wrap items-start justify-between gap-3">
                              <div className="flex min-w-0 flex-1 items-start gap-3">
                                <div className="relative mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center">
                                  {(leadRunning || leadStalled) && (
                                    <span
                                      className={`cw-orbital-ring absolute inset-0 rounded-full border-2 ${
                                        leadStalled ? 'border-amber-400' : 'border-emerald-400'
                                      }`}
                                    />
                                  )}
                                  {assigned ? (
                                    <MascotAvatar
                                      avatarKey={assigned.avatarKey}
                                      accentColor={assigned.accentColor}
                                      size={36}
                                    />
                                  ) : (
                                    <div className="flex h-9 w-9 items-center justify-center rounded-full border border-dashed border-[var(--cw-border-strong)] text-[10px] text-[var(--cw-text-faint)]">
                                      待派
                                    </div>
                                  )}
                                </div>

                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <h3 className="text-[13.5px] font-semibold">{g.title}</h3>
                                    <span
                                      className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium ${statusInfo.cls}`}
                                    >
                                      {statusInfo.label}
                                    </span>
                                    {g.track === 'side' && (
                                      <span className="whitespace-nowrap rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-400">
                                        支线
                                      </span>
                                    )}
                                    {(g.staleStages?.length ?? 0) > 0 && (
                                      <span className="whitespace-nowrap rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-400">
                                        需复测
                                      </span>
                                    )}
                                    {coopAssignmentByGoal.get(g.id) && (
                                      <span className="whitespace-nowrap rounded-full border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-0.5 text-[10px] font-medium text-[var(--cw-text)]">
                                        {coopAssignmentByGoal.get(g.id)!.assigneeName} ·{' '}
                                        {coopAssignmentByGoal.get(g.id)!.engineName}{' '}
                                        {coopAssignmentByGoal.get(g.id)!.status === 'patch_ready'
                                          ? '（补丁待 PMO 审核）'
                                          : coopAssignmentByGoal.get(g.id)!.status === 'running'
                                            ? '（沙箱执行中）'
                                            : coopAssignmentByGoal.get(g.id)!.status === 'merged'
                                              ? '（已合入）'
                                              : coopAssignmentByGoal.get(g.id)!.status === 'node_offline'
                                                ? '（节点离线）'
                                                : ''}
                                      </span>
                                    )}
                                  </div>

                                  {/* Dynamic Multi-Genie Collaboration Status Bar */}
                                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                                    {assigned && (
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void openTaskCabin(g.id);
                                        }}
                                        title={`点击直达 Lead「${assigned.name}」会话`}
                                        className="inline-flex items-center gap-1.5 rounded-full border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-0.5 text-[11px] text-[var(--cw-text)] transition hover:border-[var(--cw-border-strong)]"
                                      >
                                        <span
                                          className={`h-1.5 w-1.5 rounded-full ${
                                            leadStalled
                                              ? 'bg-amber-400'
                                              : leadRunning
                                                ? 'animate-pulse bg-emerald-400'
                                                : 'bg-slate-400/60'
                                          }`}
                                        />
                                        <span>Lead · {assigned.name}</span>
                                        <span className="text-[10px] text-[var(--cw-text-faint)]">
                                          {leadStalled ? '停滞' : leadRunning ? '执行中' : '待命'}
                                        </span>
                                      </button>
                                    )}

                                    {subSessions.map((sub) => {
                                      const subRole = roleMap.get(sub.roleId);
                                      const subName =
                                        subRole?.name ||
                                        sub.title.split(' · ')[0]?.trim() ||
                                        '专才';
                                      const subRunning =
                                        sub.status === 'running' || runningRunBySession.has(sub.id);
                                      const subStalled = stalledRunBySession.has(sub.id);
                                      return (
                                        <button
                                          key={sub.id}
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            void selectSession(sub.id);
                                          }}
                                          title={`点击直达「${subName}」专属子会话`}
                                          className="inline-flex items-center gap-1.5 rounded-full border border-[var(--cw-border)] bg-[var(--cw-surface-hover)] px-2 py-0.5 text-[11px] text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]"
                                        >
                                          {subRole && (
                                            <MascotAvatar
                                              avatarKey={subRole.avatarKey}
                                              accentColor={subRole.accentColor}
                                              size={13}
                                            />
                                          )}
                                          <span
                                            className={`h-1.5 w-1.5 rounded-full ${
                                              subStalled
                                                ? 'bg-amber-400'
                                                : subRunning
                                                  ? 'animate-pulse bg-emerald-400'
                                                  : 'bg-slate-400/50'
                                            }`}
                                          />
                                          <span>{subName}</span>
                                          {!subRole && (
                                            <span className="text-[9.5px] text-amber-400">临时</span>
                                          )}
                                          <span className="text-[10px] text-[var(--cw-text-faint)]">
                                            {subStalled ? '停滞' : subRunning ? '执行中' : '待命'}
                                          </span>
                                        </button>
                                      );
                                    })}
                                  </div>

                                  {isLiveWorking && liveActivity && (
                                    <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-emerald-400">
                                      <Activity className="h-3 w-3 animate-pulse" />
                                      <span className="truncate">
                                        {liveActivity.label}
                                        {liveActivity.previewText
                                          ? ` · ${liveActivity.previewText}`
                                          : ''}
                                      </span>
                                    </div>
                                  )}
                                </div>
                              </div>

                              {/* Right Actions */}
                              <div className="flex shrink-0 items-center gap-1.5">
                                {isPeerBoardMode &&
                                  g.status !== 'done' &&
                                  !coopAssignmentByGoal.get(g.id) &&
                                  readyLocalEngine && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void api
                                          .claimCoopGoal(g.id, {
                                            engineId: readyLocalEngine.id,
                                          })
                                          .then(() => {
                                            void refreshCoopState();
                                            showToast(
                                              `已认领任务「${g.title}」，正在本机隔离沙箱调用 ${readyLocalEngine.name}`
                                            );
                                          })
                                          .catch((err) =>
                                            showToast(
                                              err instanceof Error ? err.message : '认领失败'
                                            )
                                          );
                                      }}
                                      className="whitespace-nowrap rounded-xl bg-[var(--cw-text)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--cw-bg)] transition hover:opacity-90"
                                    >
                                      认领并用 {readyLocalEngine.name} 执行
                                    </button>
                                  )}
                                {coopState?.mode === 'host' &&
                                  coopAssignmentByGoal.get(g.id)?.status === 'patch_ready' && (
                                    <>
                                      {coopAssignmentByGoal.get(g.id)?.worktreeId && (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            openWorktreeReview(
                                              coopAssignmentByGoal.get(g.id)!.worktreeId!,
                                              'diff'
                                            );
                                            setActiveNav('chat');
                                          }}
                                          className="inline-flex items-center gap-1 whitespace-nowrap rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]"
                                        >
                                          <GitBranch className="h-3 w-3" />
                                          <span>审阅 Diff</span>
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          void api
                                            .mergeCoopGoal(g.id)
                                            .then((res) => {
                                              void refreshBoard();
                                              void refreshCoopState();
                                              showToast(
                                                `PMO 审核合入成功：已合并至 ${res.targetBranch} (${res.commitSha})`
                                              );
                                            })
                                            .catch((err) =>
                                              showToast(
                                                err instanceof Error ? err.message : '合并失败'
                                              )
                                            );
                                        }}
                                        className="inline-flex items-center gap-1 whitespace-nowrap rounded-xl bg-emerald-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-emerald-500"
                                      >
                                        <GitMerge className="h-3 w-3" />
                                        <span>PMO 合并</span>
                                      </button>
                                    </>
                                  )}
                                {dec && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setActiveDecisionModal(dec);
                                    }}
                                    className="whitespace-nowrap rounded-xl bg-amber-500/20 px-2.5 py-1.5 text-xs font-medium text-amber-500 transition hover:bg-amber-500/30"
                                  >
                                    去拍板
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSelectedGoal(g);
                                  }}
                                  title="查看详细任务单、事实胶囊与协同编排"
                                  className="inline-flex items-center gap-1 whitespace-nowrap rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2.5 py-1.5 text-[11px] text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]"
                                >
                                  <FileText className="h-3 w-3" />
                                  任务单
                                </button>
                                <button
                                  type="button"
                                  disabled={runningDeliveryGoalId === g.id}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleRunDeliveryGate(g, true);
                                  }}
                                  title="运行 DB 破坏性扫描与红队审查预检"
                                  className="inline-flex items-center gap-1 whitespace-nowrap rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2.5 py-1.5 text-[11px] text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]"
                                >
                                  <Rocket
                                    className={`h-3 w-3 ${
                                      runningDeliveryGoalId === g.id ? 'animate-spin' : ''
                                    }`}
                                  />
                                  门禁
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      {!showDone && doneCount > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedDoneSections((prev) => ({
                              ...prev,
                              [sec.id]: !prev[sec.id],
                            }))
                          }
                          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-[var(--cw-border)] py-2 text-[11px] text-[var(--cw-text-faint)] transition hover:text-[var(--cw-text-muted)]"
                        >
                          {sectionDoneOpen ? (
                            <ChevronDown className="h-3 w-3" />
                          ) : (
                            <ChevronRight className="h-3 w-3" />
                          )}
                          <CheckCircle2 className="h-3 w-3 text-emerald-400/70" />
                          {sectionDoneOpen ? '收起已完成' : `展开 ${doneCount} 项已完成`}
                        </button>
                      )}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        </div>
      )}

      {/* VIEW 2: STAGE KANBAN VIEW */}
      {boardView === 'kanban' && (
        <div className="flex-1 overflow-x-auto overflow-y-auto px-6 py-5">
          <div className="grid min-w-[1260px] grid-cols-6 gap-3.5">
            {LANES.map((lane) => {
              const laneGoals = filteredGoals.filter((g) => lane.statuses.includes(g.status));
              if (lane.id === 'done' && !showDone) {
                return (
                  <button
                    key={lane.id}
                    type="button"
                    onClick={toggleShowDone}
                    className="cw-glass flex flex-col items-center gap-2 rounded-2xl p-3 text-[11px] text-[var(--cw-text-faint)] opacity-70 transition hover:opacity-100"
                  >
                    <CheckCircle2 className="h-4 w-4 text-emerald-400/70" />
                    <span>已完成 {laneGoals.length}</span>
                    <span>点击展开</span>
                  </button>
                );
              }
              return (
                <div
                  key={lane.id}
                  className="cw-glass flex flex-col rounded-2xl p-3"
                >
                  <div className="mb-3 flex items-center justify-between px-1">
                    <span className={`text-xs font-semibold ${lane.accent}`}>{lane.label}</span>
                    <span className="rounded-full bg-[var(--cw-surface-hover)] px-1.5 py-0.5 text-[10px] text-[var(--cw-text-muted)]">
                      {laneGoals.length}
                    </span>
                  </div>

                  <div className="space-y-2.5">
                    {laneGoals.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-[var(--cw-border)] py-6 text-center text-[11px] text-[var(--cw-text-faint)]">
                        暂无
                      </div>
                    ) : (
                      laneGoals.map((g) => {
                        const assigned = g.assignedRoleId ? roleMap.get(g.assignedRoleId) : undefined;
                        const dec = pendingDecisionsByGoal.get(g.id);
                        return (
                          <div
                            key={g.id}
                            onClick={() => void openTaskCabin(g.id)}
                            title="点击直达该任务的 Lead 会话"
                            className={`cursor-pointer rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/45 p-3 transition hover:border-[var(--cw-border-strong)] ${
                              g.status === 'done' ? 'opacity-55 saturate-50 hover:opacity-90' : ''
                            }`}
                          >
                            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1 text-[10px]">
                              <span className="whitespace-nowrap rounded bg-[var(--cw-surface-hover)] px-1.5 py-0.5 text-[var(--cw-text-muted)]">
                                {HORIZON_LABEL[g.horizon]}
                              </span>
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSelectedGoal(g);
                                  }}
                                  className="rounded px-1.5 py-0.5 text-[10px] text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                                >
                                  任务单
                                </button>
                                {g.runtimeHealth === 'active' && (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-1.5 py-0.5 font-medium text-emerald-400">
                                    <Activity className="h-2.5 w-2.5 animate-pulse" />
                                    运行中
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="text-[12.5px] leading-snug font-medium">{g.title}</div>

                            <div className="mt-2.5 flex items-center justify-between gap-1.5 pt-1">
                              {assigned ? (
                                <span className="inline-flex min-w-0 items-center gap-1 text-[11px] text-[var(--cw-text-muted)]">
                                  <MascotAvatar
                                    avatarKey={assigned.avatarKey}
                                    accentColor={assigned.accentColor}
                                    size={18}
                                  />
                                  <span className="truncate whitespace-nowrap">{assigned.name}</span>
                                </span>
                              ) : (
                                <span className="whitespace-nowrap text-[10.5px] text-[var(--cw-text-faint)]">
                                  未指派
                                </span>
                              )}

                              {dec && (
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setActiveDecisionModal(dec);
                                  }}
                                  className="shrink-0 whitespace-nowrap rounded-lg bg-amber-500/20 px-2 py-0.5 text-[10.5px] font-medium text-amber-500 hover:bg-amber-500/30"
                                >
                                  去拍板
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* VIEW 3: WAVE DAG & GENIE SWIMLANE TOPOLOGY VIEW */}
      {boardView === 'topology' && (
        <DependencyWaveView
          goals={showDone ? filteredGoals : filteredGoals.filter((g) => g.status !== 'done')}
          dependencies={dependencies}
          roles={roles}
          onOpenTaskCabin={(goalId) => void openTaskCabin(goalId)}
          onOpenTaskSheet={(goal) => {
            setNewDepFromId('');
            setSelectedGoal(goal);
          }}
        />
      )}

      {/* New Goal Modal */}
      {addingGoal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm">
          <form
            onSubmit={handleCreateGoal}
            className="cw-glass cw-modal-pop w-full max-w-md rounded-2xl p-5 shadow-2xl"
          >
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-sm font-semibold">新增看板目标</h3>
              <button type="button" onClick={() => setAddingGoal(false)}>
                <X className="h-4 w-4 text-[var(--cw-text-muted)]" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block text-[var(--cw-text-muted)]">目标名称（人话概括）</label>
                <input
                  required
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="例如：支持飞书卡片远程审批"
                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[var(--cw-text-muted)]">目标说明与验收标准</label>
                <textarea
                  rows={3}
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 outline-none"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-[var(--cw-text-muted)]">时间阶段</label>
                  <GlassSelect
                    className="w-full"
                    value={newHorizon}
                    onChange={(v) => setNewHorizon(v as GoalHorizon)}
                    options={[
                      { value: 'near', label: '近期目标', dotColor: '#3b82f6' },
                      { value: 'mid', label: '中期目标', dotColor: '#8b5cf6' },
                      { value: 'far', label: '远期目标', dotColor: '#06b6d4' },
                    ]}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[var(--cw-text-muted)]">验收模式</label>
                  <GlassSelect
                    className="w-full"
                    value={newAcceptance}
                    onChange={(v) => setNewAcceptance(v as AcceptanceMode)}
                    options={[
                      { value: 'ai_auto', label: 'AI 自动验收' },
                      { value: 'human', label: '我亲自验收' },
                    ]}
                  />
                </div>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setAddingGoal(false)}
                className="rounded-lg px-3 py-1.5 text-xs text-[var(--cw-text-muted)]"
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded-xl bg-blue-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
              >
                创建
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Goal Task Sheet Modal */}
      {selectedGoal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm">
          <div className="cw-glass cw-modal-pop max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-2xl p-5 text-xs shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <FileText className="h-4 w-4 text-blue-400" />
                <h3 className="text-sm font-semibold">{selectedGoal.title}</h3>
              </div>
              <button onClick={() => setSelectedGoal(null)}>
                <X className="h-4 w-4 text-[var(--cw-text-muted)]" />
              </button>
            </div>

            {/* Collapsible Detailed Description */}
            <div className="mb-4 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3">
              <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-[var(--cw-text-muted)]">
                <span>任务单描述</span>
                {(selectedGoal.description?.length || 0) > 120 && (
                  <button
                    type="button"
                    onClick={() => setSelectedDescExpanded((v) => !v)}
                    className="text-blue-400 hover:underline"
                  >
                    {selectedDescExpanded ? '收起' : '展开全文'}
                  </button>
                )}
              </div>
              <p
                className={`leading-relaxed text-[var(--cw-text)] ${
                  selectedDescExpanded ? '' : 'line-clamp-3'
                }`}
              >
                {selectedGoal.description || '暂无详细说明'}
              </p>
            </div>

            {/* Participating Genies & Direct Session Jump */}
            {(() => {
              const { subSessions, runningRunBySession } = getGoalParticipants(selectedGoal);
              if (subSessions.length === 0) return null;
              return (
                <div className="mb-4 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3">
                  <div className="mb-2 text-[11px] font-medium text-[var(--cw-text-muted)]">
                    参与 Genie 与实时状态（点击直达对话）
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {subSessions.map((sub) => {
                      const subRole = roleMap.get(sub.roleId);
                      const subName =
                        subRole?.name || sub.title.split(' · ')[0]?.trim() || '专才';
                      const running = sub.status === 'running' || runningRunBySession.has(sub.id);
                      return (
                        <button
                          key={sub.id}
                          type="button"
                          onClick={() => {
                            setSelectedGoal(null);
                            void selectSession(sub.id);
                          }}
                          className="inline-flex items-center gap-1.5 rounded-full border border-[var(--cw-border)] bg-[var(--cw-surface-hover)] px-2.5 py-1 text-[11px] text-[var(--cw-text)] hover:border-[var(--cw-border-strong)]"
                        >
                          <span
                            className={`h-1.5 w-1.5 rounded-full ${
                              running ? 'animate-pulse bg-emerald-400' : 'bg-slate-400/60'
                            }`}
                          />
                          <span>{subName}</span>
                          <span className="text-[10px] text-[var(--cw-text-faint)]">
                            {running ? '执行中' : '待命'}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {/* Context Capsule Summary */}
            {selectedCapsule &&
              (selectedCapsule.factsLayer ||
                selectedCapsule.fileMap.length > 0 ||
                selectedCapsule.verifiedCommands.length > 0) && (
                <div className="mb-4 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3">
                  <div className="mb-1.5 text-[11px] font-medium text-[var(--cw-text-muted)]">
                    任务共享上下文胶囊（事实层）
                  </div>
                  {selectedCapsule.factsLayer && (
                    <p className="mb-2 whitespace-pre-wrap text-[11px] leading-relaxed text-[var(--cw-text)]">
                      {selectedCapsule.factsLayer}
                    </p>
                  )}
                  {selectedCapsule.fileMap.length > 0 && (
                    <div className="text-[10.5px] text-[var(--cw-text-muted)]">
                      关键文件：{selectedCapsule.fileMap.join(', ')}
                    </div>
                  )}
                  {selectedCapsule.verifiedCommands.length > 0 && (
                    <div className="mt-1 text-[10.5px] text-emerald-400">
                      已验证：{selectedCapsule.verifiedCommands.join(' ; ')}
                    </div>
                  )}
                </div>
              )}
            {/* Assessment, Deliverables, Acceptance Criteria & Checkpoints */}
            {(selectedGoal.assessment ||
              (selectedGoal.deliverables?.length ?? 0) > 0 ||
              (selectedGoal.acceptanceCriteria?.length ?? 0) > 0 ||
              (selectedGoal.checkpoints?.length ?? 0) > 0) && (
              <div className="mb-4 space-y-2.5 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-medium text-[var(--cw-text-muted)]">
                  <span>任务契约与验收标准</span>
                  <div className="flex items-center gap-1.5">
                    <span className="rounded bg-[var(--cw-surface-hover)] px-1.5 py-0.5 font-mono text-[10px]">
                      P{selectedGoal.priority}
                    </span>
                    {selectedGoal.assessment?.complexity && (
                      <span className="rounded bg-blue-500/15 px-1.5 py-0.5 font-mono text-[10px] text-blue-400">
                        体量 {selectedGoal.assessment.complexity}
                      </span>
                    )}
                    {selectedGoal.assessment?.collabMode && (
                      <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] text-violet-400">
                        {selectedGoal.assessment.collabMode}
                      </span>
                    )}
                  </div>
                </div>

                {selectedGoal.assessment?.priorityReason && (
                  <div className="text-[11px] text-[var(--cw-text-muted)]">
                    优先级依据：{selectedGoal.assessment.priorityReason}
                  </div>
                )}

                {(selectedGoal.deliverables?.length ?? 0) > 0 && (
                  <div>
                    <div className="mb-1 text-[10.5px] font-medium text-[var(--cw-text-faint)]">
                      交付目标
                    </div>
                    <ul className="list-disc space-y-0.5 pl-4 text-[11px]">
                      {selectedGoal.deliverables!.map((d, idx) => (
                        <li key={idx}>{d}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {(selectedGoal.acceptanceCriteria?.length ?? 0) > 0 && (
                  <div>
                    <div className="mb-1 text-[10.5px] font-medium text-[var(--cw-text-faint)]">
                      验收标准
                    </div>
                    <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-emerald-400/90">
                      {selectedGoal.acceptanceCriteria!.map((c, idx) => (
                        <li key={idx}>{c}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {(selectedGoal.checkpoints?.length ?? 0) > 0 && (
                  <div>
                    <div className="mb-1 text-[10.5px] font-medium text-[var(--cw-text-faint)]">
                      检查点（点击切换状态）
                    </div>
                    <div className="space-y-1">
                      {selectedGoal.checkpoints!.map((cp) => (
                        <button
                          key={cp.id}
                          type="button"
                          onClick={async () => {
                            const nextStatus: GoalCheckpointStatus =
                              cp.status === 'passed' ? 'pending' : 'passed';
                            const nextCheckpoints = (selectedGoal.checkpoints || []).map((item) =>
                              item.id === cp.id ? { ...item, status: nextStatus } : item
                            );
                            const updated = await api.updateGoal(selectedGoal.id, {
                              checkpoints: nextCheckpoints,
                            });
                            setSelectedGoal(updated);
                            await refreshBoard();
                          }}
                          className="flex w-full items-center justify-between rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/40 px-2.5 py-1 text-left text-[11px] hover:border-[var(--cw-border-strong)]"
                        >
                          <span className="flex items-center gap-1.5">
                            <span
                              className={`inline-block h-2 w-2 rounded-full ${
                                cp.status === 'passed'
                                  ? 'bg-emerald-400'
                                  : cp.status === 'blocked'
                                    ? 'bg-rose-400'
                                    : 'bg-slate-400'
                              }`}
                            />
                            <span className={cp.status === 'passed' ? 'line-through opacity-70' : ''}>
                              {cp.label}
                            </span>
                          </span>
                          <span className="text-[10px] text-[var(--cw-text-faint)]">
                            {cp.stage || cp.status}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Upstream & Downstream Dependencies */}
            {(() => {
              const goalTitleMap = new Map(goals.map((g) => [g.id, g.title]));
              const upstream = dependencies.filter((d) => d.toGoalId === selectedGoal.id);
              const downstream = dependencies.filter((d) => d.fromGoalId === selectedGoal.id);
              const candidateGoals = goals.filter(
                (g) =>
                  g.id !== selectedGoal.id &&
                  !upstream.some((d) => d.fromGoalId === g.id)
              );

              return (
                <div className="mb-4 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3">
                  <div className="mb-2 flex items-center justify-between text-[11px] font-medium text-[var(--cw-text-muted)]">
                    <span>前置 / 下游依赖关系</span>
                    <span className="text-[10px] text-[var(--cw-text-faint)]">
                      前置 {upstream.length} · 下游 {downstream.length}
                    </span>
                  </div>

                  {upstream.length > 0 && (
                    <div className="mb-2 space-y-1">
                      {upstream.map((dep) => (
                        <div
                          key={dep.id}
                          className="flex items-center justify-between rounded-lg bg-[var(--cw-bg)]/45 px-2.5 py-1 text-[11px]"
                        >
                          <span className="truncate">
                            <span className="mr-1.5 rounded bg-rose-500/15 px-1 py-0.5 text-[9.5px] text-rose-400">
                              {dep.kind === 'blocks' ? '前置阻塞' : '关联'}
                            </span>
                            {goalTitleMap.get(dep.fromGoalId) || dep.fromGoalId}
                          </span>
                          <button
                            type="button"
                            onClick={async () => {
                              await api.deleteDependency(dep.id);
                              await refreshBoard();
                              showToast('已移除依赖');
                            }}
                            className="ml-2 shrink-0 text-[var(--cw-text-faint)] hover:text-rose-400"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {candidateGoals.length > 0 && (
                    <div className="flex items-center gap-1.5">
                      <GlassSelect
                        className="min-w-0 flex-1"
                        size="sm"
                        value={newDepFromId}
                        onChange={setNewDepFromId}
                        placeholder="选择前置依赖任务..."
                        options={[
                          { value: '', label: '选择前置依赖任务...' },
                          ...candidateGoals.map((cg) => ({
                            value: cg.id,
                            label: cg.title,
                          })),
                        ]}
                      />
                      <GlassSelect
                        className="w-24 shrink-0"
                        size="sm"
                        value={newDepKind}
                        onChange={(v) => setNewDepKind(v as GoalDependencyKind)}
                        options={[
                          { value: 'blocks', label: '阻塞' },
                          { value: 'relates', label: '关联' },
                        ]}
                      />
                      <button
                        type="button"
                        disabled={!newDepFromId}
                        onClick={async () => {
                          if (!newDepFromId) return;
                          try {
                            await api.createDependency({
                              projectId: selectedGoal.projectId,
                              fromGoalId: newDepFromId,
                              toGoalId: selectedGoal.id,
                              kind: newDepKind,
                            });
                            setNewDepFromId('');
                            await refreshBoard();
                            showToast('已添加前置依赖');
                          } catch (err) {
                            showToast(err instanceof Error ? err.message : '添加依赖失败');
                          }
                        }}
                        className="shrink-0 rounded-lg bg-blue-600 px-2.5 py-1.5 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-40"
                      >
                        添加
                      </button>
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-[var(--cw-text-muted)]">当前阶段状态</label>
                <GlassSelect
                  className="w-full"
                  value={selectedGoal.status}
                  onChange={async (val) => {
                    const updated = await api.updateGoal(selectedGoal.id, {
                      status: val as GoalStatus,
                    });
                    setSelectedGoal(updated);
                    await refreshBoard();
                  }}
                  options={[
                    { value: 'not_started', label: '尚未开始' },
                    { value: 'developing', label: '正在开发' },
                    { value: 'awaiting_test', label: '等待测试' },
                    { value: 'testing', label: '正在测试' },
                    { value: 'awaiting_acceptance', label: '等待验收' },
                    { value: 'needs_decision', label: '需要我决策' },
                    { value: 'done', label: '已完成' },
                  ]}
                />
              </div>
              <div>
                <label className="mb-1 block text-[var(--cw-text-muted)]">默认负责 Genie</label>
                <GlassSelect
                  className="w-full"
                  value={selectedGoal.assignedRoleId || ''}
                  onChange={async (val) => {
                    const updated = await api.updateGoal(selectedGoal.id, {
                      assignedRoleId: val || null,
                    });
                    setSelectedGoal(updated);
                    await refreshBoard();
                  }}
                  options={[
                    { value: '', label: '暂未指派' },
                    ...roles.map((r) => ({
                      value: r.id,
                      label: r.name,
                      icon: (
                        <MascotAvatar
                          avatarKey={r.avatarKey}
                          accentColor={r.accentColor}
                          size={16}
                        />
                      ),
                    })),
                  ]}
                />
              </div>
            </div>

            {/* 4-Stage Multi-Genie Collaboration Pipeline */}
            <div className="mt-4 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-medium text-[var(--cw-text)]">
                  分阶段协作 Genie（时间轴接力流水线）
                </span>
                <span className="text-[10.5px] text-[var(--cw-text-faint)]">
                  不同阶段可指派不同 Genie 协同
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                {COLLAB_STAGES.map((stage) => (
                  <div key={stage.key}>
                    <label className="mb-1 block text-[10.5px] text-[var(--cw-text-muted)]">
                      {stage.label}
                    </label>
                    <GlassSelect
                      className="w-full"
                      size="sm"
                      value={selectedGoal.stageAssignments?.[stage.key] || ''}
                      onChange={async (val) => {
                        const nextStages = {
                          ...(selectedGoal.stageAssignments || {}),
                          [stage.key]: val || null,
                        };
                        const updated = await api.updateGoal(selectedGoal.id, {
                          stageAssignments: nextStages,
                        });
                        setSelectedGoal(updated);
                        await refreshBoard();
                      }}
                      options={[
                        { value: '', label: '沿用默认 / 待定' },
                        ...roles.map((r) => ({
                          value: r.id,
                          label: r.name,
                          icon: (
                            <MascotAvatar
                              avatarKey={r.avatarKey}
                              accentColor={r.accentColor}
                              size={14}
                            />
                          ),
                        })),
                      ]}
                    />
                  </div>
                ))}
              </div>
            </div>
            <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--cw-border)] pt-3">
              <div className="flex items-center gap-2">
                <button
                  onClick={async () => {
                    await useCoveStore.getState().openTaskCabin(selectedGoal.id);
                    setSelectedGoal(null);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-3.5 py-1.5 font-medium text-white hover:bg-blue-500"
                >
                  <MessageSquarePlus className="h-3.5 w-3.5" />
                  进入任务协作舱
                </button>
                <button
                  onClick={() => {
                    void handleRunDeliveryGate(selectedGoal, true);
                    setSelectedGoal(null);
                    setActiveNav('delivery');
                  }}
                  className="inline-flex items-center gap-1 rounded-xl border border-[var(--cw-border)] px-3 py-1.5 text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]"
                >
                  <Rocket className="h-3.5 w-3.5" />
                  门禁预检
                </button>
                <button
                  onClick={() => {
                    void handleRunDeliveryGate(selectedGoal, false, () => {
                      setSelectedGoal(null);
                      setActiveNav('delivery');
                    });
                  }}
                  className="inline-flex items-center gap-1 rounded-xl border border-indigo-500/40 bg-indigo-500/15 px-3 py-1.5 text-indigo-300 hover:bg-indigo-500/25"
                >
                  <Rocket className="h-3.5 w-3.5" />
                  正式交付
                </button>
              </div>
              {selectedGoal.status !== 'done' && (
                <button
                  onClick={async () => {
                    await api.updateGoal(selectedGoal.id, { status: 'done' });
                    await refreshBoard();
                    setSelectedGoal(null);
                    showToast('目标已验收通过');
                  }}
                  className="inline-flex items-center gap-1 rounded-xl border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-emerald-400 hover:bg-emerald-500/25"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  验收通过
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
