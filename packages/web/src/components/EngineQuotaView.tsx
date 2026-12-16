import React, { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  Laptop,
  Loader2,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  Server,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type { EngineConfig } from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';
import { EngineBrandIcon, resolveEngineVendor, type EngineVendorKey } from './ui/EngineBrandIcon';
import { GlassSelect } from './ui/GlassSelect';
import { InfoTooltip } from './ui/InfoTooltip';

const BUILTIN_ENGINE_IDS = new Set(['claude', 'codex', 'gemini', 'catpaw', 'dsh', 'mock']);

const ENGINE_CAPABILITIES: Record<string, string[]> = {
  claude: ['MCP', 'Worktree 隔离开发', 'Hooks'],
  gemini: ['MCP', '无头浏览器', '多模态'],
  codex: ['MCP', '沙箱执行', '高严谨代码'],
  catpaw: ['MCP', '多模型路由'],
  dsh: ['Shell 终端', '控制面 HTTP API'],
  mock: ['零 Token 模拟'],
};

const HEALTH_BADGE: Record<EngineConfig['healthStatus'], { label: string; cls: string }> = {
  ok: { label: '可用', cls: 'bg-emerald-500/15 text-emerald-500' },
  missing: { label: '未安装', cls: 'bg-slate-500/15 text-[var(--cw-text-muted)]' },
  broken: { label: '环境异常', cls: 'bg-rose-500/15 text-rose-500' },
  signedout: { label: '未登录 / 未配密钥', cls: 'bg-amber-500/15 text-amber-500' },
  rate_limited: { label: '限流冷却中', cls: 'bg-amber-500/15 text-amber-500' },
};

function detectLiveKeyPreview(
  rawInput: string,
  protocolHint: 'auto' | 'anthropic' | 'openai' | 'gemini'
): { vendor: EngineVendorKey; label: string } | null {
  const s = rawInput.trim();
  if (!s) return null;
  if (protocolHint === 'anthropic' || /sk-ant-|ANTHROPIC_/i.test(s)) {
    return { vendor: 'claude', label: 'Anthropic → Claude CLI' };
  }
  if (protocolHint === 'gemini' || /AIza[0-9A-Za-z_-]{20,}|GEMINI_/i.test(s)) {
    return { vendor: 'gemini', label: 'Gemini → Gemini CLI' };
  }
  if (/sk-or-v1-/i.test(s)) {
    return { vendor: 'openrouter', label: 'OpenRouter → Codex CLI' };
  }
  if (protocolHint === 'openai' || /sk-[A-Za-z0-9_-]{16,}/.test(s)) {
    return { vendor: 'codex', label: 'OpenAI 兼容 → Codex CLI' };
  }
  return { vendor: 'cli', label: '自动探测 → CLI 分身' };
}

export const EngineQuotaView: React.FC = () => {
  const {
    engines,
    quotas,
    workers,
    peerWorkers,
    openPairModal,
    setActiveNav,
    refreshEnginesAndQuota,
    refreshRoles,
    setSetupWizardStep,
    showToast,
  } = useCoveStore();

  const [checking, setChecking] = useState(false);
  const [refreshingEngineId, setRefreshingEngineId] = useState<string | null>(null);
  const [addingCli, setAddingCli] = useState(false);

  // API-to-CLI profile configurator state
  const [apiBarOpen, setApiBarOpen] = useState(false);
  const [updatingEngine, setUpdatingEngine] = useState<EngineConfig | null>(null);
  const [apiInput, setApiInput] = useState('');
  const [baseUrlInput, setBaseUrlInput] = useState('');
  const [showBaseUrlInput, setShowBaseUrlInput] = useState(false);
  const [aliasInput, setAliasInput] = useState('');
  const [protocolHint, setProtocolHint] = useState<'auto' | 'anthropic' | 'openai' | 'gemini'>(
    'auto'
  );
  const [connectingApi, setConnectingApi] = useState(false);
  const [apiFeedback, setApiFeedback] = useState<{
    ok: boolean;
    message: string;
    cliInstalled?: boolean;
    installHint?: string;
  } | null>(null);

  // Inline rename & delete state
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Custom generic CLI modal state
  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');
  const [newBin, setNewBin] = useState('');
  const [newModel, setNewModel] = useState('default');
  const [newTemplate, setNewTemplate] = useState(
    '--cwd {{cwd}} --model {{model}} --prompt {{prompt}}'
  );

  const apiInputRef = useRef<HTMLInputElement>(null);
  const baseUrlInputRef = useRef<HTMLInputElement>(null);
  const quotaMap = new Map(quotas.map((q) => [q.engineId, q]));

  // Sort healthy built-ins & active API-to-CLI profiles before missing/mock engines
  const sortedEngines = [...engines].sort((a, b) => {
    const score = (e: EngineConfig) => {
      if (e.id === 'mock') return 4;
      if (e.healthStatus === 'ok') return 0;
      if (e.healthStatus === 'rate_limited') return 1;
      if (e.healthStatus === 'signedout' || e.healthStatus === 'broken') return 2;
      return 3;
    };
    return score(a) - score(b);
  });

  const handleRecheck = async () => {
    setChecking(true);
    try {
      await api.checkEngines();
      await refreshEnginesAndQuota();
      showToast('已完成本机 CLI 引擎自检并同步最新模型');
    } finally {
      setChecking(false);
    }
  };

  const handleRefreshSingleEngine = async (eng: EngineConfig) => {
    if (refreshingEngineId) return;
    setRefreshingEngineId(eng.id);
    try {
      const res = await api.refreshEngineModels(eng.id);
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
      setRefreshingEngineId(null);
    }
  };

  const openApiBarFor = (target: EngineConfig | null) => {
    setUpdatingEngine(target);
    setApiBarOpen(true);
    setApiFeedback(null);
    setApiInput('');
    if (target) {
      setAliasInput(target.name);
      const existingBase = target.envVars?.COVE_API_BASE_URL || '';
      setBaseUrlInput(existingBase);
      setShowBaseUrlInput(Boolean(existingBase));
      setProtocolHint(
        target.type === 'claude'
          ? 'anthropic'
          : target.type === 'gemini'
            ? 'gemini'
            : target.type === 'codex'
              ? 'openai'
              : 'auto'
      );
    } else {
      setAliasInput('');
      setBaseUrlInput('');
      setShowBaseUrlInput(false);
      setProtocolHint('auto');
    }
    setTimeout(() => {
      apiInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      apiInputRef.current?.focus();
    }, 30);
  };

  const handleAutoConnectCliApi = async (e: React.FormEvent) => {
    e.preventDefault();
    if (connectingApi) return;

    const trimmedKey = apiInput.trim();
    if (!trimmedKey && updatingEngine && aliasInput.trim()) {
      const nextName = aliasInput.trim();
      setConnectingApi(true);
      try {
        await api.updateEngine(updatingEngine.id, { name: nextName });
        await refreshEnginesAndQuota();
        setApiBarOpen(false);
        setUpdatingEngine(null);
        showToast(`已重命名为「${nextName}」`);
      } catch (err) {
        setApiFeedback({
          ok: false,
          message: err instanceof Error ? err.message : '更新名称失败',
        });
      } finally {
        setConnectingApi(false);
      }
      return;
    }

    if (!trimmedKey) return;
    setConnectingApi(true);
    setApiFeedback(null);
    try {
      const res = await api.autoConnectCliApi({
        apiKey: trimmedKey,
        baseUrl: showBaseUrlInput && baseUrlInput.trim() ? baseUrlInput.trim() : undefined,
        alias: aliasInput.trim() || undefined,
        engineId: updatingEngine?.id,
        protocolHint,
      });
      if (!res.ok) {
        setApiFeedback({
          ok: false,
          message: res.message,
        });
        if (res.needBaseUrl) {
          setShowBaseUrlInput(true);
          setTimeout(() => baseUrlInputRef.current?.focus(), 40);
        }
        return;
      }

      await Promise.all([refreshEnginesAndQuota(), refreshRoles()]);
      setApiInput('');
      setAliasInput('');
      setBaseUrlInput('');
      setUpdatingEngine(null);
      setApiFeedback({
        ok: true,
        message: res.message,
        cliInstalled: res.cliInstalled,
        installHint: res.installHint,
      });
      if (res.cliInstalled) {
        showToast(`已配好原生 CLI 分身「${res.engine?.name || 'CLI 分身'}」，可在 Genies 工牌中绑定`);
      } else {
        showToast('API 分身配置已写入，请先安装对应 CLI 工具后启用');
      }
    } catch (err) {
      setApiFeedback({
        ok: false,
        message: err instanceof Error ? err.message : '自动探测并配置 CLI 分身失败',
      });
    } finally {
      setConnectingApi(false);
    }
  };

  const handleSaveRename = async (eng: EngineConfig) => {
    const next = renameDraft.trim();
    setRenamingId(null);
    if (!next || next === eng.name) return;
    try {
      await api.updateEngine(eng.id, { name: next });
      await refreshEnginesAndQuota();
      showToast(`已重命名为「${next}」`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '重命名失败');
    }
  };

  const handleDeleteEngine = async (eng: EngineConfig) => {
    setDeletingId(eng.id);
    try {
      await api.deleteEngine(eng.id);
      setConfirmDeleteId(null);
      await Promise.all([refreshEnginesAndQuota(), refreshRoles()]);
      showToast(`已移除 CLI 配置「${eng.name}」`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '移除失败');
    } finally {
      setDeletingId(null);
    }
  };

  const handleCreateCli = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.createEngine({
        id: newId.trim().toLowerCase(),
        name: newName.trim(),
        type: 'generic',
        binaryPath: newBin.trim(),
        defaultModel: newModel.trim() || 'default',
        availableModels: [newModel.trim() || 'default'],
        argsTemplate: newTemplate.trim(),
      });
      setAddingCli(false);
      setNewId('');
      setNewName('');
      setNewBin('');
      await refreshEnginesAndQuota();
      showToast('已挂载自定义 CLI 引擎');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '添加失败');
    }
  };

  const livePreview = detectLiveKeyPreview(apiInput, protocolHint);

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--cw-border)] bg-[var(--cw-bg)] px-7 py-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-[15px] font-semibold tracking-tight text-[var(--cw-text)]">
            CLI 引擎与算力节点
          </h1>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2 whitespace-nowrap">
          <button
            type="button"
            onClick={() => setSetupWizardStep(1)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
          >
            <Wrench className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
            <span>CLI 安装引导</span>
          </button>
          <button
            type="button"
            disabled={checking}
            onClick={() => void handleRecheck()}
            className="inline-flex min-w-[96px] items-center justify-center gap-1.5 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)] disabled:cursor-wait"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 text-[var(--cw-text-muted)] ${checking ? 'animate-spin' : ''}`}
            />
            <span>{checking ? '检测中...' : '重新检测'}</span>
          </button>
          <button
            type="button"
            onClick={() => setAddingCli(true)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
          >
            <Plus className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
            <span>挂载自定义 CLI</span>
          </button>
          <button
            type="button"
            onClick={() => (apiBarOpen && !updatingEngine ? setApiBarOpen(false) : openApiBarFor(null))}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--cw-text)] px-3.5 py-1.5 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90"
          >
            <KeyRound className="h-3.5 w-3.5" />
            <span>粘贴 API 配为 CLI 分身</span>
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-7 py-5">
        <div className="mx-auto max-w-5xl space-y-6">
          {/* Collapsible 1-Paste API-to-CLI Profile Bar */}
          {apiBarOpen && (
            <form
              onSubmit={handleAutoConnectCliApi}
              className="cw-glass space-y-3 rounded-2xl border-[var(--cw-border-strong)] p-4 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4 text-[var(--cw-accent)]" />
                  <span className="font-semibold text-[var(--cw-text)]">
                    {updatingEngine
                      ? `更新「${updatingEngine.name}」API Key / 备注`
                      : '一键粘贴 API Key → 自动配为原生 CLI 分身'}
                  </span>
                  <InfoTooltip
                    label="API 转 CLI 分身说明"
                    content={
                      <span>
                        自动识别密钥协议、拉取模型列表并生成隔离的{' '}
                        <code className="font-mono text-[var(--cw-text)]">CLAUDE_CONFIG_DIR</code> /{' '}
                        <code className="font-mono text-[var(--cw-text)]">CODEX_HOME</code> /{' '}
                        <code className="font-mono text-[var(--cw-text)]">GEMINI_API_KEY</code>{' '}
                        运行环境（绝不修改你的{' '}
                        <code className="font-mono text-[var(--cw-text)]">~/.claude</code> 或{' '}
                        <code className="font-mono text-[var(--cw-text)]">~/.codex</code>）。
                      </span>
                    }
                  />
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setApiBarOpen(false);
                    setUpdatingEngine(null);
                    setApiFeedback(null);
                  }}
                  className="rounded-lg p-1 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="flex min-w-[260px] flex-1 items-center gap-2 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-2 focus-within:border-[var(--cw-accent)]">
                  {livePreview && (
                    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-[var(--cw-card-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--cw-text)]">
                      <EngineBrandIcon vendor={livePreview.vendor} size={13} />
                      <span>{livePreview.label}</span>
                    </span>
                  )}
                  <input
                    ref={apiInputRef}
                    type="password"
                    autoComplete="off"
                    value={apiInput}
                    onChange={(e) => setApiInput(e.target.value)}
                    placeholder="粘贴 sk-... / sk-ant-... / AIza... 或包含 BaseURL+Key 的环境变量片段"
                    className="min-w-0 flex-1 bg-transparent font-mono text-xs outline-none placeholder:text-[var(--cw-text-faint)]"
                  />
                </div>

                <GlassSelect
                  size="sm"
                  className="w-44"
                  value={protocolHint}
                  onChange={(v) =>
                    setProtocolHint(v as 'auto' | 'anthropic' | 'openai' | 'gemini')
                  }
                  options={[
                    { value: 'auto', label: '自动识别协议' },
                    { value: 'anthropic', label: 'Anthropic → Claude CLI' },
                    { value: 'openai', label: 'OpenAI 兼容 → Codex CLI' },
                    { value: 'gemini', label: 'Gemini → Gemini CLI' },
                  ]}
                />

                <button
                  type="submit"
                  disabled={connectingApi || (!apiInput.trim() && !updatingEngine)}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--cw-text)] px-4 py-2 font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-45"
                >
                  {connectingApi && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{connectingApi ? '探测并配置中...' : '检测并生成分身'}</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <input
                  value={aliasInput}
                  onChange={(e) => setAliasInput(e.target.value)}
                  placeholder="可选备注名（如：Claude 中转 1 号 / 团队 Codex API）"
                  className="min-w-[200px] flex-1 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-1.5 text-[11.5px] outline-none focus:border-[var(--cw-border-strong)]"
                />

                <button
                  type="button"
                  onClick={() => setShowBaseUrlInput((v) => !v)}
                  className="rounded-xl border border-[var(--cw-border)] px-3 py-1.5 text-[11px] text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                >
                  {showBaseUrlInput ? '收起自定义 Base URL' : '+ 自定义中转站 Base URL'}
                </button>
              </div>

              {showBaseUrlInput && (
                <input
                  ref={baseUrlInputRef}
                  value={baseUrlInput}
                  onChange={(e) => setBaseUrlInput(e.target.value)}
                  placeholder="例如：https://api.example.com/v1"
                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-1.5 font-mono text-[11.5px] outline-none focus:border-[var(--cw-border-strong)]"
                />
              )}

              {apiFeedback && (
                <div
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-[11.5px] ${
                    apiFeedback.ok
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
                      : 'border-rose-500/30 bg-rose-500/10 text-rose-500'
                  }`}
                >
                  <span>{apiFeedback.message}</span>
                  {apiFeedback.ok && apiFeedback.cliInstalled === false && (
                    <button
                      type="button"
                      onClick={() => setSetupWizardStep(1)}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--cw-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-text)] underline-offset-2 hover:underline"
                    >
                      <Wrench className="h-3 w-3" />
                      打开安装向导{apiFeedback.installHint ? ` (${apiFeedback.installHint})` : ''}
                    </button>
                  )}
                </div>
              )}
            </form>
          )}

          {/* 2-Column Bento CLI Engine Grid */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {sortedEngines.map((eng) => {
              const badge = HEALTH_BADGE[eng.healthStatus];
              const q = quotaMap.get(eng.id);
              const isCustom = !BUILTIN_ENGINE_IDS.has(eng.id);
              const remoteWorkerId = eng.envVars?.COVE_REMOTE_WORKER_ID;
              const isRemoteEngine = Boolean(remoteWorkerId);
              const remoteTrust = eng.envVars?.COVE_REMOTE_TRUST_TIER;
              const remoteNodeName = eng.envVars?.COVE_REMOTE_NODE_NAME;
              const isApiProfile = Boolean(
                !isRemoteEngine && (eng.envVars?.COVE_API_KEY_HINT || eng.envVars?.COVE_PROFILE_DIR)
              );
              const keyHint = eng.envVars?.COVE_API_KEY_HINT;
              const vendor = resolveEngineVendor({
                id: eng.id,
                type: eng.type,
                name: eng.name,
                baseUrl: eng.envVars?.COVE_API_BASE_URL || eng.binaryPath,
              });
              const caps = ENGINE_CAPABILITIES[eng.id] || ENGINE_CAPABILITIES[eng.type];

              return (
                <div
                  key={eng.id}
                  className="cw-glass group flex min-w-0 flex-col justify-between rounded-2xl p-4 text-xs transition hover:border-[var(--cw-border-strong)]"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2.5">
                      <div className="flex min-w-0 items-start gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface-strong)] text-[var(--cw-text)] shadow-2xs">
                          <EngineBrandIcon vendor={vendor} size={20} />
                        </div>

                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {renamingId === eng.id ? (
                              <input
                                autoFocus
                                value={renameDraft}
                                onChange={(e) => setRenameDraft(e.target.value)}
                                onBlur={() => void handleSaveRename(eng)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    void handleSaveRename(eng);
                                  } else if (e.key === 'Escape') {
                                    setRenamingId(null);
                                  }
                                }}
                                className="w-40 rounded-md border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-1.5 py-0.5 text-[13px] font-semibold text-[var(--cw-text)] outline-none"
                              />
                            ) : (
                              <span className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--cw-text)]">
                                {eng.name}
                              </span>
                            )}

                            <span
                              className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${badge.cls}`}
                            >
                              {badge.label}
                            </span>

                            {isApiProfile && (
                              <span className="shrink-0 rounded-md bg-[var(--cw-active-pill)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--cw-active-pill-text)]">
                                CLI 分身
                              </span>
                            )}

                            {isRemoteEngine && (
                              <span
                                title={remoteNodeName || undefined}
                                className="shrink-0 rounded-md bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-400"
                              >
                                {remoteTrust === 'self_24x7' ? '🏠 我的设备' : '🤝 好友设备'}
                                {remoteNodeName ? ` · ${remoteNodeName}` : ''}
                              </span>
                            )}

                            {keyHint && (
                              <span className="font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                                {keyHint}
                              </span>
                            )}

                            <InfoTooltip
                              label={`${eng.name} 引擎详情`}
                              content={
                                <div className="space-y-1">
                                  {eng.healthMessage && (
                                    <div className="text-[var(--cw-text)]">{eng.healthMessage}</div>
                                  )}
                                  {eng.binaryPath && (
                                    <div>
                                      <span className="text-[var(--cw-text-faint)]">路径：</span>
                                      <span className="font-mono break-all text-[var(--cw-text)]">
                                        {eng.binaryPath}
                                      </span>
                                    </div>
                                  )}
                                  {eng.version && (
                                    <div>
                                      <span className="text-[var(--cw-text-faint)]">版本：</span>
                                      <span className="font-mono text-[var(--cw-text)]">
                                        {eng.version}
                                      </span>
                                    </div>
                                  )}
                                  {eng.defaultModel && (
                                    <div>
                                      <span className="text-[var(--cw-text-faint)]">默认模型：</span>
                                      <span className="font-mono text-[var(--cw-text)]">
                                        {eng.defaultModel}
                                      </span>
                                    </div>
                                  )}
                                  {eng.availableModels.length > 0 && (
                                    <div>
                                      <span className="text-[var(--cw-text-faint)]">
                                        可用模型（{eng.availableModels.length}）：
                                      </span>
                                      <span className="font-mono break-all text-[var(--cw-text)]">
                                        {eng.availableModels.slice(0, 8).join(', ')}
                                        {eng.availableModels.length > 8
                                          ? ` … 等 ${eng.availableModels.length} 个`
                                          : ''}
                                      </span>
                                    </div>
                                  )}
                                </div>
                              }
                            />
                          </div>

                          {(caps || eng.availableModels.length > 0 || (!isRemoteEngine && eng.type !== 'mock')) && (
                            <div className="mt-2 flex flex-wrap gap-1">
                              {(caps || []).map((cap) => (
                                <span
                                  key={cap}
                                  className="rounded-full border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-0.5 text-[10px] text-[var(--cw-text-muted)]"
                                >
                                  {cap}
                                </span>
                              ))}
                              {eng.availableModels.length > 0 && (
                                <span className="rounded-full bg-[var(--cw-card-soft)] px-2 py-0.5 text-[10px] text-[var(--cw-text-faint)]">
                                  {eng.availableModels.length} 个模型
                                </span>
                              )}
                              {!isRemoteEngine && eng.type !== 'mock' && (
                                <button
                                  type="button"
                                  disabled={refreshingEngineId === eng.id}
                                  onClick={() => void handleRefreshSingleEngine(eng)}
                                  title={`实时刷新 ${eng.name} 可用模型`}
                                  className="inline-flex items-center gap-1 rounded-full border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-0.5 text-[10px] text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)] disabled:cursor-wait"
                                >
                                  <RefreshCw
                                    className={`h-2.5 w-2.5 ${refreshingEngineId === eng.id ? 'animate-spin' : ''}`}
                                  />
                                  <span>{refreshingEngineId === eng.id ? '刷新中' : '刷新模型'}</span>
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>

                      {isCustom && !isRemoteEngine && (
                        <div className="flex shrink-0 items-center gap-1">
                          {confirmDeleteId === eng.id ? (
                            <>
                              <button
                                type="button"
                                disabled={deletingId === eng.id}
                                onClick={() => void handleDeleteEngine(eng)}
                                className="rounded-lg bg-rose-600 px-2 py-1 text-[10.5px] font-medium text-white hover:bg-rose-500 disabled:opacity-50"
                              >
                                {deletingId === eng.id ? '移除中...' : '确认移除'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="rounded-lg px-2 py-1 text-[10.5px] text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                title="修改备注名称"
                                onClick={() => {
                                  setRenamingId(eng.id);
                                  setRenameDraft(eng.name);
                                }}
                                className="rounded-lg p-1.5 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              {isApiProfile && (
                                <button
                                  type="button"
                                  title="更换此 CLI 分身的 API Key"
                                  onClick={() => openApiBarFor(eng)}
                                  className="rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]"
                                >
                                  换密钥
                                </button>
                              )}
                              <button
                                type="button"
                                title="移除该 CLI 配置"
                                onClick={() => setConfirmDeleteId(eng.id)}
                                className="rounded-lg p-1.5 text-[var(--cw-text-faint)] transition hover:bg-rose-500/12 hover:text-rose-500"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </div>

                    {eng.fixHint && eng.healthStatus !== 'ok' && (
                      <div className="mt-3 flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-500">
                        <Wrench className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{eng.fixHint}</span>
                      </div>
                    )}
                  </div>

                  {q && (
                    <div className="mt-3.5 flex items-center justify-between border-t border-[var(--cw-border)] pt-2.5 text-[11px] text-[var(--cw-text-muted)]">
                      <span>累计消耗（不含缓存）</span>
                      <span className="font-mono tabular-nums text-[var(--cw-text)]">
                        近 3h {(q.window3hUsedTokens / 1000).toFixed(1)}k · 近 7 天{' '}
                        {(q.window7dUsedTokens / 1000).toFixed(1)}k
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Hub / WorkerNode Topology */}
          <div className="cw-glass rounded-2xl p-5 text-xs">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Server className="h-4 w-4 text-emerald-500" />
                <span className="text-sm font-semibold">调度算力节点 (WorkerNodes)</span>
              </div>
              <div className="flex items-center gap-2">
                {peerWorkers.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setActiveNav('remote')}
                    className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-2.5 py-1 text-[11px] text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
                  >
                    已连 {peerWorkers.length} 节点 · 管理共享
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => openPairModal('cli')}
                  className="inline-flex items-center gap-1 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1 text-[11px] font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
                >
                  <Plus className="h-3 w-3" />
                  <span>借用算力</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {workers
                .filter((w) => w.kind === 'local')
                .map((w) => (
                  <div
                    key={w.id}
                    className="flex items-center justify-between rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/70 p-3"
                  >
                    <div className="flex items-center gap-2.5">
                      <Laptop className="h-4 w-4 text-emerald-500" />
                      <div className="flex items-center gap-1.5 font-medium text-[var(--cw-text)]">
                        <span>{w.name}</span>
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                        <InfoTooltip
                          label={`${w.name} 支持引擎`}
                          content={<span>支持引擎：{w.capabilities.join(' · ')}</span>}
                        />
                      </div>
                    </div>
                    <span className="shrink-0 whitespace-nowrap rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-medium text-emerald-500">
                      {w.status === 'busy' ? `运行中 (${w.activeRunCount})` : '在线待命'}
                    </span>
                  </div>
                ))}

              <button
                type="button"
                onClick={() => (peerWorkers.length > 0 ? setActiveNav('remote') : openPairModal('cli'))}
                className="flex items-center justify-between gap-2 rounded-xl border border-dashed border-[var(--cw-border-strong)] p-3 text-left text-[11.5px] text-[var(--cw-text-muted)] transition hover:border-[var(--cw-accent)] hover:text-[var(--cw-text)]"
              >
                <span className="flex items-center gap-2">
                  <Radio className="h-3.5 w-3.5 text-sky-400" />
                  <span>
                    {peerWorkers.length > 0
                      ? `已接入 ${peerWorkers.length} 台远端算力设备（前往远程与中继管理）`
                      : '借用好友或自己其他设备的 CLI'}
                  </span>
                </span>
                <Plus className="h-3.5 w-3.5 shrink-0" />
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Add Custom Generic CLI Modal */}
      {addingCli &&
        createPortal(
          <div
            onClick={(e) => {
              if (e.target === e.currentTarget) setAddingCli(false);
            }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
          >
            <form
              onSubmit={handleCreateCli}
              className="cw-popover cw-modal-pop w-full max-w-md rounded-2xl p-5 text-xs shadow-2xl"
            >
              <div className="mb-4 flex items-center justify-between">
                <h3 className="text-sm font-semibold">挂载第三方 / 自定义 CLI</h3>
                <button
                  type="button"
                  onClick={() => setAddingCli(false)}
                  className="rounded-lg p-1 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="space-y-3">
                <div>
                  <label className="mb-1 block text-[var(--cw-text-muted)]">
                    引擎唯一 ID（小写英文）
                  </label>
                  <input
                    required
                    value={newId}
                    onChange={(e) => setNewId(e.target.value)}
                    placeholder="opencode-cli"
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[var(--cw-text-muted)]">显示名称</label>
                  <input
                    required
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="OpenCode / Qwen CLI"
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 outline-none focus:border-[var(--cw-accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[var(--cw-text-muted)]">
                    可执行命令或脚本路径
                  </label>
                  <input
                    required
                    value={newBin}
                    onChange={(e) => setNewBin(e.target.value)}
                    placeholder="opencode 或 /usr/local/bin/my-agent"
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[var(--cw-text-muted)]">默认模型标识</label>
                  <input
                    value={newModel}
                    onChange={(e) => setNewModel(e.target.value)}
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[var(--cw-text-muted)]">
                    命令行参数模板（支持 {'{{cwd}} {{model}} {{effort}} {{prompt}}'}）
                  </label>
                  <input
                    value={newTemplate}
                    onChange={(e) => setNewTemplate(e.target.value)}
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                  />
                </div>
              </div>
              <div className="mt-5 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setAddingCli(false)}
                  className="rounded-xl px-3 py-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="rounded-xl bg-[var(--cw-text)] px-4 py-1.5 font-medium text-[var(--cw-bg)] hover:opacity-90"
                >
                  挂载并检测
                </button>
              </div>
            </form>
          </div>,
          document.body
        )}
    </div>
  );
};
