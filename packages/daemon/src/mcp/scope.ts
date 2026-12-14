import { randomBytes } from 'node:crypto';
import type { RolePermission } from '@coveworker/shared';

export interface RunScope {
  projectId: string;
  sessionId: string;
  goalId?: string | null;
  permission: RolePermission;
  spawnDepth?: number;
  allowedTools?: string[];
}

/**
 * Issues single-run MCP scope tokens bound to a project/session/permission boundary.
 */
export class RunTokens {
  readonly active = new Map<string, RunScope>();

  issue(scope: RunScope): string {
    const token = `cove_run_${randomBytes(32).toString('base64url')}`;
    this.active.set(token, scope);
    return token;
  }

  revoke(token: string): void {
    this.active.delete(token);
  }
}

export const readTools = new Set<string>([
  'board_read',
  'genie_list',
  'pmo_report',
  'context_read',
  'artifact_read',
  'ask_question',
  'plan_update',
  'worktree_diff',
]);
