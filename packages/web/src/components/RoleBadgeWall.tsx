import React, { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  Globe,
  Plus,
  Share2,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type {
  CliInjectionPreview,
  EngineConfig,
  FallbackTarget,
  Role,
  RolePermission,
} from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';
import { MascotAvatar } from './MascotAvatar';
import { ColorSwatchPicker } from './ui/ColorSwatchPicker';
import { EngineBrandIcon, resolveEngineVendor } from './ui/EngineBrandIcon';
import { GlassSelect } from './ui/GlassSelect';

export const RoleBadgeWall: React.FC = () => {
  const {
    roles,
    engines,
    skills,
    activeRuns,
    publishedAgents,
    openShareModal,
    editingRole,
    setEditingRole,
    creatingRole,
    setCreatingRole,
    setSetupWizardStep,
    refreshRoles,
    showToast,
  } = useCoveStore();

  const engineMap = new Map(engines.map((e) => [e.id, e]));
  const busyRoleIds = new Set(activeRuns.map((r) => r.roleId));
  const publishedRoleIds = new Set(
    publishedAgents.filter((a) => a.enabled).map((a) => a.roleId)
  );
  const baseSkillNames = useMemo(
    () => new Set(skills.filter((s) => s.tier === 'base').map((s) => s.name)),
    [skills]
  );

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--cw-border)] px-8 py-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <h1 className="text-[15px] font-semibold tracking-tight text-[var(--cw-text)]">
              Genies
            </h1>
            <span className="text-xs text-[var(--cw-text-faint)]">{roles.length} 位</span>
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--cw-text-muted)]">
            点击任意工牌可调整默认引擎与模型、仓库读写权限、绑定技能及团队共享配额
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
          <button
            type="button"
            onClick={() => setSetupWizardStep(2)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
          >
            <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
            <span>智能打造 Genies</span>
          </button>
          <button
            type="button"
            onClick={() => openShareModal({ tab: 'publish' })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
          >
            <Users className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
            <span>共享与成员凭证</span>
          </button>
          <button
            type="button"
            onClick={() => setCreatingRole(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--cw-text)] px-3.5 py-1.5 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新建 Genie</span>
          </button>
        </div>
      </header>

      {/* Hanging Lanyard Genie Badge Wall */}
      <div className="flex-1 overflow-y-auto px-8 pt-3 pb-10">
        <div className="mx-auto grid max-w-7xl grid-cols-1 gap-x-5 gap-y-6 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
          {roles.map((role) => {
            const eng = engineMap.get(role.primaryEngineId);
            const isBusy = busyRoleIds.has(role.id);
            const isShared = publishedRoleIds.has(role.id);
            const vendor = resolveEngineVendor({
              id: eng?.id || role.primaryEngineId,
              type: eng?.envVars?.COVE_PEER_ENGINE_TYPE || eng?.type,
              name: eng?.name,
              baseUrl: eng?.envVars?.COVE_API_BASE_URL || eng?.binaryPath,
            });
            const isCustomAccount =
              Boolean(eng) &&
              !['claude', 'codex', 'gemini', 'catpaw', 'dsh', 'mock'].includes(eng!.id);
            const baseCount = baseSkillNames.size;
            return (
              <div
                key={role.id}
                onClick={() => setEditingRole(role)}
                className="group relative flex h-full min-w-0 cursor-pointer flex-col items-center pt-7"
              >
                {/* Colored Lanyard Strap */}
                <div
                  className="absolute top-0 h-8 w-3.5 rounded-t-sm opacity-90 transition-all duration-300 group-hover:h-9"
                  style={{
                    background: `linear-gradient(180deg, ${role.accentColor}dd 0%, ${role.accentColor} 100%)`,
                  }}
                />
                {/* Metallic Silver Clip */}
                <div className="relative z-10 -mb-2.5 flex h-4 w-6 items-center justify-center rounded-sm border border-white/40 bg-gradient-to-b from-slate-200 to-slate-400 shadow-sm">
                  <div className="h-1.5 w-3 rounded-xs bg-slate-700/70" />
                </div>

                {/* Genie ID Card */}
                <div
                  className="relative flex h-full w-full min-w-0 flex-col overflow-hidden rounded-2xl border border-[var(--cw-border)] transition-all duration-300 group-hover:-translate-y-1.5 group-hover:rotate-[-0.4deg] group-hover:border-[var(--cw-border-strong)]"
                  style={{
                    background: 'var(--cw-badge-card)',
                    boxShadow: 'var(--cw-badge-shadow), var(--cw-specular)',
                  }}
                >
                  {/* Card punch slot */}
                  <div className="mt-3 flex justify-center">
                    <div className="h-1.5 w-9 rounded-full bg-[var(--cw-border-strong)]" />
                  </div>

                  {/* Plush Avatar Stage */}
                  <div className="relative mx-4 mt-3 flex h-32 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[var(--cw-card-soft)] ring-1 ring-[var(--cw-border)]">
                    <div
                      aria-hidden
                      className="pointer-events-none absolute h-24 w-24 rounded-full opacity-25 blur-2xl"
                      style={{ backgroundColor: role.accentColor }}
                    />
                    {isBusy && (
                      <span className="cw-orbital-ring absolute h-24 w-24 rounded-full border-2 border-emerald-400/70" />
                    )}
                    <MascotAvatar
                      avatarKey={role.avatarKey}
                      accentColor={role.accentColor}
                      size={86}
                      working={isBusy}
                      interactive
                    />
                    <button
                      type="button"
                      title="发布或管理团队共享配额"
                      onClick={(e) => {
                        e.stopPropagation();
                        openShareModal({ tab: 'publish', roleId: role.id });
                      }}
                      className={`absolute top-2 left-2 inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10px] font-medium transition ${
                        isShared
                          ? 'border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] text-[var(--cw-text)]'
                          : 'border border-transparent bg-[var(--cw-surface)]/85 text-[var(--cw-text-muted)] opacity-0 group-hover:opacity-100 hover:border-[var(--cw-border)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      <Share2 className="h-2.5 w-2.5" />
                      <span>{isShared ? '已共享' : '共享'}</span>
                    </button>
                    {isBusy && (
                      <span
                        title="正在执行任务"
                        className="absolute top-2 right-2 rounded-md bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
                      >
                        忙碌中
                      </span>
                    )}
                  </div>

                  {/* Name, Permission, Full Unclamped Description & Bound Skills */}
                  <div className="flex flex-1 flex-col px-4 pt-3.5 pb-3">
                    <div className="flex flex-wrap items-center justify-center gap-1.5 text-center">
                      <span className="text-[15px] font-semibold tracking-tight text-[var(--cw-text)]">
                        {role.name}
                      </span>
                      {role.isCoordinator && (
                        <span className="rounded-md bg-[var(--cw-active-pill)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--cw-active-pill-text)]">
                          总控
                        </span>
                      )}
                      {role.permission === 'read_only' && (
                        <span className="rounded-md border border-[var(--cw-border-strong)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--cw-text-muted)]">
                          只读
                        </span>
                      )}
                      {baseCount > 0 && (
                        <span className="rounded-md bg-[var(--cw-card-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--cw-text-muted)]">
                          基础 {baseCount}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-center text-[11.5px] text-[var(--cw-text-muted)]">
                      @{role.slug} · {role.title}
                    </div>

                    <p className="mt-2.5 text-left text-[12.5px] leading-relaxed text-[var(--cw-text)]/88">
                      {role.description}
                    </p>

                    {(role.skillNames?.length ?? 0) > 0 && (
                      <div className="mt-2.5 flex flex-wrap gap-1">
                        {role.skillNames.map((sk) => (
                          <span
                            key={sk}
                            className="rounded-md border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--cw-text-muted)]"
                          >
                            /{sk}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Bottom Engine Logo + Full Visible Model Name */}
                  <div
                    title={`${eng?.name || role.primaryEngineId} · ${role.primaryModel}`}
                    className="mx-3.5 mb-3.5 mt-auto flex flex-wrap items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium"
                    style={{
                      backgroundColor: `${role.accentColor}14`,
                      color: 'var(--cw-text)',
                      border: `1px solid ${role.accentColor}2e`,
                    }}
                  >
                    <EngineBrandIcon
                      vendor={vendor}
                      size={15}
                      className="text-[var(--cw-text)]"
                    />
                    {isCustomAccount && eng && (
                      <span className="text-[11px] font-medium text-[var(--cw-text-muted)]">
                        {eng.name} ·
                      </span>
                    )}
                    <span className="break-all text-center font-mono text-[11.5px] font-medium text-[var(--cw-text)]">
                      {role.primaryModel}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {(editingRole || creatingRole) && (
        <RoleEditorModal
          role={editingRole}
          engines={engines}
          onClose={() => {
            setEditingRole(null);
            setCreatingRole(false);
          }}
          onSaved={async () => {
            setEditingRole(null);
            setCreatingRole(false);
            await refreshRoles();
            showToast('Genie 工牌配置已保存并立即生效');
          }}
        />
      )}
    </div>
  );
};

interface RoleEditorModalProps {
  role: Role | null;
  engines: EngineConfig[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}

const AVATAR_KEYS = [
  { key: 'pmo', label: 'PMO 领带宝宝' },
  { key: 'idea', label: '点子灯泡宝宝' },
  { key: 'frontend', label: '贝雷帽设计师' },
  { key: 'backend', label: '毛线帽工程师' },
  { key: 'reviewer', label: '眼镜审查官' },
  { key: 'tester', label: '护目镜测试员' },
  { key: 'copywriter', label: '兔耳文案官' },
  { key: 'researcher', label: '耳机调研员' },
  { key: 'checker', label: '小熊核查员' },
];

const RoleEditorModal: React.FC<RoleEditorModalProps> = ({
  role,
  engines,
  onClose,
  onSaved,
}) => {
  const { skills, activeProjectId, showToast } = useCoveStore();
  const isNew = !role;
  const baseSkills = useMemo(
    () => skills.filter((s) => s.tier === 'base'),
    [skills]
  );
  const specializedSkills = useMemo(
    () => skills.filter((s) => s.tier !== 'base'),
    [skills]
  );
  const baseNameSet = useMemo(
    () => new Set(baseSkills.map((s) => s.name)),
    [baseSkills]
  );
  const [name, setName] = useState(role?.name || '');
  const [slug, setSlug] = useState(role?.slug || '');
  const [title, setTitle] = useState(role?.title || '');
  const [avatarKey, setAvatarKey] = useState(role?.avatarKey || 'backend');
  const [accentColor, setAccentColor] = useState(role?.accentColor || '#334155');
  const [permission, setPermission] = useState<RolePermission>(role?.permission || 'read_only');
  const [description, setDescription] = useState(role?.description || '');
  const [systemPrompt, setSystemPrompt] = useState(role?.systemPrompt || '');
  const [primaryEngineId, setPrimaryEngineId] = useState(role?.primaryEngineId || 'claude');
  const [primaryModel, setPrimaryModel] = useState(role?.primaryModel || 'claude-sonnet-4-6');
  const [primaryEffort, setPrimaryEffort] = useState(role?.primaryEffort || 'medium');
  const [fallbackChain, setFallbackChain] = useState<FallbackTarget[]>(role?.fallbackChain || []);
  const [skillNames, setSkillNames] = useState<string[]>(() =>
    (role?.skillNames || []).filter((n) => !baseNameSet.has(n))
  );
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [injectionPreview, setInjectionPreview] = useState<CliInjectionPreview | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDeleteRole, setConfirmDeleteRole] = useState(false);

  const toggleSkill = (skillName: string) => {
    setSkillNames((prev) =>
      prev.includes(skillName) ? prev.filter((x) => x !== skillName) : [...prev, skillName]
    );
  };

  const toggleInjectionPreview = async () => {
    if (!role) return;
    const nextOpen = !previewOpen;
    setPreviewOpen(nextOpen);
    if (nextOpen && !injectionPreview) {
      setPreviewLoading(true);
      try {
        const res = await api.getRoleInjectionPreview(role.id, activeProjectId);
        setInjectionPreview(res);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '加载 CLI 注入预览失败');
      } finally {
        setPreviewLoading(false);
      }
    }
  };

  const selectedEngine = engines.find((e) => e.id === primaryEngineId) || engines[0];

  const handleEngineChange = (nextEngineId: string) => {
    setPrimaryEngineId(nextEngineId);
    const eng = engines.find((e) => e.id === nextEngineId);
    if (eng) {
      setPrimaryModel(eng.defaultModel);
      setPrimaryEffort(eng.defaultEffort);
    }
  };

  const addFallback = () => {
    const alt = engines.find((e) => e.id !== primaryEngineId) || engines[0];
    if (!alt) return;
    setFallbackChain([
      ...fallbackChain,
      { engineId: alt.id, model: alt.defaultModel, effort: alt.defaultEffort },
    ]);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      if (isNew) {
        await api.createRole({
          slug: slug.trim().toLowerCase(),
          name: name.trim(),
          title: title.trim() || name.trim(),
          avatarKey,
          accentColor,
          permission,
          description: description.trim(),
          systemPrompt: systemPrompt.trim(),
          primaryEngineId,
          primaryModel,
          primaryEffort,
          fallbackChain,
          skillNames,
          isCoordinator: false,
        });
      } else {
        await api.updateRole(role.id, {
          name: name.trim(),
          title: title.trim(),
          avatarKey,
          accentColor,
          permission,
          description: description.trim(),
          systemPrompt: systemPrompt.trim(),
          primaryEngineId,
          primaryModel,
          primaryEffort,
          fallbackChain,
          skillNames,
        });
      }
      await onSaved();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm"
    >
      <form
        onSubmit={handleSubmit}
        className="cw-popover cw-modal-pop flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl"
      >
        <div className="flex items-center justify-between border-b border-[var(--cw-border)] px-6 py-4">
          <div className="flex items-center gap-3">
            <MascotAvatar avatarKey={avatarKey} accentColor={accentColor} size={36} />
            <div>
              <h3 className="text-sm font-semibold text-[var(--cw-text)]">
                {isNew ? '新建 Genie' : `编辑 Genie · ${role.name}`}
              </h3>
              <p className="text-[11px] text-[var(--cw-text-muted)]">
                配置默认引擎（直连 API / Claude Code / Codex）、模型、工作树权限与降级链
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-6 py-4 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-[var(--cw-text-muted)]">Genie 名称</label>
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：架构师"
                className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 outline-none focus:border-[var(--cw-border-strong)]"
              />
            </div>
            {isNew ? (
              <div>
                <label className="mb-1 block text-[var(--cw-text-muted)]">@调用标识 (slug)</label>
                <input
                  required
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder="architect"
                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-mono outline-none focus:border-[var(--cw-border-strong)]"
                />
              </div>
            ) : (
              <div>
                <label className="mb-1 block text-[var(--cw-text-muted)]">职责副标题</label>
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 outline-none focus:border-[var(--cw-border-strong)]"
                />
              </div>
            )}
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="mb-1 block text-[var(--cw-text-muted)]">图标样式</label>
              <GlassSelect
                className="w-full"
                value={avatarKey}
                onChange={setAvatarKey}
                options={AVATAR_KEYS.map((a) => ({
                  value: a.key,
                  label: a.label,
                  icon: <MascotAvatar avatarKey={a.key} accentColor={accentColor} size={18} />,
                }))}
              />
            </div>
            <div>
              <label className="mb-1 block text-[var(--cw-text-muted)]">代码仓库权限</label>
              <GlassSelect
                className="w-full"
                value={permission}
                onChange={(v) => setPermission(v as RolePermission)}
                options={[
                  { value: 'read_only', label: '只读（审查 / 顾问）' },
                  { value: 'worktree_write', label: '独立分支可写' },
                  { value: 'full_write', label: '当前工作区可写' },
                ]}
              />
            </div>
            <div>
              <label className="mb-1 block text-[var(--cw-text-muted)]">标识色</label>
              <ColorSwatchPicker value={accentColor} onChange={setAccentColor} />
            </div>
          </div>

          <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] p-3.5">
            <div className="mb-2.5 font-medium text-[var(--cw-text)]">
              首选 CLI 引擎、模型与推理档位
            </div>
            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--cw-text-muted)]">CLI 引擎</label>
                <GlassSelect
                  className="w-full"
                  size="sm"
                  value={primaryEngineId}
                  onChange={handleEngineChange}
                  options={engines
                    .filter(
                      (e) =>
                        (e.id !== 'mock' &&
                          (e.healthStatus === 'ok' || e.healthStatus === 'rate_limited')) ||
                        e.id === primaryEngineId
                    )
                    .map((eng) => ({
                      value: eng.id,
                      label:
                        eng.healthStatus === 'ok' || eng.healthStatus === 'rate_limited'
                          ? eng.name.replace(/\s*\([^)]*\)\s*$/, '').trim()
                          : `${eng.name.replace(/\s*\([^)]*\)\s*$/, '').trim()} (未配置)`,
                      icon: (
                        <EngineBrandIcon
                          vendor={resolveEngineVendor({
                            id: eng.id,
                            type: eng.envVars?.COVE_PEER_ENGINE_TYPE || eng.type,
                            name: eng.name,
                            baseUrl: eng.envVars?.COVE_API_BASE_URL || eng.binaryPath,
                          })}
                          size={14}
                          className="text-[var(--cw-text)]"
                        />
                      ),
                    }))}
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--cw-text-muted)]">模型</label>
                <GlassSelect
                  className="w-full"
                  size="sm"
                  value={primaryModel}
                  onChange={setPrimaryModel}
                  options={(selectedEngine?.availableModels.length
                    ? selectedEngine.availableModels
                    : [primaryModel]
                  ).map((m) => ({ value: m, label: m }))}
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--cw-text-muted)]">
                  推理强度
                </label>
                <GlassSelect
                  className="w-full"
                  size="sm"
                  value={primaryEffort}
                  onChange={setPrimaryEffort}
                  options={(
                    (selectedEngine?.modelEfforts?.[primaryModel]?.length
                      ? selectedEngine.modelEfforts[primaryModel]
                      : selectedEngine?.availableEfforts.length
                        ? selectedEngine.availableEfforts
                        : ['low', 'medium', 'high'])
                  ).map((ef) => ({ value: ef, label: ef }))}
                />
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] p-3.5">
            <div className="mb-2 flex items-center justify-between">
              <span className="flex items-center gap-1.5 font-medium text-[var(--cw-text)]">
                <Shield className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                限流与故障自动备选链
              </span>
              <button
                type="button"
                onClick={addFallback}
                className="rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-2 py-0.5 text-[11px] hover:bg-[var(--cw-surface-hover)]"
              >
                + 添加备选
              </button>
            </div>
            {fallbackChain.length === 0 ? (
              <p className="text-[11px] text-[var(--cw-text-faint)]">
                未配置额外备选链
              </p>
            ) : (
              <div className="space-y-2">
                {fallbackChain.map((fb, idx) => {
                  const fbEng = engines.find((e) => e.id === fb.engineId);
                  return (
                    <div key={idx} className="flex items-center gap-2">
                      <span className="w-5 text-center font-mono text-[11px] text-[var(--cw-text-faint)]">
                        {idx + 1}
                      </span>
                      <GlassSelect
                        className="min-w-0 flex-1"
                        size="sm"
                        value={fb.engineId}
                        onChange={(val) => {
                          const nextEng = engines.find((x) => x.id === val);
                          const copy = [...fallbackChain];
                          copy[idx] = {
                            engineId: val,
                            model: nextEng?.defaultModel || 'default',
                            effort: nextEng?.defaultEffort || 'medium',
                          };
                          setFallbackChain(copy);
                        }}
                        options={engines
                          .filter(
                            (e) =>
                              (e.id !== 'mock' &&
                                (e.healthStatus === 'ok' || e.healthStatus === 'rate_limited')) ||
                              e.id === fb.engineId
                          )
                          .map((eng) => ({
                            value: eng.id,
                            label: eng.name,
                          }))}
                      />
                      <GlassSelect
                        className="w-40"
                        size="sm"
                        value={fb.model || fbEng?.defaultModel || 'default'}
                        onChange={(val) => {
                          const copy = [...fallbackChain];
                          copy[idx] = { ...copy[idx], model: val };
                          setFallbackChain(copy);
                        }}
                        options={(fbEng?.availableModels.length
                          ? fbEng.availableModels
                          : [fb.model || 'default']
                        ).map((m) => ({ value: m, label: m }))}
                      />
                      <GlassSelect
                        className="w-24"
                        size="sm"
                        value={fb.effort || fbEng?.defaultEffort || 'medium'}
                        onChange={(val) => {
                          const copy = [...fallbackChain];
                          copy[idx] = { ...copy[idx], effort: val };
                          setFallbackChain(copy);
                        }}
                        options={['low', 'medium', 'high', 'xhigh'].map((ef) => ({
                          value: ef,
                          label: ef,
                        }))}
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setFallbackChain(fallbackChain.filter((_, i) => i !== idx))
                        }
                        className="rounded-lg p-1 text-[var(--cw-text-faint)] hover:bg-rose-500/12 hover:text-rose-500"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div>
            <label className="mb-1 block text-[var(--cw-text-muted)]">职责简述</label>
            <textarea
              required
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 leading-relaxed outline-none focus:border-[var(--cw-border-strong)]"
            />
          </div>

          <div>
            <label className="mb-1 block text-[var(--cw-text-muted)]">系统提示词 (System Prompt)</label>
            <textarea
              required
              rows={4}
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 leading-relaxed outline-none focus:border-[var(--cw-border-strong)]"
            />
          </div>

          {/* Two-Tier Skills Binding */}
          <div className="space-y-3 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-[var(--cw-text)]">
                <Globe className="h-3.5 w-3.5 text-emerald-500" />
                全局基础 Skills（全员默认生效 · {baseSkills.length} 项）
              </span>
              <span className="text-[10.5px] text-[var(--cw-text-faint)]">
                所有 Genie 自动注入，可在「设置 → 技能库」调整全局基础项
              </span>
            </div>
            {baseSkills.length === 0 ? (
              <p className="text-[11px] text-[var(--cw-text-faint)]">
                当前未设置全局基础 Skill
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {baseSkills.map((sk) => (
                  <span
                    key={`base:${sk.name}`}
                    title={sk.description}
                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 font-mono text-[11px] text-[var(--cw-text)]"
                  >
                    <Check className="h-3 w-3 text-emerald-500" />
                    <span>/{sk.name}</span>
                    <span className="text-[9.5px] text-emerald-600 dark:text-emerald-400">全员默认</span>
                  </span>
                ))}
              </div>
            )}

            <div className="border-t border-[var(--cw-border)]/70 pt-2.5">
              <div className="mb-2 flex items-center justify-between">
                <span className="flex items-center gap-1.5 font-medium text-[var(--cw-text)]">
                  <Sparkles className="h-3.5 w-3.5 text-amber-400" />
                  专才特殊 Skills（当前 Genie 选配 · {skillNames.length} 已选）
                </span>
                <span className="text-[10.5px] text-[var(--cw-text-faint)]">
                  仅传名称与 SKILL.md 路径，省 Token
                </span>
              </div>
              {specializedSkills.length === 0 ? (
                <p className="text-[11px] text-[var(--cw-text-faint)]">
                  暂无额外的特殊专才 Skill；仍可在聊天中使用 /skill-name 触发。
                </p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {specializedSkills.map((sk) => {
                    const selected = skillNames.includes(sk.name);
                    return (
                      <button
                        key={`${sk.source}:${sk.name}`}
                        type="button"
                        onClick={() => toggleSkill(sk.name)}
                        title={sk.description}
                        className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 font-mono text-[11px] transition ${
                          selected
                            ? 'border-amber-400/60 bg-amber-500/15 text-[var(--cw-text)]'
                            : 'border-[var(--cw-border)] bg-[var(--cw-bg)]/40 text-[var(--cw-text-muted)] hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]'
                        }`}
                      >
                        <span>/{sk.name}</span>
                        <span className="text-[9.5px] opacity-65">{sk.source}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {!isNew && (
            <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)]">
              <button
                type="button"
                onClick={() => void toggleInjectionPreview()}
                className="flex w-full items-center justify-between px-3.5 py-2.5 text-left font-medium text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]"
              >
                <span className="flex items-center gap-1.5">
                  <Eye className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                  查看 CLI 实际启动参数与注入预览
                </span>
                {previewOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                )}
              </button>
              {previewOpen && (
                <div className="space-y-2.5 border-t border-[var(--cw-border)] px-3.5 py-3 text-[11px]">
                  {previewLoading || !injectionPreview ? (
                    <div className="text-[var(--cw-text-faint)]">正在生成预览…</div>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[var(--cw-text-muted)]">权限参数：</span>
                        {injectionPreview.permissionFlags.map((flag, i) => (
                          <span
                            key={i}
                            className="rounded border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--cw-text)]"
                          >
                            {flag}
                          </span>
                        ))}
                      </div>
                      <div className="text-[var(--cw-text-muted)]">
                        <span className="font-medium text-[var(--cw-text)]">工作树隔离：</span>
                        {injectionPreview.worktreePolicy}
                      </div>
                      <div>
                        <div className="mb-1 flex items-center gap-1 text-[var(--cw-text-muted)]">
                          <Terminal className="h-3 w-3" />
                          <span>CLI 启动命令：</span>
                        </div>
                        <pre className="overflow-x-auto rounded-lg border border-[var(--cw-border)] bg-[var(--cw-code-bg)] p-2.5 font-mono text-[10.5px] whitespace-pre-wrap text-[var(--cw-text)]">
                          {injectionPreview.cliCommandPreview}
                        </pre>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-[var(--cw-border)] px-6 py-3.5">
          <div>
            {!isNew && role && !role.isCoordinator && role.id !== 'role-pmo' && (
              confirmDeleteRole ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={async () => {
                      setSaving(true);
                      try {
                        await api.deleteRole(role.id);
                        await onSaved();
                        showToast(`已删除 Genie「${role.name}」`);
                        onClose();
                      } catch (err) {
                        showToast(err instanceof Error ? err.message : '删除 Genie 失败');
                      } finally {
                        setSaving(false);
                      }
                    }}
                    className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500"
                  >
                    确认删除
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteRole(false)}
                    className="rounded-lg px-2.5 py-1.5 text-xs text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDeleteRole(true)}
                  className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs text-rose-500 transition hover:bg-rose-500/10"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>删除此 Genie</span>
                </button>
              )
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg px-3.5 py-1.5 text-xs text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-[var(--cw-text)] px-4 py-1.5 text-xs font-medium text-[var(--cw-bg)] hover:opacity-90 disabled:opacity-50"
            >
              {saving ? '保存中…' : '保存配置'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
