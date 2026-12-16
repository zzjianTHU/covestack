import type { Decision, DecisionStatus, Session } from './types.js';

export interface ResolveDecisionTargetOptions {
  activeSessionId?: string | null;
  /**
   * When resolving a goal-bound decision with status 'approved', the daemon
   * archives all child sessions of that goal (`archiveGoalChildSessions`).
   * Passing the resolved status lets callers avoid routing follow-up messages
   * into sessions that were just archived before WebSocket updates arrive.
   */
  resolvedStatus?: DecisionStatus;
}

function isArchivedForDecision(
  session: Session,
  decision: Pick<Decision, 'goalId'>,
  resolvedStatus?: DecisionStatus
): boolean {
  if (session.archived) return true;
  if (
    resolvedStatus === 'approved' &&
    decision.goalId &&
    session.goalId &&
    session.goalId === decision.goalId
  ) {
    return true;
  }
  return false;
}

function isWritableSession(
  session: Session,
  decision: Pick<Decision, 'goalId'>,
  resolvedStatus?: DecisionStatus
): boolean {
  return (
    !isArchivedForDecision(session, decision, resolvedStatus) &&
    session.pmoRole !== 'archived_readonly' &&
    session.pmoRole !== 'side_ask'
  );
}

function isActiveCoordinator(
  session: Session,
  decision: Pick<Decision, 'goalId'>,
  resolvedStatus?: DecisionStatus
): boolean {
  return (
    isWritableSession(session, decision, resolvedStatus) &&
    (session.pmoRole === 'primary' || session.pmoRole === 'task_overview')
  );
}

/**
 * Determine which chat session should receive the resolution message for a
 * decision card. Never blindly drifts into whatever `task_genie` / `side_ask` /
 * `archived_readonly` session the user happens to be viewing.
 */
export function resolveDecisionTargetSession(
  decision: Pick<Decision, 'projectId' | 'goalId' | 'sessionId'>,
  sessions: ReadonlyArray<Session>,
  options: ResolveDecisionTargetOptions = {}
): Session | undefined {
  const { activeSessionId, resolvedStatus } = options;
  const projectSessions = decision.projectId
    ? sessions.filter((s) => s.projectId === decision.projectId)
    : [...sessions];

  const primaryPmo =
    projectSessions.find((s) => s.pmoRole === 'primary' && !s.archived) ??
    projectSessions.find((s) => s.pmoRole === 'primary');

  // 1. Honor the decision's recorded origin session when present.
  if (decision.sessionId) {
    const origin = projectSessions.find((s) => s.id === decision.sessionId);
    if (origin) {
      if (origin.pmoRole === 'archived_readonly') {
        if (primaryPmo) return primaryPmo;
      } else if (origin.pmoRole !== 'side_ask') {
        if (isWritableSession(origin, decision, resolvedStatus)) {
          return origin;
        }
        // Origin was archived (or just archived on approval) — escalate to its parent coordinator.
        if (origin.parentSessionId) {
          const parent = projectSessions.find((s) => s.id === origin.parentSessionId);
          if (parent) {
            if (parent.pmoRole === 'archived_readonly' && primaryPmo) {
              return primaryPmo;
            }
            if (isActiveCoordinator(parent, decision, resolvedStatus)) {
              return parent;
            }
          }
        }
      }
    }
  }

  // 2. For goal-scoped decisions without a live origin session, route to the goal's active task_overview.
  if (decision.goalId) {
    const goalOverview = projectSessions.find(
      (s) =>
        s.goalId === decision.goalId &&
        s.pmoRole === 'task_overview' &&
        isWritableSession(s, decision, resolvedStatus)
    );
    if (goalOverview) return goalOverview;
  }

  // 3. Default to the project's primary PMO console (never drift to an unrelated task_genie).
  if (primaryPmo) return primaryPmo;

  // 4. Last-resort fallback if a project somehow has no primary PMO: allow an active coordinator only.
  if (activeSessionId) {
    const active = projectSessions.find((s) => s.id === activeSessionId);
    if (active && isActiveCoordinator(active, decision, resolvedStatus)) {
      return active;
    }
  }

  return projectSessions.find((s) => isActiveCoordinator(s, decision, resolvedStatus));
}

export function formatDecisionTargetLabel(session: Pick<Session, 'pmoRole' | 'title'>): string {
  if (session.pmoRole === 'primary') return 'PMO 指挥台';
  return session.title || '目标会话';
}
