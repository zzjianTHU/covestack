import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';

const projectId = 'proj-coveworker';
const project = '/api/projects/' + projectId;

const mockSsh = String.raw`#!/usr/bin/env python3
import os, sys
from pathlib import Path
root = Path(os.environ["COVE_RUNNER_ROOT"])
os.environ["HOME"] = str(root.parent)
host, *cmd = sys.argv[sys.argv.index("--")+1:]
os.execvp(cmd[0], cmd)
`;

const mockClaude = String.raw`#!/usr/bin/env python3
import json, os, sys
from pathlib import Path

args = sys.argv[1:]
root = Path.home()

if args == ["--version"]:
    print("2.1.0 (Claude Code)")
    sys.exit(0)

if args == ["auth", "status"]:
    signed = not (root / "claude-signed-out").exists()
    print(json.dumps({"loggedIn": signed, "authMethod": "claude.ai"}))
    sys.exit(0 if signed else 1)

assert "-p" in args and "--output-format" in args
prompt = args[args.index("-p") + 1]
is_plan = "--permission-mode" in args and args[args.index("--permission-mode") + 1] == "plan"

if prompt == "turn-2":
    assert "--resume" in args and args[args.index("--resume") + 1] == "claude-sess-us-1"
    assert Path("us-claude.txt").read_text() == "turn-1 from US Claude\n"
    Path("us-claude.txt").write_text("turn-2 refined by US Claude\n")
elif prompt == "sync-check":
    assert Path("README.md").read_text() == "# base\nlocal uncommitted draft\n"
    assert Path("local-draft.ts").read_text() == "export const draft = true;\n"
    Path("local-draft.ts").write_text("export const draft = false;\nexport const reviewedByClaude = true;\n")
elif not is_plan:
    Path("us-claude.txt").write_text("turn-1 from US Claude\n")

def emit(**obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)

emit(type="system", subtype="init", session_id="claude-sess-us-1")
emit(
    type="assistant",
    session_id="claude-sess-us-1",
    message={
        "content": [
            {"type": "thinking", "thinking": "Inspecting US worktree state"},
            {
                "type": "tool_use",
                "id": "todo-1",
                "name": "TodoWrite",
                "input": {
                    "todos": [
                        {"content": "Apply requested code changes", "status": "completed"}
                    ]
                },
            },
        ]
    },
)
emit(
    type="stream_event",
    session_id="claude-sess-us-1",
    event={
        "type": "content_block_delta",
        "delta": {"type": "text_delta", "text": f"US Claude completed: {prompt}"},
    },
)
emit(
    type="result",
    session_id="claude-sess-us-1",
    is_error=False,
    result=f"US Claude completed: {prompt}",
    usage={"input_tokens": 120, "cache_creation_input_tokens": 30, "output_tokens": 60},
)
`;

describe('Phase 4: Hosted US Claude Subscription & Bidirectional SSH Patch Sync', () => {
  let root: string;
  let localRepo: string;
  let remoteRepo: string;
  let binDir: string;
  let base: string;
  let ownerKey: string;
  let runtime: DaemonRuntime;
  let prevEnv: Record<string, string | undefined>;

  async function apiCall(
    urlPath: string,
    token: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST'
  ) {
    const res = await fetch(base + urlPath, {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const raw = await res.text();
    let parsed: any = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = { raw };
    }
    return { status: res.status, json: parsed };
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-claude-us-'));
    localRepo = path.join(root, 'china-local-repo');
    remoteRepo = path.join(root, 'us-remote-repo');
    binDir = path.join(root, 'bin');
    fs.mkdirSync(localRepo, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    execFileSync('git', ['init', '-b', 'main'], { cwd: localRepo });
    execFileSync('git', ['config', 'user.email', 'dev@covestack.local'], { cwd: localRepo });
    execFileSync('git', ['config', 'user.name', 'Cove Dev'], { cwd: localRepo });
    fs.writeFileSync(path.join(localRepo, 'README.md'), '# base\n');
    execFileSync('git', ['add', '.'], { cwd: localRepo });
    execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: localRepo });

    // Clone to simulate the US machine's checkout at the same base commit
    execFileSync('git', ['clone', localRepo, remoteRepo]);
    execFileSync('git', ['config', 'user.email', 'us-host@covestack.local'], { cwd: remoteRepo });
    execFileSync('git', ['config', 'user.name', 'US Host'], { cwd: remoteRepo });

    const sshPath = path.join(binDir, 'ssh');
    const claudePath = path.join(binDir, 'claude');
    fs.writeFileSync(sshPath, mockSsh, { mode: 0o755 });
    fs.writeFileSync(claudePath, mockClaude, { mode: 0o755 });

    prevEnv = {
      COVE_SSH_BIN: process.env.COVE_SSH_BIN,
      COVE_RUNNER_ROOT: process.env.COVE_RUNNER_ROOT,
      PATH: process.env.PATH,
    };
    process.env.COVE_SSH_BIN = sshPath;
    process.env.COVE_RUNNER_ROOT = path.join(root, 'runner');
    process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH || ''}`;

    const dataDir = path.join(root, 'data');
    runtime = createDaemonRuntime({
      paths: {
        port: 0,
        dataDir,
        dbPath: path.join(dataDir, 'cove.db'),
        worktreeRoot: path.join(dataDir, 'worktrees'),
        snapshotRoot: path.join(dataDir, 'snapshots'),
        mcpConfigRoot: path.join(dataDir, 'mcp'),
        stallThresholdMs: 60_000,
        heartbeatIntervalMs: 15_000,
      },
      defaultRepoPath: localRepo,
      skipInitialHealthCheck: true,
    });

    await new Promise<void>((resolve) =>
      runtime.server.listen(0, '127.0.0.1', () => resolve())
    );
    const port = (runtime.server.address() as { port: number }).port;
    base = `http://127.0.0.1:${port}`;
    ownerKey = fs.readFileSync(path.join(dataDir, 'owner.key'), 'utf8').trim();
  });

  afterEach(async () => {
    await runtime.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('probes US Claude subscription login status, executes multi-turn member tasks, and exports downloadable patch', async () => {
    // 1. Signed-out Claude subscription is accurately detected on probe
    const signedOutFlag = path.join(root, 'claude-signed-out');
    fs.writeFileSync(signedOutFlag, '1');
    const badProbe = await apiCall(project + '/nodes/probe', ownerKey, {
      kind: 'ssh',
      sshHost: 'us-mac-mini',
      repoPath: remoteRepo,
    });
    expect(badProbe.status).toBe(200);
    const claudeBad = badProbe.json.engines.find((e: any) => e.engineType === 'claude');
    expect(claudeBad?.available).toBe(true);
    expect(claudeBad?.signedIn).toBe(false);

    // 2. Friend signs in with `claude auth login` on the US machine; node registers with maxConcurrency=1
    fs.unlinkSync(signedOutFlag);
    const nodeRes = await apiCall(project + '/nodes', ownerKey, {
      name: 'US Mac mini (Claude Max)',
      kind: 'ssh',
      sshHost: 'us-mac-mini',
      repoPath: remoteRepo,
      maxConcurrency: 1,
    });
    expect(nodeRes.status).toBe(201);
    expect(nodeRes.json.capabilities).toContain('claude');

    // Bind role-backend to Claude Code engine and publish it to a friend in China
    const rolePatch = await apiCall('/api/roles/role-backend', ownerKey, {
      primaryEngineId: 'claude',
      primaryModel: 'claude-opus-4-6',
    }, 'PATCH');
    expect(rolePatch.status, JSON.stringify(rolePatch.json)).toBe(200);

    const memberRes = await apiCall(project + '/members', ownerKey, { name: 'Bennie-CN' });
    expect(memberRes.status).toBe(201);
    const memberToken = memberRes.json.token as string;
    const memberId = memberRes.json.member.id as string;

    const pubRes = await apiCall(project + '/published-agents', ownerKey, {
      roleId: 'role-backend',
      name: 'US Claude Opus',
      description: 'Hosted on US residential IP',
      permission: 'worktree_write',
      allowHandoff: true,
      dailyRunLimit: 50,
      dailyTokenLimit: 2_000_000,
      nodeIds: [nodeRes.json.id],
      memberIds: [memberId],
      enabled: true,
    });
    expect(pubRes.status, JSON.stringify(pubRes.json)).toBe(201);
    expect(pubRes.json, JSON.stringify(rolePatch.json)).toBeTruthy();

    // 3. Member in China launches Turn 1 and Turn 2 (--resume) on the US Claude subscription
    const turn1 = await apiCall(project + '/tasks/launch', memberToken, {
      publishedAgentId: pubRes.json.id,
      content: 'turn-1',
    });
    expect(turn1.status).toBe(201);
    expect(turn1.json.chatResult.assistantMessages[0].content).toContain('US Claude completed: turn-1');
    const sessionId = turn1.json.session.id as string;
    const worktreeId = turn1.json.session.worktreeId as string;

    const turn2 = await apiCall(`/api/sessions/${sessionId}/chat`, memberToken, {
      publishedAgentId: pubRes.json.id,
      content: 'turn-2',
    });
    expect(turn2.status).toBe(200);
    expect(turn2.json.assistantMessages[0].content).toContain('US Claude completed: turn-2');
    expect(turn2.json.runs[0].tokenInput).toBe(150);
    expect(turn2.json.runs[0].tokenOutput).toBe(60);

    // 4. Member downloads the clean Git patch directly over HTTP
    const patchRes = await apiCall(`/api/worktrees/${worktreeId}/patch`, memberToken);
    expect(patchRes.status).toBe(200);
    expect(patchRes.json.filesChanged).toContain('us-claude.txt');
    expect(patchRes.json.patch).toContain('turn-2 refined by US Claude');
  });

  it('syncs uncommitted China local changes to US Claude SSH node and merges remote edits back into local branch', async () => {
    const nodeRes = await apiCall(project + '/nodes', ownerKey, {
      name: 'US Claude Node',
      kind: 'ssh',
      sshHost: 'us-mac-mini',
      repoPath: remoteRepo,
      maxConcurrency: 1,
    });
    expect(nodeRes.status).toBe(201);

    await apiCall('/api/roles/role-backend', ownerKey, {
      primaryEngineId: 'claude',
      primaryModel: 'claude-sonnet-4-6',
    }, 'PATCH');

    // Create uncommitted edits + an untracked file in the China local repository
    fs.writeFileSync(path.join(localRepo, 'README.md'), '# base\nlocal uncommitted draft\n');
    fs.writeFileSync(path.join(localRepo, 'local-draft.ts'), 'export const draft = true;\n');

    // Dispatch to US SSH node with syncLocalChanges: true
    const launchRes = await apiCall(project + '/tasks/launch', ownerKey, {
      roleId: 'role-backend',
      execNodeId: nodeRes.json.id,
      syncLocalChanges: true,
      content: 'sync-check',
    });
    expect(launchRes.status, JSON.stringify(launchRes.json)).toBe(201);
    const remoteWtId = launchRes.json.session.worktreeId as string;
    expect(remoteWtId).toBeTruthy();

    // Verify merge-local refuses while local checkout is still dirty, then succeeds cleanly once local draft is stashed/reset
    const dirtyMerge = await apiCall(`/api/worktrees/${remoteWtId}/merge-local`, ownerKey, {});
    expect(dirtyMerge.status).toBe(409);

    execFileSync('git', ['checkout', '--', 'README.md'], { cwd: localRepo });
    fs.unlinkSync(path.join(localRepo, 'local-draft.ts'));

    const cleanMerge = await apiCall(`/api/worktrees/${remoteWtId}/merge-local`, ownerKey, {
      commitMessage: 'Apply US Claude changes to China local main',
    });
    expect(cleanMerge.status).toBe(200);
    expect(cleanMerge.json.targetBranch).toBe('main');

    // Both the synced draft and US Claude's subsequent edits are now merged in China local repo!
    expect(fs.readFileSync(path.join(localRepo, 'README.md'), 'utf8')).toBe(
      '# base\nlocal uncommitted draft\n'
    );
    expect(fs.readFileSync(path.join(localRepo, 'local-draft.ts'), 'utf8')).toContain(
      'reviewedByClaude = true'
    );
  });
});
