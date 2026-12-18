export type EngineType = 'claude' | 'codex' | 'gemini' | 'generic' | 'mock';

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

export type DecisionStatus = 'pending' | 'approved' | 'rejected' | 'revised' | 'dismissed';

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
  sessionId?: string | null;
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

export type SessionReportKind = 'completion' | 'blocker' | 'error' | 'info';
export type SessionReportStatus = 'unread' | 'read';

export interface SessionReport {
  id: string;
  projectId: string;
  targetSessionId: string;
  sourceSessionId?: string | null;
  goalId?: string | null;
  incidentId?: string | null;
  roleId?: string | null;
  roleName: string;
  kind: SessionReportKind;
  title: string;
  summary: string;
  detail?: string | null;
  status: SessionReportStatus;
  consumedByMessageId?: string | null;
  createdAt: number;
  readAt?: number | null;
}

export type GoalCommEventKind =
  | 'spawn'
  | 'followup'
  | 'reply'
  | 'completion'
  | 'progress'
  | 'blocker'
  | 'error';

export interface GoalCommNode {
  sessionId: string;
  roleId: string;
  roleName: string;
  avatarKey: string;
  accentColor: string;
  pmoRole: PmoSessionRole;
  title: string;
  status: SessionStatus;
  archived: boolean;
  parentSessionId?: string | null;
  spawnDepth: number;
  isPrimaryPmo: boolean;
  sessionCount?: number;
}

export interface GoalCommEvent {
  id: string;
  fromSessionId: string;
  toSessionId: string;
  kind: GoalCommEventKind;
  label: string;
  summary: string;
  createdAt: number;
}

export interface GoalRoleEfficiencyStat {
  roleId: string;
  roleName: string;
  avatarKey: string;
  accentColor: string;
  isPrimaryPmo: boolean;
  sessionCount: number;
  runCount: number;
  failedRunCount: number;
  messageCount: number;
  blockerCount: number;
  durationMs: number;
  totalTokens: number;
  tokenSharePct: number;
}

export interface GoalEfficiencyInsight {
  level: 'good' | 'warn' | 'info';
  category?: 'infra' | 'review' | 'comms' | 'parallel' | 'memory' | 'general';
  title: string;
  detail: string;
}

export type RsiProposalKind = 'engine_routing' | 'domain_memory' | 'scheduling_policy';

export interface RsiProposal {
  id: string;
  kind: RsiProposalKind;
  title: string;
  summary: string;
  evidence: string;
  impactLabel: string;
  alreadyApplied?: boolean;
  payload: {
    /** For engine_routing: failing engine IDs to demote to fallback tail on affected roles */
    demoteEngineIds?: string[];
    affectedRoleIds?: string[];
    /** For domain_memory: distilled pitfalls/commands to seed into a domain memory card */
    domain?: MemoryDomain;
    pitfalls?: string[];
    verifiedCommands?: string[];
    /** For scheduling_policy: persistent PMO scheduling rule */
    ruleKey?: string;
    ruleTitle?: string;
    instruction?: string;
  };
}

export interface ProjectRsiRule {
  id: string;
  projectId: string;
  ruleKey: string;
  category: RsiProposalKind;
  title: string;
  instruction: string;
  evidence: string;
  sourceGoalId?: string | null;
  enabled: boolean;
  appliedCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface GoalEfficiencyRetrospect {
  rating: 'high' | 'good' | 'infra_degraded' | 'needs_tuning';
  ratingLabel: string;
  totalEvents: number;
  spawnCount: number;
  followupCount: number;
  blockerOrErrorCount: number;
  infraFailureCount: number;
  collabBlockerCount: number;
  reviewSessionCount?: number;
  reviewCatchCount?: number;
  totalRuns: number;
  failedRuns: number;
  totalTokens: number;
  totalWorkMs: number;
  wallSpanMs: number;
  parallelismRatio: number;
  reuseRatePct: number;
  busiestChannel?: {
    fromRoleName: string;
    toRoleName: string;
    count: number;
    sharePct: number;
    spawnCount?: number;
    followupCount?: number;
    reportCount?: number;
  } | null;
  roleStats: GoalRoleEfficiencyStat[];
  insights: GoalEfficiencyInsight[];
  rsiProposals?: RsiProposal[];
  activeRsiRules?: ProjectRsiRule[];
}

export interface GoalCommsGraph {
  goalId: string;
  nodes: GoalCommNode[];
  events: GoalCommEvent[];
  retrospect?: GoalEfficiencyRetrospect;
}

export type MemoryDomain = 'frontend' | 'backend' | 'qa' | 'infra' | 'general';

export interface ProjectDomainMemory {
  projectId: string;
  domain: MemoryDomain;
  architecture: string;
  keyFiles: string[];
  verifiedCommands: string[];
  pitfalls: string[];
  updatedBySessionId?: string | null;
  updatedByRole?: string | null;
  updatedAt: number;
}

export interface ConsumedReportRef {
  id: string;
  roleName: string;
  kind: SessionReportKind;
  title: string;
  summary: string;
  sourceSessionId?: string | null;
  goalId?: string | null;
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
  | 'lead_dispatch'
  | 'subagent_spawn'
  | 'subagent_send'
  | 'pmo_wake'
  | 'auto_resume';

export interface TaskRun {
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

export interface ProjectBoardSnapshot {
  project: Project;
  goals: Goal[];
  dependencies: GoalDependency[];
  ideas: Idea[];
  decisions: Decision[];
  worktrees: WorktreeRecord[];
  activeRuns: TaskRun[];
  openIncidents?: PmoIncident[];
  unreadReportCounts?: Record<string, number>;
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

export interface QueuedChatMessage {
  id: string;
  sessionId: string;
  content: string;
  roleId?: string;
  modelOverride?: string;
  effortOverride?: string;
  permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
  goalId?: string;
  attachments?: ChatAttachment[];
  createdAt: number;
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

export type ProjectMemberRole = 'owner' | 'contributor' | 'observer';
export type PmoCollabMode = 'open_queue' | 'owner_only';

export type PairingTicketKind = 'owner_device' | 'project_member' | 'friend_cli';

export type TransportMode = 'relay' | 'direct';

export interface RelayConfig {
  enabled: boolean;
  mode: TransportMode;
  relayUrl: string;
  relaySecretSet: boolean;
  relaySecretHint?: string;
  directUrl: string;
  updatedAt: number;
}

export interface NodeIdentityInfo {
  pubkey: string;
  fingerprint: string;
  displayName: string;
  roomId: string;
  createdAt: number;
}

export interface PairingTicketInfo {
  id: string;
  kind: PairingTicketKind;
  projectId?: string | null;
  roomId: string;
  relayUrl: string;
  directUrl?: string;
  secret?: string;
  pairUrl: string;
  expiresAt: number;
  usedAt?: number | null;
  createdAt: number;
}

export type PairingClaimStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface PendingPairingRequest {
  claimId: string;
  ticketId: string;
  kind: PairingTicketKind;
  projectId?: string | null;
  peerPubkey: string;
  displayName: string;
  suggestedRole: ProjectMemberRole;
  githubUsername?: string | null;
  githubVerified?: boolean;
  githubPermission?: string | null;
  status: PairingClaimStatus;
  requestedAt: number;
  expiresAt: number;
}

export interface TrustedDeviceInfo {
  id: string;
  peerPubkey: string;
  displayName: string;
  isOwnerDevice: boolean;
  relayScopes: string[];
  expiresAt?: number | null;
  dailyRunLimit?: number | null;
  dailyTokenLimit?: number | null;
  active: boolean;
  lastSeenAt?: number | null;
  createdAt: number;
}

export interface ProjectMemberInfo {
  projectId: string;
  peerPubkey: string;
  role: ProjectMemberRole;
  displayName?: string | null;
  githubUsername?: string | null;
  githubVerified: boolean;
  githubPermission?: string | null;
  addedByPubkey?: string | null;
  createdAt: number;
  revokedAt?: number | null;
}

export interface WorktreeLeaseInfo {
  worktreeId: string;
  holderRunId: string;
  holderPeerId: string;
  fencingToken: number;
  expiresAt: number;
  updatedAt: number;
}

export interface RelayRuntimeStatus {
  connected: boolean;
  mode: TransportMode;
  relayUrl: string;
  directUrl: string;
  roomId: string;
  connectedPeers: number;
  lastConnectedAt?: number | null;
  lastError?: string | null;
  seq: number;
}

export interface ProgressCircuitState {
  key: string;
  lastTreeHash: string | null;
  lastFailedTests: number | null;
  noProgressRounds: number;
  unconfirmedRounds: number;
  tripped: boolean;
  reason: string | null;
  updatedAt: number;
}

export type RemoteTrustTier = 'self_24x7' | 'friend';

export interface SharedCliOffer {
  engineId: string;
  name: string;
  type: EngineType;
  defaultModel: string;
  availableModels: string[];
  availableEfforts: string[];
  sandboxSupported: boolean;
  sandboxReason?: string;
}

export interface CliSharePolicy {
  enabled: boolean;
  trustTier: RemoteTrustTier;
  sharedEngineIds: string[];
  maxConcurrentJobs: number;
  defaultDailyRunLimit: number;
  defaultDailyTokenLimit: number;
  updatedAt: number;
}

export interface PeerWorkerConnection {
  id: string;
  name: string;
  mode: TransportMode;
  trustTier: RemoteTrustTier;
  relayUrl?: string;
  directUrl?: string;
  roomId?: string;
  peerPubkey?: string | null;
  status: 'online' | 'offline' | 'connecting' | 'error';
  lastError?: string | null;
  offers: SharedCliOffer[];
  activeRunCount: number;
  lastSeenAt?: number | null;
  createdAt: number;
}

export interface RemoteHostedJobInfo {
  runId: string;
  callerDeviceId: string;
  callerName: string;
  engineId: string;
  model?: string | null;
  projectId: string;
  branchName: string;
  trustTier: RemoteTrustTier;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  sandboxed: boolean;
  tokensUsed: number;
  startedAt: number;
  finishedAt?: number | null;
  error?: string | null;
}
