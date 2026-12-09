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
  status: z.enum(['approved', 'rejected', 'revised']),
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
  workspaceMode: z.enum(['inherit', 'shared_worktree', 'isolated_worktree']).default('inherit'),
  contextMode: z.enum(['isolated', 'facts_only', 'handoff']).default('facts_only'),
  wait: z.boolean().default(true),
});

export const SendSubagentSchema = z.object({
  content: z.string().min(1),
  parentSessionId: z.string().optional(),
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
  publishedAgentId: z.string().min(1).optional(),
  execNodeId: z.string().min(1).optional(),
  baseCommitSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i).optional(),
  syncLocalChanges: z.boolean().optional(),
  clientRequestId: z.string().min(1).max(256).optional(),
  content: z.string().min(1),
  title: z.string().min(1).max(160).optional(),
  track: GoalTrackSchema.default('main'),
  parentGoalId: z.string().nullable().optional(),
  roleId: z.string().optional(),
  engineOverride: z.string().optional(),
  modelOverride: z.string().optional(),
  effortOverride: z.string().optional(),
  permissionPreset: z.enum(['auto', 'skip_confirm', 'read_only']).optional(),
  attachments: z.array(ChatAttachmentSchema).max(10).optional(),
});

export const SummonGenieSchema = z.object({
  roleId: z.string().min(1),
});

export const ChatRequestSchema = z.object({
  publishedAgentId: z.string().min(1).optional(),
  execNodeId: z.string().min(1).optional(),
  baseCommitSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i).optional(),
  clientRequestId: z.string().min(1).max(256).optional(),
  content: z.string().min(1),
  roleId: z.string().optional(),
  engineOverride: z.string().optional(),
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
  type: z.enum(['claude', 'codex', 'gemini', 'api', 'generic']).default('generic'),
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

export const ProbeApiEngineSchema = z.object({
  apiFormat: z.enum(['anthropic', 'openai']).default('anthropic'),
  baseUrl: z.string().url(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  engineId: z.string().optional(),
  model: z.string().min(1),
});

export const AutoConnectApiEngineSchema = z.object({
  apiKey: z.string().min(1),
  baseUrl: z.string().optional(),
  engineId: z.string().optional(),
  alias: z.string().max(80).optional(),
});

export const CreateCliProfileSchema = z.object({
  type: z.enum(['claude', 'codex', 'gemini']),
  name: z.string().min(1).max(80),
});

export const CreatePeerInviteSchema = z.object({
  engineId: z.string().min(1),
  alias: z.string().max(80).optional(),
  publicUrl: z.string().optional(),
  dailyRunLimit: z.number().int().min(1).max(10000).default(80),
  dailyTokenLimit: z.number().int().min(1000).max(500_000_000).default(3_000_000),
});

export const ConnectPeerInviteSchema = z.object({
  inviteLink: z.string().min(6),
  alias: z.string().max(80).optional(),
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

export const ProbeNodeSchema = z.object({
  kind: z.enum(['local', 'ssh']).default('ssh'),
  sshHost: z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.@:\[\]-]*$/).optional(),
  repoPath: z.string().min(1),
});
export const CreateNodeSchema = ProbeNodeSchema.extend({
  name: z.string().min(1).max(100),
  maxConcurrency: z.number().int().min(1).max(64).default(2),
});
export const CreateMemberSchema = z.object({ name: z.string().trim().min(1).max(100) });
export const RevokeMemberSchema = z.object({ terminateRunning: z.boolean().default(true) });
export const ShareSessionSchema = z.object({ shared: z.boolean() });
export const CreatePublishedAgentSchema = z.object({
  projectId: z.string().min(1),
  roleId: z.string().min(1),
  name: z.string().min(1).max(100),
  description: z.string().default(''),
  permission: z.enum(['read_only', 'worktree_write']).default('read_only'),
  allowHandoff: z.boolean().default(true),
  dailyRunLimit: z.number().int().nonnegative().default(20),
  dailyTokenLimit: z.number().int().nonnegative().default(600000),
  enabled: z.boolean().default(true),
  nodeIds: z.array(z.string()).default([]),
  memberIds: z.array(z.string()).default([]),
});
export const UpdatePublishedAgentSchema = CreatePublishedAgentSchema.omit({ projectId: true }).partial();

const requestId = z.string().min(1).max(256).optional();
export const DiffFeedbackSchema = z.object({
  annotations: z.array(z.object({
    filePath: z.string().min(1),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive().optional(),
    side: z.enum(['new', 'old']).optional(),
    snippet: z.string().optional(),
    comment: z.string().trim().min(1),
  }).refine(a => a.endLine === undefined || a.endLine >= a.startLine)).min(1).max(50),
  generalNote: z.string().max(4000).optional(),
  publishedAgentId: z.string().optional(),
  roleId: z.string().optional(),
  clientRequestId: requestId,
});
export const HandoffSessionSchema = z.object({
  targetPublishedAgentId: z.string().min(1).optional(),
  targetRoleId: z.string().min(1).optional(),
  targetExecNodeId: z.string().min(1).optional(),
  handoffNote: z.string().optional(),
  acceptanceCriteria: z.string().optional(),
  forkWorktree: z.boolean().optional(),
  clientRequestId: requestId,
});
export const FanoutTaskSchema = z.object({
  content: z.string().trim().min(1),
  title: z.string().optional(),
  baseCommitSha: LaunchTaskSchema.shape.baseCommitSha,
  clientRequestId: requestId,
  targets: z.array(z.object({
    publishedAgentId: z.string().min(1).optional(),
    roleId: z.string().min(1).optional(),
    execNodeId: z.string().min(1).optional(),
    label: z.string().optional(),
  })).min(2).max(4),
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

export const CoopGeniePermissionSchema = z.enum(['off', 'ask', 'auto']);

export const CoopHostRoomSchema = z.object({
  projectId: z.string().min(1),
  hostName: z.string().trim().min(1).max(60).default('Host'),
  relayUrl: z.string().trim().optional(),
  enablePublicTunnel: z.boolean().optional(),
  passcode: z.string().trim().max(64).optional(),
  roomCode: z.string().trim().max(24).optional(),
});

export const CoopJoinRoomSchema = z.object({
  roomCode: z.string().trim().min(4).max(24),
  peerName: z.string().trim().min(1).max(60),
  relayUrl: z.string().trim().min(5),
  passcode: z.string().trim().max(64).optional(),
  permissions: z.record(CoopGeniePermissionSchema).optional(),
  dailyRunLimit: z.number().int().min(1).max(5000).optional(),
});

export const CoopUpdatePermissionsSchema = z.object({
  permissions: z.record(CoopGeniePermissionSchema),
  dailyRunLimit: z.number().int().min(1).max(5000).optional(),
});

export const CoopRespondApprovalSchema = z.object({
  approved: z.boolean(),
});

export const CoopDispatchTaskSchema = z.object({
  projectId: z.string().min(1),
  goalId: z.string().optional(),
  title: z.string().trim().min(1).max(160).optional(),
  prompt: z.string().trim().min(1),
  targetPeerId: z.string().min(1),
  offerId: z.string().min(1),
  modelOverride: z.string().optional(),
});

export const CoopClaimGoalSchema = z.object({
  engineId: z.string().min(1),
  roleId: z.string().optional(),
  prompt: z.string().trim().optional(),
  modelOverride: z.string().optional(),
});

export const CoopHandoffHostSchema = z.object({
  targetPeerId: z.string().min(1),
});
