import type {
  PlanItem,
  RemoteTrustTier,
  RolePermission,
  SharedCliOffer,
  TraceStep,
} from '@coveworker/shared';

export const REMOTE_FRIEND_MCP_ALLOWED_TOOLS = new Set([
  'board_read',
  'context_read',
  'context_publish',
  'plan_update',
  'ask_question',
  'pmo_report',
  'subagent_spawn',
  'subagent_send',
  'subagent_read',
  'genie_list',
  'worktree_diff',
  'artifact_read',
  'tabbit_diagnose',
  'tabbit_open',
  'tabbit_run',
  'tabbit_finish',
]);

export const REMOTE_SELF_24X7_MCP_ALLOWED_TOOLS = new Set([
  ...REMOTE_FRIEND_MCP_ALLOWED_TOOLS,
  'goal_upsert',
  'goal_dependency',
  'idea_triage',
  'decision_create',
  'lead_dispatch',
  'role_dispatch',
  'worktree_merge',
  'delivery_trigger',
  'desktop_status',
  'desktop_screenshot',
  'desktop_click',
  'desktop_scroll',
  'desktop_type',
  'desktop_key',
  'desktop_open_app',
]);

export const REMOTE_FRIEND_APPROVAL_REQUIRED_TOOLS = new Set([
  'tabbit_run',
  'subagent_spawn',
  'subagent_send',
]);

export const REMOTE_MCP_ALLOWED_TOOLS = REMOTE_FRIEND_MCP_ALLOWED_TOOLS;

export function getAllowedRemoteMcpTools(trustTier: RemoteTrustTier): Set<string> {
  return trustTier === 'self_24x7'
    ? REMOTE_SELF_24X7_MCP_ALLOWED_TOOLS
    : REMOTE_FRIEND_MCP_ALLOWED_TOOLS;
}

export function getApprovalRequiredRemoteMcpTools(trustTier: RemoteTrustTier): Set<string> {
  return trustTier === 'self_24x7' ? new Set() : REMOTE_FRIEND_APPROVAL_REQUIRED_TOOLS;
}

/**
 * Effective trust tier is the strict intersection (least privilege) of local authorization
 * and remote reported tier: a remote peer can NEVER escalate local permissions.
 */
export function resolveEffectiveTrustTier(
  localTier: RemoteTrustTier,
  peerReportedTier?: RemoteTrustTier
): RemoteTrustTier {
  if (localTier === 'friend' || peerReportedTier === 'friend') {
    return 'friend';
  }
  return 'self_24x7';
}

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
