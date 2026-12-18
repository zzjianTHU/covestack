import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  FileCode2,
  GitBranch,
  Inbox,
  KanbanSquare,
  Layers,
  MessageSquare,
  Terminal,
  Users,
} from 'lucide-react';
import type {
  GoalCommsGraph,
  GoalHorizon,
  GoalStatus,
  Session,
  TaskContextCapsule,
} from '@coveworker/shared';
import { api } from '../lib/api';
import { partitionGoalSubagents } from '../lib/goalOrder';
import { useCoveStore } from '../store/useCoveStore';
import { GoalCollabGraph } from './GoalCollabGraph';
import { GoalStatusIcon } from './GoalStatusIcon';
import { MascotAvatar } from './MascotAvatar';

const STATUS_META: Record<GoalStatus, { label: string; cls: string }> = {
  not_started: { label: '未开始', cls: 'bg-slate-500/15 text-slate-400' },
  developing: { label: '推进中', cls: 'bg-blue-500/15 text-blue-400' },
  awaiting_test: { label: '待测试', cls: 'bg-cyan-500/15 text-cyan-400' },
  testing: { label: '测试中', cls: 'bg-cyan-500/15 text-cyan-400' },
  awaiting_acceptance: { label: '待验收', cls: 'bg-violet-500/15 text-violet-400' },
  needs_decision: { label: '待拍板', cls: 'bg-amber-500/20 text-amber-400' },
  done: { label: '已完成', cls: 'bg-emerald-500/15 text-emerald-400' },
};

const HORIZON_LABELS: Record<GoalHorizon, string> = {
  near: '近期目标',
  mid: '中期目标',
  far: '远期目标',
};

function formatTimeAgo(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m 前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h 前`;
  return `${Math.floor(diffHr / 24)}d 前`;
}

export const GoalStatusView: React.FC<{ goalId: string }> = ({ goalId }) => {
  const {
    goals,
    sessions,
    roles,
    activeRuns,
    worktrees,
    decisions,
    reportsBySession,
    goalActivityByGoalId,
    selectSession,
    openPmoConsole,
    openTaskCabin,
    setActiveNav,
    setActiveDecisionModal,
  } = useCoveStore();

  const [capsule, setCapsule] = useState<Pick<
    TaskContextCapsule,
    'factsLayer' | 'handoffLayer' | 'fileMap' | 'verifiedCommands' | 'updatedAt'
  > | null>(null);
  const [commsGraph, setCommsGraph] = useState<GoalCommsGraph | null>(null);
  const [commsLoading, setCommsLoading] = useState(false);
  const [commsNonce, setCommsNonce] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [capsuleOpen, setCapsuleOpen] = useState(false);

  const goal = goals.find((g) => g.id === goalId);
  const primaryPmo = sessions.find((s) => s.pmoRole === 'primary');
  const goalSubs = sessions.filter(
    (s) => s.goalId === goalId && s.pmoRole === 'task_genie' && !s.archived
  );
  const runningRunSessionIds = useMemo(
    () =>
      new Set(
        activeRuns
          .filter((r) => r.goalId === goalId && (r.status === 'running' || r.status === 'queued'))
          .map((r) => r.sessionId)
      ),
    [activeRuns, goalId]
  );
  const workingSubs = goalSubs.filter(
    (s) => s.status === 'running' || runningRunSessionIds.has(s.id)
  );
  const goalReports = primaryPmo
    ? (reportsBySession[primaryPmo.id] || []).filter((r) => r.goalId === goalId).slice(0, 8)
    : [];
  const liveActivity = goalActivityByGoalId[goalId];
  const commsRefreshKey = `${goalId}:${commsNonce}:${goalSubs.length}:${workingSubs.length}:${goalReports.length}:${
    goalSubs.map((s) => `${s.id}@${s.updatedAt}`).join(',')
  }`;

  useEffect(() => {
    let cancelled = false;
    setCapsule(null);
    setCommsGraph(null);
    setHistoryOpen(false);
    setCapsuleOpen(false);
    if (!goalId) return;
    void api
      .getTaskCapsule(goalId)
      .then((c) => {
        if (!cancelled) setCapsule(c);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [goalId]);

  useEffect(() => {
    if (!goalId) return;
    let cancelled = false;
    setCommsLoading((prev) => prev || !commsGraph || commsGraph.goalId !== goalId);
    const timer = window.setTimeout(() => {
      void api
        .getGoalComms(goalId)
        .then((g) => {
          if (!cancelled) setCommsGraph(g);
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setCommsLoading(false);
        });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [goalId, commsRefreshKey]);

  const fallbackCommsGraph = useMemo<GoalCommsGraph>(() => {
    const rMap = new Map(roles.map((r) => [r.id, r]));
    const nodes: GoalCommsGraph['nodes'] = [];
    const events: GoalCommsGraph['events'] = [];

    if (primaryPmo) {
      const pmoRole = rMap.get(primaryPmo.roleId);
      nodes.push({
        sessionId: primaryPmo.id,
        roleId: primaryPmo.roleId,
        roleName: pmoRole?.name || '项目经理',
        avatarKey: pmoRole?.avatarKey || 'pmo',
        accentColor: pmoRole?.accentColor || '#f59e0b',
        pmoRole: primaryPmo.pmoRole,
        title: primaryPmo.title,
        status: runningRunSessionIds.has(primaryPmo.id) ? 'running' : primaryPmo.status,
        archived: primaryPmo.archived,
        parentSessionId: null,
        spawnDepth: 0,
        isPrimaryPmo: true,
      });
    }

    // Group goal specialists (including archived ones so past participants appear softly) by roleId
    const allGoalGenies = sessions.filter(
      (s) => s.goalId === goalId && s.pmoRole === 'task_genie'
    );
    const byRole = new Map<string, Session[]>();
    for (const sub of allGoalGenies) {
      const k = sub.roleId || sub.title.split(' · ')[0]?.trim() || sub.id;
      const list = byRole.get(k);
      if (list) list.push(sub);
      else byRole.set(k, [sub]);
    }
    const subToRep = new Map<string, string>();
    for (const list of byRole.values()) {
      const sorted = [...list].sort((a, b) => {
        const aRun = a.status === 'running' || runningRunSessionIds.has(a.id) ? 1 : 0;
        const bRun = b.status === 'running' || runningRunSessionIds.has(b.id) ? 1 : 0;
        if (aRun !== bRun) return bRun - aRun;
        return (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt);
      });
      const rep = sorted[0];
      for (const s of list) subToRep.set(s.id, rep.id);
      const role = rMap.get(rep.roleId);
      const anyRunning = list.some((s) => s.status === 'running' || runningRunSessionIds.has(s.id));
      nodes.push({
        sessionId: rep.id,
        roleId: rep.roleId,
        roleName: role?.name || rep.title.split(' · ')[0]?.trim() || '专才',
        avatarKey: role?.avatarKey || 'backend',
        accentColor: role?.accentColor || '#38bdf8',
        pmoRole: rep.pmoRole,
        title: rep.title,
        status: anyRunning ? 'running' : rep.status,
        archived: list.every((s) => s.archived),
        parentSessionId: rep.parentSessionId ?? primaryPmo?.id ?? null,
        spawnDepth: rep.spawnDepth ?? 1,
        isPrimaryPmo: false,
        sessionCount: list.length,
      });
      const parentId =
        rep.parentSessionId && subToRep.has(rep.parentSessionId)
          ? subToRep.get(rep.parentSessionId)
          : primaryPmo?.id;
      if (parentId && parentId !== rep.id) {
        events.push({
          id: `fallback-spawn-${rep.id}`,
          fromSessionId: parentId,
          toSessionId: rep.id,
          kind: 'spawn',
          label: '派发协同',
          summary: rep.title,
          createdAt: rep.createdAt,
        });
      }
    }

    const nodeIds = new Set(nodes.map((n) => n.sessionId));
    for (const rep of goalReports) {
      const fromId = rep.sourceSessionId ? (subToRep.get(rep.sourceSessionId) ?? rep.sourceSessionId) : null;
      const toId = rep.targetSessionId ? (subToRep.get(rep.targetSessionId) ?? rep.targetSessionId) : null;
      if (fromId && toId && nodeIds.has(fromId) && nodeIds.has(toId) && fromId !== toId) {
        events.push({
          id: `fallback-rep-${rep.id}`,
          fromSessionId: fromId,
          toSessionId: toId,
          kind:
            rep.kind === 'blocker' || rep.kind === 'error'
              ? rep.kind
              : 'completion',
          label:
            rep.kind === 'blocker'
              ? '上报阻断'
              : rep.kind === 'error'
                ? '执行异常'
                : '交付汇报',
          summary: rep.summary || rep.title,
          createdAt: rep.createdAt,
        });
      }
    }

    events.sort((a, b) => a.createdAt - b.createdAt);
    return { goalId, nodes, events };
  }, [goalId, roles, primaryPmo, sessions, goalReports, runningRunSessionIds]);

  const liveCommsGraph = useMemo<GoalCommsGraph | null>(() => {
    if (!commsGraph || commsGraph.goalId !== goalId) return fallbackCommsGraph;
    const sessMap = new Map(sessions.map((s) => [s.id, s]));
    const runningRolesInGoal = new Set(
      goalSubs
        .filter((s) => s.status === 'running' || runningRunSessionIds.has(s.id))
        .map((s) => s.roleId)
    );
    return {
      ...commsGraph,
      nodes: commsGraph.nodes.map((node) => {
        const liveSess = sessMap.get(node.sessionId);
        const isRunning =
          runningRunSessionIds.has(node.sessionId) ||
          liveSess?.status === 'running' ||
          (!node.isPrimaryPmo && runningRolesInGoal.has(node.roleId));
        return {
          ...node,
          status: isRunning ? 'running' : liveSess?.status ?? node.status,
          archived: liveSess?.archived ?? node.archived,
        };
      }),
    };
  }, [commsGraph, fallbackCommsGraph, goalId, goalSubs, sessions, runningRunSessionIds]);

  if (!goal) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-8 text-xs text-[var(--cw-text-faint)]">
        <p>该任务不存在或已删除</p>
        <button
          type="button"
          onClick={() => void openPmoConsole()}
          className="mt-3 rounded-full bg-[var(--cw-surface-hover)] px-3.5 py-1.5 text-[var(--cw-text)] hover:bg-[var(--cw-surface-strong)]"
        >
          返回 PMO 指挥台
        </button>
      </div>
    );
  }

  const roleMap = new Map(roles.map((r) => [r.id, r]));
  const directOverviewSess = sessions.find(
    (s) =>
      s.goalId === goal.id &&
      s.pmoRole === 'task_overview' &&
      !s.archived &&
      (s.tokenUsed > 0 || Boolean(s.externalSessionId) || s.status === 'running')
  );
  const { primarySubs, olderSubs, nestedByParentId } = partitionGoalSubagents(
    goalSubs,
    undefined,
    runningRunSessionIds
  );

  const isAnyWorking = workingSubs.length > 0 || goal.runtimeHealth === 'active';
  const statusInfo = STATUS_META[goal.status] || STATUS_META.not_started;
  const linkedWorktree = worktrees.find(
    (w) => w.status === 'active' && (w.id === goal.worktreeId || w.goalId === goal.id)
  );
  const pendingDecision = decisions.find((d) => d.status === 'pending' && d.goalId === goal.id);

  const renderGenieCard = (sub: Session, nested = false) => {
    const role = roleMap.get(sub.roleId);
    const name = role?.name || sub.title.split(' · ')[0]?.trim() || '专才';
    const isRunning = sub.status === 'running' || runningRunSessionIds.has(sub.id);
    const children = nestedByParentId.get(sub.id) ?? [];

    return (
      <div key={sub.id} className={nested ? 'ml-5 border-l border-[var(--cw-border)] pl-3' : ''}>
        <button
          type="button"
          onClick={() => void selectSession(sub.id)}
          className={`group flex w-full items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-left transition ${
            isRunning
              ? 'border-emerald-500/30 bg-emerald-500/[0.05] hover:bg-emerald-500/[0.09]'
              : 'border-[var(--cw-border)] bg-[var(--cw-surface)] hover:border-[var(--cw-border-strong)] hover:bg-[var(--cw-surface-hover)]'
          }`}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {role ? (
              <MascotAvatar
                avatarKey={role.avatarKey}
                accentColor={role.accentColor}
                size={24}
                working={isRunning}
              />
            ) : (
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--cw-card-soft)] text-[10px]">
                <Users className="h-3 w-3 text-[var(--cw-text-muted)]" />
              </span>
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="truncate text-[12.5px] font-medium text-[var(--cw-text)]">
                  {name}
                </span>
                {isRunning ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.2 text-[10px] font-medium text-emerald-400">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                    执行中
                  </span>
                ) : (
                  <span className="rounded-full bg-[var(--cw-card-soft)] px-2 py-0.2 text-[10px] text-[var(--cw-text-faint)]">
                    待命
                  </span>
                )}
                {children.length > 0 && (
                  <span className="rounded-full bg-blue-500/12 px-1.5 py-0.2 text-[10px] text-blue-400">
                    协同 {children.length} 人
                  </span>
                )}
              </div>
              <div className="mt-0.5 truncate text-[11px] text-[var(--cw-text-faint)]">
                {sub.title} · {formatTimeAgo(sub.updatedAt || sub.createdAt)}
              </div>
            </div>
          </div>

          <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-[var(--cw-text-muted)] group-hover:text-[var(--cw-text)]">
            <span>查看</span>
            <ArrowUpRight className="h-3.5 w-3.5" />
          </span>
        </button>

        {children.length > 0 && (
          <div className="mt-1.5 space-y-1.5">
            {children.map((child) => renderGenieCard(child, true))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-6 py-5">
      <div className="mx-auto w-full max-w-3xl space-y-5">
        {/* Header Card */}
        <section className="cw-soft-card space-y-3 p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <div className="mt-0.5">
                <GoalStatusIcon goal={goal} isWorking={isAnyWorking} size="md" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-[16px] font-semibold leading-snug text-[var(--cw-text)]">
                    {goal.title}
                  </h1>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${statusInfo.cls}`}
                  >
                    {statusInfo.label}
                  </span>
                  <span className="rounded-full bg-[var(--cw-surface-hover)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text-faint)]">
                    {HORIZON_LABELS[goal.horizon] || '近期目标'}
                  </span>
                </div>
                {goal.description && (
                  <p className="mt-2 whitespace-pre-wrap text-[12.5px] leading-relaxed text-[var(--cw-text-muted)]">
                    {goal.description.replace(/\\n/g, '\n')}
                  </p>
                )}
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {pendingDecision && (
                <button
                  type="button"
                  onClick={() => setActiveDecisionModal(pendingDecision)}
                  className="rounded-xl bg-amber-500/20 px-3 py-1.5 text-[11.5px] font-medium text-amber-500 transition hover:bg-amber-500/30"
                >
                  去拍板
                </button>
              )}
              {directOverviewSess && (
                <button
                  type="button"
                  onClick={() => void openTaskCabin(goal.id)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-1.5 text-[11.5px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  <span>任务对话</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setActiveNav('board')}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-1.5 text-[11.5px] text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
              >
                <KanbanSquare className="h-3.5 w-3.5" />
                <span>看板</span>
              </button>
              <button
                type="button"
                onClick={() => void openPmoConsole()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--cw-active-pill)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--cw-active-pill-text)] transition hover:opacity-90"
              >
                <span>PMO 指挥台</span>
              </button>
            </div>
          </div>

          {/* Live Status Strip */}
          <div className="flex flex-wrap items-center gap-3 border-t border-[var(--cw-border)]/70 pt-3 text-[11.5px] text-[var(--cw-text-muted)]">
            <span className="inline-flex items-center gap-1.5">
              <Users className="h-3.5 w-3.5 text-[var(--cw-text-faint)]" />
              {workingSubs.length > 0 ? (
                <span className="font-medium text-emerald-400">
                  {workingSubs.length} 位专才执行中
                </span>
              ) : (
                <span>当前无执行中专才</span>
              )}
              <span className="text-[var(--cw-text-faint)]">· 共 {goalSubs.length} 个会话</span>
            </span>

            {linkedWorktree && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 font-mono text-[10.5px] text-emerald-400">
                <GitBranch className="h-3 w-3" />
                <span>{linkedWorktree.branchName}</span>
              </span>
            )}

            {isAnyWorking && liveActivity && (
              <span className="inline-flex min-w-0 items-center gap-1.5 text-emerald-400">
                <Activity className="h-3.5 w-3.5 shrink-0 animate-pulse" />
                <span className="truncate">
                  {liveActivity.label}
                  {liveActivity.previewText ? ` · ${liveActivity.previewText}` : ''}
                </span>
              </span>
            )}
          </div>
        </section>

        {/* Interactive Specialist & PMO Collaboration Map */}
        <GoalCollabGraph
          graph={liveCommsGraph}
          projectId={goal.projectId}
          loading={commsLoading}
          onSelectSession={(sid) => void selectSession(sid)}
          onRefreshGraph={() => setCommsNonce((n) => n + 1)}
        />

        {/* Active & Latest Genies */}
        <section className="space-y-2.5">
          <div className="flex items-center justify-between px-1">
            <span className="text-[12px] font-semibold text-[var(--cw-text)]">
              协同专才 ({primarySubs.length})
            </span>
            {olderSubs.length > 0 && (
              <button
                type="button"
                onClick={() => setHistoryOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] text-[var(--cw-text-faint)] transition hover:text-[var(--cw-text)]"
              >
                {historyOpen ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
                <span>历史子会话 ({olderSubs.length})</span>
              </button>
            )}
          </div>

          {primarySubs.length === 0 ? (
            <div className="cw-soft-card flex items-center justify-between px-4 py-4 text-xs text-[var(--cw-text-faint)]">
              <span>该任务尚未派出专才，由 PMO 按计划推进或随时在 PMO 指挥台下发指令。</span>
            </div>
          ) : (
            <div className="space-y-2">
              {primarySubs.map((sub) => renderGenieCard(sub, false))}
            </div>
          )}

          {historyOpen && olderSubs.length > 0 && (
            <div className="space-y-1.5 pt-1 opacity-80">
              {olderSubs.map((sub) => renderGenieCard(sub, false))}
            </div>
          )}
        </section>

        {/* Checkpoints & Deliverables */}
        {((goal.checkpoints?.length ?? 0) > 0 ||
          (goal.deliverables?.length ?? 0) > 0 ||
          (goal.acceptanceCriteria?.length ?? 0) > 0) && (
          <section className="cw-soft-card space-y-3 p-4 text-xs">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--cw-text)]">
              <Layers className="h-3.5 w-3.5 text-[var(--cw-accent)]" />
              <span>检查点与验收口径</span>
            </div>

            {goal.checkpoints && goal.checkpoints.length > 0 && (
              <div className="space-y-1.5">
                {goal.checkpoints.map((cp) => (
                  <div key={cp.id} className="flex items-start gap-2 text-[12px]">
                    {cp.status === 'passed' ? (
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    ) : (
                      <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--cw-text-faint)]" />
                    )}
                    <div className="min-w-0 flex-1">
                      <span
                        className={
                          cp.status === 'passed'
                            ? 'text-[var(--cw-text-muted)]'
                            : 'text-[var(--cw-text)]'
                        }
                      >
                        {cp.label}
                      </span>
                      {cp.note && (
                        <div className="mt-0.5 text-[11px] text-[var(--cw-text-faint)]">
                          {cp.note}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {goal.deliverables && goal.deliverables.length > 0 && (
              <div className="space-y-1 pt-1">
                <div className="text-[11px] font-medium text-[var(--cw-text-faint)]">交付物</div>
                <ul className="list-disc space-y-0.5 pl-4 text-[11.5px] text-[var(--cw-text-muted)]">
                  {goal.deliverables.map((item, i) => (
                    <li key={i}>{item}</li>
                  ))}
                </ul>
              </div>
            )}

            {goal.acceptanceCriteria && goal.acceptanceCriteria.length > 0 && (
              <div className="space-y-1 pt-1">
                <div className="text-[11px] font-medium text-[var(--cw-text-faint)]">验收标准</div>
                <ul className="list-disc space-y-0.5 pl-4 text-[11.5px] text-[var(--cw-text-muted)]">
                  {goal.acceptanceCriteria.map((item, i) => (
                    <li key={i}>{item}</li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        )}

        {/* Task Context Capsule (engineering details collapsed by default to keep overview human-readable) */}
        {capsule &&
          (capsule.factsLayer.trim() ||
            capsule.fileMap.length > 0 ||
            capsule.verifiedCommands.length > 0) && (
            <section className="cw-soft-card p-3.5 text-xs">
              <button
                type="button"
                onClick={() => setCapsuleOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-2 text-left"
              >
                <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--cw-text-muted)]">
                  {capsuleOpen ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                  <span>工程上下文胶囊（专才共享细节）</span>
                </span>
                <span className="text-[10.5px] text-[var(--cw-text-faint)]">
                  {[
                    capsule.fileMap.length > 0 ? `${capsule.fileMap.length} 个文件` : null,
                    capsule.verifiedCommands.length > 0
                      ? `${capsule.verifiedCommands.length} 条验证命令`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ') || '点击展开'}
                </span>
              </button>

              {capsuleOpen && (
                <div className="mt-3 space-y-2.5 border-t border-[var(--cw-border)]/70 pt-3">
                  {capsule.factsLayer.trim() && (
                    <p className="whitespace-pre-wrap text-[11.5px] leading-relaxed text-[var(--cw-text-muted)]">
                      {capsule.factsLayer.trim()}
                    </p>
                  )}
                  {capsule.fileMap.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {capsule.fileMap.slice(0, 12).map((f) => (
                        <span
                          key={f}
                          className="inline-flex items-center gap-1 rounded-md bg-[var(--cw-surface)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--cw-text-muted)]"
                        >
                          <FileCode2 className="h-3 w-3 opacity-65" />
                          {f}
                        </span>
                      ))}
                    </div>
                  )}
                  {capsule.verifiedCommands.length > 0 && (
                    <div className="space-y-1 pt-1">
                      {capsule.verifiedCommands.slice(0, 6).map((cmd, i) => (
                        <div
                          key={i}
                          className="inline-flex items-center gap-1.5 rounded-md bg-[var(--cw-surface)] px-2 py-0.5 font-mono text-[10.5px] text-emerald-400/90"
                        >
                          <Terminal className="h-3 w-3 shrink-0" />
                          <span className="truncate">{cmd}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>
          )}

        {/* Recent Goal Reports */}
        {goalReports.length > 0 && (
          <section className="cw-soft-card space-y-2 p-4 text-xs">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--cw-text)]">
              <Inbox className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
              <span>最近汇报 ({goalReports.length})</span>
            </div>
            <div className="space-y-1.5">
              {goalReports.map((rep) => (
                <div
                  key={rep.id}
                  className="flex items-start justify-between gap-2 rounded-xl border border-[var(--cw-border)]/70 bg-[var(--cw-surface)]/80 px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[11.5px]">
                      <span className="font-medium text-[var(--cw-text)]">{rep.roleName}</span>
                      <span className="text-[10px] text-[var(--cw-text-faint)]">
                        {rep.status === 'unread' ? '未读' : 'PMO 已阅'} · {formatTimeAgo(rep.createdAt)}
                      </span>
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--cw-text-muted)]">
                      {rep.summary}
                    </p>
                  </div>
                  {rep.sourceSessionId && (
                    <button
                      type="button"
                      onClick={() => void selectSession(rep.sourceSessionId!)}
                      className="shrink-0 rounded-md px-2 py-0.5 text-[10.5px] text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                    >
                      子会话
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
