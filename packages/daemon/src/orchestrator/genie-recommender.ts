import type { EngineConfig, FallbackTarget, Role } from '@coveworker/shared';

export interface GenieAssignmentPreview {
  roleId: string;
  roleName: string;
  roleSlug: string;
  accentColor: string;
  avatarKey: string;
  engineId: string;
  engineName: string;
  model: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  fallbackChain: FallbackTarget[];
  reason: string;
}

export interface GeniePresetRecommendation {
  id: string;
  name: string;
  tagline: string;
  recommended?: boolean;
  assignments: GenieAssignmentPreview[];
}

function pickModelByTier(engine: EngineConfig, tier: 'strong' | 'fast' | 'balanced'): string {
  const models = engine.availableModels.length ? engine.availableModels : [engine.defaultModel];
  if (tier === 'fast') {
    return (
      models.find((m) => /flash|mini|haiku|sol|light|fast|lite/i.test(m)) ||
      models.find((m) => /medium/i.test(m)) ||
      engine.defaultModel ||
      models[0]
    );
  }
  if (tier === 'strong') {
    return (
      models.find((m) => /astra|pro|opus|sonnet|ultra|max|reasoning|hydrogen/i.test(m)) ||
      models.find((m) => /high/i.test(m)) ||
      engine.defaultModel ||
      models[0]
    );
  }
  return engine.defaultModel || models[0];
}

function pickEngine(
  online: EngineConfig[],
  preferredOrder: string[],
  fallbackEngine: EngineConfig
): EngineConfig {
  for (const id of preferredOrder) {
    const found = online.find((e) => e.id === id);
    if (found) return found;
  }
  return online[0] || fallbackEngine;
}

function buildFallbackChain(
  primary: EngineConfig,
  online: EngineConfig[],
  tier: 'strong' | 'fast' | 'balanced'
): FallbackTarget[] {
  return online
    .filter((e) => e.id !== primary.id)
    .slice(0, 2)
    .map((e) => ({
      engineId: e.id,
      model: pickModelByTier(e, tier),
      effort: tier === 'fast' ? 'medium' : 'high',
    }));
}

export function buildGenieRecommendations(
  engines: EngineConfig[],
  roles: Role[]
): { onlineEngines: number; presets: GeniePresetRecommendation[] } {
  const online = engines.filter(
    (e) => e.id !== 'mock' && (e.healthStatus === 'ok' || e.healthStatus === 'rate_limited')
  );
  const fallbackEngine = online[0] || engines.find((e) => e.id === 'mock') || engines[0];

  const roleTraits: Record<
    string,
    { order: string[]; tier: 'strong' | 'fast' | 'balanced'; reason: string }
  > = {
    'role-pmo': {
      order: ['gemini', 'claude', 'codex', 'catpaw'],
      tier: 'balanced',
      reason: '长上下文统筹与多模态理解出色，适合全局拆解与调度',
    },
    'role-frontend': {
      order: ['gemini', 'claude', 'codex', 'catpaw'],
      tier: 'balanced',
      reason: '界面审美、视觉细节与前端工程综合表现最佳',
    },
    'role-backend': {
      order: ['codex', 'claude', 'gemini', 'dsh'],
      tier: 'strong',
      reason: '高精度代码生成、并发与数据库迁移严谨可靠',
    },
    'role-reviewer': {
      order: ['codex', 'claude', 'gemini', 'catpaw'],
      tier: 'strong',
      reason: '独立异构模型盲审，擅长抓出边界漏洞与回归风险',
    },
    'role-tester': {
      order: ['codex', 'claude', 'gemini', 'dsh'],
      tier: 'balanced',
      reason: '擅长自动化测试脚本编写与命令实证校验',
    },
    'role-idea-king': {
      order: ['catpaw', 'gemini', 'claude', 'codex'],
      tier: 'balanced',
      reason: '中文语境发散性强，适合方案挑刺与提出替代思路',
    },
    'role-copywriter': {
      order: ['catpaw', 'gemini', 'claude', 'dsh'],
      tier: 'balanced',
      reason: '中文表达自然有网感，适合文档与产品文案打磨',
    },
    'role-researcher': {
      order: ['gemini', 'claude', 'codex', 'dsh'],
      tier: 'balanced',
      reason: '大窗口阅读源码与技术资料速度快、归纳清晰',
    },
    'role-checker': {
      order: ['dsh', 'codex', 'gemini', 'claude'],
      tier: 'fast',
      reason: '响应快、性价比高，适合高频事实核查与短链路验证',
    },
  };

  const balancedAssignments: GenieAssignmentPreview[] = roles.map((role) => {
    const trait = roleTraits[role.id] || {
      order: ['gemini', 'codex', 'claude', 'catpaw', 'dsh'],
      tier: 'balanced' as const,
      reason: '根据当前可用 CLI 自动匹配最佳模型',
    };
    const eng = pickEngine(online, trait.order, fallbackEngine);
    return {
      roleId: role.id,
      roleName: role.name,
      roleSlug: role.slug,
      accentColor: role.accentColor,
      avatarKey: role.avatarKey,
      engineId: eng.id,
      engineName: eng.name,
      model: pickModelByTier(eng, trait.tier),
      effort: trait.tier === 'fast' ? 'medium' : 'high',
      fallbackChain: buildFallbackChain(eng, online, trait.tier),
      reason: trait.reason,
    };
  });

  const fastAssignments: GenieAssignmentPreview[] = roles.map((role) => {
    const fastOrder = ['dsh', 'gemini', 'catpaw', 'codex', 'claude'];
    const eng = pickEngine(online, fastOrder, fallbackEngine);
    return {
      roleId: role.id,
      roleName: role.name,
      roleSlug: role.slug,
      accentColor: role.accentColor,
      avatarKey: role.avatarKey,
      engineId: eng.id,
      engineName: eng.name,
      model: pickModelByTier(eng, 'fast'),
      effort: 'medium',
      fallbackChain: buildFallbackChain(eng, online, 'fast'),
      reason: '优先轻量高速模型，Token 消耗更低、响应更快',
    };
  });

  const anchorEngine = online[0] || fallbackEngine;
  const focusedAssignments: GenieAssignmentPreview[] = roles.map((role) => ({
    roleId: role.id,
    roleName: role.name,
    roleSlug: role.slug,
    accentColor: role.accentColor,
    avatarKey: role.avatarKey,
    engineId: anchorEngine.id,
    engineName: anchorEngine.name,
    model: pickModelByTier(anchorEngine, role.permission === 'read_only' ? 'balanced' : 'strong'),
    effort: 'high',
    fallbackChain: buildFallbackChain(anchorEngine, online, 'balanced'),
    reason: `统一主力引擎 ${anchorEngine.name}，最大化上下文缓存命中率`,
  }));

  return {
    onlineEngines: online.length,
    presets: [
      {
        id: 'balanced',
        name: '全能异构协同队',
        tagline:
          online.length > 1
            ? `已混搭本机 ${online.length} 个在线 CLI，按各模型强项分工并配好跨引擎容灾链`
            : '按各角色职责自动匹配最佳可用模型与参数',
        recommended: true,
        assignments: balancedAssignments,
      },
      {
        id: 'fast',
        name: '极速低耗轻量组',
        tagline: '优先选用 flash / sol / medium 高速模型，适合高频日常迭代与快速问答',
        assignments: fastAssignments,
      },
      {
        id: 'focused',
        name: '主力单引擎高配组',
        tagline: `全员集中使用 ${anchorEngine.name} 高配模型，适合单一额度充裕时使用`,
        assignments: focusedAssignments,
      },
    ],
  };
}
