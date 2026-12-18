import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildDshModelOverridePatchYaml,
  parseDshModelProviderMap,
  parseDshPatchModels,
  resolveDshHeadlessProviderForModel,
} from '../src/adapters/dsh-config.js';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const SAMPLE_PATCH = `
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      catdesk:
        baseURL: http://127.0.0.1:8327/v1
        models:
          - id: kimi-k3
            name: Kimi K3
          - id: gpt-5.6-sol
            name: GPT-5.6 Sol
      jethub:
        baseURL: http://127.0.0.1:8326/v1
        models:
          - id: buddy/kimi-k3.1-pro
            name: Kimi K3.1 Pro (CodeBuddy)
          - id: buddy/glm-5.4
            name: GLM-5.4 (CodeBuddy)
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: jethub
    model: buddy/kimi-k3.1-pro
`;

describe('DSH headless config & multi-provider model routing', () => {
  it('parses default model first and maps each model to its owning provider', () => {
    const models = parseDshPatchModels([SAMPLE_PATCH]);
    expect(models).toEqual(['buddy/kimi-k3.1-pro', 'kimi-k3', 'gpt-5.6-sol', 'buddy/glm-5.4']);

    const providerMap = parseDshModelProviderMap(SAMPLE_PATCH);
    expect(providerMap.get('buddy/kimi-k3.1-pro')).toBe('jethub');
    expect(providerMap.get('buddy/glm-5.4')).toBe('jethub');
    expect(providerMap.get('kimi-k3')).toBe('catdesk');
    expect(providerMap.get('gpt-5.6-sol')).toBe('catdesk');
  });

  it('resolves provider from DSH_HOME headless patch and builds valid override YAML', () => {
    const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cove-dsh-home-'));
    tempDirs.push(dshHome);
    const headlessDir = path.join(dshHome, 'profiles', 'headless');
    fs.mkdirSync(headlessDir, { recursive: true });
    fs.writeFileSync(path.join(headlessDir, 'cordis.patch.yml'), SAMPLE_PATCH, 'utf8');

    const env = { DSH_HOME: dshHome };
    expect(resolveDshHeadlessProviderForModel('buddy/kimi-k3.1-pro', env)).toBe('jethub');
    expect(resolveDshHeadlessProviderForModel('gpt-5.6-sol', env)).toBe('catdesk');
    // Unpinned slashed JetHub model falls back cleanly to jethub when jethub is mounted
    expect(resolveDshHeadlessProviderForModel('buddy/minimax-m4', env)).toBe('jethub');
    expect(resolveDshHeadlessProviderForModel('default', env)).toBeNull();
    expect(resolveDshHeadlessProviderForModel('unknown-bare-model', env)).toBeNull();

    const yaml = buildDshModelOverridePatchYaml('jethub', 'buddy/kimi-k3.1-pro');
    expect(yaml).toContain('id: agent-default-model');
    expect(yaml).toContain('provider: "jethub"');
    expect(yaml).toContain('model: "buddy/kimi-k3.1-pro"');
  });
});
