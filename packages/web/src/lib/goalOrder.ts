import type { Goal, Session } from '@coveworker/shared';

const HORIZON_RANK: Record<Goal['horizon'], number> = {
  near: 0,
  mid: 1,
  far: 2,
};

const CN_DIGIT_MAP: Record<string, string> = {
  零: '0',
  一: '1',
  二: '2',
  三: '3',
  四: '4',
  五: '5',
  六: '6',
  七: '7',
  八: '8',
  九: '9',
  十: '10',
};

function normalizeOrderKey(title: string): string {
  return title
    .replace(/第\s*([零一二三四五六七八九十])\s*步/g, (_, d: string) => `第${CN_DIGIT_MAP[d] ?? d}步`)
    .replace(/阶段\s*([零一二三四五六七八九十])/g, (_, d: string) => `阶段${CN_DIGIT_MAP[d] ?? d}`);
}

/**
 * Deterministic task ordering for Sidebar & ProjectBoard:
 * 1. Horizon (short -> mid -> long)
 * 2. Natural phase/stage & alphanumeric title order (e.g. 阶段一·1A < 1B < 1C < 阶段二·2A < 2B)
 * 3. sortOrder & createdAt fallback
 */
export function compareGoalsByOrder(a: Goal, b: Goal): number {
  const ha = HORIZON_RANK[a.horizon] ?? 1;
  const hb = HORIZON_RANK[b.horizon] ?? 1;
  if (ha !== hb) return ha - hb;

  const ka = normalizeOrderKey(a.title || '');
  const kb = normalizeOrderKey(b.title || '');
  const titleCmp = ka.localeCompare(kb, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
  if (titleCmp !== 0) return titleCmp;

  if ((a.sortOrder ?? 0) !== (b.sortOrder ?? 0)) {
    return (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
  }
  return a.createdAt - b.createdAt;
}

/**
 * Partitions a Goal's unarchived task_genie subagents consistently across Sidebar, Board, and GoalStatusView:
 * - primarySubs: all running sessions + active selected session + latest 1 session per roleId
 * - olderSubs: superseded idle historical sessions of the same role
 * - nestedByParentId: depth >= 2 children grouped under their parent subagent (for delegated sub-coordinators)
 */
export function partitionGoalSubagents(
  subs: Session[],
  activeSessionId?: string,
  runningSessionIds?: Set<string>
): {
  primarySubs: Session[];
  olderSubs: Session[];
  nestedByParentId: Map<string, Session[]>;
} {
  const subIdSet = new Set(subs.map((s) => s.id));
  const nestedByParentId = new Map<string, Session[]>();
  const topLevelSubs: Session[] = [];

  for (const s of subs) {
    if (s.parentSessionId && subIdSet.has(s.parentSessionId)) {
      const list = nestedByParentId.get(s.parentSessionId) ?? [];
      list.push(s);
      nestedByParentId.set(s.parentSessionId, list);
    } else {
      topLevelSubs.push(s);
    }
  }

  for (const list of nestedByParentId.values()) {
    list.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
  }

  const sorted = [...topLevelSubs].sort(
    (a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt)
  );
  const seenRoles = new Set<string>();
  const primarySubs: Session[] = [];
  const olderSubs: Session[] = [];

  for (const gs of sorted) {
    const isSelected = Boolean(activeSessionId && gs.id === activeSessionId);
    const isRunning = gs.status === 'running' || Boolean(runningSessionIds?.has(gs.id));
    const hasRunningChild = (nestedByParentId.get(gs.id) ?? []).some(
      (c) => c.status === 'running' || Boolean(runningSessionIds?.has(c.id))
    );
    const roleKey = gs.roleId || gs.title;
    if (isRunning || hasRunningChild || isSelected || !seenRoles.has(roleKey)) {
      seenRoles.add(roleKey);
      primarySubs.push(gs);
    } else {
      olderSubs.push(gs);
    }
  }

  return { primarySubs, olderSubs, nestedByParentId };
}
