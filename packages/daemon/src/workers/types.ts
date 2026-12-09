import type {
  EngineConfig,
  EngineType,
  PlanItem,
  RolePermission,
  TraceStep,
  WorkerNodeInfo,
} from '@coveworker/shared';

export interface WorkerTaskSpec {
  baseCommitSha?: string;
  treeId?: string;
  persistentTree?: boolean;
  localTreePath?: string;
  runId: string;
  sessionId: string;
  projectId: string;
  goalId?: string | null;
  roleId: string;
  roleSlug: string;
  engine: EngineConfig;
  model?: string;
  effort?: string;
  permission: RolePermission;
  permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
  allowMcpOrchestration?: boolean;
  cwd: string;
  prompt: string;
  systemPrompt?: string;
  resumeSessionId?: string | null;
  mcpConfigPath?: string | null;
  mcpHttpUrl?: string | null;
  mcpEnv?: Record<string, string>;
  lane?: 'interactive' | 'background';
}

export interface WorkerTaskHooks {
  onQueued?: () => void;
  onStart?: () => void;
  onHeartbeat: () => void;
  onTextDelta: (delta: string) => void;
  onTraceStep: (step: TraceStep) => void;
  onPlanUpdate?: (items: PlanItem[]) => void;
  onExternalSessionId: (externalSessionId: string) => void;
  onRateLimit: (engineId: string, message: string, cooldownMs: number) => void;
}

export interface WorkerTaskResult {
  headCommitSha?: string;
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

/**
 * Protocol payload for V2 remote Worker Runners (home secondary PC / colleague machine)
 * registering over WebSocket `/ws/worker`.
 */
export interface RemoteWorkerHandshake {
  workerId: string;
  name: string;
  capabilities: EngineType[];
  authToken?: string;
}
