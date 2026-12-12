import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig, EngineType, ServerWsEvent } from '@coveworker/shared';
import { mapEngineRow, type DbHandle } from '../db/database.js';
import { sanitizeEnginesForClient } from './api-to-cli.js';
import type { CliAdapter } from './base.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { GeminiAdapter } from './gemini.js';
import { GenericCliAdapter } from './generic.js';
import { MockAdapter } from './mock.js';

function discoverLocalEngineModels(engine: EngineConfig): string[] {
  const discovered = new Set<string>(engine.availableModels);
  const home = os.homedir();

  if ((engine.id === 'codex' || engine.type === 'codex') && !engine.envVars?.COVE_PROFILE_DIR) {
    const cachePath = path.join(home, '.codex', 'models_cache.json');
    try {
      if (fs.existsSync(cachePath)) {
        const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
          models?: Array<{ slug?: string; id?: string }>;
        };
        for (const m of raw.models ?? []) {
          const slug = (m.slug || m.id || '').trim();
          if (slug) discovered.add(slug);
        }
      }
    } catch {
      // ignore malformed cache
    }
  }

  if (engine.id === 'dsh') {
    const patchPaths = [
      path.join(home, '.dsh', 'profiles', 'headless', 'cordis.patch.yml'),
      path.join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
    ];
    for (const ymlPath of patchPaths) {
      try {
        if (!fs.existsSync(ymlPath)) continue;
        const text = fs.readFileSync(ymlPath, 'utf8');
        let inModelsBlock = false;
        let modelsIndent = 0;
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const indent = line.length - line.trimStart().length;

          if (trimmed === 'models:') {
            inModelsBlock = true;
            modelsIndent = indent;
            continue;
          }
          if (inModelsBlock) {
            if (indent <= modelsIndent) {
              inModelsBlock = false;
            } else {
              const idMatch = trimmed.match(/^-\s*id:\s*["']?([^"'\s#]+)["']?/);
              if (idMatch?.[1]) {
                discovered.add(idMatch[1].trim());
              }
            }
          }
          const defaultModelMatch = trimmed.match(/^model:\s*["']?([^"'\s#]+)["']?$/);
          if (defaultModelMatch?.[1]) {
            discovered.add(defaultModelMatch[1].trim());
          }
        }
      } catch {
        // ignore unreadable patch file
      }
    }
  }

  return Array.from(discovered);
}

const ADAPTERS: Record<EngineType, CliAdapter> = {
  claude: new ClaudeAdapter(),
  codex: new CodexAdapter(),
  gemini: new GeminiAdapter(),
  generic: new GenericCliAdapter(),
  mock: new MockAdapter(),
};

export function getCliAdapter(type: EngineType): CliAdapter {
  return ADAPTERS[type];
}

export function listEngines(db: DbHandle): EngineConfig[] {
  const rows = db.prepare('SELECT * FROM engines ORDER BY rowid ASC').all() as Record<string, unknown>[];
  return rows.map(mapEngineRow);
}

export function getEngineById(db: DbHandle, id: string): EngineConfig | null {
  const row = db.prepare('SELECT * FROM engines WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? mapEngineRow(row) : null;
}

export async function checkAllEngines(
  db: DbHandle,
  broadcast?: (event: ServerWsEvent) => void
): Promise<EngineConfig[]> {
  const engines = listEngines(db);
  const now = Date.now();

  const updateStmt = db.prepare(`
    UPDATE engines
    SET binary_path = ?, available_models = ?, health_status = ?, health_message = ?, fix_hint = ?, version = ?, last_checked_at = ?
    WHERE id = ?
  `);

  for (const engine of engines) {
    if (engine.envVars?.COVE_REMOTE_WORKER_ID || engine.binaryPath.startsWith('remote://')) {
      continue;
    }
    const adapter = getCliAdapter(engine.type);
    const res = await adapter.checkHealth(engine);
    const stillLimited = engine.cooldownUntil && engine.cooldownUntil > now && res.status === 'ok';
    const nextStatus = stillLimited ? 'rate_limited' : res.status;
    const mergedModels = discoverLocalEngineModels(engine);

    updateStmt.run(
      res.binaryPath || engine.binaryPath,
      JSON.stringify(mergedModels),
      nextStatus,
      res.message,
      res.fixHint ?? null,
      res.version ?? null,
      now,
      engine.id
    );
  }

  const updated = listEngines(db);
  broadcast?.({ type: 'engine:health', payload: { engines: sanitizeEnginesForClient(updated) } });
  return updated;
}
