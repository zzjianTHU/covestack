import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

/**
 * Map every declared model ID in DSH `cordis.patch.yml` to its owning `providers.<key>` name
 * (e.g. `buddy/kimi-k3.1-pro` -> `jethub`, `gpt-5.6-sol` -> `catdesk`).
 */
export function parseDshModelProviderMap(yamlContent: string): Map<string, string> {
  const map = new Map<string, string>();
  let inProviders = false;
  let providersIndent = 0;
  let providerIndent: number | null = null;
  let currentProvider: string | null = null;
  let inModels = false;
  let modelsIndent = 0;

  for (const rawLine of yamlContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (trimmed === 'providers:') {
      inProviders = true;
      providersIndent = indent;
      providerIndent = null;
      currentProvider = null;
      inModels = false;
      continue;
    }

    if (!inProviders) continue;

    if (indent <= providersIndent) {
      inProviders = false;
      providerIndent = null;
      currentProvider = null;
      inModels = false;
      continue;
    }

    if (inModels && indent <= modelsIndent) {
      inModels = false;
    }

    if (providerIndent === null || indent === providerIndent) {
      const provMatch = trimmed.match(/^([a-zA-Z0-9._-]+):\s*$/);
      if (provMatch?.[1]) {
        providerIndent = indent;
        currentProvider = provMatch[1];
        inModels = false;
        continue;
      }
    }

    if (currentProvider && trimmed === 'models:') {
      inModels = true;
      modelsIndent = indent;
      continue;
    }

    if (inModels && currentProvider && indent > modelsIndent) {
      const idMatch = trimmed.match(/^-\s*id:\s*["']?([^"'\s#]+)["']?/);
      if (idMatch?.[1]) {
        const modelId = idMatch[1].trim();
        if (modelId && !map.has(modelId)) {
          map.set(modelId, currentProvider);
        }
      }
    }
  }

  return map;
}

/**
 * Resolve the DSH `headless` provider name for a target model ID, or null if not configured
 * in `$DSH_HOME/profiles/headless/cordis.patch.yml`.
 */
export function resolveDshHeadlessProviderForModel(
  modelId: string,
  extraEnv?: Record<string, string>
): string | null {
  const cleanModel = (modelId || '').trim();
  if (!cleanModel || cleanModel === 'default') return null;
  const dshHome = extraEnv?.DSH_HOME || path.join(os.homedir(), '.dsh');
  const patchPath = path.join(dshHome, 'profiles', 'headless', 'cordis.patch.yml');
  try {
    if (!fs.existsSync(patchPath)) return null;
    const content = fs.readFileSync(patchPath, 'utf8');
    const providerMap = parseDshModelProviderMap(content);
    const exact = providerMap.get(cleanModel);
    if (exact) return exact;
    // Allow unpinned JetHub models (e.g. `buddy/...`, `aggregate/...`, `zcode/...`) when `jethub` is mounted
    if (cleanModel.includes('/') && Array.from(providerMap.values()).includes('jethub')) {
      return 'jethub';
    }
    return null;
  } catch {
    return null;
  }
}

export function buildDshModelOverridePatchYaml(provider: string, model: string): string {
  return [
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    `    provider: ${JSON.stringify(provider)}`,
    `    model: ${JSON.stringify(model)}`,
    '',
  ].join('\n');
}
