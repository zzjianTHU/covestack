export type EngineType = 'claude' | 'codex' | 'gemini' | 'api' | 'generic' | 'mock';

export type ApiWireFormat = 'anthropic' | 'openai';

export type EngineHealthStatus =
  | 'ok'
  | 'missing'
  | 'broken'
  | 'signedout'
  | 'rate_limited';

export interface EngineConfig {
  id: string;
  name: string;
  type: EngineType;
  binaryPath: string;
  defaultModel: string;
  defaultEffort: string;
  availableModels: string[];
  availableEfforts: string[];
  modelEfforts?: Record<string, string[]>;
  argsTemplate?: string | null;
  envVars?: Record<string, string>;
  healthStatus: EngineHealthStatus;
  healthMessage: string;
  fixHint?: string | null;
  version?: string | null;
  window3hLimitTokens: number;
  window7dLimitTokens: number;
  cooldownUntil?: number | null;
  lastCheckedAt?: number | null;
}

export type RolePermission = 'read_only' | 'worktree_write' | 'full_write';

export interface FallbackTarget {
  engineId: string;
  model?: string;
  effort?: string;
}

export interface Role {
  id: string;
  slug: string;
  name: string;
  title: string;
  avatarKey: string;
  accentColor: string;
  permission: RolePermission;
  description: string;
  systemPrompt: string;
  primaryEngineId: string;
  primaryModel: string;
  primaryEffort: string;
  fallbackChain: FallbackTarget[];
  skillNames: string[];
  isCoordinator: boolean;
  sortOrder: number;
}

export type GoalStageKey = 'plan' | 'develop' | 'test' | 'accept';

export type StageAssignments = Partial<Record<GoalStageKey, string | null>>;

export type GoalHorizon = 'near' | 'mid' | 'far';

export type GoalStatus =
  | 'not_started'
  | 'developing'
  | 'awaiting_test'
  | 'testing'
  | 'awaiting_acceptance'
  | 'needs_decision'
  | 'done';

export type AcceptanceMode = 'ai_auto' | 'human';

export type GoalRuntimeHealth = 'idle' | 'active' | 'stalled';

export type GoalTrack = 'main' | 'side' | 'watcher';

export type GoalComplexity = 'S' | 'M' | 'L';

export type GoalCollabMode = 'single' | 'relay' | 'parallel_worktree' | 'blind_review';

export type GoalCheckpointStatus = 'pending' | 'passed' | 'blocked';

export interface GoalCheckpoint {
  id: string;
  label: string;
  stage?: GoalStageKey;
  status: GoalCheckpointStatus;
  gateType?: 'auto' | 'human_decision';
  note?: string;
}

export interface GoalAssessment {
  complexity?: GoalComplexity;
  priorityReason?: string;
  collabMode?: GoalCollabMode;
  estimatedEffort?: string;
  risks?: string[];
}

export type GoalDependencyKind = 'blocks' | 'relates';

export interface GoalDependency {
  id: string;
  projectId: string;
  fromGoalId: string;
  toGoalId: string;
  kind: GoalDependencyKind;
  createdAt: number;
}

export interface Goal {
  id: string;
  projectId: string;
  title: string;
  description: string;
  horizon: GoalHorizon;
  status: GoalStatus;
  track: GoalTrack;
  parentGoalId?: string | null;
  acceptanceMode: AcceptanceMode;
  assignedRoleId?: string | null;
  stageAssignments?: StageAssignments;
  staleStages?: GoalStageKey[];
  deliverables?: string[];
  acceptanceCriteria?: string[];
  checkpoints?: GoalCheckpoint[];
  assessment?: GoalAssessment | null;
  activeRunId?: string | null;
  runtimeHealth: GoalRuntimeHealth;
  lastHeartbeatAt?: number | null;
  worktreeId?: string | null;
  prUrl?: string | null;
  priority: number;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export type IdeaStatus = 'inbox' | 'scheduled' | 'merged' | 'conflict' | 'archived';

export interface Idea {
  id: string;
  projectId: string;
  content: string;
  status: IdeaStatus;
  linkedGoalId?: string | null;
  pmoNote?: string | null;
  conflictReason?: string | null;
  createdAt: number;
  updatedAt: number;
}

export type DecisionStatus = 'pending' | 'approved' | 'rejected' | 'revised';

export type DecisionRisk =
  | 'normal'
  | 'frontend_ux'
  | 'high_risk_guard'
  | 'review_limit'
  | 'db_destructive';

export interface DecisionOption {
  id: string;
  label: string;
  consequence: string;
}

export interface Decision {
  id: string;
  projectId: string;
  goalId?: string | null;
  title: string;
  summary: string;
  recommendation: string;
  options: DecisionOption[];
  riskType: DecisionRisk;
  diffPreview?: string | null;
  previewUrl?: string | null;
  status: DecisionStatus;
  resolutionNote?: string | null;
  resolvedOptionId?: string | null;
  createdAt: number;
  resolvedAt?: number | null;
}

export interface DeliveryProfile {
  githubRepo?: string;
  autoCreatePr: boolean;
  maxReviewRounds: number;
  autoMergeLowRisk: boolean;
  autoCleanupWorktree: boolean;
  blockDestructiveDb: boolean;
  deployCommand?: string;
  previewUrl?: string;
  healthcheckUrl?: string;
}

export type GhCliStatus = 'authed' | 'unauthenticated' | 'not_installed' | 'error';

export interface DeliveryDiagnostics {
  projectName: string;
  repoPath: string;
  repoExists: boolean;
  isGitRepo: boolean;
  currentBranch: string | null;
  remoteName: string | null;
  remoteUrl: string | null;
  detectedGithubRepo: string | null;
  githubRepoMismatch: boolean;
  ghCliInstalled: boolean;
  ghCliAuthed: boolean;
  ghCliStatus: GhCliStatus;
  ghCliMessage: string;
}

export interface Project {
  id: string;
  name: string;
  repoPath: string;
  defaultBranch: string;
  firstPrinciples: string;
  deliveryProfile: DeliveryProfile;
  createdAt: number;
  updatedAt: number;
}

export type WorktreeStatus = 'active' | 'archived' | 'removed';

export interface WorktreeRecord {
  headCommitSha?: string | null;
  baseCommitSha?: string | null;
  execNodeId?: string | null;
  id: string;
  projectId: string;
  goalId?: string | null;
  branchName: string;
  path: string;
  baseBranch: string;
  status: WorktreeStatus;
  snapshotPath?: string | null;
  createdAt: number;
  cleanedAt?: number | null;
}

export interface WorktreeDiff {
  worktreeId: string;
  branchName: string;
  filesChanged: number;
  insertions: number;
  deletions: number;
  statusText: string;
  diffText: string;
  truncated: boolean;
}

export type SessionMode = 'pmo_chat' | 'side_ask' | 'worker';
export type SessionStatus = 'idle' | 'running' | 'stalled' | 'error';
export type PmoSessionRole =
  | 'primary'
  | 'archived_readonly'
  | 'side_ask'
  | 'task_overview'
  | 'task_genie';

export interface Session {
  displayAgentName?: string;
  displayNodeName?: string;
  headCommitSha?: string | null;
  baseCommitSha?: string | null;
  execNodeId?: string | null;
  publishedAgentId?: string | null;
  visibility?: 'private' | 'shared';
  initiatorName?: string | null;
  initiatorMemberId?: string | null;
  id: string;
  projectId: string;
  title: string;
  mode: SessionMode;
  pmoRole: PmoSessionRole;
  roleId: string;
  goalId?: string | null;
  parentSessionId?: string | null;
  spawnDepth?: number;
  externalSessionId?: string | null;
  worktreeId?: string | null;
  tokenUsed: number;
  tokenBudget: number;
  compactionCount: number;
  status: SessionStatus;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

export type WorkspaceSpawnMode = 'inherit' | 'shared_worktree' | 'isolated_worktree';
export type ContextIsolationMode = 'isolated' | 'facts_only' | 'handoff';

export interface TaskContextCapsule {
  goalId: string;
  projectId: string;
  factsLayer: string;
  handoffLayer: string;
  fileMap: string[];
  verifiedCommands: string[];
  updatedBySessionId?: string | null;
  updatedAt: number;
}

export interface QuestionOptionItem {
  id: string;
  label: string;
  recommended?: boolean;
}

export interface QuestionPromptItem {
  id: string;
  question: string;
  options: QuestionOptionItem[];
}

export interface QuestionPromptCard {
  id: string;
  sessionId: string;
  questions: QuestionPromptItem[];
  status: 'pending' | 'answered';
  answers?: Record<string, string>;
  createdAt: number;
}

export type LoopJobStatus = 'active' | 'paused' | 'completed' | 'cancelled';

export interface LoopJob {
  id: string;
  projectId: string;
  sessionId: string;
  goalId?: string | null;
  prompt: string;
  intervalSec: number;
  maxRuns: number;
  runCount: number;
  status: LoopJobStatus;
  nextRunAt: number;
  lastRunAt?: number | null;
  lastError?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SubagentTraceInfo {
  id?: string;
  role: string;
  typeName?: string;
  task?: string;
  status: 'running' | 'completed' | 'failed';
}

export interface TraceStep {
  id: string;
  kind: 'thinking' | 'tool' | 'handoff' | 'info' | 'warning' | 'subagent';
  label: string;
  detail?: string;
  artifactId?: string;
  subagent?: SubagentTraceInfo;
  timestamp: number;
}

export interface PlanItem {
  id: string;
  label: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface CollapsedTrace {
  durationMs: number;
  steps: TraceStep[];
  artifactIds: string[];
}

export type MessageSenderType = 'user' | 'role' | 'system';

export interface ChatMessage {
  id: string;
  sessionId: string;
  senderType: MessageSenderType;
  roleId?: string | null;
  content: string;
  collapsedTrace?: CollapsedTrace | null;
  mentions: string[];
  metadata?: Record<string, unknown> | null;
  createdAt: number;
}

export type TaskRunStatus =
  | 'queued'
  | 'running'
  | 'stalled'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type TaskRunRecoveryStatus = 'pending' | 'resumed' | 'skipped' | 'exhausted';
export type TaskRunOriginKind =
  | 'chat'
  | 'dependency_wave'
  | 'lead_dispatch'
  | 'subagent_spawn'
  | 'subagent_send'
  | 'pmo_wake'
  | 'auto_resume';

export interface TaskRun {
  parentRunId?: string | null;
  headCommitSha?: string | null;
  baseCommitSha?: string | null;
  clientRequestId?: string | null;
  publishedAgentId?: string | null;
  initiatorMemberId?: string | null;
  id: string;
  sessionId: string;
  projectId: string;
  goalId?: string | null;
  roleId: string;
  workerNodeId: string;
  engineId: string;
  model?: string | null;
  worktreeId?: string | null;
  status: TaskRunStatus;
  originKind?: TaskRunOriginKind;
  recoveryStatus?: TaskRunRecoveryStatus | null;
  recoveryAttempt?: number;
  startedAt: number;
  lastHeartbeatAt: number;
  finishedAt?: number | null;
  tokenInput: number;
  tokenOutput: number;
  handoffSummary?: string | null;
  error?: string | null;
}

export interface QuotaWindowSummary {
  engineId: string;
  engineName: string;
  engineType: EngineType;
  status: EngineHealthStatus;
  window3hUsedTokens: number;
  window3hLimitTokens: number;
  window3hPercent: number;
  window7dUsedTokens: number;
  window7dLimitTokens: number;
  window7dPercent: number;
  cooldownUntil?: number | null;
}

export interface WorkerNodeInfo {
  id: string;
  name: string;
  kind: 'local' | 'remote';
  status: 'online' | 'busy' | 'offline';
  capabilities: EngineType[];
  activeRunCount: number;
  lastSeenAt: number;
}

export interface WorktreeCollision {
  file: string;
  worktreeIds: string[];
}

export interface ProjectBoardSnapshot {
  worktreeCollisions?: WorktreeCollision[];
  project: Project;
  goals: Goal[];
  dependencies: GoalDependency[];
  ideas: Idea[];
  decisions: Decision[];
  worktrees: WorktreeRecord[];
  activeRuns: TaskRun[];
  openIncidents?: PmoIncident[];
}

export interface DbGuardFinding {
  file?: string;
  line?: number;
  rule: string;
  snippet: string;
  severity: 'blocker' | 'warning';
}

export type DeliveryStage =
  | 'db_guard'
  | 'review_gate'
  | 'pr_create'
  | 'merge'
  | 'deploy'
  | 'smoke_verify'
  | 'done'
  | 'blocked'
  | 'failed';

export interface DeliveryRun {
  id: string;
  projectId: string;
  goalId?: string | null;
  worktreeId?: string | null;
  stage: DeliveryStage;
  reviewRound: number;
  maxReviewRounds: number;
  prUrl?: string | null;
  findings: DbGuardFinding[];
  reviewSummary?: string | null;
  smokeStatus?: string | null;
  createdAt: number;
  updatedAt: number;
}

export type RemoteChannelId = 'telegram' | 'feishu';

export interface RemoteChannelConfig {
  id: RemoteChannelId;
  enabled: boolean;
  status: 'disconnected' | 'connected' | 'error';
  statusMessage: string;
  config: {
    botToken?: string;
    chatId?: string;
    webhookUrl?: string;
    appId?: string;
    appSecret?: string;
    verificationToken?: string;
  };
  updatedAt: number;
}

export type SkillScope = 'global' | 'project';
export type SkillTier = 'base' | 'specialized';

export interface SkillDescriptor {
  name: string;
  description: string;
  scope: SkillScope;
  tier?: SkillTier;
  source: string;
  filePath: string;
  dirPath: string;
}

export type PmoIncidentSeverity = 'info' | 'warning' | 'blocker' | 'error';
export type PmoIncidentStatus = 'open' | 'acknowledged' | 'resolved';
export type PmoIncidentCategory =
  | 'runtime_error'
  | 'stalled'
  | 'empty_reply'
  | 'self_reported_blocker'
  | 'mcp_escalation';

export interface PmoIncident {
  id: string;
  projectId: string;
  goalId?: string | null;
  sessionId?: string | null;
  runId?: string | null;
  roleId?: string | null;
  roleName: string;
  severity: PmoIncidentSeverity;
  category: PmoIncidentCategory;
  summary: string;
  detail?: string | null;
  status: PmoIncidentStatus;
  pmoNotifiedAt?: number | null;
  pmoWokenAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectRuleFile {
  name: string;
  filePath: string;
  sizeBytes: number;
  preview: string;
}

export interface CliInjectionPreview {
  roleId: string;
  engineId: string;
  permission: RolePermission;
  cliCommandPreview: string;
  permissionFlags: string[];
  worktreePolicy: string;
  effectiveSystemPrompt: string;
  boundSkills: SkillDescriptor[];
  projectRules: ProjectRuleFile[];
}


export interface ChatAttachment {
  id: string;
  fileName: string;
  storedName: string;
  filePath: string;
  url: string;
  mimeType: string;
  size: number;
  isImage: boolean;
}

export interface ActorIdentity {
  kind: 'owner' | 'member';
  id: string;
  name: string;
  projectIds: string[];
}

export type NodeProbeFailureCategory = 'ok' | 'ssh_unreachable' | 'auth_failed' |
  'repo_missing' | 'not_git_repo' | 'python_missing' | 'engine_unavailable';

export interface NodeEngineProbe {
  engineType: EngineType;
  available: boolean;
  signedIn: boolean;
  binaryPath?: string | null;
  version?: string | null;
  detail?: string | null;
}

export interface NodeProbeResult {
  ok: boolean;
  status: 'online' | 'offline' | 'degraded';
  category: NodeProbeFailureCategory;
  message: string;
  repoRoot?: string | null;
  branch?: string | null;
  headSha?: string | null;
  engines: NodeEngineProbe[];
  checkedAt: number;
}

export interface ExecNode {
  id: string;
  projectId: string;
  name: string;
  kind: 'local' | 'ssh';
  sshHost?: string;
  repoPath?: string;
  maxConcurrency: number;
  status: NodeProbeResult['status'];
  capabilities: EngineType[];
  activeRunCount: number;
  branch?: string | null;
  headSha?: string | null;
  lastProbe?: NodeProbeResult | null;
  lastSeenAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceMember {
  id: string;
  projectId: string;
  name: string;
  active: boolean;
  createdAt: number;
  revokedAt?: number | null;
}

export interface PublishedAgent {
  id: string;
  projectId: string;
  roleId: string;
  name: string;
  description: string;
  engineId: string;
  engineType: EngineType;
  permission: 'read_only' | 'worktree_write';
  allowHandoff: boolean;
  dailyRunLimit: number;
  dailyTokenLimit: number;
  nodeIds: string[];
  memberIds?: string[];
  enabled: boolean;
  remainingRuns24h?: number;
  remainingTokens24h?: number;
  defaultBranch?: string | null;
  headSha?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface WorktreeChangedFile {
  path: string;
  oldPath?: string | null;
  status: 'M' | 'A' | 'D' | 'R' | 'U';
  insertions: number;
  deletions: number;
}
export interface WorktreeFileManifest {
  worktreeId: string;
  branchName: string;
  baseCommitSha?: string | null;
  headCommitSha?: string | null;
  totalFiles: number;
  totalInsertions: number;
  totalDeletions: number;
  files: WorktreeChangedFile[];
}
export interface DiffLine {
  type: 'context' | 'add' | 'del';
  oldLine?: number | null;
  newLine?: number | null;
  content: string;
}
export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}
export interface WorktreeFileDiff {
  worktreeId: string;
  path: string;
  status: WorktreeChangedFile['status'];
  insertions: number;
  deletions: number;
  isBinary: boolean;
  hunks: DiffHunk[];
  rawPatch: string;
}
export interface DiffLineAnnotation {
  filePath: string;
  startLine: number;
  endLine?: number;
  side?: 'new' | 'old';
  snippet?: string;
  comment: string;
}

export type AppUpdatePhase =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'updating'
  | 'restarting'
  | 'updated'
  | 'error'
  | 'unsupported';

export type AppUpdateStep =
  | 'fetching'
  | 'stashing'
  | 'pulling'
  | 'installing'
  | 'building'
  | 'unstashing'
  | 'restarting';

export interface AppUpdateCommit {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  date: string;
}

export interface AppUpdateState {
  phase: AppUpdatePhase;
  supported: boolean;
  repoDir: string | null;
  repoSlug: string | null;
  repoUrl: string | null;
  compareUrl: string | null;
  remoteName: string;
  branch: string;
  currentVersion: string;
  localCommit: string | null;
  localShortCommit: string | null;
  localCommitSubject: string | null;
  localCommitDate: string | null;
  remoteCommit: string | null;
  remoteShortCommit: string | null;
  remoteCommitSubject: string | null;
  remoteCommitDate: string | null;
  behindCount: number;
  aheadCount: number;
  hasUpdate: boolean;
  pendingCommits: AppUpdateCommit[];
  dirtyWorkingTree: boolean;
  dirtyFileCount: number;
  needsInstall: boolean;
  needsDesktopRebuild: boolean;
  autoCheckEnabled: boolean;
  checkIntervalMs: number;
  lastCheckedAt: number | null;
  nextCheckAt: number | null;
  step: AppUpdateStep | null;
  stepLabel: string | null;
  lastUpdatedAt: number | null;
  lastError: string | null;
  lastOutputTail: string | null;
  stashRef: string | null;
  restartRequired: boolean;
}

export type CoopRoomRole = 'offline' | 'host' | 'peer';

export type CoopGeniePermission = 'off' | 'ask' | 'auto';

export interface CoopSharedEngineOffer {
  offerId: string;
  peerId: string;
  peerName: string;
  engineId: string;
  engineName: string;
  engineType: EngineType;
  isSubscriptionCli: boolean;
  defaultModel: string;
  availableModels: string[];
  roleId?: string | null;
  roleName?: string | null;
  permission: CoopGeniePermission;
  dailyRunLimit: number;
  remainingRuns24h: number;
}

export interface CoopPeerInfo {
  peerId: string;
  name: string;
  isHost: boolean;
  online: boolean;
  joinedAt: number;
  lastSeenAt: number;
  offers: CoopSharedEngineOffer[];
}

export interface CoopTaskAssignment {
  goalId: string;
  taskTitle: string;
  assigneePeerId: string;
  assigneeName: string;
  offerId: string;
  engineName: string;
  engineType: EngineType;
  status: 'pending_approval' | 'running' | 'patch_ready' | 'merged' | 'failed' | 'node_offline';
  worktreeId?: string | null;
  decisionId?: string | null;
  filesTouched: string[];
  summary?: string | null;
  error?: string | null;
  updatedAt: number;
}

export interface CoopFileCollision {
  filePath: string;
  goalIds: string[];
  owners: string[];
  detectedAt: number;
}

export interface CoopApprovalRequest {
  requestId: string;
  roomCode: string;
  requesterName: string;
  goalId: string;
  taskTitle: string;
  promptPreview: string;
  offerId: string;
  engineId: string;
  engineName: string;
  createdAt: number;
}

export interface CoopRoomState {
  mode: CoopRoomRole;
  connected: boolean;
  roomCode: string | null;
  relayUrl: string | null;
  embeddedRelayUrl?: string | null;
  projectId: string | null;
  projectName: string | null;
  selfPeerId: string | null;
  selfName: string;
  hostName: string | null;
  hostOnline: boolean;
  peers: CoopPeerInfo[];
  localPermissions: Record<string, CoopGeniePermission>;
  localDailyRunLimit: number;
  assignments: CoopTaskAssignment[];
  collisions: CoopFileCollision[];
  pendingApprovals: CoopApprovalRequest[];
  remoteBoardSnapshot?: ProjectBoardSnapshot | null;
  lastError?: string | null;
}
