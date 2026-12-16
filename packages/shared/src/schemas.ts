import { z } from 'zod';

export const DeliveryProfileSchema = z.object({
  githubRepo: z.string().optional(),
  autoCreatePr: z.boolean().default(true),
  maxReviewRounds: z.number().int().min(1).max(5).default(2),
  autoMergeLowRisk: z.boolean().default(true),
  autoCleanupWorktree: z.boolean().default(true),
  blockDestructiveDb: z.boolean().default(true),
  deployCommand: z.string().optional(),
  previewUrl: z.string().optional(),
  healthcheckUrl: z.string().optional(),
});

export const CreateProjectSchema = z.object({
  name: z.string().min(1).max(80),
  repoPath: z.string().min(1),
  defaultBranch: z.string().min(1).default('main'),
  firstPrinciples: z.string().default(''),
  deliveryProfile: DeliveryProfileSchema.partial().optional(),
});

export const UpdateProjectSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  repoPath: z.string().min(1).optional(),
  defaultBranch: z.string().min(1).optional(),
  firstPrinciples: z.string().optional(),
  deliveryProfile: DeliveryProfileSchema.partial().optional(),
});

export const UpdatePrinciplesSchema = z.object({
  firstPrinciples: z.string(),
});

export const CreateRoleSchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(40)
    .regex(/^[a-z0-9-]+$/),
  name: z.string().min(1).max(40),
  title: z.string().min(1).max(60),
  avatarKey: z.string().min(1).default('pmo'),
  accentColor: z.string().min(4).default('#64748b'),
  permission: z.enum(['read_only', 'worktree_write', 'full_write']).default('read_only'),
  description: z.string().min(1),
  systemPrompt: z.string().min(1),
  primaryEngineId: z.string().min(1),
  primaryModel: z.string().default('default'),
  primaryEffort: z.string().default('medium'),
  fallbackChain: z
    .array(
      z.object({
        engineId: z.string().min(1),
        model: z.string().optional(),
        effort: z.string().optional(),
      })
    )
    .default([]),
  skillNames: z.array(z.string()).default([]),
  isCoordinator: z.boolean().default(false),
});

export const UpdateRoleSchema = CreateRoleSchema.partial();

export const GoalStageKeySchema = z.enum(['plan', 'develop', 'test', 'accept']);

export const StageAssignmentsSchema = z
  .record(GoalStageKeySchema, z.string().nullable())
  .optional();

export const GoalTrackSchema = z.enum(['main', 'side', 'watcher']);

export const GoalCheckpointSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  stage: GoalStageKeySchema.optional(),
  status: z.enum(['pending', 'passed', 'blocked']).default('pending'),
  gateType: z.enum(['auto', 'human_decision']).optional(),
  note: z.string().optional(),
});

export const GoalAssessmentSchema = z.object({
  complexity: z.enum(['S', 'M', 'L']).optional(),
  priorityReason: z.string().optional(),
  collabMode: z.enum(['single', 'relay', 'parallel_worktree', 'blind_review']).optional(),
  estimatedEffort: z.string().optional(),
  risks: z.array(z.string()).optional(),
});

export const GoalDependencyKindSchema = z.enum(['blocks', 'relates']);

export const CreateGoalDependencySchema = z.object({
  projectId: z.string().min(1),
  fromGoalId: z.string().min(1),
  toGoalId: z.string().min(1),
  kind: GoalDependencyKindSchema.default('blocks'),
});

export const CreateGoalSchema = z.object({
  projectId: z.string().min(1),
  title: z.string().min(1).max(160),
  description: z.string().default(''),
  horizon: z.enum(['near', 'mid', 'far']).default('near'),
  status: z
    .enum([
      'not_started',
      'developing',
      'awaiting_test',
      'testing',
      'awaiting_acceptance',
      'needs_decision',
      'done',
    ])
    .default('not_started'),
  track: GoalTrackSchema.default('main'),
  parentGoalId: z.string().nullable().optional(),
  acceptanceMode: z.enum(['ai_auto', 'human']).default('ai_auto'),
  assignedRoleId: z.string().nullable().optional(),
  stageAssignments: StageAssignmentsSchema,
  staleStages: z.array(GoalStageKeySchema).optional(),
  deliverables: z.array(z.string()).optional(),
  acceptanceCriteria: z.array(z.string()).optional(),
  checkpoints: z.array(GoalCheckpointSchema).optional(),
  assessment: GoalAssessmentSchema.nullable().optional(),
  priority: z.number().int().min(1).max(5).default(3),
});

export const UpdateGoalSchema = CreateGoalSchema.omit({ projectId: true }).partial().extend({
  worktreeId: z.string().nullable().optional(),
  prUrl: z.string().nullable().optional(),
  runtimeHealth: z.enum(['idle', 'active', 'stalled']).optional(),
});

export const CreateIdeaSchema = z.object({
  projectId: z.string().min(1),
  content: z.string().min(1).max(2000),
});

export const UpdateIdeaSchema = z.object({
  content: z.string().min(1).optional(),
  status: z.enum(['inbox', 'scheduled', 'merged', 'conflict', 'archived']).optional(),
  linkedGoalId: z.string().nullable().optional(),
  pmoNote: z.string().nullable().optional(),
  conflictReason: z.string().nullable().optional(),
});

export const CreateDecisionSchema = z.object({
  projectId: z.string().min(1),
  goalId: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  title: z.string().min(1),
  summary: z.string().min(1),
  recommendation: z.string().min(1),
  options: z
    .array(
      z.object({
        id: z.string().min(1),
        label: z.string().min(1),
        consequence: z.string().default(''),
      })
    )
    .min(1),
  riskType: z
    .enum(['normal', 'frontend_ux', 'high_risk_guard', 'review_limit', 'db_destructive'])
    .default('normal'),
  diffPreview: z.string().nullable().optional(),
  previewUrl: z.string().nullable().optional(),
});

export const ResolveDecisionSchema = z.object({
  status: z.enum(['approved', 'rejected', 'revised', 'dismissed']),
  resolvedOptionId: z.string().optional(),
  resolutionNote: z.string().optional(),
});

export const PmoSessionRoleSchema = z.enum([
  'primary',
  'archived_readonly',
  'side_ask',
  'task_overview',
  'task_genie',
]);

export const CreateSessionSchema = z.object({
  projectId: z.string().min(1),
  title: z.string().min(1).max(160).default('新任务'),
  mode: z.enum(['pmo_chat', 'side_ask', 'worker']).default('pmo_chat'),
  pmoRole: PmoSessionRoleSchema.optional(),
  roleId: z.string().optional(),
  goalId: z.string().nullable().optional(),
  parentSessionId: z.string().nullable().optional(),
  spawnDepth: z.number().int().min(0).max(5).optional(),
});

export const ClearGoalsSchema = z.object({
  decisionId: z.string().min(1),
  horizon: z.enum(['near', 'mid', 'far']).optional(),
  includeDoneOnly: z.boolean().default(false),
});

export const UpdateTaskCapsuleSchema = z.object({
  factsLayer: z.string().optional(),
  handoffLayer: z.string().optional(),
  fileMap: z.array(z.string()).optional(),
  verifiedCommands: z.array(z.string()).optional(),
  updatedBySessionId: z.string().nullable().optional(),
});

export const MemoryDomainSchema = z.enum(['frontend', 'backend', 'qa', 'infra', 'general']);

export const UpdateDomainMemorySchema = z.object({
  architecture: z.string().optional(),
  keyFiles: z.array(z.string()).optional(),
  verifiedCommands: z.array(z.string()).optional(),
  pitfalls: z.array(z.string()).optional(),
  updatedBySessionId: z.string().nullable().optional(),
  updatedByRole: z.string().nullable().optional(),
});

export const SpawnSubagentSchema = z.object({
  projectId: z.string().min(1),
  parentSessionId: z.string().min(1),
  goalId: z.string().nullable().optional(),
  roleSlug: z.string().min(1).optional(),
  roleId: z.string().min(1).optional(),
  label: z.string().min(1).max(60).optional(),
  prompt: z.string().min(1),
  systemPrompt: z.string().optional(),
  engineId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  permission: z.enum(['read_only', 'worktree_write', 'full_write']).optional(),
  workspaceMode: z.enum(['inherit', 'shared_worktree', 'isolated_worktree']).optional(),
  contextMode: z.enum(['isolated', 'facts_only', 'handoff']).default('facts_only'),
  wait: z.boolean().default(true),
});

export const SendSubagentSchema = z.object({
  content: z.string().min(1),
  parentSessionId: z.string().optional(),
  engineId: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  wait: z.boolean().default(true),
});

export const LeadDispatchSchema = z.object({
  prompt: z.string().min(1),
  parentSessionId: z.string().optional(),
  wait: z.boolean().default(true),
});

export const CreateQuestionCardSchema = z.object({
  questions: z
    .array(
      z.object({
        id: z.string().min(1).optional(),
        question: z.string().min(1),
        options: z
          .array(
            z.object({
              id: z.string().min(1).optional(),
              label: z.string().min(1),
              recommended: z.boolean().optional(),
            })
          )
          .min(1),
      })
    )
    .min(1)
    .max(5),
});

export const AnswerQuestionCardSchema = z.object({
  answers: z.record(z.string()),
});

export const CreateLoopJobSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  goalId: z.string().nullable().optional(),
  prompt: z.string().min(1),
  intervalSec: z.number().int().min(10).max(86_400),
  maxRuns: z.number().int().min(1).max(200).default(10),
});

export const ChatAttachmentSchema = z.object({
  id: z.string().min(1),
  fileName: z.string().min(1),
  storedName: z.string().min(1),
  filePath: z.string().min(1),
  url: z.string().min(1),
  mimeType: z.string().min(1),
  size: z.number().int().nonnegative(),
  isImage: z.boolean(),
});

export const UploadFileSchema = z.object({
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(150).default('application/octet-stream'),
  dataBase64: z.string().min(1),
});

export const LaunchTaskSchema = z.object({
  content: z.string().min(1),
  title: z.string().min(1).max(160).optional(),
  track: GoalTrackSchema.default('main'),
  parentGoalId: z.string().nullable().optional(),
  roleId: z.string().optional(),
  modelOverride: z.string().optional(),
  effortOverride: z.string().optional(),
  permissionPreset: z.enum(['auto', 'skip_confirm', 'read_only']).optional(),
  attachments: z.array(ChatAttachmentSchema).max(10).optional(),
});

export const SummonGenieSchema = z.object({
  roleId: z.string().min(1),
});

export const ChatRequestSchema = z.object({
  content: z.string().min(1),
  roleId: z.string().optional(),
  modelOverride: z.string().optional(),
  effortOverride: z.string().optional(),
  permissionPreset: z.enum(['auto', 'skip_confirm', 'read_only']).optional(),
  goalId: z.string().optional(),
  attachments: z.array(ChatAttachmentSchema).max(10).optional(),
  async: z.boolean().optional(),
});

export const CreateGenericEngineSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(50)
    .regex(/^[a-z0-9-]+$/),
  name: z.string().min(1).max(80),
  type: z.enum(['claude', 'codex', 'gemini', 'generic']).default('generic'),
  binaryPath: z.string().min(1),
  defaultModel: z.string().default('default'),
  defaultEffort: z.string().default('medium'),
  availableModels: z.array(z.string()).default(['default']),
  availableEfforts: z.array(z.string()).default(['low', 'medium', 'high']),
  argsTemplate: z.string().optional(),
  envVars: z.record(z.string()).optional(),
  window3hLimitTokens: z.number().int().positive().default(500000),
  window7dLimitTokens: z.number().int().positive().default(5000000),
});

export const UpdateEngineSchema = z.object({
  name: z.string().min(1).optional(),
  binaryPath: z.string().min(1).optional(),
  defaultModel: z.string().optional(),
  defaultEffort: z.string().optional(),
  availableModels: z.array(z.string()).optional(),
  availableEfforts: z.array(z.string()).optional(),
  argsTemplate: z.string().nullable().optional(),
  envVars: z.record(z.string()).optional(),
  window3hLimitTokens: z.number().int().positive().optional(),
  window7dLimitTokens: z.number().int().positive().optional(),
});

export const TriggerDeliverySchema = z.object({
  goalId: z.string().optional(),
  worktreeId: z.string().optional(),
  dryRun: z.boolean().default(false),
  sessionId: z.string().optional(),
});

export const UpdateChannelSchema = z.object({
  enabled: z.boolean().optional(),
  config: z
    .object({
      botToken: z.string().optional(),
      chatId: z.string().optional(),
      webhookUrl: z.string().optional(),
      appId: z.string().optional(),
      appSecret: z.string().optional(),
      verificationToken: z.string().optional(),
    })
    .optional(),
});

export const UpdateSessionSchema = z.object({
  title: z.string().min(1).max(160).optional(),
  archived: z.boolean().optional(),
});

export const SkillTierSchema = z.enum(['base', 'specialized']);

export const UpdateSkillPolicySchema = z.object({
  tier: SkillTierSchema,
});

export const ReportPmoIncidentSchema = z.object({
  goalId: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  runId: z.string().nullable().optional(),
  roleId: z.string().nullable().optional(),
  roleName: z.string().min(1).max(80).optional(),
  severity: z.enum(['info', 'warning', 'blocker', 'error']).default('blocker'),
  category: z
    .enum([
      'runtime_error',
      'stalled',
      'empty_reply',
      'self_reported_blocker',
      'mcp_escalation',
    ])
    .default('mcp_escalation'),
  summary: z.string().min(1).max(400),
  detail: z.string().max(4000).optional(),
  wakePmo: z.boolean().default(true),
});

export const UpdatePmoIncidentSchema = z.object({
  status: z.enum(['open', 'acknowledged', 'resolved']),
});

export const ApplyAppUpdateSchema = z.object({
  autoStash: z.boolean().optional(),
  wait: z.boolean().optional(),
});

export const UpdateAppUpdaterConfigSchema = z.object({
  autoCheckEnabled: z.boolean().optional(),
  checkIntervalMs: z.number().int().min(30_000).max(86_400_000).optional(),
});

export const ApiProtocolHintSchema = z.enum(['auto', 'anthropic', 'openai', 'gemini']);

export const ProbeCliApiSchema = z.object({
  apiKey: z.string().optional(),
  baseUrl: z.string().optional(),
  protocolHint: ApiProtocolHintSchema.default('auto'),
});

export const AutoConnectCliApiSchema = z.object({
  apiKey: z.string().min(1),
  baseUrl: z.string().optional(),
  alias: z.string().max(80).optional(),
  engineId: z.string().optional(),
  protocolHint: ApiProtocolHintSchema.default('auto'),
});

export const ProjectMemberRoleSchema = z.enum(['owner', 'contributor', 'observer']);
export const PairingTicketKindSchema = z.enum(['owner_device', 'project_member', 'friend_cli']);
export const TransportModeSchema = z.enum(['relay', 'direct']);

export const UpdateRelayConfigSchema = z.object({
  enabled: z.boolean().optional(),
  mode: TransportModeSchema.optional(),
  relayUrl: z.string().max(500).optional(),
  relaySecret: z.string().max(500).nullable().optional(),
  directUrl: z.string().max(500).optional(),
});

export const CreatePairingTicketSchema = z.object({
  kind: PairingTicketKindSchema.default('owner_device'),
  projectId: z.string().min(1).nullable().optional(),
  ttlSec: z.number().int().min(30).max(3600).default(300),
  suggestedRole: ProjectMemberRoleSchema.default('contributor'),
  dailyRunLimit: z.number().int().positive().max(10000).nullable().optional(),
  dailyTokenLimit: z.number().int().positive().max(100_000_000).nullable().optional(),
});

export const SubmitPairingClaimSchema = z.object({
  ticketId: z.string().min(1),
  secret: z.string().min(1),
  peerPubkey: z.string().min(16),
  displayName: z.string().min(1).max(80),
  signature: z.string().min(16),
  timestamp: z.number().int().positive(),
  githubUsername: z.string().max(80).optional(),
});

export const ResolvePairingClaimSchema = z.object({
  claimId: z.string().min(1),
  approve: z.boolean(),
  displayName: z.string().min(1).max(80).optional(),
  role: ProjectMemberRoleSchema.optional(),
  dailyRunLimit: z.number().int().positive().max(10000).nullable().optional(),
  dailyTokenLimit: z.number().int().positive().max(100_000_000).nullable().optional(),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
});

export const RevokeDeviceSchema = z.object({
  reason: z.string().max(240).optional(),
});

export const RemoteTrustTierSchema = z.enum(['self_24x7', 'friend']);

export const UpdateCliSharePolicySchema = z.object({
  enabled: z.boolean().optional(),
  trustTier: RemoteTrustTierSchema.optional(),
  sharedEngineIds: z.array(z.string().min(1)).optional(),
  maxConcurrentJobs: z.number().int().min(1).max(16).optional(),
  defaultDailyRunLimit: z.number().int().min(1).max(100_000).optional(),
  defaultDailyTokenLimit: z.number().int().min(1000).max(100_000_000).optional(),
});

export const ConnectPeerWorkerSchema = z.object({
  name: z.string().min(1).max(80).default('远程 CLI 节点'),
  pairUrl: z.string().optional(),
  mode: TransportModeSchema.default('relay'),
  trustTier: RemoteTrustTierSchema.default('friend'),
  relayUrl: z.string().max(500).optional(),
  relaySecret: z.string().max(500).optional(),
  directUrl: z.string().max(500).optional(),
  roomId: z.string().max(120).optional(),
  deviceToken: z.string().min(1).optional(),
});

export const PmoCollabModeSchema = z.enum(['open_queue', 'owner_only']);

export const UpdateProjectMemberRoleSchema = z.object({
  role: ProjectMemberRoleSchema,
});

export const UpdateProjectCollabSettingsSchema = z.object({
  pmoCollabMode: PmoCollabModeSchema,
});
