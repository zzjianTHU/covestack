import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type {
  ChatMessage,
  Decision,
  DeliveryProfile,
  DeliveryRun,
  EngineConfig,
  Goal,
  GoalDependency,
  Idea,
  LoopJob,
  PmoIncident,
  Project,
  RemoteChannelConfig,
  Role,
  Session,
  SkillTier,
  TaskContextCapsule,
  TaskRun,
  WorktreeRecord,
} from '@coveworker/shared';
import { COLLAB_SCHEMA_SQL, SCHEMA_SQL } from './schema.js';

export interface DbStatement {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface DbHandle {
  exec(sql: string): void;
  prepare(sql: string): DbStatement;
  close(): void;
}

export function createDatabase(dbPath: string): DbHandle {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  let db: DbHandle;
  const builtinSqlite = (
    process as unknown as {
      getBuiltinModule?: (id: string) => { DatabaseSync: new (p: string) => DbHandle } | undefined;
    }
  ).getBuiltinModule?.('node:sqlite');

  if (builtinSqlite?.DatabaseSync) {
    db = new builtinSqlite.DatabaseSync(dbPath);
  } else {
    const req = createRequire(import.meta.url);
    const BetterSqlite3 = req('better-sqlite3') as new (p: string) => DbHandle;
    db = new BetterSqlite3(dbPath);
  }

  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  ensureColumn(db, 'roles', 'skill_names', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'goals', 'stage_assignments', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'goals', 'track', "TEXT NOT NULL DEFAULT 'main'");
  ensureColumn(db, 'goals', 'parent_goal_id', 'TEXT');
  ensureColumn(db, 'goals', 'stale_stages', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'goals', 'deliverables', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'goals', 'acceptance_criteria', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'goals', 'checkpoints', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'goals', 'assessment', 'TEXT');
  ensureColumn(db, 'sessions', 'archived', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'sessions', 'parent_session_id', 'TEXT');
  ensureColumn(db, 'sessions', 'spawn_depth', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'sessions', 'pmo_role', "TEXT NOT NULL DEFAULT 'task_overview'");
  ensureColumn(db, 'sessions', 'initiator_member_id', "TEXT");
  ensureColumn(db, 'sessions', 'initiator_name', "TEXT");
  ensureColumn(db, 'sessions', 'visibility', "TEXT NOT NULL DEFAULT 'private'");
  ensureColumn(db, 'sessions', 'published_agent_id', "TEXT");
  ensureColumn(db, 'sessions', 'exec_node_id', "TEXT");
  ensureColumn(db, 'sessions', 'base_commit_sha', "TEXT");
  ensureColumn(db, 'sessions', 'head_commit_sha', "TEXT");
  ensureColumn(db, 'task_runs', 'initiator_member_id', "TEXT");
  ensureColumn(db, 'task_runs', 'published_agent_id', "TEXT");
  ensureColumn(db, 'task_runs', 'client_request_id', "TEXT");
  ensureColumn(db, 'task_runs', 'base_commit_sha', "TEXT");
  ensureColumn(db, 'task_runs', 'head_commit_sha', "TEXT");
  ensureColumn(db, 'task_runs', 'parent_run_id', "TEXT");
  ensureColumn(db, 'task_runs', 'origin_kind', "TEXT NOT NULL DEFAULT 'chat'");
  ensureColumn(db, 'task_runs', 'recovery_status', 'TEXT');
  ensureColumn(db, 'task_runs', 'recovery_attempt', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'worktrees', 'exec_node_id', "TEXT");
  ensureColumn(db, 'worktrees', 'base_commit_sha', "TEXT");
  ensureColumn(db, 'worktrees', 'head_commit_sha', "TEXT");
  db.exec('CREATE INDEX IF NOT EXISTS idx_runs_recovery ON task_runs(recovery_status, started_at);');
  db.exec(COLLAB_SCHEMA_SQL);
  return db;
}

function ensureColumn(db: DbHandle, table: string, column: string, ddl: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((col) => col.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl};`);
  }
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mapEngineRow(row: Record<string, unknown>): EngineConfig {
  return {
    id: String(row.id),
    name: String(row.name),
    type: row.type as EngineConfig['type'],
    binaryPath: String(row.binary_path),
    defaultModel: String(row.default_model),
    defaultEffort: String(row.default_effort),
    availableModels: parseJson(row.available_models as string, []),
    availableEfforts: parseJson(row.available_efforts as string, ['low', 'medium', 'high']),
    argsTemplate: (row.args_template as string | null) ?? null,
    envVars: parseJson(row.env_vars as string, {}),
    healthStatus: row.health_status as EngineConfig['healthStatus'],
    healthMessage: String(row.health_message ?? ''),
    fixHint: (row.fix_hint as string | null) ?? null,
    version: (row.version as string | null) ?? null,
    window3hLimitTokens: Number(row.window_3h_limit_tokens ?? 500_000),
    window7dLimitTokens: Number(row.window_7d_limit_tokens ?? 5_000_000),
    cooldownUntil: row.cooldown_until != null ? Number(row.cooldown_until) : null,
    lastCheckedAt: row.last_checked_at != null ? Number(row.last_checked_at) : null,
  };
}

export function mapRoleRow(row: Record<string, unknown>): Role {
  return {
    id: String(row.id),
    slug: String(row.slug),
    name: String(row.name),
    title: String(row.title),
    avatarKey: String(row.avatar_key),
    accentColor: String(row.accent_color),
    permission: row.permission as Role['permission'],
    description: String(row.description),
    systemPrompt: String(row.system_prompt),
    primaryEngineId: String(row.primary_engine_id),
    primaryModel: String(row.primary_model),
    primaryEffort: String(row.primary_effort),
    fallbackChain: parseJson(row.fallback_chain as string, []),
    skillNames: parseJson(row.skill_names as string, []),
    isCoordinator: Boolean(row.is_coordinator),
    sortOrder: Number(row.sort_order ?? 0),
  };
}

export function mapProjectRow(row: Record<string, unknown>): Project {
  const defaultProfile: DeliveryProfile = {
    autoCreatePr: true,
    maxReviewRounds: 2,
    autoMergeLowRisk: true,
    autoCleanupWorktree: true,
    blockDestructiveDb: true,
  };
  return {
    id: String(row.id),
    name: String(row.name),
    repoPath: String(row.repo_path),
    defaultBranch: String(row.default_branch),
    firstPrinciples: String(row.first_principles ?? ''),
    deliveryProfile: {
      ...defaultProfile,
      ...parseJson<Partial<DeliveryProfile>>(row.delivery_profile as string, {}),
    },
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapGoalRow(row: Record<string, unknown>): Goal {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    description: String(row.description ?? ''),
    horizon: row.horizon as Goal['horizon'],
    status: row.status as Goal['status'],
    track: (row.track as Goal['track']) || 'main',
    parentGoalId: (row.parent_goal_id as string | null) ?? null,
    acceptanceMode: row.acceptance_mode as Goal['acceptanceMode'],
    assignedRoleId: (row.assigned_role_id as string | null) ?? null,
    stageAssignments: parseJson(row.stage_assignments as string, {}),
    staleStages: parseJson(row.stale_stages as string, []),
    deliverables: parseJson(row.deliverables as string, []),
    acceptanceCriteria: parseJson(row.acceptance_criteria as string, []),
    checkpoints: parseJson(row.checkpoints as string, []),
    assessment: parseJson(row.assessment as string | null, null),
    activeRunId: (row.active_run_id as string | null) ?? null,
    runtimeHealth: row.runtime_health as Goal['runtimeHealth'],
    lastHeartbeatAt: row.last_heartbeat_at != null ? Number(row.last_heartbeat_at) : null,
    worktreeId: (row.worktree_id as string | null) ?? null,
    prUrl: (row.pr_url as string | null) ?? null,
    priority: Number(row.priority ?? 3),
    sortOrder: Number(row.sort_order ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapGoalDependencyRow(row: Record<string, unknown>): GoalDependency {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    fromGoalId: String(row.from_goal_id),
    toGoalId: String(row.to_goal_id),
    kind: (row.kind as GoalDependency['kind']) || 'blocks',
    createdAt: Number(row.created_at),
  };
}

export function mapIdeaRow(row: Record<string, unknown>): Idea {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    content: String(row.content),
    status: row.status as Idea['status'],
    linkedGoalId: (row.linked_goal_id as string | null) ?? null,
    pmoNote: (row.pmo_note as string | null) ?? null,
    conflictReason: (row.conflict_reason as string | null) ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapDecisionRow(row: Record<string, unknown>): Decision {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    goalId: (row.goal_id as string | null) ?? null,
    title: String(row.title),
    summary: String(row.summary),
    recommendation: String(row.recommendation),
    options: parseJson(row.options as string, []),
    riskType: row.risk_type as Decision['riskType'],
    diffPreview: (row.diff_preview as string | null) ?? null,
    previewUrl: (row.preview_url as string | null) ?? null,
    status: row.status as Decision['status'],
    resolutionNote: (row.resolution_note as string | null) ?? null,
    resolvedOptionId: (row.resolved_option_id as string | null) ?? null,
    createdAt: Number(row.created_at),
    resolvedAt: row.resolved_at != null ? Number(row.resolved_at) : null,
  };
}

export function mapWorktreeRow(row: Record<string, unknown>): WorktreeRecord {
  return {
    headCommitSha: row.head_commit_sha as WorktreeRecord['headCommitSha'],
    baseCommitSha: row.base_commit_sha as WorktreeRecord['baseCommitSha'],
    execNodeId: row.exec_node_id as WorktreeRecord['execNodeId'],
    id: String(row.id),
    projectId: String(row.project_id),
    goalId: (row.goal_id as string | null) ?? null,
    branchName: String(row.branch_name),
    path: String(row.path),
    baseBranch: String(row.base_branch),
    status: row.status as WorktreeRecord['status'],
    snapshotPath: (row.snapshot_path as string | null) ?? null,
    createdAt: Number(row.created_at),
    cleanedAt: row.cleaned_at != null ? Number(row.cleaned_at) : null,
  };
}

export function mapSessionRow(row: Record<string, unknown>): Session {
  return {
    headCommitSha: row.head_commit_sha as Session['headCommitSha'],
    baseCommitSha: row.base_commit_sha as Session['baseCommitSha'],
    execNodeId: row.exec_node_id as Session['execNodeId'],
    publishedAgentId: row.published_agent_id as Session['publishedAgentId'],
    visibility: row.visibility as Session['visibility'],
    initiatorName: row.initiator_name as Session['initiatorName'],
    initiatorMemberId: row.initiator_member_id as Session['initiatorMemberId'],
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    mode: row.mode as Session['mode'],
    pmoRole: (row.pmo_role as Session['pmoRole']) || 'task_overview',
    roleId: String(row.role_id),
    goalId: (row.goal_id as string | null) ?? null,
    parentSessionId: (row.parent_session_id as string | null) ?? null,
    spawnDepth: Number(row.spawn_depth ?? 0),
    externalSessionId: (row.external_session_id as string | null) ?? null,
    worktreeId: (row.worktree_id as string | null) ?? null,
    tokenUsed: Number(row.token_used ?? 0),
    tokenBudget: Number(row.token_budget ?? 200_000),
    compactionCount: Number(row.compaction_count ?? 0),
    status: row.status as Session['status'],
    archived: Boolean(row.archived),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapMessageRow(row: Record<string, unknown>): ChatMessage {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    senderType: row.sender_type as ChatMessage['senderType'],
    roleId: (row.role_id as string | null) ?? null,
    content: String(row.content),
    collapsedTrace: parseJson(row.collapsed_trace as string | null, null),
    mentions: parseJson(row.mentions as string, []),
    metadata: parseJson(row.metadata as string | null, null),
    createdAt: Number(row.created_at),
  };
}

export function mapTaskRunRow(row: Record<string, unknown>): TaskRun {
  return {
    parentRunId: row.parent_run_id as TaskRun['parentRunId'],
    headCommitSha: row.head_commit_sha as TaskRun['headCommitSha'],
    baseCommitSha: row.base_commit_sha as TaskRun['baseCommitSha'],
    clientRequestId: row.client_request_id as TaskRun['clientRequestId'],
    publishedAgentId: row.published_agent_id as TaskRun['publishedAgentId'],
    initiatorMemberId: row.initiator_member_id as TaskRun['initiatorMemberId'],
    id: String(row.id),
    sessionId: String(row.session_id),
    projectId: String(row.project_id),
    goalId: (row.goal_id as string | null) ?? null,
    roleId: String(row.role_id),
    workerNodeId: String(row.worker_node_id),
    engineId: String(row.engine_id),
    model: (row.model as string | null) ?? null,
    worktreeId: (row.worktree_id as string | null) ?? null,
    status: row.status as TaskRun['status'],
    originKind: (row.origin_kind as TaskRun['originKind']) || 'chat',
    recoveryStatus: (row.recovery_status as TaskRun['recoveryStatus']) ?? null,
    recoveryAttempt: Number(row.recovery_attempt ?? 0),
    startedAt: Number(row.started_at),
    lastHeartbeatAt: Number(row.last_heartbeat_at),
    finishedAt: row.finished_at != null ? Number(row.finished_at) : null,
    tokenInput: Number(row.token_input ?? 0),
    tokenOutput: Number(row.token_output ?? 0),
    handoffSummary: (row.handoff_summary as string | null) ?? null,
    error: (row.error as string | null) ?? null,
  };
}

export function mapDeliveryRunRow(row: Record<string, unknown>): DeliveryRun {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    goalId: (row.goal_id as string | null) ?? null,
    worktreeId: (row.worktree_id as string | null) ?? null,
    stage: row.stage as DeliveryRun['stage'],
    reviewRound: Number(row.review_round ?? 0),
    maxReviewRounds: Number(row.max_review_rounds ?? 2),
    prUrl: (row.pr_url as string | null) ?? null,
    findings: parseJson(row.findings as string, []),
    reviewSummary: (row.review_summary as string | null) ?? null,
    smokeStatus: (row.smoke_status as string | null) ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapChannelRow(row: Record<string, unknown>): RemoteChannelConfig {
  return {
    id: row.id as RemoteChannelConfig['id'],
    enabled: Boolean(row.enabled),
    status: row.status as RemoteChannelConfig['status'],
    statusMessage: String(row.status_message ?? ''),
    config: parseJson(row.config as string, {}),
    updatedAt: Number(row.updated_at),
  };
}

export function mapTaskContextCapsuleRow(row: Record<string, unknown>): TaskContextCapsule {
  return {
    goalId: String(row.goal_id),
    projectId: String(row.project_id),
    factsLayer: String(row.facts_layer ?? ''),
    handoffLayer: String(row.handoff_layer ?? ''),
    fileMap: parseJson(row.file_map as string, []),
    verifiedCommands: parseJson(row.verified_commands as string, []),
    updatedBySessionId: (row.updated_by_session_id as string | null) ?? null,
    updatedAt: Number(row.updated_at),
  };
}

export function mapLoopJobRow(row: Record<string, unknown>): LoopJob {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    sessionId: String(row.session_id),
    goalId: (row.goal_id as string | null) ?? null,
    prompt: String(row.prompt),
    intervalSec: Number(row.interval_sec),
    maxRuns: Number(row.max_runs ?? 10),
    runCount: Number(row.run_count ?? 0),
    status: row.status as LoopJob['status'],
    nextRunAt: Number(row.next_run_at),
    lastRunAt: row.last_run_at != null ? Number(row.last_run_at) : null,
    lastError: (row.last_error as string | null) ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapPmoIncidentRow(row: Record<string, unknown>): PmoIncident {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    goalId: (row.goal_id as string | null) ?? null,
    sessionId: (row.session_id as string | null) ?? null,
    runId: (row.run_id as string | null) ?? null,
    roleId: (row.role_id as string | null) ?? null,
    roleName: String(row.role_name),
    severity: (row.severity as PmoIncident['severity']) || 'blocker',
    category: (row.category as PmoIncident['category']) || 'runtime_error',
    summary: String(row.summary),
    detail: (row.detail as string | null) ?? null,
    status: (row.status as PmoIncident['status']) || 'open',
    pmoNotifiedAt: row.pmo_notified_at != null ? Number(row.pmo_notified_at) : null,
    pmoWokenAt: row.pmo_woken_at != null ? Number(row.pmo_woken_at) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getSkillPolicyMap(db: DbHandle): Map<string, SkillTier> {
  const rows = db.prepare('SELECT skill_name, tier FROM skill_policies').all() as Array<{
    skill_name: string;
    tier: string;
  }>;
  const map = new Map<string, SkillTier>();
  for (const r of rows) {
    map.set(r.skill_name, r.tier === 'base' ? 'base' : 'specialized');
  }
  return map;
}

export function upsertSkillPolicy(
  db: DbHandle,
  skillName: string,
  tier: SkillTier
): { skillName: string; tier: SkillTier; updatedAt: number } {
  const now = Date.now();
  db.prepare(
    `INSERT INTO skill_policies (skill_name, tier, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(skill_name) DO UPDATE SET tier = excluded.tier, updated_at = excluded.updated_at`
  ).run(skillName, tier, now);
  return { skillName, tier, updatedAt: now };
}
