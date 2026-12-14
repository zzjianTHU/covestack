import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProjectMemberInfo } from '@coveworker/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';
import type { DaemonPaths } from '../src/config.js';
import {
  mapGitHubPermissionToRole,
  parseGitHubRepoSlug,
  verifyGitHubRepoPermission,
} from '../src/relay/github-authz.js';
import {
  buildPairingSignaturePayload,
  loadOrCreateNodeIdentity,
  signPayload,
} from '../src/relay/identity.js';
import { createWorktree } from '../src/workers/worktree.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePaths(root: string): DaemonPaths {
  return {
    dataDir: root,
    dbPath: path.join(root, 'test.db'),
    worktreeRoot: path.join(root, 'worktrees'),
    snapshotRoot: path.join(root, 'snapshots'),
    mcpConfigRoot: path.join(root, 'mcp'),
    port: 0,
    stallThresholdMs: 90_000,
    heartbeatIntervalMs: 30_000,
  };
}

function initGitRepoWithGitHubOrigin(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'owner@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Owner'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/cove-demo.git'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 3a Team Project Collaboration', () => {
  it('verifies GitHub repo permission via gh CLI and enriches pairing claim automatically', async () => {
    expect(parseGitHubRepoSlug('git@github.com:acme/cove-demo.git')).toBe('acme/cove-demo');
    expect(parseGitHubRepoSlug('https://github.com/acme/cove-demo.git')).toBe('acme/cove-demo');
    expect(mapGitHubPermissionToRole('admin')).toBe('owner');
    expect(mapGitHubPermissionToRole('write')).toBe('contributor');
    expect(mapGitHubPermissionToRole('read')).toBe('observer');

    const repoDir = makeTempDir('cove-p3a-gh-repo-');
    initGitRepoWithGitHubOrigin(repoDir);
    const binDir = makeTempDir('cove-p3a-gh-bin-');
    const mockGh = path.join(binDir, 'mock-gh');
    fs.writeFileSync(
      mockGh,
      `#!/bin/sh
if echo "$*" | grep -q "collaborators/alice-dev/permission"; then
  echo "write"
  exit 0
fi
echo "none"
`,
      { mode: 0o755 }
    );

    const prevGh = process.env.COVE_GH_BIN;
    process.env.COVE_GH_BIN = mockGh;
    try {
      const check = await verifyGitHubRepoPermission(repoDir, 'alice-dev');
      expect(check.verified).toBe(true);
      expect(check.permission).toBe('write');
      expect(check.suggestedRole).toBe('contributor');
      expect(check.repoSlug).toBe('acme/cove-demo');

      const dataDir = makeTempDir('cove-p3a-data-');
      const rt: DaemonRuntime = createDaemonRuntime({
        paths: makePaths(dataDir),
        defaultRepoPath: repoDir,
        skipInitialHealthCheck: true,
        disableAutoResume: true,
        disableAutoUpdateCheck: true,
      });
      await new Promise<void>((resolve) => rt.server.listen(0, '127.0.0.1', () => resolve()));
      const { port } = rt.server.address() as { port: number };
      const base = `http://127.0.0.1:${port}`;

      try {
        const projectId = 'proj-coveworker';
        // Switch roles to mock so chat runs deterministically without external CLIs
        rt.db.prepare(`UPDATE roles SET primary_engine_id = 'mock', primary_model = 'cove-sim-v1'`).run();

        // 1. Invite friend with GitHub username -> async verify enriches claim
        const ticket = rt.pairingManager.createTicket({
          kind: 'project_member',
          projectId,
          suggestedRole: 'observer',
        });
        const aliceId = loadOrCreateNodeIdentity(makeTempDir('cove-p3a-alice-'));
        const ts = Date.now();
        const sig = signPayload(
          aliceId.privkeyPem,
          buildPairingSignaturePayload({
            ticketId: ticket.id,
            secret: ticket.secret!,
            peerPubkey: aliceId.pubkey,
            displayName: 'Alice',
            timestamp: ts,
            githubUsername: 'alice-dev',
          })
        );
        const claimRes = rt.pairingManager.submitClaim({
          ticketId: ticket.id,
          secret: ticket.secret!,
          peerPubkey: aliceId.pubkey,
          displayName: 'Alice',
          signature: sig,
          timestamp: ts,
          githubUsername: 'alice-dev',
        });
        expect(claimRes.ok).toBe(true);
        if (!claimRes.ok) throw new Error('Claim failed');

        // Wait briefly for non-blocking GitHub verification to enrich the pending claim
        for (let i = 0; i < 30; i++) {
          const cur = rt.pairingManager
            .listPendingClaims()
            .find((c) => c.claimId === claimRes.claim.claimId);
          if (cur?.githubVerified) break;
          await new Promise((r) => setTimeout(r, 40));
        }
        const enriched = rt.pairingManager
          .listPendingClaims()
          .find((c) => c.claimId === claimRes.claim.claimId);
        expect(enriched?.githubVerified).toBe(true);
        expect(enriched?.githubPermission).toBe('write');
        expect(enriched?.suggestedRole).toBe('contributor');

        // Approve Alice as contributor
        const resolved = rt.pairingManager.resolveClaim({
          claimId: claimRes.claim.claimId,
          approve: true,
          role: 'contributor',
        });
        expect(resolved.ok && resolved.approved).toBe(true);
        const aliceToken = resolved.ok ? resolved.deviceToken! : '';

        // 2. Member list & role update APIs
        const members = (await (
          await fetch(`${base}/api/projects/${projectId}/members`)
        ).json()) as ProjectMemberInfo[];
        const aliceMember = members.find((m) => m.peerPubkey === aliceId.pubkey);
        expect(aliceMember?.role).toBe('contributor');
        expect(aliceMember?.githubUsername).toBe('alice-dev');
        expect(aliceMember?.githubVerified).toBe(true);

        // Contributor cannot alter member roles (403)
        const forbiddenPatch = await fetch(
          `${base}/api/projects/${projectId}/members/${encodeURIComponent(aliceId.pubkey)}`,
          {
            method: 'PATCH',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${aliceToken}`,
            },
            body: JSON.stringify({ role: 'owner' }),
          }
        );
        expect(forbiddenPatch.status).toBe(403);

        // 3. PMO collab mode: open_queue tags collaborator attribution; owner_only blocks contributor
        const pmoSess = rt.db
          .prepare(`SELECT id FROM sessions WHERE project_id = ? AND pmo_role = 'primary' LIMIT 1`)
          .get(projectId) as { id: string };

        const openChatRes = await fetch(`${base}/api/sessions/${pmoSess.id}/chat`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${aliceToken}`,
          },
          body: JSON.stringify({ content: '请排期新功能' }),
        });
        expect(openChatRes.status).toBe(200);
        const openChatJson = (await openChatRes.json()) as { userMessage: { content: string } };
        expect(openChatJson.userMessage.content).toContain('[协作者 Alice]');

        // Switch PMO collab mode to owner_only
        const modeRes = await fetch(`${base}/api/projects/${projectId}/collab-settings`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pmoCollabMode: 'owner_only' }),
        });
        expect(modeRes.status).toBe(200);

        const blockedPmoChat = await fetch(`${base}/api/sessions/${pmoSess.id}/chat`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${aliceToken}`,
          },
          body: JSON.stringify({ content: '我再改下主控' }),
        });
        expect(blockedPmoChat.status).toBe(403);

        // Contributor can still spawn a subagent in their authorized project
        const spawnRes = await fetch(`${base}/api/subagents/spawn`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${aliceToken}`,
          },
          body: JSON.stringify({
            projectId,
            parentSessionId: pmoSess.id,
            roleId: 'role-backend',
            prompt: '检查接口',
            wait: true,
          }),
        });
        expect(spawnRes.status).toBe(201);

        // 4. Promote Alice to project owner -> merge worktree appends Co-authored-by trailer
        const promoteRes = await fetch(
          `${base}/api/projects/${projectId}/members/${encodeURIComponent(aliceId.pubkey)}`,
          {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ role: 'owner' }),
          }
        );
        expect(promoteRes.status).toBe(200);

        const wt = await createWorktree({
          db: rt.db,
          projectId,
          repoPath: repoDir,
          worktreeRoot: path.join(dataDir, 'worktrees'),
          branchName: 'cove/alice-feat',
        });
        fs.writeFileSync(path.join(wt.path, 'collab.ts'), 'export const collab = true;\n', 'utf8');

        const mergeRes = await fetch(`${base}/api/worktrees/${wt.id}/merge-local`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${aliceToken}`,
          },
          body: JSON.stringify({ commitMessage: 'feat: alice collab merge' }),
        });
        expect(mergeRes.status).toBe(200);

        const lastCommitMsg = execFileSync('git', ['log', '-1', '--pretty=%B'], {
          cwd: repoDir,
        }).toString('utf8');
        expect(lastCommitMsg).toContain('Co-authored-by: Alice <alice-dev@users.noreply.github.com>');

        // 5. Remove member
        const delRes = await fetch(
          `${base}/api/projects/${projectId}/members/${encodeURIComponent(aliceId.pubkey)}`,
          { method: 'DELETE' }
        );
        expect(delRes.status).toBe(200);
        const remaining = (await (
          await fetch(`${base}/api/projects/${projectId}/members`)
        ).json()) as ProjectMemberInfo[];
        expect(remaining.some((m) => m.peerPubkey === aliceId.pubkey)).toBe(false);
      } finally {
        await rt.close();
      }
    } finally {
      if (prevGh === undefined) delete process.env.COVE_GH_BIN;
      else process.env.COVE_GH_BIN = prevGh;
    }
  });
});
