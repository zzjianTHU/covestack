import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ProjectMemberRole } from '@coveworker/shared';
import { buildEnrichedEnv } from '../config.js';

const execFileAsync = promisify(execFile);

const GH_USERNAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;

export function parseGitHubRepoSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  const sshMatch = trimmed.match(/^git@github\.com:([^/]+\/[^/\s]+?)(?:\.git)?$/i);
  if (sshMatch?.[1]) return sshMatch[1];
  const httpsMatch = trimmed.match(/^https?:\/\/(?:[^@/\s]+@)?github\.com\/([^/]+\/[^/\s]+?)(?:\.git)?\/?$/i);
  if (httpsMatch?.[1]) return httpsMatch[1];
  return null;
}

export async function resolveGitHubOriginSlug(repoPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['config', '--get', 'remote.origin.url'], {
      cwd: repoPath,
      env: buildEnrichedEnv(),
      timeout: 2500,
    });
    return parseGitHubRepoSlug(stdout);
  } catch {
    return null;
  }
}

export function mapGitHubPermissionToRole(permission: string | null): ProjectMemberRole | null {
  switch ((permission || '').toLowerCase()) {
    case 'admin':
      return 'owner';
    case 'maintain':
    case 'write':
      return 'contributor';
    case 'triage':
    case 'read':
      return 'observer';
    default:
      return null;
  }
}

export interface GitHubPermissionVerification {
  verified: boolean;
  permission: string | null;
  suggestedRole: ProjectMemberRole | null;
  repoSlug: string | null;
}

export async function verifyGitHubRepoPermission(
  repoPath: string,
  githubUsername: string
): Promise<GitHubPermissionVerification> {
  const cleanUser = githubUsername.trim().replace(/^@/, '');
  if (!GH_USERNAME_RE.test(cleanUser)) {
    return { verified: false, permission: null, suggestedRole: null, repoSlug: null };
  }

  const repoSlug = await resolveGitHubOriginSlug(repoPath);
  if (!repoSlug) {
    return { verified: false, permission: null, suggestedRole: null, repoSlug: null };
  }

  const ghBin = process.env.COVE_GH_BIN || 'gh';
  try {
    const { stdout } = await execFileAsync(
      ghBin,
      ['api', `repos/${repoSlug}/collaborators/${cleanUser}/permission`, '--jq', '.permission'],
      {
        cwd: repoPath,
        env: buildEnrichedEnv(),
        timeout: 5000,
      }
    );
    const permission = stdout.trim().toLowerCase() || null;
    const validPerms = new Set(['admin', 'maintain', 'write', 'triage', 'read', 'none']);
    if (!permission || !validPerms.has(permission)) {
      return { verified: false, permission: null, suggestedRole: null, repoSlug };
    }
    return {
      verified: permission !== 'none',
      permission,
      suggestedRole: mapGitHubPermissionToRole(permission),
      repoSlug,
    };
  } catch {
    return { verified: false, permission: null, suggestedRole: null, repoSlug };
  }
}
