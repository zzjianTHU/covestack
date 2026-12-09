import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Download,
  RefreshCw,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import type { EngineConfig } from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';
import { MascotAvatar } from './MascotAvatar';
import { EngineBrandIcon, resolveEngineVendor } from './ui/EngineBrandIcon';

const INSTALL_HINTS: Record<string, { command: string; canAutoInstall: boolean; note: string }> = {
  claude: {
    command: 'npm install -g @anthropic-ai/claude-code',
    canAutoInstall: true,
    note: '支持一键全局安装；安装后运行 claude 完成登录即可',
  },
  codex: {
    command: 'npm install -g @openai/codex',
    canAutoInstall: true,
    note: '支持一键全局安装；安装后运行 codex 完成授权登录即可',
  },
  gemini: {
    command: 'npm install -g @google/gemini-cli',
    canAutoInstall: true,
    note: '内部版 agy 请通过内部工具链安装；标准版支持一键安装',
  },
  catpaw: {
    command: 'catpaw-cli --version',
    canAutoInstall: false,
    note: '请通过公司内部包源安装 catpaw-cli 并配置 CATPAW_COOKIE',
  },
  dsh: {
    command: 'dsh --version',
    canAutoInstall: false,
    note: '请确认本机已安装 dsh (DeepSeek Harness) 并在 PATH 中可见',
  },
};

type PresetList = Awaited<ReturnType<typeof api.getRoleRecommendations>>['presets'];

export const OnboardingWizardModal: React.FC = () => {
  const {
    setupWizardStep,
    setSetupWizardStep,
    engines,
    refreshEnginesAndQuota,
    refreshRoles,
    showToast,
  } = useCoveStore();

  const [scanning, setScanning] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [presets, setPresets] = useState<PresetList>([]);
  const [onlineEnginesCount, setOnlineEnginesCount] = useState(0);
  const [selectedPresetId, setSelectedPresetId] = useState('balanced');
  const [loadingRecs, setLoadingRecs] = useState(false);
  const [applying, setApplying] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const realEngines = engines.filter((e) => e.id !== 'mock');
  const okCount = realEngines.filter((e) => e.healthStatus === 'ok').length;

  const loadRecommendations = async () => {
    setLoadingRecs(true);
    try {
      const res = await api.getRoleRecommendations();
      setPresets(res.presets);
      setOnlineEnginesCount(res.onlineEngines);
      const rec = res.presets.find((p) => p.recommended) || res.presets[0];
      if (rec) setSelectedPresetId(rec.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '生成推荐方案失败');
    } finally {
      setLoadingRecs(false);
    }
  };

  useEffect(() => {
    if (setupWizardStep === 2) {
      void loadRecommendations();
    }
  }, [setupWizardStep]);

  if (!setupWizardStep) return null;

  const dismissWizard = () => {
    localStorage.setItem('covestack-onboarding-done', '1');
    setSetupWizardStep(null);
  };

  const handleScan = async () => {
    setScanning(true);
    try {
      await api.checkEngines();
      await refreshEnginesAndQuota();
      showToast('本机 CLI 检测完成');
    } finally {
      setScanning(false);
    }
  };

  const handleInstall = async (eng: EngineConfig) => {
    setInstallingId(eng.id);
    try {
      const res = await api.installEngine(eng.id);
      await refreshEnginesAndQuota();
      showToast(`${eng.name} 安装完成（${res.command}）`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '安装失败');
    } finally {
      setInstallingId(null);
    }
  };

  const handleApplyPreset = async () => {
    const preset = presets.find((p) => p.id === selectedPresetId);
    if (!preset) return;
    setApplying(true);
    try {
      await api.applyRoleRecommendation(
        preset.assignments.map((a) => ({
          roleId: a.roleId,
          primaryEngineId: a.engineId,
          primaryModel: a.model,
          primaryEffort: a.effort,
          fallbackChain: a.fallbackChain,
        }))
      );
      await refreshRoles();
      localStorage.setItem('covestack-onboarding-done', '1');
      setSetupWizardStep(null);
      showToast(`已应用「${preset.name}」并更新全部 Genie 模型配置`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '应用方案失败');
    } finally {
      setApplying(false);
    }
  };

  const activePreset = presets.find((p) => p.id === selectedPresetId) || presets[0];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
      onClick={dismissWizard}
    >
      <div
        className="cw-popover flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-3xl shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Stepper Header */}
        <div className="flex items-center justify-between border-b border-[var(--cw-border)] px-6 py-4">
          <div className="flex items-center gap-3">
            <span className="flex h-8 w-8 items-center justify-center rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]">
              {setupWizardStep === 1 ? <Cpu className="h-4 w-4" /> : <Wand2 className="h-4 w-4" />}
            </span>
            <div>
              <h2 className="text-sm font-semibold text-[var(--cw-text)]">
                {setupWizardStep === 1
                  ? '编码引擎检测与配置'
                  : '智能打造 Genies 模型组合'}
              </h2>
              <p className="text-[11px] text-[var(--cw-text-muted)]">
                {setupWizardStep === 1
                  ? `已就绪 ${okCount} / ${realEngines.length} 个引擎，支持本机 CLI、直连 API 与远程 SSH 节点`
                  : `基于当前 ${onlineEnginesCount} 个已就绪引擎自动匹配各工程角色`}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="cw-soft-card flex items-center gap-1 rounded-lg p-1 text-[11px]">
              <button
                type="button"
                onClick={() => setSetupWizardStep(1)}
                className={`rounded-md px-3 py-1 transition ${
                  setupWizardStep === 1
                    ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                    : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                }`}
              >
                1. 引擎检测
              </button>
              <button
                type="button"
                onClick={() => setSetupWizardStep(2)}
                className={`rounded-md px-3 py-1 transition ${
                  setupWizardStep === 2
                    ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                    : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                }`}
              >
                2. 角色模型匹配
              </button>
            </div>
            <button
              type="button"
              onClick={dismissWizard}
              className="rounded-full p-1.5 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5">
          {setupWizardStep === 1 ? (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <span className="text-xs text-[var(--cw-text-muted)]">
                  可直接使用本机已登录 CLI，也可在「设置 → 引擎与节点」添加直连 API 或远程 SSH 托管机器
                </span>
                <button
                  type="button"
                  disabled={scanning}
                  onClick={() => void handleScan()}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs font-medium transition hover:bg-[var(--cw-surface-hover)] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${scanning ? 'animate-spin' : ''}`} />
                  重新扫描本机 CLI
                </button>
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {realEngines.map((eng) => {
                  const isOk = eng.healthStatus === 'ok';
                  const isWarn =
                    eng.healthStatus === 'signedout' ||
                    eng.healthStatus === 'broken' ||
                    eng.healthStatus === 'rate_limited';
                  const hint = INSTALL_HINTS[eng.id];
                  return (
                    <div
                      key={eng.id}
                      className="cw-soft-card flex flex-col justify-between gap-2.5 rounded-2xl p-4"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-1 items-start gap-2.5">
                          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text)]">
                            <EngineBrandIcon
                              vendor={resolveEngineVendor({
                                id: eng.id,
                                type: eng.type,
                                name: eng.name,
                                baseUrl: eng.binaryPath,
                              })}
                              size={18}
                            />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-semibold">{eng.name}</span>
                              <span
                                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                                  isOk
                                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                                    : isWarn
                                      ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                                      : 'bg-[var(--cw-surface-strong)] text-[var(--cw-text-muted)]'
                                }`}
                              >
                                {isOk ? (
                                  <CheckCircle2 className="h-3 w-3" />
                                ) : (
                                  <AlertTriangle className="h-3 w-3" />
                                )}
                                {isOk
                                  ? '已就绪'
                                  : eng.healthStatus === 'signedout'
                                    ? '未登录'
                                    : eng.healthStatus === 'rate_limited'
                                      ? '限流冷却'
                                      : eng.healthStatus === 'broken'
                                        ? '环境异常'
                                        : '未安装'}
                              </span>
                            </div>
                            <div
                              title={eng.binaryPath}
                              className="mt-1 truncate font-mono text-[11px] text-[var(--cw-text-faint)]"
                            >
                              {eng.binaryPath}
                              {eng.version ? ` · ${eng.version}` : ''}
                            </div>
                          </div>
                        </div>
                      </div>

                      <div className="text-[11.5px] text-[var(--cw-text-muted)]">
                        {isOk
                          ? `可用模型 (${eng.availableModels.length})：${eng.availableModels.slice(0, 4).join(' · ')}`
                          : eng.fixHint || eng.healthMessage || hint?.note}
                      </div>

                      {!isOk && hint && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-code-bg)] px-3 py-2 text-[11px]">
                          <code className="truncate font-mono text-[var(--cw-text-muted)]">
                            {hint.command}
                          </code>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                void navigator.clipboard?.writeText(hint.command);
                                setCopiedId(eng.id);
                                setTimeout(() => setCopiedId(null), 1500);
                              }}
                              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[10.5px] text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                            >
                              {copiedId === eng.id ? (
                                <Check className="h-3 w-3 text-emerald-400" />
                              ) : (
                                <Copy className="h-3 w-3" />
                              )}
                              复制
                            </button>
                            {hint.canAutoInstall && eng.healthStatus === 'missing' && (
                              <button
                                type="button"
                                disabled={installingId !== null}
                                onClick={() => void handleInstall(eng)}
                                className="inline-flex items-center gap-1 rounded-lg bg-[var(--cw-text)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-50"
                              >
                                <Download className="h-3 w-3" />
                                {installingId === eng.id ? '安装中…' : '一键安装'}
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {loadingRecs ? (
                <div className="py-12 text-center text-xs text-[var(--cw-text-muted)]">
                  正在分析本机已就绪 CLI 与模型强项…
                </div>
              ) : (
                <>
                  {/* Preset Cards */}
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                    {presets.map((p) => {
                      const active = p.id === selectedPresetId;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => setSelectedPresetId(p.id)}
                          className={`rounded-2xl border p-3.5 text-left transition ${
                            active
                              ? 'border-[var(--cw-text)] bg-[var(--cw-active-pill)]'
                              : 'border-[var(--cw-border)] bg-[var(--cw-surface)] hover:bg-[var(--cw-surface-hover)]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-[var(--cw-text)]">
                              {p.name}
                            </span>
                            {p.recommended && (
                              <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-400">
                                推荐
                              </span>
                            )}
                          </div>
                          <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--cw-text-muted)]">
                            {p.tagline}
                          </p>
                        </button>
                      );
                    })}
                  </div>

                  {/* Role Assignment Preview */}
                  {activePreset && (
                    <div className="cw-soft-card overflow-hidden rounded-2xl">
                      <div className="border-b border-[var(--cw-border)] px-4 py-2.5 text-[11px] font-medium text-[var(--cw-text-muted)]">
                        角色引擎分配预览（{activePreset.assignments.length} 个角色）
                      </div>
                      <div className="divide-y divide-[var(--cw-border)]">
                        {activePreset.assignments.map((a) => (
                          <div
                            key={a.roleId}
                            className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs"
                          >
                            <div className="flex min-w-0 items-center gap-2.5">
                              <MascotAvatar
                                avatarKey={a.avatarKey}
                                accentColor={a.accentColor}
                                size={22}
                              />
                              <div className="min-w-0">
                                <div className="font-medium text-[var(--cw-text)]">
                                  {a.roleName}
                                </div>
                                <div className="truncate text-[10.5px] text-[var(--cw-text-faint)]">
                                  {a.reason}
                                </div>
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5 text-[11px]">
                              <span className="rounded-full bg-[var(--cw-surface-hover)] px-2.5 py-0.5 font-mono text-[var(--cw-text)]">
                                {a.engineName.split(' ')[0]} · {a.model}
                              </span>
                              <span className="rounded-md border border-[var(--cw-border)] px-2 py-0.5 text-[10px] text-[var(--cw-text-muted)]">
                                {a.effort}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-[var(--cw-border)] px-6 py-3.5 text-xs">
          <button
            type="button"
            onClick={dismissWizard}
            className="rounded-full px-3 py-1.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            暂不配置，先逛逛
          </button>

          {setupWizardStep === 1 ? (
            <button
              type="button"
              onClick={() => setSetupWizardStep(2)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--cw-text)] px-4 py-1.5 font-medium text-[var(--cw-bg)] transition hover:opacity-90"
            >
              <span>下一步：匹配角色模型</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          ) : (
            <button
              type="button"
              disabled={applying || !activePreset}
              onClick={() => void handleApplyPreset()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--cw-text)] px-4 py-1.5 font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-50"
            >
              <span>{applying ? '应用中…' : '应用此配置'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
