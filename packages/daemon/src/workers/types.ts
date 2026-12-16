import type {
  EngineConfig,
  EngineType,
  PlanItem,
  RolePermission,
  TraceStep,
  WorkerNodeInfo,
} from '@coveworker/shared';

export interface WriteLeaseContext {
  key: string;
  holderRunId: string;
  fencingToken: number;
  signal: AbortSignal;
}

export interface WorkerTaskSpec {
  runId: string;
  sessionId: string;
  projectId: string;
  goalId?: string | null;
  worktreeId?: string | null;
  writeLease?: WriteLeaseContext | null;
  roleId: string;
  roleSlug: string;
  engine: EngineConfig;
  model?: string;
  effort?: string;
  permission: RolePermission;
  permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
  cwd: string;
  prompt: string;
  systemPrompt?: string;
  resumeSessionId?: string | null;
  mcpConfigPath?: string | null;
  mcpHttpUrl?: string | null;
  mcpEnv?: Record<string, string>;
}

export interface WorkerTaskHooks {
  onHeartbeat: () => void;
  onTextDelta: (delta: string) => void;
  onTraceStep: (step: TraceStep) => void;
  onPlanUpdate?: (items: PlanItem[]) => void;
  onExternalSessionId: (externalSessionId: string) => void;
  onRateLimit: (engineId: string, message: string, cooldownMs: number) => void;
}

export interface WorkerTaskResult {
  finalText: string;
  handoffSummary: string;
  inputTokens: number;
  outputTokens: number;
  externalSessionId?: string;
  artifactIds: string[];
  steps: TraceStep[];
}

export interface WorkerNode {
  readonly id: string;
  readonly name: string;
  readonly kind: 'local' | 'remote';
  getInfo(): WorkerNodeInfo;
  supportsEngine(engineType: EngineType): boolean;
  execute(spec: WorkerTaskSpec, hooks: WorkerTaskHooks): Promise<WorkerTaskResult>;
  cancel(runId: string): boolean;
}
