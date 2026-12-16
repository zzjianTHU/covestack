import type {
  GoalCommEvent,
  GoalCommEventKind,
  GoalCommNode,
  GoalCommsGraph,
  PmoSessionRole,
  Role,
  Session,
} from '@coveworker/shared';
import { mapRoleRow, mapSessionRow, type DbHandle } from '../db/database.js';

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
      `SELECT id, target_session_id, source_session_id, kind, title, summary, created_at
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
    created_at: number;
  }>;

  for (const rep of reportRows) {
    const fromId = normalizeSessionId(rep.source_session_id);
    const toId = normalizeSessionId(rep.target_session_id);
    if (!fromId || !toId || fromId === toId) continue;

    const mapped = reportKindLabel(String(rep.kind));
    const createdAt = Number(rep.created_at);
    const summary = cleanCommSnippet(String(rep.summary || rep.title || ''));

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

  return {
    goalId,
    nodes,
    events: cappedEvents,
  };
}
