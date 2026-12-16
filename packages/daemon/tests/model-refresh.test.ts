import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseAgyModelsOutput,
  parseCodexModelsCatalog,
  parseDshPatchModels,
  refreshEngineModels,
} from '../src/adapters/registry.js';
import { createDaemonRuntime, type DaemonRuntime } from '../src/api/server.js';
import type { DaemonPaths } from '../src/config.js';
import { createDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePaths(dataDir: string): DaemonPaths {
  return {
    port: 0,
    dataDir,
    dbPath: path.join(dataDir, 'test.db'),
    worktreeRoot: path.join(dataDir, 'worktrees'),
    snapshotRoot: path.join(dataDir, 'snapshots'),
    mcpConfigRoot: path.join(dataDir, 'mcp-configs'),
    stallThresholdMs: 30_000,
    heartbeatIntervalMs: 5_000,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('CLI model catalog parsing & live refresh', () => {
  it('filters hidden Codex models, sorts by priority, and collects reasoning efforts', () => {
    const parsed = parseCodexModelsCatalog({
      models: [
        {
          slug: 'gpt-6.2-astra',
          visibility: 'list',
          priority: 3,
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
        },
        {
          slug: 'gpt-reserve',
          visibility: 'hide',
          priority: 2,
          supported_reasoning_levels: [{ effort: 'secret-effort' }],
        },
        {
          slug: 'gpt-6.3-astra',
          visibility: 'list',
          priority: 1,
          supported_reasoning_levels: [
            { effort: 'persistent' },
            { effort: 'medium' },
            { effort: 'ultra' },
            { effort: 'max' },
            { effort: 'xhigh' },
          ],
        },
        {
          slug: 'codex-auto-review',
          visibility: 'hide',
          priority: 13,
        },
      ],
    });

    expect(parsed.models).toEqual(['gpt-6.3-astra', 'gpt-6.2-astra']);
    expect(parsed.efforts).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra',
      'persistent',
    ]);
  });

  it('parses agy models tab-separated output in server order', () => {
    const stdout = [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
      'gemini-4-neon-high\tDuplicate',
      '',
    ].join('\n');

    expect(parseAgyModelsOutput(stdout)).toEqual([
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      'claude-opus-5-5-high',
    ]);
  });

  it('parses DSH patch YAML with default model first and deduplicates listed models', () => {
    const yml = `
- id: agent-default-model
  config:
    model: deepseek-v4.1-flash
- id: llm-pi-ai
  config:
    models:
      - id: kimi-k3.1-pro
      - id: deepseek-v4.1-flash
      - id: gemini-4-argon
`;
    expect(parseDshPatchModels([yml])).toEqual([
      'deepseek-v4.1-flash',
      'kimi-k3.1-pro',
      'gemini-4-argon',
    ]);
  });

  it('refreshes Codex & agy CLI models live via refreshEngineModels', async () => {
    const tmpDir = makeTempDir('cove-model-refresh-');
    const fakeCodex = path.join(tmpDir, 'codex');
    fs.writeFileSync(
      fakeCodex,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.177.4"; exit 0; fi
if [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "Logged in using ChatGPT"; exit 0; fi
if [ "$1" = "debug" ] && [ "$2" = "models" ]; then
  cat <<'EOF'
{"models":[{"slug":"gpt-6.2-astra","visibility":"list","priority":3,"supported_reasoning_levels":[{"effort":"low"},{"effort":"medium"}]},{"slug":"gpt-6.3-astra","visibility":"list","priority":1,"supported_reasoning_levels":[{"effort":"high"},{"effort":"ultra"},{"effort":"persistent"}]},{"slug":"gpt-reserve","visibility":"hide","priority":2}]}
EOF
  exit 0
fi
exit 1
`,
      { mode: 0o755 }
    );

    const fakeAgy = path.join(tmpDir, 'agy');
    fs.writeFileSync(
      fakeAgy,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "agy 2.4.0"; exit 0; fi
if [ "$1" = "models" ]; then
  echo "Fetching available models..."
  printf "gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)\\n"
  printf "gemini-4-neon-high\\tGemini 4 Neon (High)\\n"
  printf "claude-opus-5-5-high\\tClaude Opus 5.5 (High)\\n"
  exit 0
fi
exit 1
`,
      { mode: 0o755 }
    );

    const db = createDatabase(':memory:');
    seedDatabase(db, { seedDemoData: false });
    db.prepare(`UPDATE engines SET binary_path = ? WHERE id = 'codex'`).run(fakeCodex);
    db.prepare(`UPDATE engines SET binary_path = ? WHERE id = 'gemini'`).run(fakeAgy);

    const codexRes = await refreshEngineModels(db, 'codex');
    expect(codexRes).not.toBeNull();
    expect(codexRes?.engine.availableModels).toEqual(['gpt-6.3-astra', 'gpt-6.2-astra']);
    expect(codexRes?.engine.availableEfforts).toEqual([
      'low',
      'medium',
      'high',
      'ultra',
      'persistent',
    ]);
    expect(codexRes?.addedModels).toEqual(['gpt-6.3-astra']);
    expect(codexRes?.removedModels).toContain('gpt-6.1-sol');

    const agyRes = await refreshEngineModels(db, 'gemini');
    expect(agyRes).not.toBeNull();
    expect(agyRes?.engine.availableModels).toEqual([
      'gemini-4-neon-xhigh',
      'gemini-4-neon-high',
      'claude-opus-5-5-high',
    ]);
    expect(agyRes?.addedModels).toContain('gemini-4-neon-xhigh');

    db.close();
  });

  it('POST /api/engines/:id/refresh-models re-probes API-to-CLI profile models without leaking secrets', async () => {
    const dataDir = makeTempDir('cove-api-refresh-');
    const runtime: DaemonRuntime = createDaemonRuntime({
      paths: makePaths(dataDir),
      defaultRepoPath: dataDir,
      skipInitialHealthCheck: true,
      seedDemoData: false,
      disableAutoResume: true,
      disableAutoUpdateCheck: true,
      disableRelayAutoStart: true,
    });
    await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
    const addr = runtime.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    runtime.db
      .prepare(
        `INSERT INTO engines (
          id, name, type, binary_path, default_model, default_effort,
          available_models, available_efforts, env_vars,
          health_status, health_message, window_3h_limit_tokens, window_7d_limit_tokens
        ) VALUES (?, ?, 'codex', 'codex', 'gpt-5.4', 'medium', ?, ?, ?, 'ok', 'ok', 500000, 5000000)`
      )
      .run(
        'openai-relay-test',
        'Test Relay',
        JSON.stringify(['gpt-5.4']),
        JSON.stringify(['low', 'medium', 'high']),
        JSON.stringify({
          OPENAI_API_KEY: 'sk-relay-secret-9999',
          OPENAI_BASE_URL: 'https://relay.example.com/v1',
          COVE_PROFILE_DIR: path.join(dataDir, 'cli-profiles', 'openai-relay-test'),
          COVE_API_PROVIDER: 'openai',
        })
      );

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('http://127.0.0.1')) {
        return origFetch(input, init);
      }
      if (urlStr === 'https://relay.example.com/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-5.4' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    try {
      const res = await fetch(`${base}/api/engines/openai-relay-test/refresh-models`, {
        method: 'POST',
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        engine: { availableModels: string[]; envVars?: Record<string, string> };
        addedModels: string[];
      };
      expect(body.engine.availableModels).toEqual(['gpt-6.3-astra', 'gpt-5.4']);
      expect(body.addedModels).toEqual(['gpt-6.3-astra']);
      expect(body.engine.envVars?.OPENAI_API_KEY).toBeUndefined();
      expect(body.engine.envVars?.COVE_API_KEY_SET).toBe('1');
    } finally {
      globalThis.fetch = origFetch;
      await runtime.close();
    }
  });
});
