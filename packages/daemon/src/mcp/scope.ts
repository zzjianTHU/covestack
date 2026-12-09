import { randomBytes } from 'node:crypto';
import type {RolePermission} from '@coveworker/shared';
export interface RunScope {
  projectId:string;
  sessionId:string;
  goalId?:string|null;
  permission:RolePermission;
  allowOrchestration?:boolean;
  memberId?:string|null;
  published?:boolean;
  spawnDepth?:number;
}
export class RunTokens {
  readonly active = new Map<string,RunScope>();
  issue(scope:RunScope) {
    const token='cove_run_'+randomBytes(32).toString('base64url');
    this.active.set(token,scope);
    return token;
  }
}
export const publishedReadTools=new Set(['board_read','context_read','artifact_read','ask_question','plan_update']);
export const readTools=new Set(['board_read','genie_list','pmo_report','context_read','artifact_read','ask_question','plan_update']);
