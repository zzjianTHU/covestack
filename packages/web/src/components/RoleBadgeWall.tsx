import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpToLine,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  Flame,
  Globe,
  GripVertical,
  Orbit,
  Plus,
  RefreshCw,
  Shield,
  Sparkles,
  Terminal,
  Trash2,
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
import { AVATAR_OPTION_KEYS, getAvatarMeta, MascotAvatar } from './MascotAvatar';
import { ColorSwatchPicker } from './ui/ColorSwatchPicker';
import { EngineBrandIcon, resolveEngineVendor } from './ui/EngineBrandIcon';
import { GlassSelect } from './ui/GlassSelect';
import { InfoTooltip } from './ui/InfoTooltip';

const BUILTIN_IDS = new Set(['claude', 'codex', 'gemini', 'catpaw', 'dsh', 'mock']);

function withCurrentOption(list: string[], current?: string): string[] {
  const result = list.filter(Boolean);
  if (current && !result.includes(current)) {
    return [current, ...result];
  }
  return result.length > 0 ? result : current ? [current] : ['default'];
}

function engineHealthDotColor(status: EngineConfig['healthStatus']): string {
  if (status === 'ok') return '#10b981';
  if (status === 'rate_limited') return '#f59e0b';
  return '#64748b';
}

function engineHealthLabel(status: EngineConfig['healthStatus']): string {
  if (status === 'ok') return '就绪';
  if (status === 'rate_limited') return '冷却中';
  if (status === 'missing') return '未安装';
  return '异常';
}

export const RoleBadgeWall: React.FC = () => {
  const {
    roles,
    engines,
    skills,
    activeRuns,
    genieTheme,
    editingRole,
    setEditingRole,
    creatingRole,
    setCreatingRole,
    setSetupWizardStep,
    refreshRoles,
    refreshEnginesAndQuota,
    showToast,
  } = useCoveStore();

  const [previewRunning, setPreviewRunning] = useState(false);
  const [refreshingAllModels, setRefreshingAllModels] = useState(false);
  const isAstronaut = genieTheme === 'astronaut';

  const handleRefreshAllModels = async () => {
    if (refreshingAllModels) return;
    setRefreshingAllModels(true);
    try {
      await api.checkEngines();
      await refreshEnginesAndQuota();
      showToast('已重新探测本机 CLI 最新模型列表');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '刷新模型列表失败');
    } finally {
      setRefreshingAllModels(false);
    }
  };

  const engineMap = new Map(engines.map((e) => [e.id, e]));
  const busyRoleIds = new Set(activeRuns.map((r) => r.roleId));
  const baseSkillNames = useMemo(
    () => new Set(skills.filter((s) => s.tier === 'base').map((s) => s.name)),
    [skills]
  );

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header */}
      <header
        data-tauri-drag-region
        className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--cw-border)] bg-[var(--cw-surface)]/55 px-7 py-4 backdrop-blur-md"
      >
        <div className="flex min-w-0 flex-1 items-baseline gap-2.5">
          <h1 className="text-[15px] font-semibold tracking-tight text-[var(--cw-text)]">Genies</h1>
          <span className="text-xs text-[var(--cw-text-muted)]">{roles.length} 位</span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 whitespace-nowrap">
          <button
            type="button"
            disabled={refreshingAllModels}
            onClick={() => void handleRefreshAllModels()}
            title="重新拉取各 CLI 最新可用模型与思考强度"
            className="flex items-center gap-1.5 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)] disabled:cursor-wait"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshingAllModels ? 'animate-spin' : ''}`} />
            <span>{refreshingAllModels ? '刷新中...' : '刷新模型'}</span>
          </button>

          {/* Live Running Animation Preview Toggle */}
          <button
            type="button"
            onClick={() => setPreviewRunning((v) => !v)}
            title="预览 Genie 运行时的推进与轨道动效"
            className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
              previewRunning
                ? 'border-sky-400/50 bg-sky-500/15 text-sky-400 shadow-xs'
                : 'border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text-muted)] hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]'
            }`}
          >
            {isAstronaut ? (
              <Flame className={`h-3.5 w-3.5 ${previewRunning ? 'animate-pulse text-sky-400' : ''}`} />
            ) : (
              <Orbit className={`h-3.5 w-3.5 ${previewRunning ? 'animate-spin' : ''}`} />
            )}
            <span>{previewRunning ? '停止试飞' : '试飞动效'}</span>
          </button>

          <button
            type="button"
            onClick={() => setSetupWizardStep(2)}
            className="flex items-center gap-1.5 rounded-xl border border-amber-400/35 bg-amber-500/10 px-3.5 py-1.5 text-xs font-medium text-amber-500 shadow-xs transition hover:bg-amber-500/20"
          >
            <Sparkles className="h-3.5 w-3.5" />
            智能打造 Genies
          </button>
          <button
            type="button"
            onClick={() => setCreatingRole(true)}
            className="flex items-center gap-1.5 rounded-xl bg-[var(--cw-text)] px-3.5 py-1.5 text-xs font-medium text-[var(--cw-bg)] shadow-xs transition hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" />
            新建 Genie
          </button>
        </div>
      </header>

      {/* Hanging Crew Pass / Lanyard Badge Wall */}
      <div className="flex-1 overflow-y-auto px-7 pt-2 pb-10">
        <div className="grid grid-cols-1 gap-x-4 gap-y-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
          {roles.map((role) => {
            const eng = engineMap.get(role.primaryEngineId);
            const isBusy = busyRoleIds.has(role.id);
            const isRunningMotion = isBusy || previewRunning;
            const astroMeta = getAvatarMeta(role.avatarKey);
            const baseCount = baseSkillNames.size;
            const specialSkills = (role.skillNames ?? []).filter((n) => !baseSkillNames.has(n));
            const specialCount = specialSkills.length;
            const visibleSkills = specialSkills.slice(0, 3);
            const overflowSkillCount = specialSkills.length - visibleSkills.length;
            const vendor = resolveEngineVendor({
              id: eng?.id || role.primaryEngineId,
              type: eng?.type,
              name: eng?.name,
              baseUrl: eng?.envVars?.COVE_API_BASE_URL || eng?.binaryPath,
            });
            const isCustomProfile = Boolean(eng && !BUILTIN_IDS.has(eng.id));
            const remoteWorkerId = eng?.envVars?.COVE_REMOTE_WORKER_ID;
            const isRemoteEngine = Boolean(remoteWorkerId);
            const remoteTrust = eng?.envVars?.COVE_REMOTE_TRUST_TIER;
            const remoteNodeName = eng?.envVars?.COVE_REMOTE_NODE_NAME;
            return (
              <div
                key={role.id}
                onClick={() => setEditingRole(role)}
                className="group relative flex h-full min-w-0 cursor-pointer flex-col items-center pt-7"
              >
                {isAstronaut ? (
                  <>
                    {/* Aerospace Titanium Tether & Machined Docking Clasp */}
                    <div className="cw-astro-tether absolute top-0 h-8 w-4 rounded-t-sm opacity-95 transition-all duration-300 group-hover:h-9">
                      <span
                        className="absolute inset-x-1 bottom-1.5 h-0.5 rounded-full"
                        style={{ backgroundColor: role.accentColor }}
                      />
                    </div>
                    <div className="relative z-10 -mb-2.5 flex h-4.5 w-8 items-center justify-center gap-1 rounded-md border border-white/35 bg-gradient-to-b from-slate-200 via-slate-400 to-slate-600 shadow-md">
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          isRunningMotion ? 'animate-pulse bg-emerald-400 shadow-[0_0_6px_#34d399]' : 'bg-slate-800/75'
                        }`}
                      />
                      <span className="h-1 w-3 rounded-xs bg-slate-900/70" />
                    </div>
                  </>
                ) : (
                  <>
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
                  </>
                )}

                {/* Employee ID Card / Orbital Crew Pass */}
                <div
                  className={`relative flex h-full w-full min-w-0 flex-col overflow-hidden rounded-2xl border transition-all duration-300 group-hover:-translate-y-1.5 group-hover:border-[var(--cw-border-strong)] ${
                    isAstronaut ? 'group-hover:shadow-xl' : 'group-hover:rotate-[-0.4deg]'
                  }`}
                  style={{
                    background: 'var(--cw-badge-card)',
                    borderColor:
                      isAstronaut && isRunningMotion
                        ? `${role.accentColor}70`
                        : 'var(--cw-border)',
                    boxShadow:
                      isAstronaut && isRunningMotion
                        ? `var(--cw-badge-shadow), var(--cw-specular), 0 0 24px -6px ${role.accentColor}55`
                        : 'var(--cw-badge-shadow), var(--cw-specular)',
                  }}
                >
                  {/* Card punch slot / Docking latch */}
                  <div className="mt-3 flex items-center justify-center gap-2">
                    <div className="h-1.5 w-9 rounded-full bg-[var(--cw-border-strong)]" />
                  </div>

                  {/* Avatar Stage */}
                  {isAstronaut ? (
                    <div className="cw-astro-viewport relative mx-3.5 mt-2.5 flex h-30 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-white/10">
                      {/* Ambient Role Nebula Glow */}
                      <div
                        aria-hidden
                        className={`pointer-events-none absolute h-24 w-24 rounded-full blur-2xl transition-opacity duration-500 ${
                          isRunningMotion ? 'opacity-45' : 'opacity-25 group-hover:opacity-40'
                        }`}
                        style={{ backgroundColor: role.accentColor }}
                      />

                      {/* Deep-space static starlight specks & subtle orbital horizon */}
                      <svg
                        aria-hidden
                        className="pointer-events-none absolute inset-0 h-full w-full"
                        viewBox="0 0 220 120"
                        preserveAspectRatio="none"
                        fill="none"
                      >
                        <circle cx="24" cy="24" r="1" fill="#e2e8f0" opacity="0.45" />
                        <circle cx="52" cy="88" r="0.8" fill="#cbd5e1" opacity="0.35" />
                        <circle cx="176" cy="28" r="1.1" fill="#ffffff" opacity="0.5" />
                        <circle cx="195" cy="78" r="0.9" fill="#93c5fd" opacity="0.4" />
                        <circle cx="152" cy="98" r="0.7" fill="#ffffff" opacity="0.3" />
                        <circle cx="38" cy="58" r="0.7" fill="#bae6fd" opacity="0.32" />
                        <path
                          d="M -10 108 Q 110 74 230 108"
                          stroke={role.accentColor}
                          strokeOpacity="0.22"
                          strokeWidth="1"
                        />
                      </svg>

                      {/* Warp Star Streaks & Rotating Orbital Radar when Running */}
                      {isRunningMotion && (
                        <>
                          <span
                            aria-hidden
                            className="cw-astro-star-streak pointer-events-none absolute top-0 left-[18%] h-7 w-[1.5px] rounded-full bg-gradient-to-b from-transparent via-white/80 to-transparent"
                            style={{ animationDuration: '1.15s', animationDelay: '0s' }}
                          />
                          <span
                            aria-hidden
                            className="cw-astro-star-streak pointer-events-none absolute top-0 left-[34%] h-5 w-[1px] rounded-full bg-gradient-to-b from-transparent via-sky-300/75 to-transparent"
                            style={{ animationDuration: '1.45s', animationDelay: '0.35s' }}
                          />
                          <span
                            aria-hidden
                            className="cw-astro-star-streak pointer-events-none absolute top-0 right-[26%] h-6 w-[1.5px] rounded-full bg-gradient-to-b from-transparent via-white/75 to-transparent"
                            style={{ animationDuration: '1.25s', animationDelay: '0.6s' }}
                          />
                          <span
                            aria-hidden
                            className="cw-astro-star-streak pointer-events-none absolute top-0 right-[14%] h-5 w-[1px] rounded-full bg-gradient-to-b from-transparent via-sky-200/70 to-transparent"
                            style={{ animationDuration: '1.55s', animationDelay: '0.18s' }}
                          />
                          <span
                            aria-hidden
                            className="cw-astro-radar-spin pointer-events-none absolute h-24 w-24 rounded-full border border-dashed"
                            style={{ borderColor: `${role.accentColor}66` }}
                          />
                        </>
                      )}

                      {/* Top-left Mission Callsign Watermark */}
                      <span className="pointer-events-none absolute top-2 left-2.5 font-mono text-[9.5px] font-medium tracking-widest text-slate-300/70">
                        {astroMeta.callsign}
                      </span>

                      {/* Textured Astronaut Figurine */}
                      <MascotAvatar
                        avatarKey={role.avatarKey}
                        accentColor={role.accentColor}
                        size={82}
                        working={isRunningMotion}
                        interactive
                      />

                      {/* Live Telemetry Pill when Running or Previewing */}
                      {isRunningMotion && (
                        <span
                          title={isBusy ? '正在执行任务' : '推进动效预览中'}
                          className="absolute top-2 right-2 flex items-center gap-1.5 rounded-full border border-emerald-400/35 bg-slate-950/70 px-2 py-0.5 text-[10px] font-medium text-emerald-300 backdrop-blur-sm"
                        >
                          <span className="inline-flex h-2.5 items-end gap-[1.5px]">
                            <span className="cw-astro-eq-bar h-2 w-[2px] rounded-full bg-emerald-400" />
                            <span
                              className="cw-astro-eq-bar h-2.5 w-[2px] rounded-full bg-sky-300"
                              style={{ animationDelay: '0.18s' }}
                            />
                            <span
                              className="cw-astro-eq-bar h-1.5 w-[2px] rounded-full bg-emerald-400"
                              style={{ animationDelay: '0.36s' }}
                            />
                          </span>
                          <span>{isBusy ? '推进中' : '试飞中'}</span>
                        </span>
                      )}
                    </div>
                  ) : (
                    <div className="relative mx-3.5 mt-2.5 flex h-28 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[var(--cw-card-soft)] ring-1 ring-[var(--cw-border)]">
                      <div
                        aria-hidden
                        className="pointer-events-none absolute h-20 w-20 rounded-full opacity-25 blur-2xl"
                        style={{ backgroundColor: role.accentColor }}
                      />
                      {isRunningMotion && (
                        <span className="cw-orbital-ring absolute h-20 w-20 rounded-full border-2 border-emerald-400/70" />
                      )}
                      <MascotAvatar
                        avatarKey={role.avatarKey}
                        accentColor={role.accentColor}
                        size={76}
                        working={isRunningMotion}
                        interactive
                      />
                      {isRunningMotion && (
                        <span
                          title={isBusy ? '正在执行任务' : '运行动效预览中'}
                          className="absolute top-2 right-2 flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-medium text-emerald-500"
                        >
                          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                          {isBusy ? '忙碌' : '预览'}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Name, Subtitle, Permission, Unclamped Description & Compact Bound Skills */}
                  <div className="flex flex-1 flex-col px-3.5 pt-3 pb-2.5">
                    <div className="flex flex-wrap items-center justify-center gap-1.5 text-center">
                      <span className="text-[14px] font-semibold tracking-tight text-[var(--cw-text)]">
                        {role.name}
                      </span>
                      {role.permission === 'read_only' && (
                        <span className="rounded-md border border-[var(--cw-border-strong)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--cw-text-muted)]">
                          只读
                        </span>
                      )}
                      {role.isCoordinator && (
                        <span className="rounded-md bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-medium text-blue-500">
                          总控
                        </span>
                      )}
                      {(baseCount > 0 || specialCount > 0) && (
                        <span className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-500">
                          {specialCount > 0
                            ? `基础${baseCount}+专配${specialCount}`
                            : `基础 ${baseCount}`}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-center text-[10.5px] text-[var(--cw-text-faint)]">
                      @{role.slug} · {role.title}
                    </div>
                    <p className="mt-2 text-left text-[11.5px] leading-relaxed text-[var(--cw-text-muted)]">
                      {role.description}
                    </p>
                    {visibleSkills.length > 0 && (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {visibleSkills.map((sk) => (
                          <span
                            key={sk}
                            className="rounded-md border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--cw-text-muted)]"
                          >
                            /{sk}
                          </span>
                        ))}
                        {overflowSkillCount > 0 && (
                          <span
                            title={specialSkills
                              .slice(3)
                              .map((sk) => `/${sk}`)
                              .join(' · ')}
                            className="rounded-md border border-[var(--cw-border)] bg-[var(--cw-surface)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--cw-text-faint)]"
                          >
                            +{overflowSkillCount}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Bottom Engine Brand Logo + Full Visible Model Name */}
                  <div
                    title={`${eng?.name || role.primaryEngineId} · ${role.primaryModel} (${role.primaryEffort})`}
                    className="mx-3 mb-3 mt-auto flex flex-wrap items-center justify-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[11px] font-medium"
                    style={{
                      backgroundColor: `${role.accentColor}16`,
                      color: 'var(--cw-text)',
                      border: `1px solid ${role.accentColor}30`,
                    }}
                  >
                    <EngineBrandIcon
                      vendor={vendor}
                      size={15}
                      className="text-[var(--cw-text)]"
                    />
                    {isRemoteEngine && (
                      <span
                        title={remoteNodeName || undefined}
                        className="rounded-md bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-400"
                      >
                        {remoteTrust === 'self_24x7' ? '🏠 我的设备' : '🤝 好友设备'}
                      </span>
                    )}
                    {isCustomProfile && !isRemoteEngine && eng && (
                      <span className="text-[11px] font-medium text-[var(--cw-text-muted)]">
                        {eng.name} ·
                      </span>
                    )}
                    <span className="break-words text-center font-mono text-[11px] font-medium text-[var(--cw-text)]">
                      {role.primaryModel} ({role.primaryEffort})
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
          onDeleted={async (deletedName) => {
            setEditingRole(null);
            setCreatingRole(false);
            await refreshRoles();
            showToast(`已删除 Genie「${deletedName}」`);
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
  onDeleted?: (deletedName: string) => Promise<void>;
}

const RoleEditorModal: React.FC<RoleEditorModalProps> = ({
  role,
  engines,
  onClose,
  onSaved,
  onDeleted,
}) => {
  const { skills, activeProjectId, genieTheme, refreshEnginesAndQuota, showToast } = useCoveStore();
  const isNew = !role;
  const [previewFlight, setPreviewFlight] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const avatarOptions = useMemo(
    () =>
      AVATAR_OPTION_KEYS.map((key) => {
        const meta = getAvatarMeta(key);
        return {
          key,
          label: genieTheme === 'astronaut' ? meta.astroLabel : meta.plushLabel,
        };
      }),
    [genieTheme]
  );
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
  const [avatarKey, setAvatarKey] = useState(role?.avatarKey || 'researcher');
  const [accentColor, setAccentColor] = useState(role?.accentColor || '#6366f1');
  const [permission, setPermission] = useState<RolePermission>(role?.permission || 'read_only');
  const [description, setDescription] = useState(role?.description || '');
  const [systemPrompt, setSystemPrompt] = useState(role?.systemPrompt || '');
  const [primaryEngineId, setPrimaryEngineId] = useState(role?.primaryEngineId || 'gemini');
  const [primaryModel, setPrimaryModel] = useState(role?.primaryModel || 'gemini-4-neon-medium');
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
  const [draggingFallbackIdx, setDraggingFallbackIdx] = useState<number | null>(null);
  const fallbackRowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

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
  const canRefreshSelectedEngine = Boolean(
    selectedEngine &&
      selectedEngine.type !== 'mock' &&
      !selectedEngine.envVars?.COVE_REMOTE_WORKER_ID &&
      !selectedEngine.binaryPath.startsWith('remote://')
  );

  const handleRefreshSelectedModels = async () => {
    if (!selectedEngine || !canRefreshSelectedEngine || refreshingModels) return;
    setRefreshingModels(true);
    try {
      const res = await api.refreshEngineModels(selectedEngine.id);
      await refreshEnginesAndQuota();
      if (res.addedModels.length > 0) {
        const preview = res.addedModels.slice(0, 3).join('、');
        const suffix = res.addedModels.length > 3 ? ` 等 ${res.addedModels.length} 个` : '';
        showToast(
          `已刷新 ${res.engine.name}：发现新模型 ${preview}${suffix}（共 ${res.engine.availableModels.length} 个）`
        );
      } else {
        showToast(`已同步 ${res.engine.name} 最新模型列表（共 ${res.engine.availableModels.length} 个）`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '刷新模型列表失败');
    } finally {
      setRefreshingModels(false);
    }
  };

  const handleEngineChange = (nextEngineId: string) => {
    setPrimaryEngineId(nextEngineId);
    const eng = engines.find((e) => e.id === nextEngineId);
    if (eng) {
      const nextModel = eng.availableModels.includes(eng.defaultModel)
        ? eng.defaultModel
        : eng.availableModels[0] || eng.defaultModel;
      setPrimaryModel(nextModel);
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

  const promoteFallbackToPrimary = (idx: number) => {
    const target = fallbackChain[idx];
    if (!target) return;
    const targetEng = engines.find((e) => e.id === target.engineId);
    const prevPrimary: FallbackTarget = {
      engineId: primaryEngineId,
      model: primaryModel,
      effort: primaryEffort,
    };
    const remaining = fallbackChain.filter((_, i) => i !== idx);
    setPrimaryEngineId(target.engineId);
    setPrimaryModel(target.model || targetEng?.defaultModel || 'default');
    setPrimaryEffort(target.effort || targetEng?.defaultEffort || 'medium');
    setFallbackChain([prevPrimary, ...remaining]);
  };

  const startFallbackDrag = (startIdx: number, e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || fallbackChain.length < 2) return;
    e.preventDefault();
    dragCleanupRef.current?.();

    const itemCount = fallbackChain.length;
    let currentIdx = startIdx;
    setDraggingFallbackIdx(startIdx);
    const prevCursor = document.body.style.cursor;
    document.body.style.cursor = 'grabbing';

    const onPointerMove = (ev: PointerEvent) => {
      if (currentIdx > 0) {
        const prevEl = fallbackRowRefs.current[currentIdx - 1];
        if (prevEl) {
          const rect = prevEl.getBoundingClientRect();
          if (ev.clientY < rect.top + rect.height * 0.65) {
            const swapFrom = currentIdx;
            const swapTo = currentIdx - 1;
            currentIdx = swapTo;
            setDraggingFallbackIdx(swapTo);
            setFallbackChain((prev) => {
              if (swapFrom >= prev.length || swapTo < 0) return prev;
              const next = [...prev];
              [next[swapFrom], next[swapTo]] = [next[swapTo]!, next[swapFrom]!];
              return next;
            });
            return;
          }
        }
      }
      if (currentIdx < itemCount - 1) {
        const nextEl = fallbackRowRefs.current[currentIdx + 1];
        if (nextEl) {
          const rect = nextEl.getBoundingClientRect();
          if (ev.clientY > rect.top + rect.height * 0.35) {
            const swapFrom = currentIdx;
            const swapTo = currentIdx + 1;
            currentIdx = swapTo;
            setDraggingFallbackIdx(swapTo);
            setFallbackChain((prev) => {
              if (swapTo >= prev.length) return prev;
              const next = [...prev];
              [next[swapFrom], next[swapTo]] = [next[swapTo]!, next[swapFrom]!];
              return next;
            });
          }
        }
      }
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      document.body.style.cursor = prevCursor;
      setDraggingFallbackIdx(null);
      dragCleanupRef.current = null;
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm">
      <form
        onSubmit={handleSubmit}
        className="cw-glass flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-[var(--cw-border)] px-5 py-4">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setPreviewFlight((v) => !v)}
              title="点击切换运行动效预览"
              className={`flex h-11 w-11 items-center justify-center rounded-xl transition ${
                genieTheme === 'astronaut'
                  ? 'cw-astro-viewport border border-white/15'
                  : 'bg-[var(--cw-card-soft)] ring-1 ring-[var(--cw-border)]'
              }`}
            >
              <MascotAvatar
                avatarKey={avatarKey}
                accentColor={accentColor}
                size={38}
                working={previewFlight}
                interactive
              />
            </button>
            <h3 className="text-sm font-semibold">
              {isNew ? '新建协作 Genie' : `编辑 Genie · ${role.name}`}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-[var(--cw-text-muted)]">Genie 名称</label>
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：架构师"
                className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 outline-none focus:border-[var(--cw-accent)]"
              />
            </div>
            {isNew ? (
              <div>
                <label className="mb-1 block text-[var(--cw-text-muted)]">@调用英文标识 (slug)</label>
                <input
                  required
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder="architect"
                  className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                />
              </div>
            ) : (
              <div>
                <label className="mb-1 block text-[var(--cw-text-muted)]">Genie 头衔</label>
                <input
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 outline-none focus:border-[var(--cw-accent)]"
                />
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-[var(--cw-text-muted)]">工牌形象</label>
              <GlassSelect
                className="w-full"
                value={avatarKey}
                onChange={setAvatarKey}
                options={avatarOptions.map((a) => ({
                  value: a.key,
                  label: a.label,
                  icon: <MascotAvatar avatarKey={a.key} accentColor={accentColor} size={18} />,
                }))}
              />
            </div>
            <div>
              <label className="mb-1 block text-[var(--cw-text-muted)]">工作区权限</label>
              <GlassSelect
                className="w-full"
                value={permission}
                onChange={(v) => setPermission(v as RolePermission)}
                options={[
                  { value: 'read_only', label: '只读（盲审 / 顾问）', dotColor: '#10b981' },
                  { value: 'worktree_write', label: '隔离工作树可写', dotColor: '#3b82f6' },
                  { value: 'full_write', label: '仓库可写', dotColor: '#f59e0b' },
                ]}
              />
            </div>
            <div>
              <label className="mb-1 block text-[var(--cw-text-muted)]">挂绳主题色</label>
              <ColorSwatchPicker value={accentColor} onChange={setAccentColor} />
            </div>
          </div>

          {/* Primary Engine / Model / Reasoning Effort */}
          <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/35 p-3.5">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium text-[var(--cw-text)]">
                <Sparkles className="h-3.5 w-3.5 text-blue-400" />
                首选 CLI 引擎、模型与思考强度
              </div>
              {canRefreshSelectedEngine && (
                <button
                  type="button"
                  disabled={refreshingModels}
                  onClick={() => void handleRefreshSelectedModels()}
                  title={`向 ${selectedEngine?.name || '当前 CLI'} 实时拉取最新模型与思考强度`}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-0.5 text-[11px] text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)] disabled:cursor-wait"
                >
                  <RefreshCw className={`h-3 w-3 ${refreshingModels ? 'animate-spin' : ''}`} />
                  <span>{refreshingModels ? '刷新中...' : '刷新模型'}</span>
                </button>
              )}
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
                    .filter((e) => e.id !== 'mock' || primaryEngineId === 'mock')
                    .map((eng) => ({
                      value: eng.id,
                      label: eng.name,
                      badge: eng.envVars?.COVE_REMOTE_WORKER_ID
                        ? eng.envVars.COVE_REMOTE_TRUST_TIER === 'self_24x7'
                          ? '🏠 我的设备'
                          : '🤝 好友设备'
                        : engineHealthLabel(eng.healthStatus),
                      dotColor: engineHealthDotColor(eng.healthStatus),
                      icon: (
                        <EngineBrandIcon
                          vendor={resolveEngineVendor({
                            id: eng.id,
                            type: eng.type,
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
                <label className="mb-1 block text-[11px] text-[var(--cw-text-muted)]">模型选择</label>
                <GlassSelect
                  className="w-full"
                  size="sm"
                  value={primaryModel}
                  onChange={setPrimaryModel}
                  options={withCurrentOption(
                    selectedEngine?.availableModels || [],
                    primaryModel
                  ).map((m) => ({ value: m, label: m }))}
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--cw-text-muted)]">思考强度 (Effort)</label>
                <GlassSelect
                  className="w-full"
                  size="sm"
                  value={primaryEffort}
                  onChange={setPrimaryEffort}
                  options={withCurrentOption(
                    selectedEngine?.availableEfforts.length
                      ? selectedEngine.availableEfforts
                      : ['low', 'medium', 'high', 'xhigh'],
                    primaryEffort
                  ).map((ef) => ({ value: ef, label: ef }))}
                />
              </div>
            </div>
          </div>

          {/* Fallback Chain */}
          <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/35 p-3.5">
            <div className="mb-2 flex items-center justify-between">
              <span className="flex items-center gap-1.5 font-medium">
                <Shield className="h-3.5 w-3.5 text-amber-400" />
                额度不足 / 限流自动降级链
                {fallbackChain.length > 1 && (
                  <span className="text-[10px] font-normal text-[var(--cw-text-faint)]">
                    （可拖拽调序）
                  </span>
                )}
              </span>
              <button
                type="button"
                onClick={addFallback}
                className="rounded-md border border-[var(--cw-border)] px-2 py-0.5 text-[11px] hover:bg-[var(--cw-surface-hover)]"
              >
                + 添加备选
              </button>
            </div>
            {fallbackChain.length === 0 ? (
              <p className="text-[11px] text-[var(--cw-text-faint)]">
                暂无额外备选；触发限流时将兜底至可用引擎。
              </p>
            ) : (
              <div className="space-y-1.5">
                {fallbackChain.map((fb, idx) => {
                  const fbEng = engines.find((e) => e.id === fb.engineId);
                  const isDragging = draggingFallbackIdx === idx;
                  return (
                    <div
                      key={idx}
                      ref={(el) => {
                        fallbackRowRefs.current[idx] = el;
                      }}
                      className={`flex items-center gap-1.5 rounded-lg px-1 py-0.5 transition ${
                        isDragging
                          ? 'bg-blue-500/12 ring-1 ring-blue-400/50 shadow-sm'
                          : 'hover:bg-[var(--cw-surface-hover)]/40'
                      }`}
                    >
                      <button
                        type="button"
                        onPointerDown={(e) => startFallbackDrag(idx, e)}
                        disabled={fallbackChain.length < 2}
                        title={fallbackChain.length > 1 ? '按住上下拖拽调整优先级' : '仅一条备选'}
                        className={`flex h-6 w-5 shrink-0 items-center justify-center rounded text-[var(--cw-text-faint)] transition ${
                          fallbackChain.length > 1
                            ? 'cursor-grab hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)] active:cursor-grabbing'
                            : 'cursor-default opacity-35'
                        }`}
                      >
                        <GripVertical className="h-3.5 w-3.5" />
                      </button>
                      <span className="w-5 shrink-0 text-center text-[11px] font-medium text-[var(--cw-text-faint)]">
                        #{idx + 1}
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
                        options={engines.map((eng) => ({
                          value: eng.id,
                          label: eng.name,
                          badge: eng.envVars?.COVE_REMOTE_WORKER_ID
                            ? eng.envVars.COVE_REMOTE_TRUST_TIER === 'self_24x7'
                              ? '🏠 我的设备'
                              : '🤝 好友设备'
                            : eng.healthStatus === 'rate_limited'
                              ? '冷却中'
                              : undefined,
                          dotColor: engineHealthDotColor(eng.healthStatus),
                        }))}
                      />
                      <GlassSelect
                        className="w-36"
                        size="sm"
                        value={fb.model || fbEng?.defaultModel || 'default'}
                        onChange={(val) => {
                          const copy = [...fallbackChain];
                          copy[idx] = { ...copy[idx], model: val };
                          setFallbackChain(copy);
                        }}
                        options={withCurrentOption(
                          fbEng?.availableModels || [],
                          fb.model || fbEng?.defaultModel || 'default'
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
                        options={withCurrentOption(
                          fbEng?.availableEfforts.length
                            ? fbEng.availableEfforts
                            : ['low', 'medium', 'high', 'xhigh'],
                          fb.effort || fbEng?.defaultEffort || 'medium'
                        ).map((ef) => ({
                          value: ef,
                          label: ef,
                        }))}
                      />
                      <button
                        type="button"
                        onClick={() => promoteFallbackToPrimary(idx)}
                        title="升为首选引擎（原首选移至 #1）"
                        className="rounded p-1 text-[var(--cw-text-faint)] transition hover:bg-blue-500/15 hover:text-blue-400"
                      >
                        <ArrowUpToLine className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setFallbackChain(fallbackChain.filter((_, i) => i !== idx))
                        }
                        title="移除此备选渠道"
                        className="rounded p-1 text-rose-400 hover:bg-rose-500/10"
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
            <label className="mb-1 block text-[var(--cw-text-muted)]">工牌简述</label>
            <textarea
              required
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 leading-relaxed outline-none focus:border-[var(--cw-accent)]"
            />
          </div>

          <div>
            <label className="mb-1 block text-[var(--cw-text-muted)]">系统角色规范 (System Prompt)</label>
            <textarea
              required
              rows={4}
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 leading-relaxed outline-none focus:border-[var(--cw-accent)]"
            />
          </div>

          {/* Two-Tier Skills Binding */}
          <div className="space-y-3 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3">
            <div className="flex items-center gap-1.5 font-medium text-[var(--cw-text)]">
              <Globe className="h-3.5 w-3.5 text-emerald-400" />
              <span>全局基础 Skills ({baseSkills.length})</span>
              <InfoTooltip
                label="全局基础 Skills 说明"
                content="所有 Genie 默认自动注入，可在「设置 → 技能库」调整全局基础项"
              />
            </div>
            {baseSkills.length === 0 ? (
              <p className="text-[11px] text-[var(--cw-text-faint)]">
                当前未设置全局基础 Skill。
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {baseSkills.map((sk) => (
                  <span
                    key={`base:${sk.name}`}
                    title={sk.description}
                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/12 px-2 py-1 font-mono text-[11px] text-[var(--cw-text)]"
                  >
                    <Check className="h-3 w-3 text-emerald-400" />
                    <span>/{sk.name}</span>
                    <span className="text-[9.5px] text-emerald-400/80">全员默认</span>
                  </span>
                ))}
              </div>
            )}

            <div className="border-t border-[var(--cw-border)]/70 pt-2.5">
              <div className="mb-2 flex items-center gap-1.5 font-medium text-[var(--cw-text)]">
                <Sparkles className="h-3.5 w-3.5 text-amber-400" />
                <span>专才特殊 Skills ({skillNames.length} 已选)</span>
                <InfoTooltip
                  label="专才 Skills 说明"
                  content="按 Genie 单独选配；仅注入名称与 SKILL.md 路径，节省 Token"
                />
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

          {/* CLI Injection Preview Drawer */}
          {!isNew && (
            <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)]">
              <button
                type="button"
                onClick={() => void toggleInjectionPreview()}
                className="flex w-full items-center justify-between px-3 py-2.5 text-left font-medium text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]"
              >
                <span className="flex items-center gap-1.5">
                  <Eye className="h-3.5 w-3.5 text-blue-400" />
                  CLI 注入预览（权限参数 + 协作规范 + 渐进式 Skills）
                </span>
                {previewOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                )}
              </button>
              {previewOpen && (
                <div className="space-y-2.5 border-t border-[var(--cw-border)] px-3 py-3 text-[11px]">
                  {previewLoading || !injectionPreview ? (
                    <div className="text-[var(--cw-text-faint)]">生成预览中...</div>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[var(--cw-text-muted)]">权限标志：</span>
                        {injectionPreview.permissionFlags.map((flag, i) => (
                          <span
                            key={i}
                            className="rounded bg-blue-500/15 px-1.5 py-0.5 font-mono text-[10.5px] text-blue-400"
                          >
                            {flag}
                          </span>
                        ))}
                      </div>
                      <div className="text-[var(--cw-text-muted)]">
                        <span className="font-medium text-[var(--cw-text)]">Worktree 隔离：</span>
                        {injectionPreview.worktreePolicy}
                      </div>
                      <div>
                        <div className="mb-1 flex items-center gap-1 text-[var(--cw-text-muted)]">
                          <Terminal className="h-3 w-3" />
                          <span>实际 CLI 启动命令结构：</span>
                        </div>
                        <pre className="overflow-x-auto rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 p-2 font-mono text-[10.5px] whitespace-pre-wrap text-[var(--cw-text)]">
                          {injectionPreview.cliCommandPreview}
                        </pre>
                      </div>
                      <div>
                        <div className="mb-1 text-[var(--cw-text-muted)]">
                          合成后注入的 System Prompt（含第一性原理护栏与 Skills 索引）：
                        </div>
                        <pre className="max-h-44 overflow-auto rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 p-2 font-mono text-[10.5px] whitespace-pre-wrap text-[var(--cw-text)]">
                          {injectionPreview.effectiveSystemPrompt}
                        </pre>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-[var(--cw-border)] px-5 py-3">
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
                        if (onDeleted) {
                          await onDeleted(role.name);
                        } else {
                          await onSaved();
                          showToast(`已删除 Genie「${role.name}」`);
                        }
                        onClose();
                      } catch (err) {
                        showToast(err instanceof Error ? err.message : '删除 Genie 失败');
                      } finally {
                        setSaving(false);
                      }
                    }}
                    className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-50"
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
                  className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs text-rose-500 hover:bg-rose-500/12"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>删除 Genie</span>
                </button>
              )
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg px-3 py-1.5 text-xs text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-blue-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {saving ? '保存中...' : '保存配置'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
