import type {
  GoalCommEvent,
  GoalCommEventKind,
  GoalCommNode,
  GoalCommsGraph,
  GoalEfficiencyInsight,
  GoalEfficiencyRetrospect,
  GoalRoleEfficiencyStat,
  PmoSessionRole,
  Role,
  RsiProposal,
  Session,
} from '@coveworker/shared';
import { mapRoleRow, mapSessionRow, type DbHandle } from '../db/database.js';
import {
  DOMAIN_MEMORY_LABELS,
  getProjectDomainMemory,
  isBlindReviewRole,
} from './domainMemory.js';
import {
  classifyFailureText,
  detectRecurringSandboxPitfalls,
  isEngineRoutingAlreadyDemoted,
  isInfraFailureText,
  listProjectRsiRules,
} from './rsi.js';

function cleanCommSnippet(raw: string, maxLen = 140): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' [代码片段] ')
    .replace(/^#+\s*/gm, '')
    .replace(/\[(?:Subagent|调度指引|系统提示)[^\]]*\]\s*/gi, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function parseMetadata(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function pickReportSummary(summary: string, title: string, detail: string | null): string {
  const s = (summary || '').trim();
  const d = (detail || '').trim();
  const isBoilerplateHeader =
    !s ||
    /[:：]\s*$/.test(s) ||
    /(?:已完成异步任务|已在后台完成续接|已完成子任务|已完成本轮执行)[：:\s]*$/.test(s);
  if (isBoilerplateHeader && d) {
    return cleanCommSnippet(d);
  }
  return cleanCommSnippet(s || d || title || '');
}

function mergeActiveIntervalsMs(intervals: Array<[number, number]>): number {
  const valid = intervals
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a)
    .sort((x, y) => x[0] - y[0]);
  if (valid.length === 0) return 0;
  let total = 0;
  let [curStart, curEnd] = valid[0];
  for (let i = 1; i < valid.length; i += 1) {
    const [s, e] = valid[i];
    if (s <= curEnd) {
      curEnd = Math.max(curEnd, e);
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return total;
}

function formatDurationShort(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec > 0 ? `${min}m${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`;
}

function reportKindLabel(kind: string): { kind: GoalCommEventKind; label: string } {
  switch (kind) {
    case 'blocker':
      return { kind: 'blocker', label: '上报阻断' };
    case 'error':
      return { kind: 'error', label: '执行异常' };
    case 'progress':
      return { kind: 'progress', label: '进展同步' };
    default:
      return { kind: 'completion', label: '交付汇报' };
  }
}

export function buildGoalCommsGraph(db: DbHandle, goalId: string): GoalCommsGraph | null {
  const goalRow = db
    .prepare('SELECT id, project_id FROM goals WHERE id = ?')
    .get(goalId) as { id: string; project_id: string } | undefined;
  if (!goalRow) return null;

  const projectId = String(goalRow.project_id);
  const projectSessionRows = db
    .prepare('SELECT * FROM sessions WHERE project_id = ? ORDER BY created_at ASC')
    .all(projectId) as Record<string, unknown>[];
  const projectSessions = projectSessionRows.map(mapSessionRow);
  const sessionById = new Map<string, Session>(projectSessions.map((s) => [s.id, s]));

  const primaryPmo =
    projectSessions.find((s) => s.pmoRole === 'primary' && !s.archived) ??
    projectSessions.find((s) => s.pmoRole === 'primary') ??
    null;

  // Map rotated PMO shifts to the current primary PMO so the graph stays unified.
  const normalizeSessionId = (sid: string | null | undefined): string | null => {
    if (!sid) return null;
    const sess = sessionById.get(sid);
    if (!sess) return null;
    if (sess.pmoRole === 'archived_readonly' && primaryPmo) {
      return primaryPmo.id;
    }
    return sess.id;
  };

  const roleRows = db.prepare('SELECT * FROM roles').all() as Record<string, unknown>[];
  const roleById = new Map<string, Role>(roleRows.map((r) => {
    const mapped = mapRoleRow(r);
    return [mapped.id, mapped];
  }));

  const runningRunRows = db
    .prepare(
      `SELECT DISTINCT session_id FROM task_runs WHERE project_id = ? AND status IN ('running', 'queued')`
    )
    .all(projectId) as Array<{ session_id: string }>;
  const runningSessionIds = new Set(runningRunRows.map((r) => String(r.session_id)));

  // Active & historical sessions tied to this goal
  const goalSessions = projectSessions.filter((s) => s.goalId === goalId);
  const goalGenieSessions = goalSessions.filter((s) => s.pmoRole === 'task_genie');
  const goalSessionIds = new Set(goalSessions.map((s) => s.id));

  const events: GoalCommEvent[] = [];
  const referencedNodeIds = new Set<string>();
  if (primaryPmo) referencedNodeIds.add(primaryPmo.id);
  for (const s of goalGenieSessions) {
    referencedNodeIds.add(s.id);
  }

  // 1. Collect spawn / followup / sync reply messages on goal child sessions
  if (goalSessionIds.size > 0) {
    const ids = Array.from(goalSessionIds);
    const placeholders = ids.map(() => '?').join(',');
    const msgRows = db
      .prepare(
        `SELECT id, session_id, sender_type, content, metadata, created_at
         FROM messages
         WHERE session_id IN (${placeholders})
         ORDER BY created_at ASC`
      )
      .all(...ids) as Array<{
      id: string;
      session_id: string;
      sender_type: string;
      content: string;
      metadata: string | null;
      created_at: number;
    }>;

    for (const msg of msgRows) {
      const meta = parseMetadata(msg.metadata);
      const kind = typeof meta?.kind === 'string' ? meta.kind : '';
      const childSess = sessionById.get(String(msg.session_id));
      if (!childSess) continue;

      if (kind === 'subagent_spawn_prompt' || kind === 'subagent_followup') {
        const rawParent =
          (typeof meta?.parentSessionId === 'string' ? meta.parentSessionId : null) ??
          childSess.parentSessionId ??
          primaryPmo?.id ??
          null;
        const fromId = normalizeSessionId(rawParent);
        const toId = normalizeSessionId(childSess.id);
        if (fromId && toId && fromId !== toId) {
          events.push({
            id: `msg-${msg.id}`,
            fromSessionId: fromId,
            toSessionId: toId,
            kind: kind === 'subagent_spawn_prompt' ? 'spawn' : 'followup',
            label: kind === 'subagent_spawn_prompt' ? '派发任务' : '继续交代',
            summary: cleanCommSnippet(String(msg.content || '')),
            createdAt: Number(msg.created_at),
          });
          referencedNodeIds.add(fromId);
          referencedNodeIds.add(toId);
        }
      } else if (kind === 'subagent_reply') {
        const rawParent = childSess.parentSessionId ?? primaryPmo?.id ?? null;
        const fromId = normalizeSessionId(childSess.id);
        const toId = normalizeSessionId(rawParent);
        if (fromId && toId && fromId !== toId) {
          events.push({
            id: `msg-${msg.id}`,
            fromSessionId: fromId,
            toSessionId: toId,
            kind: 'reply',
            label: '回复结果',
            summary: cleanCommSnippet(String(msg.content || '')),
            createdAt: Number(msg.created_at),
          });
          referencedNodeIds.add(fromId);
          referencedNodeIds.add(toId);
        }
      }
    }
  }

  // 2. Collect formal session_reports for this goal (completions, blockers, errors, progress)
  const reportRows = db
    .prepare(
      `SELECT id, target_session_id, source_session_id, kind, title, summary, detail, created_at
       FROM session_reports
       WHERE project_id = ? AND goal_id = ?
       ORDER BY created_at ASC`
    )
    .all(projectId, goalId) as Array<{
    id: string;
    target_session_id: string;
    source_session_id: string | null;
    kind: string;
    title: string;
    summary: string;
    detail: string | null;
    created_at: number;
  }>;

  for (const rep of reportRows) {
    const fromId = normalizeSessionId(rep.source_session_id);
    const toId = normalizeSessionId(rep.target_session_id);
    if (!fromId || !toId || fromId === toId) continue;

    const mapped = reportKindLabel(String(rep.kind));
    const createdAt = Number(rep.created_at);
    const summary = pickReportSummary(
      String(rep.summary || ''),
      String(rep.title || ''),
      rep.detail ? String(rep.detail) : null
    );

    // Deduplicate against a sync `subagent_reply` emitted within 15s for the exact same pair
    const dupIdx = events.findIndex(
      (ev) =>
        ev.kind === 'reply' &&
        ev.fromSessionId === fromId &&
        ev.toSessionId === toId &&
        Math.abs(ev.createdAt - createdAt) <= 15_000
    );
    const nextEvent: GoalCommEvent = {
      id: `rep-${rep.id}`,
      fromSessionId: fromId,
      toSessionId: toId,
      kind: mapped.kind,
      label: mapped.label,
      summary,
      createdAt,
    };
    if (dupIdx >= 0) {
      events[dupIdx] = nextEvent;
    } else {
      events.push(nextEvent);
    }
    referencedNodeIds.add(fromId);
    referencedNodeIds.add(toId);
  }

  // 3. Ensure every goal specialist (active or archived) has at least its spawn lineage edge if no event was recorded yet
  for (const sub of goalGenieSessions) {
    const hasIncomingOrOutgoing = events.some(
      (e) => e.fromSessionId === sub.id || e.toSessionId === sub.id
    );
    if (!hasIncomingOrOutgoing) {
      const parentId = normalizeSessionId(sub.parentSessionId ?? primaryPmo?.id ?? null);
      if (parentId && parentId !== sub.id) {
        events.push({
          id: `lineage-${sub.id}`,
          fromSessionId: parentId,
          toSessionId: sub.id,
          kind: 'spawn',
          label: sub.archived ? '历史派发' : '派发协同',
          summary: cleanCommSnippet(sub.title || '曾参与任务协同'),
          createdAt: sub.createdAt,
        });
        referencedNodeIds.add(parentId);
        referencedNodeIds.add(sub.id);
      }
    }
  }

  // Aggregate sessions by role (PMO stays its own hub; multiple rounds/archived sessions of the same specialist role merge into 1 crisp node).
  const groupKeyForSession = (sess: Session): string => {
    if (sess.pmoRole === 'primary' || sess.pmoRole === 'archived_readonly') {
      return '__pmo__';
    }
    return sess.roleId || sess.title.split(' · ')[0]?.trim() || sess.id;
  };

  const sessionsByGroup = new Map<string, Session[]>();
  for (const sid of referencedNodeIds) {
    const sess = sessionById.get(sid);
    if (!sess) continue;
    const gKey = groupKeyForSession(sess);
    const list = sessionsByGroup.get(gKey);
    if (list) list.push(sess);
    else sessionsByGroup.set(gKey, [sess]);
  }

  // Pick the best representative session per role group (running > unarchived latest > archived latest)
  const repSessionByGroup = new Map<string, Session>();
  const sessionToRepId = new Map<string, string>();
  for (const [gKey, list] of sessionsByGroup.entries()) {
    const sorted = [...list].sort((a, b) => {
      const aPrimary = a.pmoRole === 'primary' ? 1 : 0;
      const bPrimary = b.pmoRole === 'primary' ? 1 : 0;
      if (aPrimary !== bPrimary) return bPrimary - aPrimary;
      const aRun = runningSessionIds.has(a.id) || a.status === 'running' ? 1 : 0;
      const bRun = runningSessionIds.has(b.id) || b.status === 'running' ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      if (a.archived !== b.archived) return a.archived ? 1 : -1;
      return (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt);
    });
    const rep = sorted[0];
    repSessionByGroup.set(gKey, rep);
    for (const s of list) {
      sessionToRepId.set(s.id, rep.id);
    }
  }

  // Remap events to merged role representative sessions and drop same-role self-loops
  const mergedEvents: GoalCommEvent[] = [];
  for (const ev of events) {
    const mappedFrom = sessionToRepId.get(ev.fromSessionId) ?? ev.fromSessionId;
    const mappedTo = sessionToRepId.get(ev.toSessionId) ?? ev.toSessionId;
    if (!mappedFrom || !mappedTo || mappedFrom === mappedTo) continue;
    mergedEvents.push({
      ...ev,
      fromSessionId: mappedFrom,
      toSessionId: mappedTo,
    });
  }

  // Sort chronologically and cap to most recent 60 communications
  mergedEvents.sort((a, b) => a.createdAt - b.createdAt);
  const cappedEvents = mergedEvents.length > 60 ? mergedEvents.slice(-60) : mergedEvents;

  // Build deduplicated role nodes: Primary PMO first, then specialists
  const nodeOrderWeight = (role: PmoSessionRole): number => {
    if (role === 'primary') return 0;
    if (role === 'task_overview') return 1;
    return 2;
  };

  const nodes: GoalCommNode[] = [];
  for (const [gKey, rep] of repSessionByGroup.entries()) {
    const groupSessions = sessionsByGroup.get(gKey) ?? [rep];
    const anyRunning = groupSessions.some(
      (s) => runningSessionIds.has(s.id) || s.status === 'running'
    );
    const allArchived = groupSessions.every((s) => s.archived);
    const role = roleById.get(rep.roleId);
    const isPrimaryPmo = gKey === '__pmo__' || rep.pmoRole === 'primary';
    nodes.push({
      sessionId: rep.id,
      roleId: rep.roleId,
      roleName: isPrimaryPmo
        ? role?.name || '项目经理'
        : role?.name || rep.title.split(' · ')[0]?.trim() || '专才',
      avatarKey: role?.avatarKey || (isPrimaryPmo ? 'pmo' : 'backend'),
      accentColor: role?.accentColor || (isPrimaryPmo ? '#f59e0b' : '#38bdf8'),
      pmoRole: rep.pmoRole,
      title: rep.title,
      status: anyRunning ? 'running' : rep.status,
      archived: allArchived,
      parentSessionId: rep.parentSessionId
        ? (sessionToRepId.get(normalizeSessionId(rep.parentSessionId) || '') ?? null)
        : null,
      spawnDepth: isPrimaryPmo ? 0 : Math.min(...groupSessions.map((s) => s.spawnDepth ?? 1)),
      isPrimaryPmo,
      sessionCount: groupSessions.length,
    });
  }

  nodes.sort((a, b) => {
    const wDiff = nodeOrderWeight(a.pmoRole) - nodeOrderWeight(b.pmoRole);
    if (wDiff !== 0) return wDiff;
    if (a.archived !== b.archived) return a.archived ? 1 : -1;
    return a.roleName.localeCompare(b.roleName, 'zh-CN');
  });

  // Compute real collaboration efficiency retrospect from task_runs + sessions + comms
  const runRows = db
    .prepare(
      `SELECT id, session_id, role_id, engine_id, status, error, started_at, finished_at, token_input, token_output
       FROM task_runs
       WHERE project_id = ? AND goal_id = ?
       ORDER BY started_at ASC`
    )
    .all(projectId, goalId) as Array<{
    id: string;
    session_id: string;
    role_id: string;
    engine_id: string | null;
    status: string;
    error: string | null;
    started_at: number;
    finished_at: number | null;
    token_input: number | null;
    token_output: number | null;
  }>;

  const engineNameById = new Map<string, string>(
    (db.prepare('SELECT id, name FROM engines').all() as Array<{ id: string; name: string }>).map(
      (e) => [e.id, e.name]
    )
  );

  const nowTs = Date.now();
  const nodeById = new Map(nodes.map((n) => [n.sessionId, n]));
  const runsByRepId = new Map<string, typeof runRows>();
  const allIntervals: Array<[number, number]> = [];
  let totalWorkMs = 0;
  let totalRuns = 0;
  let failedRuns = 0;
  let quotaFailedRuns = 0;
  let resumeFailedRuns = 0;
  let timeoutFailedRuns = 0;
  let taskFailedRuns = 0;
  const failingEngineStats = new Map<
    string,
    { count: number; quotaCount: number; roleIds: Set<string> }
  >();
  const infraFailedRoleIds = new Set<string>();

  for (const run of runRows) {
    totalRuns += 1;
    if (run.status === 'failed' || run.status === 'stalled' || run.status === 'error') {
      failedRuns += 1;
      const cls = classifyFailureText(run.error);
      if (cls === 'quota') quotaFailedRuns += 1;
      else if (cls === 'resume_broken') resumeFailedRuns += 1;
      else if (cls === 'timeout') timeoutFailedRuns += 1;
      else taskFailedRuns += 1;

      if (cls === 'quota' || cls === 'resume_broken' || cls === 'timeout') {
        if (run.role_id) infraFailedRoleIds.add(run.role_id);
        if (run.engine_id) {
          const cur = failingEngineStats.get(run.engine_id) ?? {
            count: 0,
            quotaCount: 0,
            roleIds: new Set<string>(),
          };
          cur.count += 1;
          if (cls === 'quota') cur.quotaCount += 1;
          if (run.role_id) cur.roleIds.add(run.role_id);
          failingEngineStats.set(run.engine_id, cur);
        }
      }
    }
    const startedAt = Number(run.started_at || 0);
    const endedAt = run.finished_at != null ? Number(run.finished_at) : nowTs;
    if (startedAt > 0 && endedAt > startedAt) {
      const dur = Math.min(endedAt - startedAt, 12 * 3600 * 1000);
      totalWorkMs += dur;
      allIntervals.push([startedAt, startedAt + dur]);
    }
    const normSid = normalizeSessionId(run.session_id);
    const repId = (normSid ? sessionToRepId.get(normSid) : null) ?? normSid ?? run.session_id;
    const list = runsByRepId.get(repId);
    if (list) list.push(run);
    else runsByRepId.set(repId, [run]);
  }

  const infraFailureCount = quotaFailedRuns + resumeFailedRuns + timeoutFailedRuns;
  // Separate genuine collaboration blockers from infra-error echo reports (e.g. "Subagent 续接失败：Quota exceeded...")
  let nonInfraReportBlockers = 0;
  for (const rep of reportRows) {
    if (rep.kind !== 'blocker' && rep.kind !== 'error') continue;
    const combined = `${rep.summary || ''}\n${rep.detail || ''}`;
    if (!isInfraFailureText(combined)) {
      nonInfraReportBlockers += 1;
    }
  }
  const collabBlockerCount = nonInfraReportBlockers + taskFailedRuns;

  const wallSpanMs = mergeActiveIntervalsMs(allIntervals);
  const parallelismRatio =
    wallSpanMs > 0 ? Number((totalWorkMs / wallSpanMs).toFixed(2)) : 1;

  // Per-role stats
  const rawRoleStats: GoalRoleEfficiencyStat[] = nodes.map((node) => {
    const groupSessions = sessionsByGroup.get(
      node.isPrimaryPmo ? '__pmo__' : (node.roleId || node.sessionId)
    ) ?? [];
    const roleRuns = runsByRepId.get(node.sessionId) ?? [];
    let durationMs = 0;
    let runTokens = 0;
    let failedRunCount = 0;
    for (const r of roleRuns) {
      if (r.status === 'failed' || r.status === 'stalled' || r.status === 'error') {
        failedRunCount += 1;
      }
      const s = Number(r.started_at || 0);
      const e = r.finished_at != null ? Number(r.finished_at) : nowTs;
      if (s > 0 && e > s) durationMs += Math.min(e - s, 12 * 3600 * 1000);
      runTokens += Number(r.token_input || 0) + Number(r.token_output || 0);
    }
    const sessTokens = node.isPrimaryPmo
      ? 0
      : groupSessions.reduce((acc, s) => acc + Math.max(0, Number(s.tokenUsed || 0)), 0);
    const totalTokensForRole = Math.max(runTokens, sessTokens);
    const messageCount = mergedEvents.filter(
      (ev) => ev.fromSessionId === node.sessionId || ev.toSessionId === node.sessionId
    ).length;
    const blockerCount = mergedEvents.filter(
      (ev) =>
        (ev.fromSessionId === node.sessionId || ev.toSessionId === node.sessionId) &&
        (ev.kind === 'blocker' || ev.kind === 'error')
    ).length;

    return {
      roleId: node.roleId,
      roleName: node.roleName,
      avatarKey: node.avatarKey,
      accentColor: node.accentColor,
      isPrimaryPmo: node.isPrimaryPmo,
      sessionCount: node.sessionCount ?? 1,
      runCount: roleRuns.length,
      failedRunCount,
      messageCount,
      blockerCount,
      durationMs,
      totalTokens: totalTokensForRole,
      tokenSharePct: 0,
    };
  });

  const totalTokens = rawRoleStats.reduce((sum, r) => sum + r.totalTokens, 0);
  const roleStats = rawRoleStats
    .map((r) => ({
      ...r,
      tokenSharePct: totalTokens > 0 ? Math.round((r.totalTokens / totalTokens) * 100) : 0,
    }))
    .sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
      return b.messageCount - a.messageCount;
    });

  // Undirected busiest communication channel (with clean 1-to-1 spawn/report vs followup churn breakdown)
  const pairCounts = new Map<
    string,
    {
      a: string;
      b: string;
      count: number;
      spawnCount: number;
      followupCount: number;
      reportCount: number;
    }
  >();
  for (const ev of mergedEvents) {
    const [a, b] =
      ev.fromSessionId < ev.toSessionId
        ? [ev.fromSessionId, ev.toSessionId]
        : [ev.toSessionId, ev.fromSessionId];
    const k = `${a}<->${b}`;
    const cur = pairCounts.get(k) ?? {
      a,
      b,
      count: 0,
      spawnCount: 0,
      followupCount: 0,
      reportCount: 0,
    };
    cur.count += 1;
    if (ev.kind === 'spawn') cur.spawnCount += 1;
    else if (ev.kind === 'followup') cur.followupCount += 1;
    else if (ev.kind === 'completion' || ev.kind === 'progress' || ev.kind === 'reply') {
      cur.reportCount += 1;
    }
    pairCounts.set(k, cur);
  }
  let busiestChannel: GoalEfficiencyRetrospect['busiestChannel'] = null;
  const topPair = Array.from(pairCounts.values()).sort((x, y) => y.count - x.count)[0];
  if (topPair && mergedEvents.length > 0) {
    const nA = nodeById.get(topPair.a);
    const nB = nodeById.get(topPair.b);
    const [first, second] = nB?.isPrimaryPmo ? [nB, nA] : [nA, nB];
    busiestChannel = {
      fromRoleName: first?.roleName || '成员',
      toRoleName: second?.roleName || '成员',
      count: topPair.count,
      sharePct: Math.round((topPair.count / mergedEvents.length) * 100),
      spawnCount: topPair.spawnCount,
      followupCount: topPair.followupCount,
      reportCount: topPair.reportCount,
    };
  }

  // Analyze blind-review sessions (separate legitimate multi-track defect catches from wasteful cold starts)
  const blindReviewSessions = goalGenieSessions.filter((s) =>
    isBlindReviewRole(roleById.get(s.roleId)?.slug)
  );
  const reviewSessionCount = blindReviewSessions.length;
  let reviewCatchCount = 0;
  const reviewTrackKeys = new Set<string>();
  const latestRoleMsgStmt = db.prepare(
    `SELECT content FROM messages
     WHERE session_id = ? AND sender_type = 'role'
     ORDER BY created_at DESC LIMIT 1`
  );
  for (const rs of blindReviewSessions) {
    const rawPrefix = (rs.title.split(' · ')[0] || '').trim();
    const normalizedTrack = rawPrefix
      .replace(/(?:红队|独立|初审|二轮|三轮|终审|盲审|复审|审查|把关|官|修复|工具|与|和|及|的|\s+)/g, '')
      .slice(0, 12);
    const trackKey = rs.worktreeId || normalizedTrack || rs.id;
    reviewTrackKeys.add(trackKey);
    const lastMsg = latestRoleMsgStmt.get(rs.id) as { content?: string } | undefined;
    const text = lastMsg?.content || '';
    if (/VERDICT\s*:\s*BLOCK|阻断上线|本轮不放行|不予验收|###\s*阻断项/i.test(text)) {
      reviewCatchCount += 1;
    }
  }
  const reviewTrackCount = Math.max(1, reviewTrackKeys.size);

  const spawnCount = mergedEvents.filter((e) => e.kind === 'spawn').length;
  const followupCount = mergedEvents.filter((e) => e.kind === 'followup').length;
  const blockerOrErrorCount = mergedEvents.filter(
    (e) => e.kind === 'blocker' || e.kind === 'error'
  ).length;
  const dispatchTotal = spawnCount + followupCount;
  const reuseRatePct = dispatchTotal > 0 ? Math.round((followupCount / dispatchTotal) * 100) : 0;

  // Active RSI rules for this project
  const activeRsiRules = listProjectRsiRules(db, projectId);
  const enabledRuleKeys = new Set(activeRsiRules.filter((r) => r.enabled).map((r) => r.ruleKey));

  // Build smart, evidence-backed retrospect insights & executable RSI evolution proposals
  const insights: GoalEfficiencyInsight[] = [];
  const rsiProposals: RsiProposal[] = [];
  let collabWarnCount = 0;

  // 1. Infrastructure / engine failures vs true collaboration blockers
  if (infraFailureCount > 0) {
    const badEngines = Array.from(failingEngineStats.entries())
      .sort((a, b) => b[1].count - a[1].count);
    const engineSummary = badEngines
      .map(([eid, st]) => `${engineNameById.get(eid) || eid} ×${st.count}`)
      .join('、');
    const breakdownParts = [
      quotaFailedRuns > 0 ? `额度/限流 ${quotaFailedRuns} 次` : '',
      resumeFailedRuns > 0 ? `续接断线 ${resumeFailedRuns} 次` : '',
      timeoutFailedRuns > 0 ? `网络超时 ${timeoutFailedRuns} 次` : '',
    ].filter(Boolean);
    insights.push({
      level: 'warn',
      category: 'infra',
      title: `渠道与运行层故障（${infraFailureCount} 次，非专才协作问题）`,
      detail: `${breakdownParts.join('、')}${engineSummary ? `（主要来自 ${engineSummary}）` : ''}；此类故障会打断专才续接并诱发被迫换人返工。`,
    });

    const quotaEngines = badEngines.filter(([, st]) => st.quotaCount >= 2 || st.count >= 2);
    if (quotaEngines.length > 0) {
      const demoteEngineIds = quotaEngines.map(([eid]) => eid);
      const affectedRoleIds = Array.from(
        new Set(quotaEngines.flatMap(([, st]) => Array.from(st.roleIds)))
      );
      const demoteNames = demoteEngineIds
        .map((id) => engineNameById.get(id) || id)
        .join('、');
      rsiProposals.push({
        id: `rsi-routing-${demoteEngineIds.join('-')}`,
        kind: 'engine_routing',
        title: `自愈重排故障渠道（降权 ${demoteNames}）`,
        summary: `自动将高频额度报错的渠道移至受影响 Genie 降级链末尾，并把健康备选升为首选，消除后续试错与被迫换人。`,
        evidence: `本任务命中 ${quotaFailedRuns} 次额度耗尽 / ${infraFailureCount} 次渠道故障`,
        impactLabel: '消除渠道撞墙与续接中断',
        alreadyApplied: isEngineRoutingAlreadyDemoted(db, demoteEngineIds, affectedRoleIds),
        payload: {
          demoteEngineIds,
          affectedRoleIds,
        },
      });
    }
  }

  if (collabBlockerCount > 0) {
    collabWarnCount += 1;
    insights.push({
      level: 'warn',
      category: 'infra',
      title: `存在任务级阻断或执行异常（${collabBlockerCount} 次）`,
      detail: '已排除额度/断线等渠道故障；建议核查对应专才的沙箱权限或前置验收依赖。',
    });
  }

  // 2. Blind-review effectiveness vs non-blind redundant cold starts
  const blindRoleStats = roleStats.filter(
    (r) => !r.isPrimaryPmo && isBlindReviewRole(roleById.get(r.roleId)?.slug)
  );
  const nonBlindColdHeavy = roleStats.filter(
    (r) => !r.isPrimaryPmo && !isBlindReviewRole(roleById.get(r.roleId)?.slug) && r.sessionCount >= 3
  );

  if (reviewSessionCount >= 3) {
    const catchRatio = reviewCatchCount / reviewSessionCount;
    const isHighValueReview = catchRatio >= 0.6 && reviewCatchCount >= 2;
    const roundsPerTrack = Number((reviewSessionCount / reviewTrackCount).toFixed(1));
    if (isHighValueReview) {
      insights.push({
        level: 'good',
        category: 'review',
        title: `红队高密度拦截（${reviewSessionCount} 会话 · ${reviewCatchCount} 次拦下阻断缺陷${reviewTrackCount > 1 ? ` · ${reviewTrackCount} 条并行线` : ''}）`,
        detail: `平均每线 ${roundsPerTrack} 轮且均命中真实缺陷，质量把关有效；二/三轮定点复核若改为 subagent_send 复用原审查官重核最新 diff，预计可再省 25%~35% 冷启动 Token。`,
      });
    } else {
      collabWarnCount += 1;
      insights.push({
        level: 'warn',
        category: 'review',
        title: `审查官重复冷启动偏多（${reviewSessionCount} 会话 · 仅 ${reviewCatchCount} 次拦下阻断）`,
        detail: `同任务下重复新开了 ${reviewSessionCount} 个审查会话但拦截密度偏低；建议初审盲审、二轮定点复核直接复用原审查官，二轮全过即放行。`,
      });
    }
    if (roundsPerTrack >= 2.5) {
      const ruleKey = 'tiered-rereview-reuse';
      rsiProposals.push({
        id: `rsi-policy-${ruleKey}`,
        kind: 'scheduling_policy',
        title: '启用「红队分级复审」调度进化规则',
        summary: '初审坚持 isolated 独立盲审；小幅定向返工的二轮复核优先 subagent_send 复用原审查官并重核最新 diff，超 2 轮未过则交人裁决。',
        evidence: `本任务审查共 ${reviewSessionCount} 会话（${reviewTrackCount} 条线，均值 ${roundsPerTrack} 轮/线）`,
        impactLabel: '预计省 25%~35% 复审 Token',
        alreadyApplied: enabledRuleKeys.has(ruleKey),
        payload: {
          ruleKey,
          ruleTitle: '红队分级复审（初审盲审 + 定点二轮复用）',
          instruction:
            '初审必开 isolated 独立盲审；小幅定向返工的二轮复核优先 subagent_send 复用同批初审官并要求基于最新 git diff 重核，连续 2 轮仍 BLOCK 及时发 decision_create 交人裁决。',
        },
      });
    }
  } else if (blindRoleStats.length === 0 && nonBlindColdHeavy.length === 0 && followupCount > 0) {
    insights.push({
      level: 'good',
      category: 'comms',
      title: `上下文复用良好（续接率 ${reuseRatePct}%）`,
      detail: `共 ${followupCount} 次通过续接复用原专才上下文、${spawnCount} 次新开会话，有效减少了重复扫库冷启动。`,
    });
  }

  if (nonBlindColdHeavy.length > 0) {
    const top = [...nonBlindColdHeavy].sort((a, b) => b.sessionCount - a.sessionCount)[0];
    const causedByInfra = infraFailedRoleIds.has(top.roleId);
    if (causedByInfra) {
      insights.push({
        level: 'info',
        category: 'infra',
        title: `${top.roleName} 多次切换会话（${top.sessionCount} 个，受渠道故障中断触发）`,
        detail: `${top.roleName} 续接途中遭遇渠道额度/断线故障被迫重派，并非编排不当；解决渠道稳定性后即可恢复单会话连续推进。`,
      });
    } else {
      collabWarnCount += 1;
      insights.push({
        level: 'warn',
        category: 'comms',
        title: `${top.roleName} 多次冷启动（${top.sessionCount} 个会话）`,
        detail: `同一任务下重复 spawn 了 ${top.roleName} ${top.sessionCount} 次；同方向返工或追问优先用 subagent_send 续接可省冷启动 Token。`,
      });
      const ruleKey = 'reuse-specialist-context';
      rsiProposals.push({
        id: `rsi-policy-${ruleKey}`,
        kind: 'scheduling_policy',
        title: '强化「同方向返工优先续接」调度规则',
        summary: '同分支/同模块返工优先用 subagent_send 复用原开发专才，减少重复扫库与上下文断裂。',
        evidence: `${top.roleName} 在本任务中冷启动 ${top.sessionCount} 次（无渠道故障）`,
        impactLabel: '降低重复探索与返工漏口',
        alreadyApplied: enabledRuleKeys.has(ruleKey),
        payload: {
          ruleKey,
          ruleTitle: '同方向返工优先续接原专才',
          instruction:
            '同一分支或模块的返工、补测、收尾优先用 subagent_send 复用原开发专才，不轻易换人重开新会话造成上下文断裂。',
        },
      });
    }
  }

  // 3. Smart busiest channel attribution (clean spawn+report vs genuine back-and-forth churn)
  if (busiestChannel && busiestChannel.count >= 5) {
    const chFollowups = busiestChannel.followupCount ?? 0;
    const chSpawns = busiestChannel.spawnCount ?? 0;
    const chReports = busiestChannel.reportCount ?? 0;
    if (chFollowups >= 4) {
      collabWarnCount += 1;
      insights.push({
        level: 'warn',
        category: 'comms',
        title: `同会话拉扯偏多：${busiestChannel.fromRoleName} ↔ ${busiestChannel.toRoleName}（追问 ${chFollowups} 次）`,
        detail: `该通道共往来 ${busiestChannel.count} 次（含 ${chFollowups} 次同会话续接追问），建议首轮派单一次给齐改动边界、可执行验收命令与红线约束。`,
      });
      const ruleKey = 'first-dispatch-rubric';
      rsiProposals.push({
        id: `rsi-policy-${ruleKey}`,
        kind: 'scheduling_policy',
        title: '启用「首轮派单三要素」调度进化规则',
        summary: 'PMO 首次派发非极简研发/审查任务时，一次给齐改动边界、可执行验收命令与硬约束红线。',
        evidence: `${busiestChannel.fromRoleName} ↔ ${busiestChannel.toRoleName} 发生 ${chFollowups} 次同会话追问`,
        impactLabel: '减少多轮需求补齐拉扯',
        alreadyApplied: enabledRuleKeys.has(ruleKey),
        payload: {
          ruleKey,
          ruleTitle: '首轮派单一次给齐三要素',
          instruction:
            '首次派发非极简研发/审查任务时，务必在派单指令内一次给齐「改动边界 + 可执行验收命令/用例 + 红线约束」，让开发与红队共用同一把尺子。',
        },
      });
    } else {
      insights.push({
        level: 'info',
        category: 'comms',
        title: `核心协同主链：${busiestChannel.fromRoleName} ↔ ${busiestChannel.toRoleName}（${busiestChannel.count} 次往来）`,
        detail: `构成：${chSpawns} 次派发 + ${chReports} 次汇报${chFollowups > 0 ? ` + ${chFollowups} 次追问` : '（0 次同会话拉扯）'}，属于正常的多轮交付与质量把关主链。`,
      });
    }
  }

  // 4. Recurring sandbox/environment friction -> Domain Memory auto-distillation RSI proposal
  const diagnosticTexts: string[] = [
    ...reportRows.map((r) => `${r.summary || ''}\n${r.detail || ''}`),
    ...runRows.map((r) => r.error || ''),
  ];
  const sandboxPitfalls = detectRecurringSandboxPitfalls(diagnosticTexts).slice(0, 2);
  for (const pit of sandboxPitfalls) {
    const existingMem = getProjectDomainMemory(db, projectId, pit.domain);
    const alreadySaved = Boolean(
      existingMem?.pitfalls.some(
        (existing) => existing.includes(pit.pitfall.slice(0, 16)) || pit.pitfall.includes(existing.slice(0, 16))
      )
    );
    rsiProposals.push({
      id: `rsi-memory-${pit.key}`,
      kind: 'domain_memory',
      title: `沉淀沙箱高频坑点至「${DOMAIN_MEMORY_LABELS[pit.domain]}」`,
      summary: pit.pitfall,
      evidence: `本任务在 ${pit.matchCount} 份专才记录中重复触发该环境限制`,
      impactLabel: '后续冷启动直接避坑',
      alreadyApplied: alreadySaved,
      payload: {
        domain: pit.domain,
        pitfalls: [pit.pitfall],
      },
    });
  }

  // 5. Parallelism insight
  const specialistCount = nodes.filter((n) => !n.isPrimaryPmo).length;
  if (specialistCount >= 2 && totalWorkMs >= 60_000) {
    if (parallelismRatio >= 1.25) {
      insights.push({
        level: 'good',
        category: 'parallel',
        title: `多专才并行提效 ${parallelismRatio}×`,
        detail: `专才累计工时 ${formatDurationShort(totalWorkMs)}，实际活跃耗时仅 ${formatDurationShort(wallSpanMs)}，并行协同效果明显。`,
      });
    } else {
      insights.push({
        level: 'info',
        category: 'parallel',
        title: `当前偏串行推进（并行度 ${parallelismRatio}×）`,
        detail: `累计工时 ${formatDurationShort(totalWorkMs)} ≈ 活跃耗时 ${formatDurationShort(wallSpanMs)}；若子任务解耦度高，可考虑拆独立 Worktree 异步并行。`,
      });
    }
  }

  if (insights.length === 0) {
    insights.push({
      level: 'good',
      category: 'general',
      title: '协同链路清晰简洁',
      detail: `共 ${nodes.length} 位成员参与、${mergedEvents.length} 次信息传输，暂无明显冗余返工或失败卡点。`,
    });
  }

  const rating: GoalEfficiencyRetrospect['rating'] =
    collabWarnCount === 0 && infraFailureCount > 0
      ? 'infra_degraded'
      : collabWarnCount >= 2
        ? 'needs_tuning'
        : collabWarnCount === 1
          ? 'good'
          : 'high';
  const ratingLabel =
    rating === 'high'
      ? '协同高效'
      : rating === 'good'
        ? '整体良好'
        : rating === 'infra_degraded'
          ? '渠道故障拖累'
          : '有优化空间';

  const retrospect: GoalEfficiencyRetrospect = {
    rating,
    ratingLabel,
    totalEvents: mergedEvents.length,
    spawnCount,
    followupCount,
    blockerOrErrorCount,
    infraFailureCount,
    collabBlockerCount,
    reviewSessionCount,
    reviewCatchCount,
    totalRuns,
    failedRuns,
    totalTokens,
    totalWorkMs,
    wallSpanMs,
    parallelismRatio,
    reuseRatePct,
    busiestChannel,
    roleStats,
    insights,
    rsiProposals,
    activeRsiRules,
  };

  return {
    goalId,
    nodes,
    events: cappedEvents,
    retrospect,
  };
}
