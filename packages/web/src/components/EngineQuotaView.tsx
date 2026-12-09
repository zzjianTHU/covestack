import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  GitBranch,
  KeyRound,
  Laptop,
  Link2,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Share2,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import type { EngineConfig, ExecNode, NodeProbeResult } from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';
import { EngineBrandIcon, resolveEngineVendor, type EngineVendorKey } from './ui/EngineBrandIcon';
import { GlassSelect } from './ui/GlassSelect';

const ENGINE_CAPABILITIES: Record<string, string[]> = {
  claude: ['订阅 CLI', 'MCP', '多轮会话续接'],
  gemini: ['MCP', '浏览器调试', '多模态'],
  codex: ['MCP', '沙箱执行', '代码审查'],
  api: ['HTTP 直连', '内置读写与终端工具', '多轮记忆'],
  catpaw: ['MCP', '多模型路由'],
  dsh: ['Shell 终端', '控制面 HTTP'],
};

const BUILTIN_IDS = new Set(['claude', 'codex', 'gemini', 'catpaw', 'dsh', 'mock']);

const SSH_INFO_HELPER_CMD =
  'echo "$(whoami)@$(ipconfig getifaddr en0 2>/dev/null || hostname -I 2>/dev/null | awk \'{print $1}\'):$(pwd)"';

function detectLiveKeyPreview(
  rawKey: string,
  rawUrl: string
): { vendor: EngineVendorKey; label: string } | null {
  const k = rawKey.trim().replace(/^Bearer\s+/i, '');
  const u = rawUrl.trim().toLowerCase();
  if (!k && !u) return null;
  if (/^sk-ant-/i.test(k) || u.includes('anthropic')) {
    return { vendor: 'claude', label: 'Claude' };
  }
  if (/^AIza[0-9A-Za-z_-]{6,}/.test(k) || u.includes('googleapis')) {
    return { vendor: 'gemini', label: 'Gemini' };
  }
  if (/^sk-or-/i.test(k) || u.includes('openrouter')) {
    return { vendor: 'openrouter', label: 'OpenRouter' };
  }
  if (u.includes('deepseek')) {
    return { vendor: 'deepseek', label: 'DeepSeek' };
  }
  if (u.includes('moonshot')) {
    return { vendor: 'kimi', label: 'Kimi' };
  }
  if (u.includes('dashscope')) {
    return { vendor: 'qwen', label: 'Qwen' };
  }
  if (/^sk-(?:proj|svcacct)-/i.test(k) || u.includes('openai.com')) {
    return { vendor: 'openai', label: 'OpenAI' };
  }
  if (u) {
    return { vendor: 'api', label: '自定义接口' };
  }
  return { vendor: 'api', label: '自动识别' };
}

const HEALTH_LABEL: Record<
  EngineConfig['healthStatus'],
  { label: string; tone: 'ready' | 'warn' | 'muted' | 'error' }
> = {
  ok: { label: '就绪', tone: 'ready' },
  missing: { label: '未安装', tone: 'muted' },
  broken: { label: '异常', tone: 'error' },
  signedout: { label: '待配密钥', tone: 'warn' },
  rate_limited: { label: '限流冷却', tone: 'warn' },
};

const NODE_STATUS_LABEL: Record<
  ExecNode['status'],
  { label: string; tone: 'ready' | 'warn' | 'error' }
> = {
  online: { label: '就绪', tone: 'ready' },
  degraded: { label: '待处理', tone: 'warn' },
  offline: { label: '离线', tone: 'error' },
};

function toneBadgeClass(tone: 'ready' | 'warn' | 'muted' | 'error'): string {
  switch (tone) {
    case 'ready':
      return 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400';
    case 'warn':
      return 'bg-amber-500/12 text-amber-600 dark:text-amber-400';
    case 'error':
      return 'bg-rose-500/12 text-rose-600 dark:text-rose-400';
    default:
      return 'bg-[var(--cw-card-soft)] text-[var(--cw-text-faint)]';
  }
}

function formatCompactPath(raw: string | null | undefined): string {
  if (!raw) return '默认工作区';
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const appMatch = trimmed.match(/\/Applications\/([^/]+\.app)\/.*\/([^/]+)$/);
  if (appMatch) {
    return `${appMatch[1]}/…/${appMatch[2]}`;
  }
  const parts = trimmed.split('/').filter(Boolean);
  if (parts.length <= 4) return trimmed;
  return `…/${parts.slice(-3).join('/')}`;
}

function formatCapabilityName(cap: string): string {
  if (cap === 'claude') return 'Claude Code';
  if (cap === 'codex') return 'Codex';
  if (cap === 'gemini') return 'Antigravity';
  if (cap === 'api') return 'API 直连';
  return cap;
}

function formatCleanVersion(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const match = raw.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/);
  if (match) return `v${match[0]}`;
  const cleaned = raw.replace(/\([^)]*\)/g, '').trim();
  return cleaned || null;
}

const CLI_LOGIN_COMMANDS: Record<string, string> = {
  claude: 'claude auth login',
  codex: 'codex login',
  gemini: 'agy auth login',
};

type RemoteModalTab = 'paste-link' | 'share-mine' | 'ssh-advanced';

export const EngineQuotaView: React.FC = () => {
  const {
    engines,
    quotas,
    nodes,
    activeProjectId,
    refreshEnginesAndQuota,
    refreshCollaboration,
    refreshRoles,
    openShareModal,
    setCoopModalOpen,
    setSetupWizardStep,
    showToast,
  } = useCoveStore();

  const [checking, setChecking] = useState(false);
  const [addingCli, setAddingCli] = useState(false);

  const [newId, setNewId] = useState('');
  const [newName, setNewName] = useState('');
  const [newBin, setNewBin] = useState('');
  const [newModel, setNewModel] = useState('default');
  const [newTemplate, setNewTemplate] = useState(
    '--cwd {{cwd}} --model {{model}} --prompt {{prompt}}'
  );

  // Inline Rename State for Multi-API / Peer / CLI Profile Cards
  const [renamingEngineId, setRenamingEngineId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  // Inline 1-Paste Direct API Auto-Connect State
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const relayUrlInputRef = useRef<HTMLInputElement | null>(null);
  const [inlineApiOpen, setInlineApiOpen] = useState(false);
  const [updatingApiEngine, setUpdatingApiEngine] = useState<EngineConfig | null>(null);
  const [inlineApiKey, setInlineApiKey] = useState('');
  const [inlineApiAlias, setInlineApiAlias] = useState('');
  const [showApiKeyPlain, setShowApiKeyPlain] = useState(false);
  const [showCustomRelay, setShowCustomRelay] = useState(false);
  const [inlineRelayUrl, setInlineRelayUrl] = useState('');
  const [connectingApi, setConnectingApi] = useState(false);
  const [inlineApiFeedback, setInlineApiFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  // Local CLI Multi-Account Subscription Clone State
  const [creatingProfileOpen, setCreatingProfileOpen] = useState(false);
  const [profileType, setProfileType] = useState<'claude' | 'codex' | 'gemini'>('claude');
  const [profileName, setProfileName] = useState('');
  const [creatingProfileBusy, setCreatingProfileBusy] = useState(false);

  // Friend Agent 1-Link + Tutorial + SSH Modal State
  const [remoteModalOpen, setRemoteModalOpen] = useState(false);
  const [remoteTab, setRemoteTab] = useState<RemoteModalTab>('paste-link');

  // Tab 1: Paste Friend's Invite Link
  const [inviteLinkInput, setInviteLinkInput] = useState('');
  const [inviteAliasInput, setInviteAliasInput] = useState('');
  const [connectingInvite, setConnectingInvite] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);

  // Tab 2: Generate My Shareable Invite Link
  const [shareEngineId, setShareEngineId] = useState('');
  const [shareAlias, setShareAlias] = useState('');
  const [shareUrl, setShareUrl] = useState('');
  const [shareRunLimit, setShareRunLimit] = useState(80);
  const [networkCandidates, setNetworkCandidates] = useState<
    Array<{ label: string; url: string; kind: 'tailscale' | 'lan' | 'local' }>
  >([]);
  const [hostBoundAll, setHostBoundAll] = useState(false);
  const [generatingInvite, setGeneratingInvite] = useState(false);
  const [generatedInviteLink, setGeneratedInviteLink] = useState('');
  const [copiedInviteLink, setCopiedInviteLink] = useState(false);

  // Tab 3: SSH Execution Node State
  const [sshGuideOpen, setSshGuideOpen] = useState(true);
  const [copiedSshHelper, setCopiedSshHelper] = useState(false);
  const [nodeName, setNodeName] = useState('');
  const [sshHost, setSshHost] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [maxConcurrency, setMaxConcurrency] = useState(1);
  const [probingDraft, setProbingDraft] = useState(false);
  const [draftProbe, setDraftProbe] = useState<NodeProbeResult | null>(null);
  const [probedSignature, setProbedSignature] = useState('');
  const [savingNode, setSavingNode] = useState(false);
  const [probingNodeId, setProbingNodeId] = useState<string | null>(null);
  const [copiedCliCmdId, setCopiedCliCmdId] = useState<string | null>(null);

  const quotaMap = new Map(quotas.map((q) => [q.engineId, q]));
  const apiEngines = engines.filter((e) => e.type === 'api');
  const cliEngines = engines.filter((e) => e.id !== 'mock' && e.type !== 'api');
  const readyCliEngines = cliEngines.filter((e) => e.healthStatus === 'ok');
  const pendingCliEngines = cliEngines
    .filter((e) => e.healthStatus !== 'ok')
    .sort((a, b) => {
      const rank = (s: EngineConfig['healthStatus']) =>
        s === 'signedout' ? 0 : s === 'rate_limited' || s === 'broken' ? 1 : 2;
      return rank(a.healthStatus) - rank(b.healthStatus);
    });

  const shareableEngines = engines.filter(
    (e) => e.id !== 'mock' && e.envVars?.COVE_PEER_AGENT !== '1'
  );

  useEffect(() => {
    if (!remoteModalOpen || remoteTab !== 'share-mine') return;
    if (!shareEngineId || !shareableEngines.some((e) => e.id === shareEngineId)) {
      const preferred =
        shareableEngines.find((e) => e.healthStatus === 'ok') || shareableEngines[0];
      if (preferred) {
        setShareEngineId(preferred.id);
      }
    }
    void api
      .getPeerNetworkHints()
      .then((res) => {
        setNetworkCandidates(res.candidates);
        setHostBoundAll(res.hostBoundAll);
        if (!shareUrl && res.candidates[0]?.url) {
          setShareUrl(res.candidates[0].url);
        }
      })
      .catch(() => {});
  }, [remoteModalOpen, remoteTab]);

  const currentDraftSignature = `${sshHost.trim()}::${repoPath.trim()}`;
  const canSaveNode =
    Boolean(nodeName.trim()) &&
    Boolean(sshHost.trim()) &&
    Boolean(repoPath.trim()) &&
    Boolean(draftProbe?.ok) &&
    probedSignature === currentDraftSignature;

  const openRemoteModal = (tab: RemoteModalTab = 'paste-link') => {
    setRemoteTab(tab);
    setInviteError(null);
    setDraftProbe(null);
    setProbedSignature('');
    setMaxConcurrency(1);
    setRemoteModalOpen(true);
  };

  const focusInlineApiInput = (targetEngine: EngineConfig | null = null) => {
    setUpdatingApiEngine(targetEngine);
    setInlineApiOpen(true);
    setInlineApiFeedback(null);
    if (targetEngine) {
      const existingBase = targetEngine.envVars?.COVE_API_BASE_URL || targetEngine.binaryPath || '';
      const isStandardOfficial =
        /api\.anthropic\.com|api\.openai\.com|api\.deepseek\.com|openrouter\.ai|generativelanguage\.googleapis\.com|api\.moonshot\.cn|dashscope\.aliyuncs\.com|api\.siliconflow\.cn|open\.bigmodel\.cn|api\.x\.ai|api\.groq\.com/i.test(
          existingBase
        );
      setInlineRelayUrl(isStandardOfficial ? '' : existingBase);
      setShowCustomRelay(!isStandardOfficial && Boolean(existingBase));
      setInlineApiAlias(targetEngine.name);
    } else {
      setInlineRelayUrl('');
      setShowCustomRelay(false);
      setInlineApiAlias('');
    }
    setInlineApiKey('');
    setTimeout(() => {
      apiKeyInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      apiKeyInputRef.current?.focus();
    }, 30);
  };

  const handleAutoConnectApi = async (e: React.FormEvent) => {
    e.preventDefault();
    if (connectingApi) return;

    // Allow updating just the remark name (alias) of an existing API card without re-pasting the secret key
    const hasKeyOrUrl = Boolean(inlineApiKey.trim() || (showCustomRelay && inlineRelayUrl.trim()));
    if (updatingApiEngine && !hasKeyOrUrl) {
      const nextAlias = inlineApiAlias.trim();
      if (!nextAlias) return;
      if (nextAlias === updatingApiEngine.name) {
        setUpdatingApiEngine(null);
        setInlineApiOpen(false);
        return;
      }
      setConnectingApi(true);
      try {
        await api.updateEngine(updatingApiEngine.id, { name: nextAlias });
        setInlineApiAlias('');
        setUpdatingApiEngine(null);
        setInlineApiOpen(false);
        setInlineApiFeedback(null);
        await refreshEnginesAndQuota();
        showToast(`已将备注名更新为「${nextAlias}」`);
      } catch (err) {
        setInlineApiFeedback({
          ok: false,
          message: err instanceof Error ? err.message : '保存备注名失败',
        });
      } finally {
        setConnectingApi(false);
      }
      return;
    }

    if (!hasKeyOrUrl) return;
    setConnectingApi(true);
    setInlineApiFeedback(null);
    try {
      const res = await api.autoConnectApiEngine({
        apiKey: inlineApiKey.trim() || 'local',
        baseUrl: showCustomRelay && inlineRelayUrl.trim() ? inlineRelayUrl.trim() : undefined,
        engineId: updatingApiEngine?.id,
        alias: inlineApiAlias.trim() || undefined,
      });
      if (!res.ok) {
        setInlineApiFeedback({ ok: false, message: res.message });
        if (res.needBaseUrl) {
          setShowCustomRelay(true);
          setTimeout(() => relayUrlInputRef.current?.focus(), 40);
        }
        return;
      }

      const savedLabel = res.engine?.name || inlineApiAlias.trim() || res.providerName || 'API';
      setInlineApiKey('');
      setInlineApiAlias('');
      setInlineRelayUrl('');
      setShowCustomRelay(false);
      setUpdatingApiEngine(null);
      setInlineApiOpen(false);
      setInlineApiFeedback(null);
      await refreshEnginesAndQuota();
      showToast(`已保存「${savedLabel}」· 可在对话模型下拉框中随时按轮次切换`);
    } catch (err) {
      setInlineApiFeedback({
        ok: false,
        message: err instanceof Error ? err.message : '自动连接失败，请检查网络或密钥',
      });
    } finally {
      setConnectingApi(false);
    }
  };

  const handleSaveRename = async (eng: EngineConfig) => {
    const next = renameDraft.trim();
    setRenamingEngineId(null);
    if (!next || next === eng.name) return;
    try {
      await api.updateEngine(eng.id, { name: next });
      await refreshEnginesAndQuota();
      showToast(`已重命名为「${next}」`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '重命名失败');
    }
  };

  const handleCreateCliProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingProfileBusy) return;
    const defaultLabel =
      profileType === 'claude'
        ? `Claude 订阅 ${cliEngines.filter((x) => x.type === 'claude').length + 1} 号`
        : profileType === 'codex'
          ? `Codex 订阅 ${cliEngines.filter((x) => x.type === 'codex').length + 1} 号`
          : `Gemini 订阅 ${cliEngines.filter((x) => x.type === 'gemini').length + 1} 号`;

    setCreatingProfileBusy(true);
    try {
      const res = await api.createCliProfile({
        type: profileType,
        name: profileName.trim() || defaultLabel,
      });
      setCreatingProfileOpen(false);
      setProfileName('');
      await refreshEnginesAndQuota();
      void navigator.clipboard?.writeText(res.loginCommand);
      showToast('已创建独立订阅分身并复制登录命令，在终端执行登录即可并存使用');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '创建订阅分身失败');
    } finally {
      setCreatingProfileBusy(false);
    }
  };

  const handleConnectInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inviteLinkInput.trim() || connectingInvite) return;
    setConnectingInvite(true);
    setInviteError(null);
    try {
      const res = await api.connectPeerInvite({
        inviteLink: inviteLinkInput.trim(),
        alias: inviteAliasInput.trim() || undefined,
      });
      setInviteLinkInput('');
      setInviteAliasInput('');
      setRemoteModalOpen(false);
      await refreshEnginesAndQuota();
      showToast(res.message);
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : '添加好友分享链接失败');
    } finally {
      setConnectingInvite(false);
    }
  };

  const handleGenerateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!shareEngineId || generatingInvite) return;
    setGeneratingInvite(true);
    try {
      const res = await api.createPeerInvite({
        engineId: shareEngineId,
        alias: shareAlias.trim() || undefined,
        publicUrl: shareUrl.trim() || undefined,
        dailyRunLimit: Math.max(1, shareRunLimit || 80),
      });
      setGeneratedInviteLink(res.inviteLink);
      void navigator.clipboard?.writeText(res.inviteLink);
      setCopiedInviteLink(true);
      setTimeout(() => setCopiedInviteLink(false), 2200);
      showToast('已生成专属分享链接并自动复制到剪贴板');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '生成分享链接失败');
    } finally {
      setGeneratingInvite(false);
    }
  };

  const handleDeleteCustomEngine = async (eng: EngineConfig) => {
    try {
      await api.deleteEngine(eng.id);
      await Promise.all([refreshEnginesAndQuota(), refreshRoles()]);
      showToast(`已移除引擎「${eng.name}」`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '移除引擎失败');
    }
  };

  const handleRecheck = async () => {
    setChecking(true);
    try {
      await api.checkEngines();
      await Promise.all([refreshEnginesAndQuota(), refreshCollaboration(activeProjectId)]);
      showToast('已刷新全部引擎与节点状态');
    } finally {
      setChecking(false);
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
      showToast('已挂载自定义 CLI');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '挂载失败');
    }
  };

  const handleProbeDraftNode = async () => {
    if (!sshHost.trim() || !repoPath.trim() || probingDraft) return;
    setProbingDraft(true);
    try {
      const probe = await api.probeDraftNode(activeProjectId, {
        name: nodeName.trim() || sshHost.trim(),
        kind: 'ssh',
        sshHost: sshHost.trim(),
        repoPath: repoPath.trim(),
        maxConcurrency: Math.max(1, maxConcurrency),
      });
      setDraftProbe(probe);
      setProbedSignature(currentDraftSignature);
      if (probe.ok) {
        showToast('远程节点连通与 CLI 登录态验证通过');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '探测远程节点失败');
    } finally {
      setProbingDraft(false);
    }
  };

  const handleSaveNode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSaveNode || savingNode) return;
    setSavingNode(true);
    try {
      await api.createNode(activeProjectId, {
        name: nodeName.trim(),
        kind: 'ssh',
        sshHost: sshHost.trim(),
        repoPath: repoPath.trim(),
        maxConcurrency: Math.max(1, maxConcurrency),
      });
      setRemoteModalOpen(false);
      setNodeName('');
      setSshHost('');
      setRepoPath('');
      setMaxConcurrency(1);
      setDraftProbe(null);
      setProbedSignature('');
      await refreshCollaboration(activeProjectId);
      showToast('已接入远程算力节点');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存节点失败');
    } finally {
      setSavingNode(false);
    }
  };

  const handleReprobeNode = async (nodeId: string) => {
    if (probingNodeId) return;
    setProbingNodeId(nodeId);
    try {
      const probe = await api.probeNode(nodeId);
      await refreshCollaboration(activeProjectId);
      showToast(probe.ok ? '节点已刷新' : `节点异常：${probe.message}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '重测节点失败');
    } finally {
      setProbingNodeId(null);
    }
  };

  const handleDeleteNode = async (node: ExecNode) => {
    try {
      await api.deleteNode(node.id);
      await refreshCollaboration(activeProjectId);
      showToast(`已移除节点「${node.name}」`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '节点使用中，暂无法移除');
    }
  };

  const renderInlineRenameTitle = (eng: EngineConfig, textClass: string) => {
    const canRename = !BUILTIN_IDS.has(eng.id);
    if (renamingEngineId === eng.id) {
      return (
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
              setRenamingEngineId(null);
            }
          }}
          className="w-40 rounded-md border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-1.5 py-0.5 text-[13px] font-semibold text-[var(--cw-text)] outline-none"
        />
      );
    }
    return (
      <span className="inline-flex min-w-0 items-center gap-1">
        <span
          onClick={() => {
            if (canRename) {
              setRenamingEngineId(eng.id);
              setRenameDraft(eng.name);
            }
          }}
          title={canRename ? '点击直接修改备注名' : undefined}
          className={`truncate ${textClass} ${canRename ? 'cursor-text hover:underline hover:decoration-dashed hover:underline-offset-4' : ''}`}
        >
          {eng.name}
        </span>
        {canRename && (
          <button
            type="button"
            title="修改备注名"
            onClick={() => {
              setRenamingEngineId(eng.id);
              setRenameDraft(eng.name);
            }}
            className="shrink-0 rounded p-0.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            <Pencil className="h-3 w-3" />
          </button>
        )}
      </span>
    );
  };

  return (
    <div className="flex h-full min-w-0 w-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--cw-border)] px-8 py-4">
        <div className="min-w-[240px]">
          <h1 className="text-[15px] font-semibold tracking-tight text-[var(--cw-text)]">
            引擎与节点
          </h1>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--cw-text-muted)]">
            保存多把 API 与多个订阅账号，在对话中按轮次自由切换模型
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleRecheck()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 text-[var(--cw-text-muted)] ${checking ? 'animate-spin' : ''}`}
            />
            <span>重新检测</span>
          </button>
          <button
            type="button"
            onClick={() => openShareModal({ tab: 'publish' })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
          >
            <Users className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
            <span>共享与凭证</span>
          </button>
          <button
            type="button"
            onClick={() => focusInlineApiInput(null)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
          >
            <KeyRound className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
            <span>添加直连 API</span>
          </button>
          <button
            type="button"
            onClick={() => setCoopModalOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--cw-text)] px-3.5 py-1.5 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90"
          >
            <Share2 className="h-3.5 w-3.5" />
            <span>联机与好友算力（免组网）</span>
          </button>
        </div>
      </header>

      <div className="min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-8 py-6">
        <div className="mx-auto min-w-0 max-w-4xl space-y-8">
          {/* Section 1: Multi-API Pool & Friend Shared Agents */}
          <section className="space-y-3">
            <div className="flex items-center justify-between px-1">
              <div className="flex flex-wrap items-baseline gap-2">
                <h2 className="text-[13px] font-semibold text-[var(--cw-text)]">
                  直连 API 与好友共享池
                </h2>
                <span className="text-xs text-[var(--cw-text-faint)]">
                  支持同一服务商并存多把 Key 与好友链接 Agent，互不覆盖，对话内随时切换
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                <button
                  type="button"
                  onClick={() => setCoopModalOpen(true)}
                  className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
                >
                  <Share2 className="h-3.5 w-3.5" />
                  <span>联机共享好友订阅 / API</span>
                </button>
                {apiEngines.length > 0 && !inlineApiOpen && (
                  <button
                    type="button"
                    onClick={() => focusInlineApiInput(null)}
                    className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>添加另一把 Key</span>
                  </button>
                )}
              </div>
            </div>

            {apiEngines.length > 0 && (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {apiEngines.map((eng) => {
                  const health = HEALTH_LABEL[eng.healthStatus] || HEALTH_LABEL.missing;
                  const q = quotaMap.get(eng.id);
                  const used3h = q ? (q.window3hUsedTokens / 1000).toFixed(1) : '0.0';
                  const used7d = q ? (q.window7dUsedTokens / 1000).toFixed(1) : '0.0';
                  const isPeer = eng.envVars?.COVE_PEER_AGENT === '1';
                  const keyHint = eng.envVars?.COVE_API_KEY_HINT;
                  const vendor = resolveEngineVendor({
                    id: eng.id,
                    type: eng.envVars?.COVE_PEER_ENGINE_TYPE || eng.type,
                    name: eng.name,
                    baseUrl: eng.envVars?.COVE_API_BASE_URL,
                  });

                  return (
                    <div
                      key={eng.id}
                      className="cw-glass group flex min-w-0 flex-col justify-between rounded-2xl p-4 text-xs transition hover:border-[var(--cw-border-strong)]"
                    >
                      <div className="space-y-2.5">
                        <div className="flex items-start justify-between gap-2.5">
                          <div className="flex min-w-0 flex-1 items-center gap-3">
                            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text)] shadow-2xs">
                              <EngineBrandIcon vendor={vendor} size={20} />
                            </div>

                            <div className="min-w-0 flex-1">
                              <div className="flex min-w-0 items-center gap-1.5">
                                {renderInlineRenameTitle(
                                  eng,
                                  'text-[13.5px] font-semibold tracking-tight text-[var(--cw-text)]'
                                )}
                                <span
                                  className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${toneBadgeClass(
                                    health.tone
                                  )}`}
                                >
                                  {health.label}
                                </span>
                                {isPeer && (
                                  <span className="shrink-0 rounded-md bg-blue-500/12 px-1.5 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400">
                                    好友共享
                                  </span>
                                )}
                              </div>
                              {!isPeer && keyHint && (
                                <div className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                                  {keyHint}
                                </div>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            {!isPeer &&
                              (() => {
                                const isNativeCliActive =
                                  Boolean(eng.version && eng.version.includes('原生 Harness')) ||
                                  eng.envVars?.COVE_API_HARNESS === 'native_cli';
                                return (
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      const nextMode = isNativeCliActive ? 'builtin' : 'native_cli';
                                      try {
                                        await api.updateEngine(eng.id, {
                                          envVars: {
                                            ...(eng.envVars || {}),
                                            COVE_API_HARNESS: nextMode,
                                          },
                                        });
                                        await refreshEnginesAndQuota();
                                        showToast(
                                          nextMode === 'native_cli'
                                            ? '已开启借壳本机原生 CLI Harness（不与本机订阅登录冲突）'
                                            : '已切换为内置 HTTP 直连模式'
                                        );
                                      } catch (err) {
                                        showToast(
                                          err instanceof Error ? err.message : '切换 Harness 模式失败'
                                        );
                                      }
                                    }}
                                    title="一键切换借壳本机 Claude/Codex 原生 CLI Harness 或内置 HTTP 直连"
                                    className={`rounded-lg border px-2 py-1 text-[10.5px] font-medium transition ${
                                      isNativeCliActive
                                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                                        : 'border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text-muted)] hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]'
                                    }`}
                                  >
                                    {isNativeCliActive ? '原生 CLI' : 'HTTP 直连'}
                                  </button>
                                );
                              })()}
                            {!isPeer && (
                              <button
                                type="button"
                                onClick={() => focusInlineApiInput(eng)}
                                title="粘贴新密钥并刷新可用模型"
                                className="rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]"
                              >
                                换密钥
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleDeleteCustomEngine(eng)}
                              title={isPeer ? '移除好友共享 Agent' : '移除该 API 连接'}
                              className="rounded-lg p-1.5 text-[var(--cw-text-faint)] transition hover:bg-rose-500/12 hover:text-rose-500"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        <div
                          title={`默认模型：${eng.defaultModel}`}
                          className="flex min-w-0 items-center justify-between gap-2 rounded-xl bg-[var(--cw-card-soft)] px-2.5 py-1.5 text-[11px]"
                        >
                          <div className="flex min-w-0 items-center gap-1.5 text-[var(--cw-text-muted)]">
                            <span className="shrink-0 text-[var(--cw-text-faint)]">默认</span>
                            <span className="truncate font-mono font-medium text-[var(--cw-text)]">
                              {eng.defaultModel}
                            </span>
                          </div>
                          <span className="shrink-0 text-[10.5px] text-[var(--cw-text-faint)]">
                            {eng.availableModels.length} 个模型
                          </span>
                        </div>
                      </div>

                      <div className="mt-3.5 flex items-center justify-between gap-2 border-t border-[var(--cw-border)] pt-2.5 text-[11px]">
                        <span
                          title={
                            eng.envVars?.COVE_PEER_HOST ||
                            eng.envVars?.COVE_API_BASE_URL ||
                            eng.binaryPath
                          }
                          className="truncate font-mono text-[10.5px] text-[var(--cw-text-faint)]"
                        >
                          {isPeer
                            ? `远端推理 · ${eng.envVars?.COVE_PEER_HOST || '好友节点'}`
                            : eng.envVars?.COVE_API_BASE_URL || eng.binaryPath}
                        </span>
                        <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-[var(--cw-text-faint)]">
                          3h {used3h}k · 7d {used7d}k
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {(apiEngines.length === 0 || inlineApiOpen) &&
              (() => {
                const livePreview = detectLiveKeyPreview(inlineApiKey, inlineRelayUrl);
                return (
                  <form
                    onSubmit={handleAutoConnectApi}
                    className="cw-glass space-y-2.5 rounded-2xl p-4 text-xs"
                  >
                    {updatingApiEngine && (
                      <div className="flex items-center justify-between text-[11.5px] text-[var(--cw-text-muted)]">
                        <span>
                          正在更新 <strong className="text-[var(--cw-text)]">{updatingApiEngine.name}</strong> 的密钥并重新拉取可用模型
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setUpdatingApiEngine(null);
                            setInlineApiOpen(false);
                            setInlineApiFeedback(null);
                          }}
                          className="text-[var(--cw-text-faint)] hover:text-[var(--cw-text)]"
                        >
                          取消
                        </button>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="flex min-w-[260px] flex-1 items-center gap-2.5 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3.5 py-2 transition focus-within:border-[var(--cw-text)]">
                        {livePreview ? (
                          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-[var(--cw-card-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--cw-text)]">
                            <EngineBrandIcon vendor={livePreview.vendor} size={13} />
                            <span>{livePreview.label}</span>
                          </span>
                        ) : (
                          <KeyRound className="h-4 w-4 shrink-0 text-[var(--cw-text-faint)]" />
                        )}

                        <input
                          ref={apiKeyInputRef}
                          type={showApiKeyPlain ? 'text' : 'password'}
                          autoComplete="off"
                          spellCheck={false}
                          disabled={connectingApi}
                          value={inlineApiKey}
                          onChange={(e) => {
                            setInlineApiKey(e.target.value);
                            if (inlineApiFeedback) setInlineApiFeedback(null);
                          }}
                          placeholder="粘贴 API Key 一键自动连接（Claude / OpenAI / Gemini / DeepSeek / OpenRouter…）"
                          className="min-w-0 flex-1 bg-transparent font-mono text-[12.5px] text-[var(--cw-text)] outline-none placeholder:font-sans placeholder:text-[var(--cw-text-faint)]"
                        />

                        {inlineApiKey && (
                          <button
                            type="button"
                            tabIndex={-1}
                            onClick={() => setShowApiKeyPlain((v) => !v)}
                            title={showApiKeyPlain ? '隐藏密钥' : '查看密钥'}
                            className="shrink-0 rounded p-1 text-[var(--cw-text-faint)] transition hover:text-[var(--cw-text)]"
                          >
                            {showApiKeyPlain ? (
                              <EyeOff className="h-3.5 w-3.5" />
                            ) : (
                              <Eye className="h-3.5 w-3.5" />
                            )}
                          </button>
                        )}
                      </div>

                      <input
                        type="text"
                        disabled={connectingApi}
                        value={inlineApiAlias}
                        onChange={(e) => setInlineApiAlias(e.target.value)}
                        placeholder="备注名（选填，如主力号）"
                        className="w-48 shrink-0 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-2 text-xs text-[var(--cw-text)] outline-none transition focus:border-[var(--cw-text)] placeholder:text-[var(--cw-text-faint)]"
                      />

                      {(() => {
                        const hasKeyOrUrl = Boolean(
                          inlineApiKey.trim() || (showCustomRelay && inlineRelayUrl.trim())
                        );
                        const aliasOnlyChanged = Boolean(
                          updatingApiEngine &&
                            !hasKeyOrUrl &&
                            inlineApiAlias.trim() &&
                            inlineApiAlias.trim() !== updatingApiEngine.name
                        );
                        const canSubmit = !connectingApi && (hasKeyOrUrl || aliasOnlyChanged);
                        return (
                          <button
                            type="submit"
                            disabled={!canSubmit}
                            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--cw-text)] px-4 py-2 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-35"
                          >
                            {connectingApi && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                            <span>
                              {connectingApi
                                ? '处理中…'
                                : aliasOnlyChanged
                                  ? '保存备注'
                                  : updatingApiEngine
                                    ? '更新并连接'
                                    : '连接'}
                            </span>
                          </button>
                        );
                      })()}

                      {apiEngines.length > 0 && !updatingApiEngine && (
                        <button
                          type="button"
                          onClick={() => {
                            setInlineApiOpen(false);
                            setInlineApiFeedback(null);
                          }}
                          className="shrink-0 rounded-xl px-2.5 py-2 text-xs text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                        >
                          收起
                        </button>
                      )}
                    </div>

                    {showCustomRelay && (
                      <div className="flex items-center gap-2 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-3.5 py-2">
                        <span className="shrink-0 text-[11px] font-medium text-[var(--cw-text-muted)]">
                          中转 / 本地地址
                        </span>
                        <input
                          ref={relayUrlInputRef}
                          type="text"
                          spellCheck={false}
                          disabled={connectingApi}
                          value={inlineRelayUrl}
                          onChange={(e) => {
                            setInlineRelayUrl(e.target.value);
                            if (inlineApiFeedback) setInlineApiFeedback(null);
                          }}
                          placeholder="https://api.your-relay.com/v1 或 http://127.0.0.1:11434/v1（官方 Key 留空即可）"
                          className="min-w-0 flex-1 bg-transparent font-mono text-xs text-[var(--cw-text)] outline-none placeholder:font-sans placeholder:text-[var(--cw-text-faint)]"
                        />
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 px-0.5 text-[11px] text-[var(--cw-text-faint)]">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span className="inline-flex items-center gap-1">
                          <EngineBrandIcon vendor="claude" size={12} />
                          <span>Claude</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <EngineBrandIcon vendor="openai" size={12} />
                          <span>OpenAI</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <EngineBrandIcon vendor="gemini" size={12} />
                          <span>Gemini</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <EngineBrandIcon vendor="deepseek" size={12} />
                          <span>DeepSeek</span>
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <EngineBrandIcon vendor="openrouter" size={12} />
                          <span>OpenRouter</span>
                        </span>
                        <span>· 可重复添加多把同厂商 Key，密钥本地脱敏保存</span>
                      </div>

                      <button
                        type="button"
                        onClick={() => setShowCustomRelay((v) => !v)}
                        className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
                      >
                        <span>{showCustomRelay ? '收起中转地址' : '第三方中转地址 (可选)'}</span>
                        {showCustomRelay ? (
                          <ChevronUp className="h-3 w-3" />
                        ) : (
                          <ChevronDown className="h-3 w-3" />
                        )}
                      </button>
                    </div>

                    {inlineApiFeedback && (
                      <div
                        className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-[11.5px] ${
                          inlineApiFeedback.ok
                            ? 'border-emerald-500/30 bg-emerald-500/8 text-emerald-600 dark:text-emerald-400'
                            : 'border-rose-500/30 bg-rose-500/8 text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {inlineApiFeedback.ok ? (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                        ) : (
                          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                        )}
                        <span>{inlineApiFeedback.message}</span>
                      </div>
                    )}
                  </form>
                );
              })()}
          </section>

          {/* Section 2: Execution Nodes (macOS System Settings Inset Group) */}
          <section className="space-y-2.5">
            <div className="flex items-center justify-between px-1">
              <div className="flex items-baseline gap-2">
                <h2 className="text-[13px] font-semibold text-[var(--cw-text)]">算力节点</h2>
                <span className="text-xs text-[var(--cw-text-faint)]">
                  {nodes.length} 台机器 · 在独立 Git Worktree 中执行与同步改动
                </span>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => openRemoteModal('ssh-advanced')}
                  className="inline-flex items-center gap-1 text-xs text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
                >
                  <Server className="h-3.5 w-3.5" />
                  <span>添加 SSH 远程机器</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSetupWizardStep(1)}
                  className="text-xs text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
                >
                  环境配置向导
                </button>
              </div>
            </div>

            <div className="cw-glass divide-y divide-[var(--cw-border)] overflow-hidden rounded-2xl">
              {nodes.map((node) => {
                const statusInfo = NODE_STATUS_LABEL[node.status] || NODE_STATUS_LABEL.offline;
                const isProbing = probingNodeId === node.id;
                const isBusy = node.activeRunCount > 0;
                const fullLocation =
                  node.kind === 'ssh'
                    ? `${node.sshHost}:${node.repoPath}`
                    : node.repoPath || '本机当前仓库';

                return (
                  <div
                    key={node.id}
                    className="flex items-center justify-between gap-4 px-5 py-3.5 text-xs transition hover:bg-[var(--cw-surface-hover)]/45"
                  >
                    <div className="flex min-w-0 items-center gap-3.5">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]">
                        {node.kind === 'local' ? (
                          <Laptop className="h-4 w-4" strokeWidth={1.75} />
                        ) : (
                          <Server className="h-4 w-4" strokeWidth={1.75} />
                        )}
                      </div>

                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-[13.5px] font-medium text-[var(--cw-text)]">
                            {node.name}
                          </span>
                          <span
                            className={`rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${toneBadgeClass(
                              isBusy ? 'ready' : statusInfo.tone
                            )}`}
                          >
                            {isBusy
                              ? `运行中 ${node.activeRunCount}/${node.maxConcurrency}`
                              : statusInfo.label}
                          </span>
                          {node.kind === 'ssh' && (
                            <span className="rounded-md border border-[var(--cw-border)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--cw-text-muted)]">
                              SSH
                            </span>
                          )}
                        </div>

                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--cw-text-muted)]">
                          <span className="inline-flex items-center gap-1 font-mono">
                            <GitBranch className="h-3 w-3 text-[var(--cw-text-faint)]" />
                            <span>{node.branch || 'main'}</span>
                            {node.headSha && (
                              <span className="text-[var(--cw-text-faint)]">
                                @{node.headSha.slice(0, 7)}
                              </span>
                            )}
                          </span>
                          <span className="text-[var(--cw-text-faint)]">·</span>
                          <span
                            title={fullLocation}
                            className="max-w-[320px] truncate font-mono text-[var(--cw-text-faint)]"
                          >
                            {node.kind === 'ssh'
                              ? `${node.sshHost} · ${formatCompactPath(node.repoPath)}`
                              : formatCompactPath(node.repoPath)}
                          </span>
                          <span className="text-[var(--cw-text-faint)]">·</span>
                          <span className="text-[var(--cw-text-faint)]">
                            并发 {node.maxConcurrency}
                          </span>
                        </div>

                        {node.lastProbe && !node.lastProbe.ok && (
                          <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-rose-500">
                            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                            <span>{node.lastProbe.message}</span>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {node.capabilities.length > 0 && (
                        <div className="flex flex-wrap items-center justify-end gap-1">
                          {node.capabilities.map((cap) => (
                            <span
                              key={cap}
                              className="rounded-md border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--cw-text-muted)]"
                            >
                              {formatCapabilityName(cap)}
                            </span>
                          ))}
                        </div>
                      )}

                      <div className="flex items-center gap-0.5 pl-1">
                        {node.kind === 'local' && (
                          <button
                            type="button"
                            onClick={() => openRemoteModal('share-mine')}
                            title="生成我的 Agent 分享链接发给朋友"
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]"
                          >
                            <Share2 className="h-3 w-3" />
                            <span>分享给好友</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={isProbing}
                          onClick={() => void handleReprobeNode(node.id)}
                          title="重新探测节点连通与 CLI 登录态"
                          className="rounded-lg p-1.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                        >
                          <RefreshCw className={`h-3.5 w-3.5 ${isProbing ? 'animate-spin' : ''}`} />
                        </button>
                        {node.kind === 'ssh' && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleDeleteNode(node)}
                            title={isBusy ? '节点有活跃任务，暂不可移除' : '移除节点'}
                            className="rounded-lg p-1.5 text-[var(--cw-text-faint)] transition hover:bg-rose-500/12 hover:text-rose-500 disabled:opacity-35"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Section 3: Local CLI Engines + Multi-Account Subscription Clones */}
          <section className="space-y-3">
            <div className="flex items-center justify-between px-1">
              <div className="flex flex-wrap items-baseline gap-2">
                <h2 className="text-[13px] font-semibold text-[var(--cw-text)]">本机 CLI 引擎</h2>
                <span className="text-xs text-[var(--cw-text-faint)]">
                  已就绪 {readyCliEngines.length} / {cliEngines.length} · 支持新建独立分身同时登录多个订阅账号
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-3">
                <button
                  type="button"
                  onClick={() => setCreatingProfileOpen((v) => !v)}
                  className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
                >
                  <UserPlus className="h-3.5 w-3.5" />
                  <span>新建订阅账号分身</span>
                </button>
                <button
                  type="button"
                  onClick={() => setAddingCli(true)}
                  className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>挂载自定义 CLI</span>
                </button>
              </div>
            </div>

            {creatingProfileOpen && (
              <form
                onSubmit={handleCreateCliProfile}
                className="cw-glass flex flex-wrap items-center justify-between gap-2.5 rounded-2xl p-3.5 text-xs"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { id: 'claude', label: 'Claude Code 新账号', vendor: 'claude' as const },
                      { id: 'codex', label: 'Codex 新账号', vendor: 'codex' as const },
                      { id: 'gemini', label: 'Antigravity / Gemini 新账号', vendor: 'antigravity' as const },
                    ] as const
                  ).map((opt) => {
                    const active = profileType === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setProfileType(opt.id)}
                        className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                          active
                            ? 'border-[var(--cw-text)] bg-[var(--cw-text)] text-[var(--cw-bg)]'
                            : 'border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                        }`}
                      >
                        <EngineBrandIcon vendor={opt.vendor} size={13} />
                        <span>{opt.label}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="flex flex-1 items-center justify-end gap-2">
                  <input
                    type="text"
                    value={profileName}
                    onChange={(e) => setProfileName(e.target.value)}
                    placeholder="账号备注（选填，如 Claude 团队订阅）"
                    className="min-w-[180px] flex-1 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs text-[var(--cw-text)] outline-none focus:border-[var(--cw-border-strong)]"
                  />
                  <button
                    type="submit"
                    disabled={creatingProfileBusy}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--cw-text)] px-3.5 py-1.5 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-40"
                  >
                    {creatingProfileBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <span>创建独立分身</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setCreatingProfileOpen(false)}
                    className="rounded-xl px-2 py-1.5 text-xs text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                  >
                    取消
                  </button>
                </div>
              </form>
            )}

            {readyCliEngines.length > 0 && (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {readyCliEngines.map((eng) => {
                  const vendor = resolveEngineVendor({
                    id: eng.id,
                    type: eng.type,
                    name: eng.name,
                    baseUrl: eng.binaryPath,
                  });
                  const cleanVer = formatCleanVersion(eng.version);
                  const q = quotaMap.get(eng.id);
                  const used3h = q ? (q.window3hUsedTokens / 1000).toFixed(1) : '0.0';
                  const used7d = q ? (q.window7dUsedTokens / 1000).toFixed(1) : '0.0';
                  const caps = ENGINE_CAPABILITIES[eng.id] || ENGINE_CAPABILITIES[eng.type] || [];
                  const isRemovable = !BUILTIN_IDS.has(eng.id);
                  const isProfileClone = Boolean(eng.envVars?.COVE_PROFILE_DIR);

                  return (
                    <div
                      key={eng.id}
                      className="cw-glass group flex min-w-0 flex-col justify-between rounded-2xl p-4 text-xs transition hover:border-[var(--cw-border-strong)]"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex min-w-0 items-start gap-3">
                          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text)] shadow-2xs">
                            <EngineBrandIcon vendor={vendor} size={22} />
                          </div>

                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {renderInlineRenameTitle(
                                eng,
                                'text-[13.5px] font-semibold tracking-tight text-[var(--cw-text)]'
                              )}
                              <span
                                className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${toneBadgeClass(
                                  'ready'
                                )}`}
                              >
                                就绪
                              </span>
                              {isProfileClone && (
                                <span className="shrink-0 rounded-md bg-[var(--cw-card-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--cw-text-muted)]">
                                  订阅分身
                                </span>
                              )}
                              {cleanVer && (
                                <span className="font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                                  {cleanVer}
                                </span>
                              )}
                            </div>

                            <div className="mt-1 flex items-center gap-1.5 truncate text-[11px] text-[var(--cw-text-muted)]">
                              <span className="truncate font-mono text-[var(--cw-text-muted)]">
                                默认 {eng.defaultModel}
                              </span>
                              <span className="text-[var(--cw-text-faint)]">·</span>
                              <span
                                title={eng.binaryPath}
                                className="truncate font-mono text-[var(--cw-text-faint)]"
                              >
                                {formatCompactPath(eng.binaryPath)}
                              </span>
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setShareEngineId(eng.id);
                              openRemoteModal('share-mine');
                            }}
                            title="生成该引擎的一键分享链接发给朋友"
                            className="rounded-lg p-1.5 text-[var(--cw-text-faint)] opacity-0 transition group-hover:opacity-100 hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                          >
                            <Share2 className="h-3.5 w-3.5" />
                          </button>
                          {isRemovable && (
                            <button
                              type="button"
                              onClick={() => void handleDeleteCustomEngine(eng)}
                              title="移除该 CLI 分身"
                              className="rounded-lg p-1.5 text-[var(--cw-text-faint)] opacity-0 transition group-hover:opacity-100 hover:bg-rose-500/12 hover:text-rose-500"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="mt-3.5 flex items-center justify-between gap-2 border-t border-[var(--cw-border)] pt-2.5 text-[11px]">
                        <div className="flex min-w-0 flex-wrap items-center gap-1">
                          {caps.slice(0, 3).map((cap) => (
                            <span
                              key={cap}
                              className="rounded-md bg-[var(--cw-card-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--cw-text-muted)]"
                            >
                              {cap}
                            </span>
                          ))}
                        </div>

                        <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-[var(--cw-text-faint)]">
                          3h {used3h}k · 7d {used7d}k
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {pendingCliEngines.length > 0 && (
              <div className="space-y-2 pt-1">
                <div className="flex items-center justify-between px-1">
                  <span className="text-[11.5px] font-medium text-[var(--cw-text-faint)]">
                    待登录或未安装 ({pendingCliEngines.length})
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                  {pendingCliEngines.map((eng) => {
                    const vendor = resolveEngineVendor({
                      id: eng.id,
                      type: eng.type,
                      name: eng.name,
                      baseUrl: eng.binaryPath,
                    });
                    const rawHealth = HEALTH_LABEL[eng.healthStatus] || HEALTH_LABEL.missing;
                    const health =
                      eng.healthStatus === 'signedout'
                        ? { label: '未登录', tone: 'warn' as const }
                        : rawHealth;
                    const cleanVer = formatCleanVersion(eng.version);
                    const loginCmd =
                      eng.healthStatus === 'signedout'
                        ? eng.envVars?.COVE_LOGIN_CMD ||
                          CLI_LOGIN_COMMANDS[eng.id] ||
                          CLI_LOGIN_COMMANDS[eng.type]
                        : undefined;
                    const isRemovable = !BUILTIN_IDS.has(eng.id);
                    const isProfileClone = Boolean(eng.envVars?.COVE_PROFILE_DIR);

                    return (
                      <div
                        key={eng.id}
                        className="group flex min-w-0 flex-col justify-between gap-2.5 rounded-2xl border border-dashed border-[var(--cw-border-strong)] bg-[var(--cw-card-soft)]/50 p-3.5 text-xs transition hover:bg-[var(--cw-surface)]/80"
                      >
                        <div className="flex items-center justify-between gap-2.5">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text)] shadow-2xs">
                              <EngineBrandIcon vendor={vendor} size={19} />
                            </div>

                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {renderInlineRenameTitle(
                                  eng,
                                  'text-[13px] font-medium text-[var(--cw-text)]/85'
                                )}
                                <span
                                  className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${toneBadgeClass(
                                    health.tone
                                  )}`}
                                >
                                  {health.label}
                                </span>
                                {isProfileClone && (
                                  <span className="shrink-0 rounded-md bg-[var(--cw-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--cw-text-muted)]">
                                    独立分身
                                  </span>
                                )}
                                {cleanVer && (
                                  <span className="font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                                    {cleanVer}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {loginCmd ? (
                              <button
                                type="button"
                                onClick={() => {
                                  void navigator.clipboard?.writeText(loginCmd);
                                  setCopiedCliCmdId(eng.id);
                                  showToast('已复制登录命令，在终端执行后点击重新检测即可启用');
                                  setTimeout(() => setCopiedCliCmdId(null), 1800);
                                }}
                                className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
                              >
                                {copiedCliCmdId === eng.id ? (
                                  <Check className="h-3 w-3 text-emerald-500" />
                                ) : (
                                  <Copy className="h-3 w-3 text-[var(--cw-text-muted)]" />
                                )}
                                <span>
                                  {copiedCliCmdId === eng.id
                                    ? '已复制'
                                    : isProfileClone
                                      ? '复制分身登录命令'
                                      : '复制登录命令'}
                                </span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setSetupWizardStep(1)}
                                className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-text-muted)] transition hover:border-[var(--cw-border-strong)] hover:text-[var(--cw-text)]"
                              >
                                <span>配置指引</span>
                                <ArrowUpRight className="h-3 w-3" />
                              </button>
                            )}

                            {isRemovable && (
                              <button
                                type="button"
                                onClick={() => void handleDeleteCustomEngine(eng)}
                                title="移除自定义 CLI"
                                className="rounded-lg p-1.5 text-[var(--cw-text-faint)] transition hover:bg-rose-500/12 hover:text-rose-500"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </div>

                        <div
                          title={loginCmd || eng.binaryPath}
                          className="min-w-0 max-w-full overflow-hidden truncate text-[11px] text-[var(--cw-text-faint)]"
                        >
                          {loginCmd ? (
                            <>
                              在终端运行{' '}
                              <code className="inline-block max-w-[240px] truncate align-bottom rounded bg-[var(--cw-surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--cw-text-muted)]">
                                {isProfileClone ? `${eng.type} 分身登录命令（点右上复制）` : loginCmd}
                              </code>{' '}
                              {isProfileClone ? '与主账号完全隔离' : '完成授权'}
                            </>
                          ) : (
                            eng.fixHint ||
                            `未检测到 ${formatCompactPath(eng.binaryPath)}，按需安装或挂载路径`
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>
        </div>
      </div>

      {/* Unified Friend Agent 1-Link + Beginner Tutorial + SSH Modal */}
      {remoteModalOpen && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) setRemoteModalOpen(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm"
        >
          <div className="cw-popover cw-modal-pop max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl p-6 text-xs">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h3 className="text-[15px] font-semibold tracking-tight text-[var(--cw-text)]">
                  连接好友 Agent 与远程节点
                </h3>
                <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--cw-text-muted)]">
                  推荐直接用「一条分享链接」添加好友托管的 Claude / Codex / API，无需配置复杂 SSH，代码留在你本机修改
                </p>
              </div>
              <button
                type="button"
                onClick={() => setRemoteModalOpen(false)}
                className="rounded-lg p-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* 3-Tab Apple Segmented Switcher */}
            <div className="mb-5 grid grid-cols-3 gap-1 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] p-1">
              {(
                [
                  { id: 'paste-link', label: '粘贴好友分享链接', tag: '推荐' },
                  { id: 'share-mine', label: '生成我的分享链接' },
                  { id: 'ssh-advanced', label: '高级：SSH 远程机器' },
                ] as const
              ).map((tab) => {
                const active = remoteTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setRemoteTab(tab.id)}
                    className={`flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-[11.5px] font-medium transition ${
                      active
                        ? 'bg-[var(--cw-surface)] text-[var(--cw-text)] shadow-xs'
                        : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                    }`}
                  >
                    <span className="truncate">{tab.label}</span>
                    {'tag' in tab && tab.tag && (
                      <span className="shrink-0 rounded bg-emerald-500/14 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                        {tab.tag}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* TAB 1: PASTE FRIEND INVITE LINK (ZERO SSH) */}
            {remoteTab === 'paste-link' && (
              <form onSubmit={handleConnectInvite} className="space-y-4">
                <div className="rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/65 p-4">
                  <div className="mb-2.5 text-xs font-semibold text-[var(--cw-text)]">
                    三步看懂：怎么直接借用朋友的海外 Claude / Codex 订阅
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3">
                      <div className="text-[11px] font-semibold text-[var(--cw-text)]">
                        第一步 · 朋友生成链接
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-[var(--cw-text-muted)]">
                        让朋友在他的 CoveStack 点上方「生成我的分享链接」，选好已登录的 Claude 发给你
                      </p>
                    </div>
                    <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3">
                      <div className="text-[11px] font-semibold text-[var(--cw-text)]">
                        第二步 · 粘贴到下方
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-[var(--cw-text-muted)]">
                        不用装 SSH、不用传代码仓库，把 <code className="font-mono">cove://agent/...</code> 粘贴进来点添加即可
                      </p>
                    </div>
                    <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3">
                      <div className="text-[11px] font-semibold text-[var(--cw-text)]">
                        第三步 · 对话随时切换
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-[var(--cw-text-muted)]">
                        回到聊天输入框左下角模型菜单，随时切到朋友的 Agent 直接改你本机代码
                      </p>
                    </div>
                  </div>
                </div>

                <div>
                  <label className="mb-1.5 block font-medium text-[var(--cw-text-muted)]">
                    好友发来的 Agent 分享链接
                  </label>
                  <input
                    required
                    autoFocus
                    spellCheck={false}
                    value={inviteLinkInput}
                    onChange={(e) => {
                      setInviteLinkInput(e.target.value);
                      if (inviteError) setInviteError(null);
                    }}
                    placeholder="cove://agent/eyJ2IjoxLCJ1cmwiOi..."
                    className="w-full rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3.5 py-2.5 font-mono text-xs text-[var(--cw-text)] outline-none focus:border-[var(--cw-text)]"
                  />
                </div>

                <div>
                  <label className="mb-1.5 block font-medium text-[var(--cw-text-muted)]">
                    本地显示备注（选填）
                  </label>
                  <input
                    type="text"
                    value={inviteAliasInput}
                    onChange={(e) => setInviteAliasInput(e.target.value)}
                    placeholder="留空默认显示为「好友共享」，也可填好友备注"
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3.5 py-2 text-xs text-[var(--cw-text)] outline-none focus:border-[var(--cw-border-strong)]"
                  />
                </div>

                {inviteError && (
                  <div className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/8 p-3 text-[11.5px] text-rose-600 dark:text-rose-400">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>{inviteError}</span>
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setRemoteModalOpen(false)}
                    className="rounded-xl px-3.5 py-2 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={!inviteLinkInput.trim() || connectingInvite}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--cw-text)] px-4 py-2 font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-35"
                  >
                    {connectingInvite && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <span>{connectingInvite ? '正在验证并连接…' : '一键添加好友 Agent'}</span>
                  </button>
                </div>
              </form>
            )}

            {/* TAB 2: GENERATE MY SHARE LINK */}
            {remoteTab === 'share-mine' && (
              <form onSubmit={handleGenerateInvite} className="space-y-4">
                <div className="rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/65 p-3.5 text-[11.5px] leading-relaxed text-[var(--cw-text-muted)]">
                  将你本机已就绪的订阅 CLI（如海外 Claude Code / Codex）或 API 打包成专属链接发给好友。好友只借用模型推理能力修改他自己电脑上的文件，不会改动你本机仓库，也不会暴露你的原始密钥。
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1.5 block font-medium text-[var(--cw-text-muted)]">
                      选择要分享的本机引擎
                    </label>
                    <GlassSelect
                      value={shareEngineId}
                      onChange={setShareEngineId}
                      options={shareableEngines.map((eng) => ({
                        value: eng.id,
                        label: `${eng.name} (${eng.healthStatus === 'ok' ? '已就绪' : '待登录/未就绪'})`,
                      }))}
                    />
                  </div>

                  <div>
                    <label className="mb-1.5 block font-medium text-[var(--cw-text-muted)]">
                      给好友看到的名称（选填）
                    </label>
                    <input
                      type="text"
                      value={shareAlias}
                      onChange={(e) => setShareAlias(e.target.value)}
                      placeholder="留空默认为「好友共享」"
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 text-xs text-[var(--cw-text)] outline-none focus:border-[var(--cw-border-strong)]"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="sm:col-span-2">
                    <label className="mb-1.5 block font-medium text-[var(--cw-text-muted)]">
                      好友访问你的网络地址
                    </label>
                    <input
                      type="text"
                      required
                      value={shareUrl}
                      onChange={(e) => setShareUrl(e.target.value)}
                      placeholder="http://100.x.y.z:4321 或 https://your-tunnel.trycloudflare.com"
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-mono text-xs text-[var(--cw-text)] outline-none focus:border-[var(--cw-border-strong)]"
                    />
                    {networkCandidates.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {networkCandidates.map((cand) => (
                          <button
                            key={cand.url}
                            type="button"
                            onClick={() => setShareUrl(cand.url)}
                            className={`rounded-lg border px-2 py-0.5 text-[10.5px] transition ${
                              shareUrl === cand.url
                                ? 'border-[var(--cw-text)] bg-[var(--cw-surface)] font-medium text-[var(--cw-text)]'
                                : 'border-[var(--cw-border)] bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                            }`}
                          >
                            {cand.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div>
                    <label className="mb-1.5 block font-medium text-[var(--cw-text-muted)]">
                      每日调用次数上限
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={10000}
                      value={shareRunLimit}
                      onChange={(e) => setShareRunLimit(Number(e.target.value))}
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-mono text-xs tabular-nums text-[var(--cw-text)] outline-none focus:border-[var(--cw-border-strong)]"
                    />
                  </div>
                </div>

                {!hostBoundAll && (
                  <div className="rounded-xl border border-amber-500/25 bg-amber-500/8 px-3.5 py-2.5 text-[11px] leading-relaxed text-amber-700 dark:text-amber-300">
                    异地跨国连入小贴士：推荐双方安装免费 <strong>Tailscale</strong> 登录同一组网（或使用 Cloudflare Tunnel 公网转发），并以 <code className="rounded bg-[var(--cw-surface)] px-1.5 py-0.5 font-mono">COVE_HOST=0.0.0.0</code> 启动本服务让好友设备可连入
                  </div>
                )}

                {generatedInviteLink && (
                  <div className="space-y-2 rounded-2xl border border-emerald-500/30 bg-emerald-500/8 p-3.5">
                    <div className="flex items-center justify-between">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                        <CheckCircle2 className="h-4 w-4" />
                        <span>专属分享链接已就绪（发给好友粘贴即可）</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(generatedInviteLink);
                          setCopiedInviteLink(true);
                          setTimeout(() => setCopiedInviteLink(false), 2000);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--cw-text)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-bg)]"
                      >
                        {copiedInviteLink ? (
                          <Check className="h-3 w-3" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        <span>{copiedInviteLink ? '已复制' : '复制链接'}</span>
                      </button>
                    </div>
                    <div className="break-all rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-2.5 font-mono text-[11px] text-[var(--cw-text)]">
                      {generatedInviteLink}
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setRemoteModalOpen(false)}
                    className="rounded-xl px-3.5 py-2 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                  >
                    关闭
                  </button>
                  <button
                    type="submit"
                    disabled={!shareEngineId || generatingInvite}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--cw-text)] px-4 py-2 font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-35"
                  >
                    {generatingInvite && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <span>生成并复制分享链接</span>
                  </button>
                </div>
              </form>
            )}

            {/* TAB 3: ADVANCED SSH NODE WITH PLAIN-CHINESE BEGINNER GUIDE */}
            {remoteTab === 'ssh-advanced' && (
              <form onSubmit={handleSaveNode} className="space-y-3.5">
                <div className="rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/70 p-3.5">
                  <button
                    type="button"
                    onClick={() => setSshGuideOpen((v) => !v)}
                    className="flex w-full items-center justify-between text-left text-xs font-semibold text-[var(--cw-text)]"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <BookOpen className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                      <span>白话教程：什么时候才用 SSH？下面三格分别填什么？</span>
                    </span>
                    {sshGuideOpen ? (
                      <ChevronUp className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5 text-[var(--cw-text-muted)]" />
                    )}
                  </button>

                  {sshGuideOpen && (
                    <div className="mt-2.5 space-y-2.5 border-t border-[var(--cw-border)] pt-2.5 text-[11px] leading-relaxed text-[var(--cw-text-muted)]">
                      <p>
                        如果<strong>只是想借用朋友的海外 Claude 账号改你自己电脑上的代码</strong>，不需要配置 SSH，请直接切回第一个标签<strong>「粘贴链接用好友 Agent」</strong>。只有当你想把代码放到另一台远程服务器 / Mac mini 的硬盘上编译运行时，才填下面三项：
                      </p>
                      <div className="space-y-1.5 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-2.5">
                        <div>
                          <strong className="text-[var(--cw-text)]">节点名称</strong>：给那台远程电脑起个好记的名字（例如 <code className="font-mono">美国 Mac mini</code>）
                        </div>
                        <div>
                          <strong className="text-[var(--cw-text)]">SSH 主机 (user@host)</strong>：远程电脑的「登录用户名@IP 地址」（例如 <code className="font-mono">alex@100.86.12.5</code>）
                        </div>
                        <div>
                          <strong className="text-[var(--cw-text)]">远端 Git 仓库路径</strong>：代码文件夹在那台远程电脑里的完整路径（例如 <code className="font-mono">/Users/alex/my-app</code>）
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2">
                        <span className="text-[11px] text-[var(--cw-text-muted)]">
                          不知道后两项？在远端电脑项目文件夹打开终端运行这条命令即可一键打出：
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard?.writeText(SSH_INFO_HELPER_CMD);
                            setCopiedSshHelper(true);
                            showToast('已复制自查命令，去远端电脑终端粘贴回车即可看到 user@ip:路径');
                            setTimeout(() => setCopiedSshHelper(false), 2000);
                          }}
                          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-card-soft)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]"
                        >
                          {copiedSshHelper ? (
                            <Check className="h-3 w-3 text-emerald-500" />
                          ) : (
                            <Copy className="h-3 w-3" />
                          )}
                          <span>{copiedSshHelper ? '已复制命令' : '复制自查命令'}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div className="col-span-2">
                    <label className="mb-1 block font-medium text-[var(--cw-text-muted)]">
                      节点名称（好记的备注）
                    </label>
                    <input
                      required
                      value={nodeName}
                      onChange={(e) => setNodeName(e.target.value)}
                      placeholder="例如：美国 Mac mini (Claude Max)"
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 outline-none focus:border-[var(--cw-border-strong)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-medium text-[var(--cw-text-muted)]">
                      最大并发
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={16}
                      value={maxConcurrency}
                      onChange={(e) => setMaxConcurrency(Number(e.target.value))}
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-mono tabular-nums outline-none focus:border-[var(--cw-border-strong)]"
                    />
                  </div>
                </div>

                <div>
                  <label className="mb-1 block font-medium text-[var(--cw-text-muted)]">
                    远端电脑用户名与地址（user@host）
                  </label>
                  <input
                    required
                    value={sshHost}
                    onChange={(e) => setSshHost(e.target.value)}
                    placeholder="例如：friend@100.86.12.5 或 ~/.ssh/config 中的别名"
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-mono outline-none focus:border-[var(--cw-border-strong)]"
                  />
                </div>

                <div>
                  <label className="mb-1 block font-medium text-[var(--cw-text-muted)]">
                    远端电脑上的代码文件夹路径
                  </label>
                  <input
                    required
                    value={repoPath}
                    onChange={(e) => setRepoPath(e.target.value)}
                    placeholder="/Users/friend/workspace/my-project"
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-mono outline-none focus:border-[var(--cw-border-strong)]"
                  />
                </div>

                {draftProbe && (
                  <div
                    className={`rounded-xl border p-3.5 ${
                      draftProbe.ok
                        ? 'border-emerald-500/30 bg-emerald-500/8'
                        : 'border-rose-500/30 bg-rose-500/8'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span
                        className={`inline-flex items-center gap-1.5 font-medium ${
                          draftProbe.ok
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {draftProbe.ok ? (
                          <CheckCircle2 className="h-4 w-4" />
                        ) : (
                          <AlertCircle className="h-4 w-4" />
                        )}
                        <span>{draftProbe.ok ? '连接与环境验证通过' : '环境验证未通过'}</span>
                      </span>
                      {draftProbe.branch && (
                        <span className="font-mono text-[11px] text-[var(--cw-text-muted)]">
                          {draftProbe.branch}
                          {draftProbe.headSha ? ` @ ${draftProbe.headSha.slice(0, 7)}` : ''}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-[11.5px] text-[var(--cw-text-muted)]">
                      {draftProbe.message}
                    </p>
                    {draftProbe.engines.length > 0 && (
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {draftProbe.engines.map((eng) => (
                          <span
                            key={eng.engineType}
                            className={`rounded-md px-2 py-0.5 text-[10.5px] font-medium ${
                              eng.available && eng.signedIn
                                ? toneBadgeClass('ready')
                                : eng.available
                                  ? toneBadgeClass('warn')
                                  : toneBadgeClass('muted')
                            }`}
                          >
                            {formatCapabilityName(eng.engineType)} ·{' '}
                            {eng.available ? (eng.signedIn ? '已登录' : '未登录') : '未安装'}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                <div className="mt-5 flex items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    disabled={!sshHost.trim() || !repoPath.trim() || probingDraft}
                    onClick={() => void handleProbeDraftNode()}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3.5 py-2 font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)] disabled:opacity-40"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${probingDraft ? 'animate-spin' : ''}`} />
                    <span>{probingDraft ? '验证中…' : '测试连接与登录态'}</span>
                  </button>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setRemoteModalOpen(false)}
                      className="rounded-xl px-3.5 py-2 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      disabled={!canSaveNode || savingNode}
                      title={!canSaveNode ? '请先完成连接与登录态测试' : undefined}
                      className="rounded-xl bg-[var(--cw-text)] px-4 py-2 font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-35"
                    >
                      {savingNode ? '保存中…' : '保存节点'}
                    </button>
                  </div>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Add Custom Generic CLI Modal */}
      {addingCli && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) setAddingCli(false);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm"
        >
          <form
            onSubmit={handleCreateCli}
            className="cw-popover cw-modal-pop w-full max-w-md rounded-2xl p-5 text-xs"
          >
            <div className="mb-4 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--cw-text)]">挂载自定义 CLI</h3>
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
                <label className="mb-1 block text-[var(--cw-text-muted)]">引擎唯一 ID</label>
                <input
                  required
                  value={newId}
                  onChange={(e) => setNewId(e.target.value)}
                  placeholder="opencode-cli"
                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-mono outline-none focus:border-[var(--cw-border-strong)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[var(--cw-text-muted)]">显示名称</label>
                <input
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="OpenCode / Qwen CLI"
                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 outline-none focus:border-[var(--cw-border-strong)]"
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
                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-mono outline-none focus:border-[var(--cw-border-strong)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[var(--cw-text-muted)]">默认模型标识</label>
                <input
                  value={newModel}
                  onChange={(e) => setNewModel(e.target.value)}
                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-mono outline-none focus:border-[var(--cw-border-strong)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[var(--cw-text-muted)]">
                  参数模板（支持 {'{{cwd}} {{model}} {{effort}} {{prompt}}'}）
                </label>
                <input
                  value={newTemplate}
                  onChange={(e) => setNewTemplate(e.target.value)}
                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-mono outline-none focus:border-[var(--cw-border-strong)]"
                />
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setAddingCli(false)}
                className="rounded-lg px-3.5 py-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded-lg bg-[var(--cw-text)] px-4 py-1.5 font-medium text-[var(--cw-bg)] hover:opacity-90"
              >
                挂载并检测
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
