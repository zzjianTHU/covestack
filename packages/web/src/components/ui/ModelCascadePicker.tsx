import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search, Star, X } from 'lucide-react';
import type { EngineConfig, QuotaWindowSummary } from '@coveworker/shared';
import { EngineBrandIcon, resolveEngineVendor, type EngineVendorKey } from './EngineBrandIcon';

export interface CascadeModelEntry {
  key: string; // `${engineId}::${canonicalStemOrModel}`
  engineId: string;
  engineName: string;
  shortEngineName: string;
  sourceLabel: string;
  model: string;
  memberModels: string[];
  variantByEffort?: Record<string, string>;
  displayName: string;
  vendor: EngineVendorKey;
  channelVendor: EngineVendorKey;
  availableEfforts: string[];
  isHiddenSnapshotByDefault: boolean;
}

interface EngineChannelGroup {
  engineId: string;
  shortName: string;
  fullName: string;
  sourceLabel: string;
  vendor: EngineVendorKey;
  items: CascadeModelEntry[];
}

interface ModelCascadePickerProps {
  engines: EngineConfig[];
  quotas?: QuotaWindowSummary[];
  currentEngineId: string;
  currentModel: string;
  currentEffort: string;
  disabled?: boolean;
  onSelectModel: (engineId: string, model: string, effort?: string) => void;
  onChangeEffort: (effort: string) => void;
}

const FAVORITES_STORAGE_KEY = 'covestack-favorite-models-v1';
const CANONICAL_EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const AGY_EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max|ultra)$/i;

const EFFORT_META: Record<
  string,
  { full: string; compact: string; tip: string }
> = {
  low: {
    full: '轻量',
    compact: '轻',
    tip: '轻量 (low) · 快速响应，轻度思考',
  },
  medium: {
    full: '均衡',
    compact: '中',
    tip: '均衡 (medium) · 日常主力，兼顾速度与深度',
  },
  high: {
    full: '深度',
    compact: '高',
    tip: '深度 (high) · 复杂逻辑与架构深度思考',
  },
  xhigh: {
    full: '超高',
    compact: '超高',
    tip: '超高 (xhigh) · 高难问题扩展推理',
  },
  max: {
    full: '极高',
    compact: '极',
    tip: '极高 (max) · 最大单轮思考预算攻坚',
  },
  ultra: {
    full: 'Ultra',
    compact: 'Ultra',
    tip: 'Ultra (ultra) · 最高推理强度与自动子任务协同',
  },
};

const NON_AGENT_MODEL_RE =
  /^(?:text-embedding|embedding|whisper|dall-e|tts-\d|gpt-image|chatgpt-image|sora|omni-moderation|text-moderation|babbage|davinci)/i;
const NON_AGENT_SUFFIX_RE =
  /(?:^|[-/])(?:transcribe|tts|realtime|audio-preview|search-api|embedding|moderation)(?:$|[-/])/i;
const DATED_SUFFIX_RE = /-(20\d{2}-\d{2}-\d{2}|20\d{6})$/;

function shortenEngineTitle(rawName: string, engineId: string): string {
  const cleaned = rawName.replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (/^antigravity\s*\/\s*gemini/i.test(cleaned) || engineId === 'gemini') {
    return 'Antigravity';
  }
  if (/^codex\s+cli$/i.test(cleaned) || engineId === 'codex') {
    return 'Codex';
  }
  if (/^dsh\s+cli$/i.test(cleaned) || engineId === 'dsh') {
    return 'DSH';
  }
  return cleaned;
}

function sortEfforts(efforts: Iterable<string>): string[] {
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

function clampEffortToAllowed(desired: string, allowed: string[]): string {
  if (allowed.length === 0) return '';
  const norm = (desired || '').toLowerCase();
  if (allowed.includes(norm)) return norm;
  const desiredIdx = CANONICAL_EFFORT_ORDER.indexOf(norm);
  if (desiredIdx >= 0) {
    for (let i = desiredIdx - 1; i >= 0; i--) {
      if (allowed.includes(CANONICAL_EFFORT_ORDER[i])) {
        return CANONICAL_EFFORT_ORDER[i];
      }
    }
    for (let i = desiredIdx + 1; i < CANONICAL_EFFORT_ORDER.length; i++) {
      if (allowed.includes(CANONICAL_EFFORT_ORDER[i])) {
        return CANONICAL_EFFORT_ORDER[i];
      }
    }
  }
  return allowed.includes('medium') ? 'medium' : allowed[0];
}

function titleCaseToken(tok: string): string {
  const lower = tok.toLowerCase();
  const dict: Record<string, string> = {
    pro: 'Pro',
    mini: 'Mini',
    nano: 'Nano',
    max: 'Max',
    ultra: 'Ultra',
    codex: 'Codex',
    flash: 'Flash',
    lite: 'Lite',
    opus: 'Opus',
    fable: 'Fable',
    sonnet: 'Sonnet',
    haiku: 'Haiku',
    preview: 'Preview',
    reasoner: 'Reasoner',
    chat: 'Chat',
    thinking: 'Thinking',
    astra: 'Astra',
    sol: 'Sol',
    terra: 'Terra',
    luna: 'Luna',
    neon: 'Neon',
    carbon: 'Carbon',
    hydrogen: 'Hydrogen',
    argon: 'Argon',
    orchestrator: 'Orchestrator',
    reserve: 'Reserve',
    auto: 'Auto',
    review: 'Review',
  };
  if (dict[lower]) return dict[lower];
  if (/^v\d+/i.test(tok)) return tok.toUpperCase();
  return tok.charAt(0).toUpperCase() + tok.slice(1);
}

export function formatModelDisplayName(rawModel: string, keepDate = false): string {
  const trimmed = rawModel.trim();
  if (!trimmed) return '默认模型';

  const slashIdx = trimmed.lastIndexOf('/');
  const coreRaw = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  const dateMatch = coreRaw.match(DATED_SUFFIX_RE);
  const core = !keepDate && dateMatch ? coreRaw.slice(0, -dateMatch[0].length) : coreRaw;
  const withoutLatest = core.replace(/-latest$/i, '');

  const claudeModernMatch = withoutLatest.match(
    /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?(?:-(.+))?$/i
  );
  if (claudeModernMatch) {
    const tier = titleCaseToken(claudeModernMatch[1]);
    const major = claudeModernMatch[2];
    const minor = claudeModernMatch[3];
    const ver = minor && minor !== '0' ? `${major}.${minor}` : major;
    const tail = claudeModernMatch[4]
      ? ' ' + claudeModernMatch[4].split('-').map(titleCaseToken).join(' ')
      : '';
    return `Claude ${tier} ${ver}${tail}`;
  }

  const claude3Match = withoutLatest.match(/^claude-(\d+)-(\d+)-(opus|sonnet|haiku)(?:-(.+))?$/i);
  if (claude3Match) {
    const ver = `${claude3Match[1]}.${claude3Match[2]}`;
    const tier = titleCaseToken(claude3Match[3]);
    const rest = claude3Match[4]
      ? ' ' + claude3Match[4].split('-').map(titleCaseToken).join(' ')
      : '';
    return `Claude ${ver} ${tier}${rest}`;
  }

  const gptNumMatch = withoutLatest.match(/^gpt-([0-9.]+o?)(?:-(.+))?$/i);
  if (gptNumMatch) {
    const ver = gptNumMatch[1];
    const rest = gptNumMatch[2]
      ? ' ' +
        gptNumMatch[2]
          .split('-')
          .map((t) => (/^\d{4}$/.test(t) ? t : titleCaseToken(t)))
          .join(' ')
      : '';
    return `GPT-${ver}${rest}`;
  }

  const gptNamedMatch = withoutLatest.match(/^gpt-([a-z][a-z0-9-]*)$/i);
  if (gptNamedMatch) {
    return `GPT ${gptNamedMatch[1].split('-').map(titleCaseToken).join(' ')}`;
  }

  const codexNamedMatch = withoutLatest.match(/^codex-(.+)$/i);
  if (codexNamedMatch) {
    return `Codex ${codexNamedMatch[1].split('-').map(titleCaseToken).join(' ')}`;
  }

  const oSeriesMatch = withoutLatest.match(/^(o[134])(?:-(.+))?$/i);
  if (oSeriesMatch) {
    const base = oSeriesMatch[1].toLowerCase();
    const rest = oSeriesMatch[2]
      ? ' ' + oSeriesMatch[2].split('-').map(titleCaseToken).join(' ')
      : '';
    return `${base}${rest}`;
  }

  const geminiOrchMatch = withoutLatest.match(/^gemini-pro-orchestrator(?:-(.+))?$/i);
  if (geminiOrchMatch) {
    const flavor = geminiOrchMatch[1] ? ` (${titleCaseToken(geminiOrchMatch[1])})` : '';
    return `Gemini Orchestrator${flavor}`;
  }

  const geminiMatch = withoutLatest.match(/^gemini-([0-9.]+)(?:-(.+))?$/i);
  if (geminiMatch) {
    const ver = geminiMatch[1];
    const rest = geminiMatch[2]
      ? ' ' +
        geminiMatch[2]
          .split('-')
          .filter((t) => !/^(?:preview|exp|\d{2})$/i.test(t))
          .map(titleCaseToken)
          .join(' ')
      : '';
    return `Gemini ${ver}${rest}`.trim();
  }

  const dsMatch = withoutLatest.match(/^deepseek-(.+)$/i);
  if (dsMatch) {
    return `DeepSeek ${dsMatch[1].split('-').map(titleCaseToken).join(' ')}`;
  }

  if (/^kimi-/i.test(withoutLatest)) {
    return `Kimi ${withoutLatest.slice(5).split('-').map(titleCaseToken).join(' ')}`;
  }

  return withoutLatest;
}

function resolveModelVendor(model: string, channelVendor: EngineVendorKey): EngineVendorKey {
  const lower = model.toLowerCase();
  if (lower.includes('claude') || lower.startsWith('anthropic/')) return 'claude';
  if (lower.includes('gemini') || lower.startsWith('google/')) return 'gemini';
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('kimi') || lower.includes('moonshot')) return 'kimi';
  if (lower.includes('qwen')) return 'qwen';
  if (
    lower.startsWith('gpt-') ||
    lower.startsWith('codex-') ||
    lower.startsWith('openai/') ||
    /^o[134](?:$|-)/.test(lower)
  ) {
    return channelVendor === 'codex' ? 'codex' : 'openai';
  }
  return channelVendor;
}

function fallbackClientEfforts(eng: EngineConfig, model: string): string[] {
  if (eng.modelEfforts && Array.isArray(eng.modelEfforts[model])) {
    return eng.modelEfforts[model];
  }
  const effectiveType = (eng.envVars?.COVE_PEER_ENGINE_TYPE || eng.type).toLowerCase();
  const lower = model.toLowerCase();
  const core = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;

  if (!core || core === 'auto' || core === 'default' || core.includes('orchestrator')) {
    return [];
  }

  if (effectiveType === 'codex') {
    return /(?:luna|reserve|review)/i.test(core)
      ? ['low', 'medium', 'high', 'xhigh', 'max']
      : ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  }
  if (effectiveType === 'claude') {
    if (core.includes('haiku') || /^claude-3-5-/i.test(core)) return [];
    return core.includes('opus') || core.includes('fable')
      ? ['low', 'medium', 'high', 'xhigh', 'max']
      : ['low', 'medium', 'high', 'xhigh'];
  }
  if (effectiveType === 'generic' || effectiveType === 'mock') {
    return effectiveType === 'generic' && eng.argsTemplate?.includes('{{effort}}')
      ? ['low', 'medium', 'high']
      : [];
  }
  if (effectiveType === 'gemini') {
    return ['low', 'medium', 'high'];
  }
  if (
    core.includes('haiku') ||
    core.includes('search-api') ||
    /^claude-3-5-/i.test(core) ||
    /^gpt-(?:3\.5|4o|4-turbo|4\.1|4\.5)/i.test(core) ||
    /^deepseek-/i.test(core)
  ) {
    return [];
  }
  if (/^claude-(?:opus|fable)-(?:4-[6789]|[56])/i.test(core)) {
    return ['low', 'medium', 'high', 'xhigh', 'max'];
  }
  if (/^claude-(?:opus|fable)-[456]/i.test(core)) return ['low', 'medium', 'high', 'max'];
  if (/^claude-(?:3-7-sonnet|sonnet-[456])/i.test(core)) return ['low', 'medium', 'high'];
  if (/^gpt-(?:5\.[234]|6)(?!.*(?:mini|nano|chat))/i.test(core)) {
    return ['low', 'medium', 'high', 'xhigh'];
  }
  if (/^(?:o[134](?:$|-)|gpt-[56]|gemini-(?:2\.5|3|4))/i.test(core)) {
    return ['low', 'medium', 'high'];
  }
  return [];
}

function loadFavorites(): string[] {
  try {
    const raw = localStorage.getItem(FAVORITES_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export const ModelCascadePicker: React.FC<ModelCascadePickerProps> = ({
  engines,
  currentEngineId,
  currentModel,
  currentEffort,
  disabled,
  onSelectModel,
  onChangeEffort,
}) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [browsingChannelId, setBrowsingChannelId] = useState<string>('');
  const [hoveredEntryKey, setHoveredEntryKey] = useState<string>('');
  const [favorites, setFavorites] = useState<string[]>(() => loadFavorites());
  const [coords, setCoords] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    downward: boolean;
  }>({ left: 0, bottom: 0, downward: false });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const { entries, channels } = useMemo(() => {
    const list: CascadeModelEntry[] = [];
    const channelGroups: EngineChannelGroup[] = [];
    const readyEngines = engines.filter(
      (e) => e.id !== 'mock' && (e.healthStatus === 'ok' || e.healthStatus === 'rate_limited')
    );

    for (const eng of readyEngines) {
      const isPeer = eng.envVars?.COVE_PEER_AGENT === '1';
      const effectiveType = (eng.envVars?.COVE_PEER_ENGINE_TYPE || eng.type).toLowerCase();
      const isApi = eng.type === 'api' && !isPeer;
      const sourceLabel = isPeer ? '好友共享' : isApi ? '直连 API' : '本机订阅';
      const shortEngineName = shortenEngineTitle(eng.name, eng.id);
      const channelVendor = resolveEngineVendor({
        id: eng.id,
        type: eng.envVars?.COVE_PEER_ENGINE_TYPE || eng.type,
        name: eng.name,
        baseUrl: eng.envVars?.COVE_API_BASE_URL || eng.binaryPath,
      });
      const rawModels =
        eng.availableModels && eng.availableModels.length > 0
          ? eng.availableModels
          : [eng.defaultModel || 'default'];

      const agyFamilies = new Map<
        string,
        { stem: string; variantByEffort: Record<string, string>; members: string[] }
      >();
      const consumedInFamily = new Set<string>();

      if (effectiveType === 'gemini') {
        for (const m of rawModels) {
          const sm = m.match(AGY_EFFORT_SUFFIX_RE);
          if (!sm) continue;
          const stem = sm[1];
          const eff = sm[2].toLowerCase();
          const stemKey = stem.toLowerCase();
          const existing = agyFamilies.get(stemKey);
          if (existing) {
            existing.variantByEffort[eff] = m;
            existing.members.push(m);
          } else {
            agyFamilies.set(stemKey, {
              stem,
              variantByEffort: { [eff]: m },
              members: [m],
            });
          }
          consumedInFamily.add(m);
        }
      }

      const modelSet = new Set(rawModels);
      const latestDatedByStem = new Map<string, string>();
      for (const m of rawModels) {
        if (consumedInFamily.has(m)) continue;
        const dm = m.match(DATED_SUFFIX_RE);
        if (!dm) continue;
        const stem = m.slice(0, -dm[0].length);
        const prev = latestDatedByStem.get(stem);
        if (!prev || m.localeCompare(prev) > 0) {
          latestDatedByStem.set(stem, m);
        }
      }

      const emittedFamilies = new Set<string>();
      const engineItems: CascadeModelEntry[] = [];

      for (const m of rawModels) {
        if (consumedInFamily.has(m)) {
          const sm = m.match(AGY_EFFORT_SUFFIX_RE)!;
          const stemKey = sm[1].toLowerCase();
          if (emittedFamilies.has(stemKey)) continue;
          emittedFamilies.add(stemKey);

          const fam = agyFamilies.get(stemKey)!;
          const sortedEfforts = sortEfforts(Object.keys(fam.variantByEffort));
          const efforts =
            sortedEfforts.length > 1 ? sortedEfforts : ['low', 'medium', 'high'];
          const preferredDefault =
            fam.variantByEffort.medium ||
            fam.variantByEffort.high ||
            fam.members[0];

          const entry: CascadeModelEntry = {
            key: `${eng.id}::${fam.stem}`,
            engineId: eng.id,
            engineName: eng.name,
            shortEngineName,
            sourceLabel,
            model: preferredDefault,
            memberModels: fam.members,
            variantByEffort: fam.variantByEffort,
            displayName: formatModelDisplayName(fam.stem, false),
            vendor: resolveModelVendor(fam.stem, channelVendor),
            channelVendor,
            availableEfforts: efforts,
            isHiddenSnapshotByDefault: false,
          };
          list.push(entry);
          engineItems.push(entry);
          continue;
        }

        const isNonAgent = NON_AGENT_MODEL_RE.test(m) || NON_AGENT_SUFFIX_RE.test(m);
        const dm = m.match(DATED_SUFFIX_RE);
        let isRedundantSnapshot = false;
        if (dm) {
          const stem = m.slice(0, -dm[0].length);
          const hasCanonicalBase =
            modelSet.has(stem) || modelSet.has(`${stem}-0`) || modelSet.has(`${stem}-latest`);
          const isOlderDatedSibling = latestDatedByStem.get(stem) !== m;
          isRedundantSnapshot = hasCanonicalBase || isOlderDatedSibling;
        }

        const entry: CascadeModelEntry = {
          key: `${eng.id}::${m}`,
          engineId: eng.id,
          engineName: eng.name,
          shortEngineName,
          sourceLabel,
          model: m,
          memberModels: [m],
          displayName: formatModelDisplayName(m, false),
          vendor: resolveModelVendor(m, channelVendor),
          channelVendor,
          availableEfforts: fallbackClientEfforts(eng, m),
          isHiddenSnapshotByDefault: isNonAgent || isRedundantSnapshot,
        };
        list.push(entry);
        engineItems.push(entry);
      }

      if (engineItems.length > 0) {
        channelGroups.push({
          engineId: eng.id,
          shortName: shortEngineName,
          fullName: eng.name.replace(/\s*\([^)]*\)\s*$/, '').trim(),
          sourceLabel,
          vendor: channelVendor,
          items: engineItems,
        });
      }
    }
    return { entries: list, channels: channelGroups };
  }, [engines]);

  const activeEntry = useMemo(() => {
    return (
      entries.find(
        (e) =>
          e.engineId === currentEngineId &&
          (e.model === currentModel || e.memberModels.includes(currentModel))
      ) ||
      entries.find((e) => e.engineId === currentEngineId) ||
      entries[0]
    );
  }, [entries, currentEngineId, currentModel]);

  const effectiveEffort = useMemo(() => {
    if (!activeEntry || activeEntry.availableEfforts.length === 0) {
      return '';
    }
    if (activeEntry.variantByEffort) {
      const matchedSuffix = Object.entries(activeEntry.variantByEffort).find(
        ([, mod]) => mod === currentModel
      )?.[0];
      if (matchedSuffix && !activeEntry.availableEfforts.includes(currentEffort)) {
        return matchedSuffix;
      }
    }
    return clampEffortToAllowed(currentEffort, activeEntry.availableEfforts);
  }, [activeEntry, currentModel, currentEffort]);

  const isFavoriteEntry = (entry: CascadeModelEntry) =>
    favorites.includes(entry.key) ||
    entry.memberModels.some((m) => favorites.includes(`${entry.engineId}::${m}`));

  const toggleFavorite = (e: React.MouseEvent, entry: CascadeModelEntry) => {
    e.stopPropagation();
    setFavorites((prev) => {
      const legacyKeys = new Set([
        entry.key,
        ...entry.memberModels.map((m) => `${entry.engineId}::${m}`),
      ]);
      const exists = prev.some((k) => legacyKeys.has(k));
      const next = exists
        ? prev.filter((k) => !legacyKeys.has(k))
        : [entry.key, ...prev.filter((k) => !legacyKeys.has(k))];
      try {
        localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const favoriteEntries = useMemo(
    () => entries.filter((e) => isFavoriteEntry(e)),
    [entries, favorites]
  );

  const searchResults = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return entries.filter(
      (e) =>
        e.model.toLowerCase().includes(q) ||
        e.memberModels.some((m) => m.toLowerCase().includes(q)) ||
        e.displayName.toLowerCase().includes(q) ||
        e.shortEngineName.toLowerCase().includes(q) ||
        e.engineName.toLowerCase().includes(q) ||
        e.sourceLabel.toLowerCase().includes(q)
    );
  }, [entries, query]);

  const activeBrowsingChannelId = useMemo(() => {
    if (browsingChannelId === '__favorites__' && favoriteEntries.length > 0) {
      return '__favorites__';
    }
    if (channels.some((c) => c.engineId === browsingChannelId)) {
      return browsingChannelId;
    }
    if (activeEntry && channels.some((c) => c.engineId === activeEntry.engineId)) {
      return activeEntry.engineId;
    }
    return channels[0]?.engineId || '';
  }, [browsingChannelId, channels, activeEntry, favoriteEntries.length]);

  const rightPaneChannel = useMemo(
    () => channels.find((c) => c.engineId === activeBrowsingChannelId),
    [channels, activeBrowsingChannelId]
  );

  const rightPaneItems = useMemo(() => {
    if (activeBrowsingChannelId === '__favorites__') {
      return favoriteEntries;
    }
    const raw = rightPaneChannel?.items || [];
    return raw.filter(
      (e) =>
        !e.isHiddenSnapshotByDefault ||
        e.key === activeEntry?.key ||
        isFavoriteEntry(e)
    );
  }, [activeBrowsingChannelId, favoriteEntries, rightPaneChannel, activeEntry?.key, favorites]);

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const panelWidth = 408;
    const clampedLeft = Math.min(
      Math.max(12, rect.left),
      Math.max(12, window.innerWidth - panelWidth - 12)
    );
    const spaceBelow = window.innerHeight - rect.bottom;
    const downward = spaceBelow >= 398;
    if (downward) {
      setCoords({
        left: clampedLeft,
        top: rect.bottom + 8,
        downward: true,
      });
    } else {
      setCoords({
        left: clampedLeft,
        bottom: window.innerHeight - rect.top + 8,
        downward: false,
      });
    }
  };

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setHoveredEntryKey('');
    setBrowsingChannelId(activeEntry?.engineId || channels[0]?.engineId || '');
    updatePosition();
    requestAnimationFrame(() => searchInputRef.current?.focus());

    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onResize = () => updatePosition();

    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  const previewEntry = useMemo(() => {
    const visiblePool = query.trim() ? searchResults : rightPaneItems;
    if (hoveredEntryKey) {
      const hovered = visiblePool.find((e) => e.key === hoveredEntryKey);
      if (hovered) return hovered;
    }
    if (!query.trim()) {
      if (
        activeEntry &&
        (activeBrowsingChannelId === '__favorites__'
          ? visiblePool.some((e) => e.key === activeEntry.key)
          : activeEntry.engineId === activeBrowsingChannelId)
      ) {
        return activeEntry;
      }
      if (visiblePool[0]) return visiblePool[0];
    } else if (visiblePool.length > 0) {
      if (activeEntry && visiblePool.some((e) => e.key === activeEntry.key)) {
        return activeEntry;
      }
      return visiblePool[0];
    }
    return activeEntry;
  }, [
    query,
    searchResults,
    rightPaneItems,
    hoveredEntryKey,
    activeEntry,
    activeBrowsingChannelId,
  ]);

  const previewEffectiveEffort = useMemo(() => {
    if (!previewEntry || previewEntry.availableEfforts.length === 0) {
      return '';
    }
    if (previewEntry.key === activeEntry?.key) {
      return effectiveEffort;
    }
    return clampEffortToAllowed(currentEffort, previewEntry.availableEfforts);
  }, [previewEntry, activeEntry?.key, effectiveEffort, currentEffort]);

  const availableEfforts = previewEntry?.availableEfforts ?? [];
  const hasConfigurableEffort = availableEfforts.length > 1;
  const useCompactLabels = availableEfforts.length >= 5;

  const handlePickEntry = (entry: CascadeModelEntry) => {
    const nextEffort =
      entry.availableEfforts.length > 0
        ? clampEffortToAllowed(currentEffort, entry.availableEfforts)
        : '';
    const targetConcreteModel =
      (nextEffort && entry.variantByEffort?.[nextEffort]) || entry.model;

    onSelectModel(entry.engineId, targetConcreteModel, nextEffort);
    setOpen(false);
  };

  const handlePickEffort = (ef: string) => {
    const target = previewEntry || activeEntry;
    if (!target) return;
    if (target.key !== activeEntry?.key) {
      const targetConcreteModel = target.variantByEffort?.[ef] || target.model;
      onSelectModel(target.engineId, targetConcreteModel, ef);
      setOpen(false);
      return;
    }
    if (target.variantByEffort?.[ef]) {
      onSelectModel(target.engineId, target.variantByEffort[ef], ef);
    } else {
      onChangeEffort(ef);
    }
  };

  const renderModelRow = (
    entry: CascadeModelEntry,
    keyPrefix: string,
    showEngineSubTag = false
  ) => {
    const isSelected = entry.key === activeEntry?.key;
    const isFav = isFavoriteEntry(entry);
    const showExactDate = query.trim().length > 0 && DATED_SUFFIX_RE.test(entry.model);
    const label = showExactDate
      ? formatModelDisplayName(entry.model, true)
      : entry.displayName;

    return (
      <div
        key={`${keyPrefix}:${entry.key}`}
        role="option"
        aria-selected={isSelected}
        onMouseEnter={() => setHoveredEntryKey(entry.key)}
        onClick={() => handlePickEntry(entry)}
        className={`group flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-[12.5px] transition select-none ${
          isSelected
            ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-text)]'
            : 'text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]'
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          <EngineBrandIcon
            vendor={entry.vendor}
            size={14}
            className="shrink-0 text-[var(--cw-text)]"
          />
          <span className="truncate">{label}</span>
        </span>

        <span className="flex shrink-0 items-center gap-1">
          {showEngineSubTag && (
            <span className="mr-0.5 text-[10.5px] text-[var(--cw-text-faint)]">
              {entry.shortEngineName}
            </span>
          )}
          <button
            type="button"
            onClick={(e) => toggleFavorite(e, entry)}
            title={isFav ? '取消置顶收藏' : '置顶到常用模型'}
            className={`flex h-5 w-5 items-center justify-center rounded-md transition ${
              isFav
                ? 'text-amber-500 opacity-100'
                : 'text-[var(--cw-text-faint)] opacity-0 hover:bg-[var(--cw-card-soft)] hover:text-[var(--cw-text)] group-hover:opacity-100'
            }`}
          >
            <Star className={`h-3 w-3 ${isFav ? 'fill-current' : ''}`} />
          </button>
          {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text)]" />}
        </span>
      </div>
    );
  };

  const triggerModelLabel = activeEntry
    ? activeEntry.displayName
    : currentModel
      ? formatModelDisplayName(currentModel)
      : '选择模型';

  const triggerEnginePrefix = activeEntry ? activeEntry.shortEngineName : '';
  const triggerEffortLabel = hasConfigurableEffort
    ? EFFORT_META[effectiveEffort]?.full || effectiveEffort
    : '';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        title={
          hasConfigurableEffort
            ? `当前通道：${triggerEnginePrefix} · ${triggerModelLabel} · ${
                EFFORT_META[effectiveEffort]?.tip || triggerEffortLabel
              }`
            : `当前通道：${triggerEnginePrefix} · ${triggerModelLabel}`
        }
        className={`inline-flex max-w-[310px] items-center gap-1.5 rounded-xl px-2.5 py-1 text-[11.5px] transition disabled:opacity-45 ${
          open
            ? 'bg-[var(--cw-active-pill)] text-[var(--cw-text)]'
            : 'text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]'
        }`}
      >
        <EngineBrandIcon
          vendor={activeEntry?.channelVendor || activeEntry?.vendor || 'api'}
          size={14}
          className="shrink-0 text-[var(--cw-text)]"
        />
        {triggerEnginePrefix && (
          <span className="shrink-0 text-[11px] text-[var(--cw-text-muted)]">
            {triggerEnginePrefix} ·
          </span>
        )}
        <span className="truncate font-medium">{triggerModelLabel}</span>
        {triggerEffortLabel && (
          <span className="shrink-0 text-[11px] text-[var(--cw-text-muted)]">
            · {triggerEffortLabel}
          </span>
        )}
        <ChevronDown
          className={`h-3 w-3 shrink-0 text-[var(--cw-text-faint)] transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            style={{
              position: 'fixed',
              left: coords.left,
              ...(coords.downward ? { top: coords.top } : { bottom: coords.bottom }),
              zIndex: 9999,
            }}
            className="cw-popover cw-modal-pop flex max-h-[384px] w-[408px] flex-col overflow-hidden rounded-2xl"
          >
            {/* Unified Search Bar */}
            <div className="flex shrink-0 items-center gap-2 border-b border-[var(--cw-border)] px-3.5 py-2.5">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text-faint)]" />
              <input
                ref={searchInputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索引擎、账号或模型…"
                className="min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--cw-text)] placeholder:text-[var(--cw-text-faint)] outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="rounded-full p-0.5 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            {entries.length === 0 ? (
              <div className="px-4 py-10 text-center text-[12px] leading-relaxed text-[var(--cw-text-faint)]">
                尚未配置可用引擎，请先在「设置 → 引擎与节点」登录或连接 API
              </div>
            ) : query.trim() ? (
              /* Cross-Engine Instant Search Results */
              <div className="min-h-[180px] flex-1 space-y-0.5 overflow-y-auto p-1.5">
                {searchResults.length === 0 ? (
                  <div className="px-3 py-10 text-center text-[12px] text-[var(--cw-text-faint)]">
                    未找到匹配的引擎或模型
                  </div>
                ) : (
                  searchResults.map((item) => renderModelRow(item, 'search', true))
                )}
              </div>
            ) : (
              /* Equal-Height Two-Column Split Inside One Clean Window: Left = Ready Engines, Right = Models */
              <div className="flex min-h-[216px] flex-1 overflow-hidden">
                {/* Left Column: All Configured Engines at a Glance */}
                <div className="w-[152px] shrink-0 space-y-0.5 overflow-y-auto border-r border-[var(--cw-border)] bg-[var(--cw-card-soft)]/45 p-1.5">
                  {favoriteEntries.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setBrowsingChannelId('__favorites__');
                        setHoveredEntryKey('');
                      }}
                      className={`flex w-full items-center justify-between gap-1.5 rounded-xl px-2.5 py-2 text-left text-[12px] transition ${
                        activeBrowsingChannelId === '__favorites__'
                          ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-2xs ring-1 ring-[var(--cw-border)]'
                          : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Star className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-500" />
                        <span className="truncate">常用置顶</span>
                      </span>
                      <span className="text-[10px] text-[var(--cw-text-faint)]">
                        {favoriteEntries.length}
                      </span>
                    </button>
                  )}

                  {channels.map((ch) => {
                    const isBrowsing = activeBrowsingChannelId === ch.engineId;
                    const isCurrentActiveEngine = activeEntry?.engineId === ch.engineId;
                    return (
                      <button
                        key={ch.engineId}
                        type="button"
                        onClick={() => {
                          setBrowsingChannelId(ch.engineId);
                          setHoveredEntryKey('');
                        }}
                        className={`flex w-full items-center justify-between gap-1.5 rounded-xl px-2.5 py-2 text-left text-[12px] transition ${
                          isBrowsing
                            ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-2xs ring-1 ring-[var(--cw-border)]'
                            : 'text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]'
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <EngineBrandIcon
                            vendor={ch.vendor}
                            size={14}
                            className="shrink-0 text-[var(--cw-text)]"
                          />
                          <span className="truncate">{ch.shortName}</span>
                        </span>
                        {isCurrentActiveEngine && (
                          <span
                            title="当前正在使用此引擎"
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--cw-text)]"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* Right Column: Clean Models of Selected Engine */}
                <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                  <div className="flex shrink-0 items-center justify-between px-3 pt-2 pb-1 text-[10.5px]">
                    <span className="truncate font-medium text-[var(--cw-text-muted)]">
                      {activeBrowsingChannelId === '__favorites__'
                        ? '常用置顶模型'
                        : rightPaneChannel?.fullName || ''}
                    </span>
                    {activeBrowsingChannelId !== '__favorites__' && rightPaneChannel && (
                      <span className="ml-2 shrink-0 text-[10px] text-[var(--cw-text-faint)]">
                        {rightPaneChannel.sourceLabel}
                      </span>
                    )}
                  </div>
                  <div className="flex-1 space-y-0.5 overflow-y-auto px-1.5 pb-1.5">
                    {rightPaneItems.map((item) =>
                      renderModelRow(
                        item,
                        activeBrowsingChannelId,
                        activeBrowsingChannelId === '__favorites__'
                      )
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Bottom Full-Width Per-Model Reasoning Effort Bar (auto-hides on models without reasoning tiers) */}
            {hasConfigurableEffort && (
              <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--cw-border)] bg-[var(--cw-card-soft)]/55 px-3.5 py-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="shrink-0 text-[11px] font-medium text-[var(--cw-text-muted)]">
                    推理强度
                  </span>
                  {previewEntry && previewEntry.key !== activeEntry?.key && (
                    <span className="max-w-[96px] truncate text-[10.5px] text-[var(--cw-text-faint)]">
                      · {previewEntry.displayName}
                    </span>
                  )}
                </div>
                <div className="inline-flex min-w-0 items-center rounded-lg bg-[var(--cw-card-soft)] p-0.5">
                  {availableEfforts.map((ef) => {
                    const activeEf = previewEffectiveEffort === ef;
                    const meta = EFFORT_META[ef];
                    const label = meta
                      ? useCompactLabels
                        ? meta.compact
                        : meta.full
                      : ef;
                    return (
                      <button
                        key={ef}
                        type="button"
                        title={meta?.tip || ef}
                        onClick={() => handlePickEffort(ef)}
                        className={`rounded-md text-[11px] transition ${
                          useCompactLabels ? 'px-2.5 py-1' : 'px-3 py-1'
                        } ${
                          activeEf
                            ? 'bg-[var(--cw-surface-strong)] font-semibold text-[var(--cw-text)] shadow-2xs ring-1 ring-[var(--cw-border)]'
                            : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>,
          document.body
        )}
    </>
  );
};
