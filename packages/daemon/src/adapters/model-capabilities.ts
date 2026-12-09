import path from 'node:path';
import type { ApiWireFormat, EngineConfig, EngineType } from '@coveworker/shared';

const CANONICAL_EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const AGY_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max|ultra)$/i;

export function sortEfforts(efforts: Iterable<string>): string[] {
  const unique = Array.from(
    new Set(
      Array.from(efforts)
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
    )
  );
  return unique.sort((a, b) => {
    const ia = CANONICAL_EFFORT_ORDER.indexOf(a);
    const ib = CANONICAL_EFFORT_ORDER.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });
}

export function inferModelEffortsForApiOrCli(
  effectiveType: EngineType,
  model: string,
  allSiblingModels: string[],
  codexEffortsByModel: Record<string, string[]>,
  argsTemplate?: string | null
): string[] {
  const m = model.trim();
  const lower = m.toLowerCase();
  const core = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;

  // Generic / Mock CLI: only expose effort when argsTemplate actually wires {{effort}}
  if (effectiveType === 'generic' || effectiveType === 'mock') {
    if (effectiveType === 'generic' && argsTemplate && argsTemplate.includes('{{effort}}')) {
      return ['low', 'medium', 'high'];
    }
    return [];
  }

  if (!core || core === 'auto' || core === 'default') {
    return [];
  }

  // 1. Codex CLI: exact per-model levels from ~/.codex/models_cache.json
  if (effectiveType === 'codex') {
    if (Object.hasOwn(codexEffortsByModel, m)) {
      return codexEffortsByModel[m];
    }
    if (/(?:luna|reserve|review)/i.test(core)) {
      return ['low', 'medium', 'high', 'xhigh', 'max'];
    }
    return /^(?:gpt-[56]|o[134](?:$|-))/.test(core) ? ['low', 'medium', 'high', 'xhigh'] : [];
  }

  // 2. Antigravity / Gemini CLI
  if (effectiveType === 'gemini') {
    const suffixMatch = m.match(AGY_SUFFIX_RE);
    if (suffixMatch) {
      const stemLower = suffixMatch[1].toLowerCase();
      const siblingEfforts: string[] = [];
      for (const sib of allSiblingModels) {
        const sm = sib.match(AGY_SUFFIX_RE);
        if (sm && sm[1].toLowerCase() === stemLower) {
          siblingEfforts.push(sm[2].toLowerCase());
        }
      }
      return sortEfforts([suffixMatch[2], ...siblingEfforts]);
    }
    return [];
  }

  // 3. Claude Code CLI (--effort low|medium|high|xhigh|max)
  if (effectiveType === 'claude') {
    if (core.includes('haiku') || /^claude-3-5-/i.test(core) || /^claude-3-(?:opus|sonnet)/i.test(core)) {
      return [];
    }
    if (core.includes('opus') || core.includes('fable')) {
      return ['low', 'medium', 'high', 'xhigh', 'max'];
    }
    return /^(?:claude-(?:3-7-sonnet|sonnet)|sonnet)/.test(core) ? ['low', 'medium', 'high', 'xhigh'] : [];
  }

  // 5. Direct API (OpenAI / Anthropic / Gemini / DeepSeek / OpenRouter / Relay)
  if (
    core.includes('haiku') ||
    core.includes('search-api') ||
    /^claude-3-5-/i.test(core) ||
    /^claude-3-(?:opus|sonnet)/i.test(core) ||
    /^gpt-(?:3\.5|4o|4-turbo|4\.1|4\.5)/i.test(core) ||
    /^chatgpt-4o/i.test(core) ||
    /^deepseek-(?:chat|v2|v3|coder)/i.test(core) ||
    /^deepseek-(?:reasoner|r1)/i.test(core) ||
    /^qwq/i.test(core)
  ) {
    // Either non-reasoning chat model or fixed-CoT model without configurable effort parameter
    return [];
  }

  if (/^claude-(?:opus|fable)-(?:4-[6789]|[56])/i.test(core)) {
    return ['low', 'medium', 'high', 'xhigh', 'max'];
  }
  if (/^claude-(?:opus|fable)-[456]/i.test(core)) {
    return ['low', 'medium', 'high', 'max'];
  }
  if (/^claude-(?:3-7-sonnet|sonnet-[456])/i.test(core)) {
    return ['low', 'medium', 'high'];
  }
  if (/^gpt-(?:5\.[234]|6)(?!.*(?:mini|nano|chat))/i.test(core)) {
    return ['low', 'medium', 'high', 'xhigh'];
  }
  if (/^(?:o[134](?:$|-)|gpt-[56])/i.test(core)) {
    return ['low', 'medium', 'high'];
  }
  if (/^gemini-(?:2\.5|3|4)/i.test(core)) {
    return ['low', 'medium', 'high'];
  }

  return [];
}

export interface ModelCapabilityProfile {
  model: string;
  effort?: string;
  resume: boolean;
  thinking: boolean;
}

/** Resolve at dispatch as overrides and fallback engines can bypass discovery. */
export function resolveModelProfile(
  engine: EngineConfig,
  model: string,
  requested?: string,
  harness: EngineType | ApiWireFormat | 'agy' = engine.type,
): ModelCapabilityProfile {
  const effort = (requested || engine.defaultEffort || '').trim().toLowerCase();
  const binary = path.basename(engine.binaryPath || '').toLowerCase();
  const transport = harness === 'gemini' && binary === 'agy' ? 'agy' : harness;
  const isHttp = transport === 'anthropic' || transport === 'openai';
  const type = isHttp ? 'api' : transport === 'agy' ? 'gemini' : transport;
  const resume = isHttp || ['api', 'claude', 'codex', 'agy'].includes(transport)
    || (transport === 'generic' && [binary, engine.id].some(id => ['catpaw-cli', 'catpaw', 'dsh'].includes(id)));
  const allowed = engine.modelEfforts?.[model]
    ?? inferModelEffortsForApiOrCli(type, model, engine.availableModels, {}, engine.argsTemplate);
  const profile: ModelCapabilityProfile = { model, resume, thinking: false };
  if (transport === 'agy') {
    const match = model.match(AGY_SUFFIX_RE);
    if (!match || !effort || !allowed.length) return profile;
    const target = effort === 'ultra' && !allowed.includes('ultra') ? 'max' : effort;
    const rank = CANONICAL_EFFORT_ORDER.indexOf(target);
    const choices = CANONICAL_EFFORT_ORDER.slice(0, rank + 1).reverse();
    profile.model = choices.map(level => match[1] + '-' + level)
      .find(id => engine.availableModels.includes(id) && allowed.includes(id.slice(match[1].length + 1))) ?? model;
    return profile;
  }
  if (transport === 'gemini') return profile;
  if (isHttp) {
    const core = model.toLowerCase().split('/').pop() || '';
    profile.thinking = transport === 'anthropic' && /^claude-(?:3-7-sonnet|sonnet-[456]|opus-[456]|fable-[456])/.test(core);
    if (!profile.thinking && (transport !== 'openai' || !/^(?:o[134](?:$|-)|gpt-[56]|gemini-(?:2\.5|3|4))/.test(core)
      || /chat|audio|realtime|transcribe|tts|image|embedding|moderation|search-api/.test(core))) return profile;
  }
  if (effort && allowed.length) {
    profile.effort = allowed.includes(effort) ? effort : allowed[allowed.length - 1];
  }
  return profile;
}
