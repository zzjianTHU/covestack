import type {
  PlanItem,
  RemoteTrustTier,
  RolePermission,
  SharedCliOffer,
  TraceStep,
} from '@coveworker/shared';

export const REMOTE_MCP_ALLOWED_TOOLS = new Set([
  'board_read',
  'context_read',
  'context_publish',
  'plan_update',
  'ask_question',
  'pmo_report',
  'subagent_send',
  'genie_list',
  'local_verify',
]);

export type PeerToHostFrame =
  | { kind: 'peer:catalog_req'; id: string }
  | {
      kind: 'job:start';
      runId: string;
      sessionId: string;
      projectId: string;
      engineId: string;
      model?: string;
      effort?: string;
      permission: RolePermission;
      permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
      branchName: string;
      stagingRef: string;
      prompt: string;
      systemPrompt?: string;
      resumeSessionId?: string | null;
      roleSlug: string;
    }
  | { kind: 'job:cancel'; runId: string }
  | {
      kind: 'git:res';
      id: string;
      status: number;
      headers: Record<string, string>;
      bodyBase64: string;
    }
  | {
      kind: 'mcp:res';
      id: string;
      status: number;
      headers: Record<string, string>;
      body: string;
    };

export type HostToPeerFrame =
  | {
      kind: 'peer:catalog_res';
      id: string;
      offers: SharedCliOffer[];
      trustTier: RemoteTrustTier;
      nodeName: string;
    }
  | {
      kind: 'git:req';
      id: string;
      runId: string;
      method: string;
      path: string;
      headers: Record<string, string>;
      bodyBase64?: string;
    }
  | {
      kind: 'mcp:req';
      id: string;
      runId: string;
      method: string;
      path: string;
      headers: Record<string, string>;
      body?: string;
    }
  | { kind: 'job:delta'; runId: string; delta: string }
  | { kind: 'job:trace'; runId: string; step: TraceStep }
  | { kind: 'job:plan'; runId: string; items: PlanItem[] }
  | { kind: 'job:session_id'; runId: string; externalSessionId: string }
  | { kind: 'job:usage'; runId: string; inputTokens: number; outputTokens: number }
  | {
      kind: 'job:rate_limit';
      runId: string;
      engineId: string;
      message: string;
      cooldownMs: number;
    }
  | {
      kind: 'job:done';
      runId: string;
      finalText: string;
      externalSessionId?: string;
      inputTokens: number;
      outputTokens: number;
      pushed: boolean;
      commitSha?: string | null;
    }
  | { kind: 'job:error'; runId: string; error: string; aborted?: boolean };
