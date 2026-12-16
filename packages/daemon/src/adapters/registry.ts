import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig, EngineType, ServerWsEvent } from '@coveworker/shared';
import { mapEngineRow, type DbHandle } from '../db/database.js';
import { probeApiProfileModels, sanitizeEnginesForClient } from './api-to-cli.js';
import { runQuickProbe, type CliAdapter } from './base.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { GeminiAdapter } from './gemini.js';
import { GenericCliAdapter } from './generic.js';
import { MockAdapter } from './mock.js';

const CANONICAL_EFFORT_ORDER = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
];

interface RawCodexModelEntry {
  slug?: string;
  id?: string;
  visibility?: string;
  priority?: number;
  supported_reasoning_levels?: Array<string | { effort?: string }>;
}

/**
 * Parse Codex CLI model catalog JSON (from `codex debug models` or `~/.codex/models_cache.json`).
 * Filters out hidden models (`visibility: "hide"`), orders by `priority` ascending so flagship/newest
 * models appear first, and collects the union of supported reasoning efforts.
 */
export function parseCodexModelsCatalog(raw: unknown): { models: string[]; efforts: string[] } {
  const entries: RawCodexModelEntry[] = Array.isArray(raw)
    ? (raw as RawCodexModelEntry[])
    : raw && typeof raw === 'object' && Array.isArray((raw as { models?: unknown }).models)
      ? ((raw as { models: RawCodexModelEntry[] }).models ?? [])
      : [];

  if (entries.length === 0) {
    return { models: [], efforts: [] };
  }

  const visibleEntries = entries.filter((entry) => {
    const vis = typeof entry.visibility === 'string' ? entry.visibility.trim().toLowerCase() : '';
    return vis !== 'hide' && vis !== 'hidden';
  });
  const effectiveEntries = visibleEntries.length > 0 ? visibleEntries : entries;

  const indexed = effectiveEntries.map((entry, idx) => ({ entry, idx }));
  indexed.sort((a, b) => {
    const pa = typeof a.entry.priority === 'number' && Number.isFinite(a.entry.priority)
      ? a.entry.priority
      : Number.MAX_SAFE_INTEGER;
    const pb = typeof b.entry.priority === 'number' && Number.isFinite(b.entry.priority)
      ? b.entry.priority
      : Number.MAX_SAFE_INTEGER;
    if (pa !== pb) return pa - pb;
    return a.idx - b.idx;
  });

  const models: string[] = [];
  const seenModels = new Set<string>();
  const effortSet = new Set<string>();

  for (const { entry } of indexed) {
    const slug = (entry.slug || entry.id || '').trim();
    if (!slug || seenModels.has(slug)) continue;
    seenModels.add(slug);
    models.push(slug);

    if (Array.isArray(entry.supported_reasoning_levels)) {
      for (const level of entry.supported_reasoning_levels) {
        const eff =
          typeof level === 'string'
            ? level.trim()
            : level && typeof level === 'object' && typeof level.effort === 'string'
              ? level.effort.trim()
              : '';
        if (eff) effortSet.add(eff);
      }
    }
  }

  const efforts = Array.from(effortSet).sort((a, b) => {
    const ia = CANONICAL_EFFORT_ORDER.indexOf(a.toLowerCase());
    const ib = CANONICAL_EFFORT_ORDER.indexOf(b.toLowerCase());
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });

  return { models, efforts };
}

/**
 * Parse stdout of `agy models` (`<slug>\t<displayName>` lines), preserving exact server order.
 */
export function parseAgyModelsOutput(stdout: string): string[] {
  const models: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('\t')) continue;
    const slug = line.split('\t')[0]?.trim() || '';
    if (!slug || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(slug)) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    models.push(slug);
  }

  return models;
}

/**
 * Parse DSH `cordis.patch.yml` file contents: default `model:` entries come first,
 * followed by declared `models:` items, deduplicated.
 */
export function parseDshPatchModels(contents: string[]): string[] {
  const defaults: string[] = [];
  const listed: string[] = [];

  for (const text of contents) {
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
            listed.push(idMatch[1].trim());
          }
        }
      }
      const defaultModelMatch = trimmed.match(/^model:\s*["']?([^"'\s#]+)["']?$/);
      if (defaultModelMatch?.[1]) {
        defaults.push(defaultModelMatch[1].trim());
      }
    }
  }

  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const id of [...defaults, ...listed]) {
    if (id && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  return ordered;
}

function isApiProfileEngine(engine: EngineConfig): boolean {
  const env = engine.envVars;
  if (!env) return false;
  return Boolean(
    env.COVE_PROFILE_DIR ||
      env.COVE_API_PROVIDER ||
      env.OPENAI_API_KEY ||
      env.ANTHROPIC_API_KEY ||
      env.ANTHROPIC_AUTH_TOKEN ||
      env.GEMINI_API_KEY
  );
}

export interface DiscoverModelsOptions {
  /** Force live CLI/network probes even in test environments. */
  forceLiveProbe?: boolean;
  /** Whether the resolved binary passed health check (skip CLI subcommand probes when missing/broken). */
  binaryHealthy?: boolean;
}

export async function discoverEngineCapabilities(
  engine: EngineConfig,
  resolvedBinaryPath: string,
  options: DiscoverModelsOptions = {}
): Promise<{ availableModels: string[]; availableEfforts: string[] }> {
  const fallback = {
    availableModels: engine.availableModels,
    availableEfforts: engine.availableEfforts,
  };
  const allowSlowLiveProbe = options.forceLiveProbe || !process.env.VITEST;
  const binaryHealthy = options.binaryHealthy !== false;

  // 1. API-to-CLI profiles: re-probe live `/models` endpoint
  if (isApiProfileEngine(engine)) {
    try {
      const liveModels = await probeApiProfileModels(engine);
      if (liveModels.length > 0) {
        return {
          availableModels: liveModels,
          availableEfforts: engine.availableEfforts,
        };
      }
    } catch {
      // fall back to stored models when offline or relay blocks /models
    }
    return fallback;
  }

  const home = os.homedir();

  // 2. Codex CLI: prefer `codex debug models` (refreshes catalog if stale), fallback to models_cache.json
  if (engine.id === 'codex' || engine.type === 'codex') {
    if (binaryHealthy && resolvedBinaryPath && !resolvedBinaryPath.startsWith('builtin://')) {
      try {
        const probe = await runQuickProbe(
          resolvedBinaryPath,
          ['debug', 'models'],
          engine.envVars,
          allowSlowLiveProbe ? 8000 : 2500
        );
        if (probe.exitCode === 0 && probe.stdout.trim()) {
          const parsed = parseCodexModelsCatalog(JSON.parse(probe.stdout));
          if (parsed.models.length > 0) {
            return {
              availableModels: parsed.models,
              availableEfforts:
                parsed.efforts.length > 0 ? parsed.efforts : engine.availableEfforts,
            };
          }
        }
      } catch {
        // fall back to local models_cache.json
      }
    }

    const codexHome = engine.envVars?.CODEX_HOME || path.join(home, '.codex');
    const cachePath = path.join(codexHome, 'models_cache.json');
    try {
      if (fs.existsSync(cachePath)) {
        const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as unknown;
        const parsed = parseCodexModelsCatalog(raw);
        if (parsed.models.length > 0) {
          return {
            availableModels: parsed.models,
            availableEfforts:
              parsed.efforts.length > 0 ? parsed.efforts : engine.availableEfforts,
          };
        }
      }
    } catch {
      // ignore malformed cache
    }
    return fallback;
  }

  // 3. Antigravity / Gemini CLI (`agy models` live discovery)
  if (engine.id === 'gemini' || engine.type === 'gemini') {
    const isAgy = path.basename(resolvedBinaryPath || '').toLowerCase() === 'agy';
    if (isAgy && binaryHealthy && allowSlowLiveProbe) {
      try {
        const probe = await runQuickProbe(
          resolvedBinaryPath,
          ['models'],
          engine.envVars,
          12_000
        );
        if (probe.exitCode === 0 && probe.stdout.trim()) {
          const parsedModels = parseAgyModelsOutput(probe.stdout);
          if (parsedModels.length > 0) {
            return {
              availableModels: parsedModels,
              availableEfforts: engine.availableEfforts,
            };
          }
        }
      } catch {
        // fall back to stored models
      }
    }
    return fallback;
  }

  // 4. DSH CLI: parse local profile patch layers (default model first)
  if (engine.id === 'dsh') {
    const patchPaths = [
      path.join(home, '.dsh', 'profiles', 'headless', 'cordis.patch.yml'),
      path.join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
    ];
    const contents: string[] = [];
    for (const ymlPath of patchPaths) {
      try {
        if (fs.existsSync(ymlPath)) {
          contents.push(fs.readFileSync(ymlPath, 'utf8'));
        }
      } catch {
        // ignore unreadable patch file
      }
    }
    const parsedModels = parseDshPatchModels(contents);
    if (parsedModels.length > 0) {
      return {
        availableModels: parsedModels,
        availableEfforts: engine.availableEfforts,
      };
    }
    return fallback;
  }

  return fallback;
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

interface EngineProbeUpdate {
  engineId: string;
  binaryPath: string;
  availableModels: string[];
  availableEfforts: string[];
  nextStatus: EngineConfig['healthStatus'];
  message: string;
  fixHint: string | null;
  version: string | null;
  checkedAt: number;
  addedModels: string[];
  removedModels: string[];
}

async function probeEngine(
  engine: EngineConfig,
  options: DiscoverModelsOptions = {}
): Promise<EngineProbeUpdate | null> {
  if (engine.envVars?.COVE_REMOTE_WORKER_ID || engine.binaryPath.startsWith('remote://')) {
    return null;
  }
  const now = Date.now();
  const adapter = getCliAdapter(engine.type);
  const res = await adapter.checkHealth(engine);
  const stillLimited = engine.cooldownUntil && engine.cooldownUntil > now && res.status === 'ok';
  const nextStatus = stillLimited ? 'rate_limited' : res.status;
  const effectiveBin = res.binaryPath || engine.binaryPath;

  const caps = await discoverEngineCapabilities(engine, effectiveBin, {
    ...options,
    binaryHealthy: res.status === 'ok' || res.status === 'rate_limited',
  });

  const prevSet = new Set(engine.availableModels);
  const nextSet = new Set(caps.availableModels);
  const addedModels = caps.availableModels.filter((m) => !prevSet.has(m));
  const removedModels = engine.availableModels.filter((m) => !nextSet.has(m));

  return {
    engineId: engine.id,
    binaryPath: effectiveBin,
    availableModels: caps.availableModels,
    availableEfforts: caps.availableEfforts,
    nextStatus,
    message: res.message,
    fixHint: res.fixHint ?? null,
    version: res.version ?? null,
    checkedAt: now,
    addedModels,
    removedModels,
  };
}

function persistEngineProbeUpdates(db: DbHandle, updates: EngineProbeUpdate[]): void {
  const updateStmt = db.prepare(`
    UPDATE engines
    SET binary_path = ?, available_models = ?, available_efforts = ?,
        health_status = ?, health_message = ?, fix_hint = ?, version = ?, last_checked_at = ?
    WHERE id = ?
  `);

  for (const u of updates) {
    updateStmt.run(
      u.binaryPath,
      JSON.stringify(u.availableModels),
      JSON.stringify(u.availableEfforts),
      u.nextStatus,
      u.message,
      u.fixHint,
      u.version,
      u.checkedAt,
      u.engineId
    );
  }
}

export async function refreshEngineModels(
  db: DbHandle,
  engineId: string,
  broadcast?: (event: ServerWsEvent) => void,
  options: DiscoverModelsOptions = {}
): Promise<{
  engine: EngineConfig;
  engines: EngineConfig[];
  addedModels: string[];
  removedModels: string[];
} | null> {
  const existing = getEngineById(db, engineId);
  if (!existing) return null;

  const update = await probeEngine(existing, { forceLiveProbe: true, ...options });
  if (update) {
    persistEngineProbeUpdates(db, [update]);
  }

  const updatedEngines = listEngines(db);
  const updatedEngine = updatedEngines.find((e) => e.id === engineId) || existing;
  broadcast?.({ type: 'engine:health', payload: { engines: sanitizeEnginesForClient(updatedEngines) } });

  return {
    engine: updatedEngine,
    engines: updatedEngines,
    addedModels: update?.addedModels ?? [],
    removedModels: update?.removedModels ?? [],
  };
}

export async function checkAllEngines(
  db: DbHandle,
  broadcast?: (event: ServerWsEvent) => void,
  options: DiscoverModelsOptions = {}
): Promise<EngineConfig[]> {
  const engines = listEngines(db);
  const results = await Promise.all(engines.map((engine) => probeEngine(engine, options)));
  const updates = results.filter((u): u is EngineProbeUpdate => Boolean(u));
  persistEngineProbeUpdates(db, updates);

  const updated = listEngines(db);
  broadcast?.({ type: 'engine:health', payload: { engines: sanitizeEnginesForClient(updated) } });
  return updated;
}
