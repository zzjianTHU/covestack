import React, { useEffect, useState } from 'react';
import {
  BookOpen,
  Check,
  Copy,
  Cpu,
  KeyRound,
  Link2,
  Loader2,
  Plus,
  Power,
  Radio,
  RefreshCw,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Trash2,
  UserPlus,
  Users,
  X,
  Zap,
} from 'lucide-react';
import type {
  PairingTicketInfo,
  PmoCollabMode,
  ProjectMemberInfo,
  ProjectMemberRole,
  RemoteTrustTier,
  TransportMode,
} from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';
import {
  RemoteGuideModal,
  SELF_HOST_AGENT_PROMPT,
  type RemoteGuideTab,
} from './RemoteGuideModal';
import { InfoTooltip } from './ui/InfoTooltip';

function formatRemaining(expiresAt: number, now: number): string {
  const sec = Math.max(0, Math.floor((expiresAt - now) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const RemoteRelayView: React.FC = () => {
  const {
    activeProjectId,
    projects,
    engines,
    relayIdentity,
    relayConfig,
    relayRuntime,
    pendingPairingClaims,
    trustedDevices,
    sharePolicy,
    peerWorkers,
    refreshRelayState,
    refreshEnginesAndQuota,
    openPairModal,
    showToast,
  } = useCoveStore();

  const [enabled, setEnabled] = useState(false);
  const [mode, setMode] = useState<TransportMode>('relay');
  const [relayUrl, setRelayUrl] = useState('');
  const [relaySecret, setRelaySecret] = useState('');
  const [directUrl, setDirectUrl] = useState('');
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [ticket, setTicket] = useState<PairingTicketInfo | null>(null);
  const [creatingTicket, setCreatingTicket] = useState(false);
  const [approvedTokenInfo, setApprovedTokenInfo] = useState<{
    name: string;
    token: string;
  } | null>(null);
  const [confirmKillSwitch, setConfirmKillSwitch] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now());
  const [claimRoleChoice, setClaimRoleChoice] = useState<Record<string, ProjectMemberRole>>({});
  const [projectMembers, setProjectMembers] = useState<ProjectMemberInfo[]>([]);
  const [pmoCollabMode, setPmoCollabMode] = useState<PmoCollabMode>('open_queue');

  // CLI share policy draft state
  const [policyTier, setPolicyTier] = useState<RemoteTrustTier>('friend');
  const [policyEngines, setPolicyEngines] = useState<string[]>([]);
  const [policyMaxConcurrent, setPolicyMaxConcurrent] = useState(1);
  const [policyDailyRuns, setPolicyDailyRuns] = useState(50);
  const [policyDailyTokensK, setPolicyDailyTokensK] = useState(2000);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [instantSharing, setInstantSharing] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideTab, setGuideTab] = useState<RemoteGuideTab>('ways');
  const openGuide = (tab: RemoteGuideTab = 'ways') => {
    setGuideTab(tab);
    setGuideOpen(true);
  };
  const [instantShareResult, setInstantShareResult] = useState<{
    mode: 'relay' | 'direct';
    shareUrl: string;
    expiresAt: number | null;
    offersCount: number;
    lanBound: boolean;
    detectedAddress: string;
    listenPort: number;
  } | null>(null);

  useEffect(() => {
    void refreshRelayState();
  }, [refreshRelayState]);

  useEffect(() => {
    if (!activeProjectId) return;
    let cancelled = false;
    void Promise.allSettled([
      api.getProjectMembers(activeProjectId),
      api.getProjectCollabSettings(activeProjectId),
    ]).then(([membersRes, collabRes]) => {
      if (cancelled) return;
      if (membersRes.status === 'fulfilled') setProjectMembers(membersRes.value);
      if (collabRes.status === 'fulfilled') setPmoCollabMode(collabRes.value.pmoCollabMode);
    });
    return () => {
      cancelled = true;
    };
  }, [activeProjectId, trustedDevices.length]);

  useEffect(() => {
    if (!relayConfig) return;
    setEnabled(relayConfig.enabled);
    setMode(relayConfig.mode);
    setRelayUrl(relayConfig.relayUrl);
    setDirectUrl(relayConfig.directUrl);
  }, [relayConfig]);

  useEffect(() => {
    if (!sharePolicy) return;
    setPolicyTier(sharePolicy.trustTier);
    setPolicyEngines(sharePolicy.sharedEngineIds);
    setPolicyMaxConcurrent(sharePolicy.maxConcurrentJobs);
    setPolicyDailyRuns(sharePolicy.defaultDailyRunLimit);
    setPolicyDailyTokensK(Math.max(1, Math.round(sharePolicy.defaultDailyTokenLimit / 1000)));
  }, [sharePolicy]);

  useEffect(() => {
    if (!ticket) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [ticket]);

  const activeProject = projects.find((p) => p.id === activeProjectId);

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.updateRelayConfig({
        enabled,
        mode,
        relayUrl: relayUrl.trim(),
        directUrl: directUrl.trim(),
        ...(relaySecret.trim() ? { relaySecret: relaySecret.trim() } : {}),
      });
      setRelaySecret('');
      await new Promise((r) => setTimeout(r, 350));
      await refreshRelayState();
      showToast('远程与中继配置已保存并生效');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存中继配置失败');
    } finally {
      setSaving(false);
    }
  };

  const handleCopyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(SELF_HOST_AGENT_PROMPT);
      showToast('已复制自建中继部署 Prompt，可直接在聊天中发给本地 Agent 执行');
    } catch {
      showToast('复制失败，请检查剪贴板权限');
    }
  };

  const handleCreateTicket = async (kind: 'owner_device' | 'project_member' | 'friend_cli') => {
    setCreatingTicket(true);
    try {
      const next = await api.createPairingTicket({
        kind,
        projectId: kind === 'project_member' ? activeProjectId : undefined,
        ttlSec: 300,
        suggestedRole: kind === 'owner_device' ? 'owner' : 'contributor',
        ...(kind === 'friend_cli' && sharePolicy
          ? {
              dailyRunLimit: sharePolicy.defaultDailyRunLimit,
              dailyTokenLimit: sharePolicy.defaultDailyTokenLimit,
            }
          : {}),
      });
      setTicket(next);
      setNowMs(Date.now());
      showToast(kind === 'friend_cli' ? '已生成 5 分钟 CLI 借用链接' : '已生成 5 分钟单次配对链接');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '生成配对链接失败');
    } finally {
      setCreatingTicket(false);
    }
  };

  const handleInstantShare = async (tierOverride?: RemoteTrustTier) => {
    setInstantSharing(true);
    try {
      const res = await api.instantShareCli({
        trustTier: tierOverride ?? policyTier,
      });
      setInstantShareResult({
        mode: res.mode,
        shareUrl: res.shareUrl,
        expiresAt: res.expiresAt,
        offersCount: res.offersCount,
        lanBound: res.lanBound,
        detectedAddress: res.detectedAddress,
        listenPort: res.listenPort,
      });
      await refreshRelayState();
      try {
        await navigator.clipboard.writeText(res.shareUrl);
        showToast(`已生成并复制分享口令（含 ${res.offersCount} 个可用 CLI）`);
      } catch {
        showToast(`已生成分享口令（含 ${res.offersCount} 个可用 CLI）`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '一键分享失败');
    } finally {
      setInstantSharing(false);
    }
  };

  const handleToggleSharePolicy = async () => {
    const nextEnabled = !(sharePolicy?.enabled ?? false);
    setSavingPolicy(true);
    try {
      await api.updateSharePolicy({
        enabled: nextEnabled,
        trustTier: policyTier,
        sharedEngineIds: policyEngines,
        maxConcurrentJobs: Math.max(1, policyMaxConcurrent),
        defaultDailyRunLimit: Math.max(1, policyDailyRuns),
        defaultDailyTokenLimit: Math.max(1000, policyDailyTokensK * 1000),
      });
      await refreshRelayState();
      showToast(nextEnabled ? '已开放本机 CLI 算力共享' : '已关闭本机 CLI 共享');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新共享策略失败');
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleSaveSharePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingPolicy(true);
    try {
      await api.updateSharePolicy({
        enabled: sharePolicy?.enabled ?? true,
        trustTier: policyTier,
        sharedEngineIds: policyEngines,
        maxConcurrentJobs: Math.max(1, policyMaxConcurrent),
        defaultDailyRunLimit: Math.max(1, policyDailyRuns),
        defaultDailyTokenLimit: Math.max(1000, policyDailyTokensK * 1000),
      });
      await refreshRelayState();
      showToast('CLI 共享策略已更新');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存共享策略失败');
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleRemovePeer = async (id: string, name: string) => {
    try {
      await api.removePeerWorker(id);
      await Promise.allSettled([refreshRelayState(), refreshEnginesAndQuota()]);
      showToast(`已断开「${name}」`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '断开失败');
    }
  };

  const localSharableEngines = engines.filter(
    (e) => !e.envVars?.COVE_REMOTE_WORKER_ID && e.id !== 'mock'
  );

  const handleCopyText = async (text: string, msg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showToast(msg);
    } catch {
      showToast('复制失败');
    }
  };

  const handleResolveClaim = async (
    claimId: string,
    approve: boolean,
    role?: ProjectMemberRole
  ) => {
    try {
      const res = await api.resolvePairingClaim({
        claimId,
        approve,
        ...(approve && role ? { role } : {}),
      });
      if (approve && res.deviceToken) {
        setApprovedTokenInfo({
          name: res.device?.displayName || '新设备',
          token: res.deviceToken,
        });
      }
      await refreshRelayState();
      if (activeProjectId) {
        api.getProjectMembers(activeProjectId).then(setProjectMembers).catch(() => {});
      }
      showToast(approve ? '已批准设备接入' : '已拒绝该配对请求');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '审批操作失败');
    }
  };

  const handleChangeMemberRole = async (peerPubkey: string, role: ProjectMemberRole) => {
    if (!activeProjectId) return;
    try {
      const res = await api.updateProjectMemberRole(activeProjectId, peerPubkey, role);
      setProjectMembers(res.members);
      showToast('成员权限已更新');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新成员权限失败');
    }
  };

  const handleRemoveMember = async (peerPubkey: string) => {
    if (!activeProjectId) return;
    try {
      const res = await api.removeProjectMember(activeProjectId, peerPubkey);
      setProjectMembers(res.members);
      showToast('已移除该项目成员');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '移除成员失败');
    }
  };

  const handleChangePmoCollabMode = async (next: PmoCollabMode) => {
    if (!activeProjectId || next === pmoCollabMode) return;
    try {
      const res = await api.updateProjectCollabSettings(activeProjectId, next);
      setPmoCollabMode(res.pmoCollabMode);
      showToast(next === 'owner_only' ? 'PMO 指挥台已设为仅 Owner 可控' : 'PMO 指挥台已开放协作者提需求');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新 PMO 协作权限失败');
    }
  };

  const handleRevokeDevice = async (id: string) => {
    try {
      await api.revokeDevice(id, 'Revoked in settings');
      await refreshRelayState();
      showToast('已吊销该设备访问权并断开其连接');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '吊销失败');
    }
  };

  const handleKillSwitch = async () => {
    if (!confirmKillSwitch) {
      setConfirmKillSwitch(true);
      setTimeout(() => setConfirmKillSwitch(false), 4000);
      return;
    }
    setConfirmKillSwitch(false);
    try {
      const res = await api.revokeAllDevices();
      await refreshRelayState();
      showToast(`已触发总闸：断开并吊销 ${res.revokedCount} 台设备`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '一键总闸执行失败');
    }
  };

  const activeDevices = trustedDevices.filter((d) => d.active);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--cw-border)] px-7 py-4">
        <div className="flex items-center gap-2.5">
          <h1 className="text-lg font-semibold tracking-tight text-[var(--cw-text)]">远程与中继</h1>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
              relayRuntime?.connected
                ? 'bg-emerald-500/15 text-emerald-500'
                : enabled
                  ? 'bg-amber-500/15 text-amber-500'
                  : 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                relayRuntime?.connected
                  ? 'bg-emerald-400'
                  : enabled
                    ? 'bg-amber-400'
                    : 'bg-[var(--cw-text-faint)]'
              }`}
            />
            <span>
              {relayRuntime?.connected
                ? `中继已在线 (${relayRuntime.connectedPeers} 对端)`
                : enabled
                  ? mode === 'direct'
                    ? '直连模式就绪'
                    : '等待连接中继'
                  : '仅本机'}
            </span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={instantSharing}
            onClick={() => void handleInstantShare()}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-[var(--cw-text)] px-3 py-1.5 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-50"
          >
            {instantSharing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Zap className="h-3.5 w-3.5" />
            )}
            <span>一键分享本机算力</span>
          </button>
          <button
            type="button"
            onClick={() => void handleCopyPrompt()}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
          >
            <Sparkles className="h-3.5 w-3.5 text-sky-400" />
            <span>Agent 帮我部署中继</span>
          </button>
          <button
            type="button"
            onClick={() => openGuide('ways')}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            <BookOpen className="h-3.5 w-3.5" />
            <span>联机指引</span>
          </button>
          <button
            type="button"
            disabled={refreshing}
            onClick={async () => {
              setRefreshing(true);
              await refreshRelayState();
              setRefreshing(false);
            }}
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-1.5 text-xs text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>刷新</span>
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-7 py-5">
        <div className="mx-auto max-w-4xl space-y-5">
          {/* Card 1: Relay & Direct Transport Configuration */}
          <form onSubmit={handleSaveConfig} className="cw-glass rounded-2xl p-5 text-xs">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Radio className="h-4 w-4 text-sky-400" />
                <span className="text-sm font-semibold text-[var(--cw-text)]">传输通道配置</span>
                <InfoTooltip
                  label="中继与直连说明"
                  content="中继默认留空不共享私人服务器；WSS 中继适合穿透内网与手机 PWA，直连适合自有 24×7 服务器、局域网或已有 Tailscale IP。"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setMode('relay')}
                    className={`whitespace-nowrap rounded-lg px-2.5 py-1 transition ${
                      mode === 'relay'
                        ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-xs'
                        : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                    }`}
                  >
                    WSS 中继
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode('direct')}
                    className={`whitespace-nowrap rounded-lg px-2.5 py-1 transition ${
                      mode === 'direct'
                        ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-xs'
                        : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                    }`}
                  >
                    直连 (LAN / Tailscale)
                  </button>
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={enabled}
                  onClick={() => setEnabled((v) => !v)}
                  className={`inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition ${
                    enabled
                      ? 'border-emerald-500/40 bg-emerald-500'
                      : 'border-[var(--cw-border-strong)] bg-[var(--cw-card-soft)]'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${
                      enabled ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label className="flex items-center gap-1.5 text-[var(--cw-text-muted)]">
                    <span>中继服务器 URL (WSS Relay)</span>
                    <InfoTooltip
                      label="中继 URL 说明"
                      content="开源项目默认留空；填入你自建 Cloudflare Workers 或 Docker 部署的 wss:// 地址。"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => openGuide('relay')}
                    className="text-[11px] text-sky-400 hover:underline"
                  >
                    如何获取？
                  </button>
                </div>
                <input
                  value={relayUrl}
                  onChange={(e) => setRelayUrl(e.target.value)}
                  placeholder="留空不连中继，例：wss://relay.your-domain.com"
                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono text-[11.5px] outline-none focus:border-[var(--cw-accent)]"
                />
              </div>

              <div className="min-w-0">
                <label className="mb-1 flex flex-wrap items-center gap-1.5 text-[var(--cw-text-muted)]">
                  <span>中继密钥 (可选)</span>
                  {relayConfig?.relaySecretSet && (
                    <span className="max-w-full truncate rounded bg-[var(--cw-card-soft)] px-1.5 py-0.5 font-mono text-[10px] text-emerald-500">
                      已设置 ({relayConfig.relaySecretHint})
                    </span>
                  )}
                </label>
                <input
                  type="password"
                  value={relaySecret}
                  onChange={(e) => setRelaySecret(e.target.value)}
                  placeholder={relayConfig?.relaySecretSet ? '留空保持当前密钥不变' : '可选'}
                  className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono text-[11.5px] outline-none focus:border-[var(--cw-accent)]"
                />
              </div>

              <div className="md:col-span-2">
                <label className="mb-1 flex items-center gap-1.5 text-[var(--cw-text-muted)]">
                  <span>直连地址 (Direct URL，可选)</span>
                  <InfoTooltip
                    label="直连地址说明"
                    content="若这台机器有公网 TLS 域名、局域网 IP 或 Tailscale IP，填 wss://... 可在配对链接里附带直连入口。"
                  />
                </label>
                <div className="flex flex-wrap items-center gap-2.5">
                  <input
                    value={directUrl}
                    onChange={(e) => setDirectUrl(e.target.value)}
                    placeholder="可选：wss://100.x.x.x:4310 或 https://my-24x7-node.example.com"
                    className="min-w-[240px] flex-1 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono text-[11.5px] outline-none focus:border-[var(--cw-accent)]"
                  />
                  <button
                    type="submit"
                    disabled={saving}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--cw-text)] px-4 py-2 font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-50"
                  >
                    {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    <span>{saving ? '保存中...' : '保存并应用'}</span>
                  </button>
                </div>
              </div>
            </div>

            {relayRuntime?.lastError && enabled && (
              <div className="mt-3 flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-500">
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                <span>{relayRuntime.lastError}</span>
              </div>
            )}

            {relayIdentity && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--cw-border)] pt-3 text-[11px] text-[var(--cw-text-muted)]">
                <div className="flex flex-wrap items-center gap-3">
                  <span>
                    节点：<strong className="text-[var(--cw-text)]">{relayIdentity.displayName}</strong>
                  </span>
                  <span className="font-mono">指纹 {relayIdentity.fingerprint}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopyText(relayIdentity.roomId, '已复制 Room ID')}
                  className="inline-flex items-center gap-1 font-mono text-[11px] hover:text-[var(--cw-text)]"
                >
                  <span>Room: {relayIdentity.roomId}</span>
                  <Copy className="h-3 w-3" />
                </button>
              </div>
            )}
          </form>

          {/* Card 2: Share Local CLIs */}
          <form onSubmit={handleSaveSharePolicy} className="cw-glass rounded-2xl p-5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Share2 className="h-4 w-4 text-emerald-400" />
                <span className="text-sm font-semibold text-[var(--cw-text)]">开放本机 CLI 算力</span>
                <InfoTooltip
                  label="本机 CLI 共享"
                  content="好友模式下启用配额护栏与 API Key 隔离代理；macOS 额外开启工作区写隔离与敏感目录拦截（OAuth 模式需放行本机登录态，非 macOS 无 OS 级文件沙箱，建议仅向熟人开放）。"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={instantSharing}
                  onClick={() => void handleInstantShare()}
                  className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl bg-[var(--cw-text)] px-3 py-1.5 font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-50"
                >
                  {instantSharing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Zap className="h-3.5 w-3.5" />
                  )}
                  <span>一键生成分享口令</span>
                </button>

                <button
                  type="button"
                  role="switch"
                  aria-checked={sharePolicy?.enabled ?? false}
                  disabled={savingPolicy}
                  onClick={() => void handleToggleSharePolicy()}
                  className={`inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition ${
                    sharePolicy?.enabled
                      ? 'border-emerald-500/40 bg-emerald-500'
                      : 'border-[var(--cw-border-strong)] bg-[var(--cw-card-soft)]'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${
                      sharePolicy?.enabled ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </div>

            {instantShareResult && (
              <div className="mt-3.5 rounded-xl border border-emerald-500/35 bg-emerald-500/8 p-3">
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-emerald-500">
                    <Zap className="h-3.5 w-3.5" />
                    <span>
                      {instantShareResult.mode === 'relay'
                        ? 'WSS 中继共享口令（5 分钟有效）'
                        : '局域网 / Tailscale 秒连口令'}
                    </span>
                    <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px]">
                      {instantShareResult.offersCount} 个 CLI 就绪
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setInstantShareResult(null)}
                    className="rounded p-0.5 text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    readOnly
                    value={instantShareResult.shareUrl}
                    className="min-w-0 flex-1 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/70 px-2.5 py-1.5 font-mono text-[11px] outline-none"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopyText(instantShareResult.shareUrl, '已复制分享口令，另一台电脑点「联机」粘贴即用')
                    }
                    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500"
                  >
                    <Copy className="h-3 w-3" />
                    <span>复制口令</span>
                  </button>
                </div>
                {instantShareResult.mode === 'direct' && !instantShareResult.lanBound && (
                  <div className="mt-2 flex items-center gap-1.5 text-[11px] text-amber-500">
                    <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      当前仅监听本机，跨机直连请用 <code className="font-mono">npm run start:lan</code> 启动（检测 IP：{instantShareResult.detectedAddress}:{instantShareResult.listenPort}）
                    </span>
                  </div>
                )}
              </div>
            )}

            {sharePolicy?.enabled && (
              <div className="mt-4 space-y-3 border-t border-[var(--cw-border)] pt-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="inline-flex rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setPolicyTier('friend')}
                      className={`rounded-lg px-2.5 py-1 transition ${
                        policyTier === 'friend'
                          ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-xs'
                          : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      🤝 好友设备（沙箱+限额）
                    </button>
                    <button
                      type="button"
                      onClick={() => setPolicyTier('self_24x7')}
                      className={`rounded-lg px-2.5 py-1 transition ${
                        policyTier === 'self_24x7'
                          ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-xs'
                          : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      🏠 我的设备（满血）
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setPolicyEngines([])}
                      className={`rounded-lg border px-2 py-1 text-[11px] transition ${
                        policyEngines.length === 0
                          ? 'border-[var(--cw-accent)] bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                          : 'border-[var(--cw-border)] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                      }`}
                    >
                      全部可用
                    </button>
                    {localSharableEngines.map((eng) => {
                      const selected = policyEngines.includes(eng.id);
                      return (
                        <button
                          key={eng.id}
                          type="button"
                          onClick={() =>
                            setPolicyEngines((prev) =>
                              prev.includes(eng.id)
                                ? prev.filter((x) => x !== eng.id)
                                : [...prev, eng.id]
                            )
                          }
                          className={`rounded-lg border px-2 py-1 text-[11px] transition ${
                            selected
                              ? 'border-[var(--cw-accent)] bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                              : 'border-[var(--cw-border)] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                          }`}
                        >
                          {eng.name}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
                  <div>
                    <label className="mb-1 block whitespace-nowrap text-[11px] text-[var(--cw-text-muted)]">并发上限</label>
                    <input
                      type="number"
                      min={1}
                      max={16}
                      value={policyMaxConcurrent}
                      onChange={(e) => setPolicyMaxConcurrent(Number(e.target.value) || 1)}
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 font-mono text-[11.5px] outline-none focus:border-[var(--cw-accent)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block whitespace-nowrap text-[11px] text-[var(--cw-text-muted)]">每日次数</label>
                    <input
                      type="number"
                      min={1}
                      max={100000}
                      value={policyDailyRuns}
                      onChange={(e) => setPolicyDailyRuns(Number(e.target.value) || 1)}
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 font-mono text-[11.5px] outline-none focus:border-[var(--cw-accent)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block whitespace-nowrap text-[11px] text-[var(--cw-text-muted)]">每日 Token (k)</label>
                    <input
                      type="number"
                      min={1}
                      max={100000}
                      value={policyDailyTokensK}
                      onChange={(e) => setPolicyDailyTokensK(Number(e.target.value) || 100)}
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 font-mono text-[11.5px] outline-none focus:border-[var(--cw-accent)]"
                    />
                  </div>
                  <div className="flex items-end">
                    <button
                      type="submit"
                      disabled={savingPolicy}
                      className="w-full whitespace-nowrap rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)] disabled:opacity-50"
                    >
                      {savingPolicy ? '保存中...' : '保存策略'}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </form>

          {/* Card 3: Connected Remote CLI Peers */}
          <div className="cw-glass rounded-2xl p-5 text-xs">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Cpu className="h-4 w-4 text-sky-400" />
                <span className="text-sm font-semibold text-[var(--cw-text)]">
                  已接入的远端算力 ({peerWorkers.length})
                </span>
              </div>
              <button
                type="button"
                onClick={() => openPairModal('cli')}
                className="inline-flex items-center gap-1 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>借用算力</span>
              </button>
            </div>

            {peerWorkers.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--cw-border)] py-5 text-center text-[var(--cw-text-faint)]">
                暂未接入远端算力设备
              </div>
            ) : (
              <div className="divide-y divide-[var(--cw-border)]">
                {peerWorkers.map((peer) => (
                  <div
                    key={peer.id}
                    className="flex items-center justify-between gap-3 py-2.5"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          peer.status === 'online'
                            ? 'bg-emerald-400'
                            : peer.status === 'connecting'
                              ? 'animate-pulse bg-amber-400'
                              : 'bg-rose-400'
                        }`}
                      />
                      <span className="font-medium text-[var(--cw-text)]">{peer.name}</span>
                      <span className="rounded-md bg-[var(--cw-card-soft)] px-1.5 py-0.5 text-[10px] text-[var(--cw-text-muted)]">
                        {peer.trustTier === 'self_24x7' ? '🏠 我的设备' : '🤝 好友设备'}
                      </span>
                      <span className="rounded-md border border-[var(--cw-border)] px-1.5 py-0.5 text-[10px] text-[var(--cw-text-faint)]">
                        {peer.mode === 'direct' ? '直连' : 'WSS 中继'}
                      </span>
                      <span className="text-[11px] text-[var(--cw-text-muted)]">
                        {peer.offers.length} 个 CLI
                      </span>
                      {peer.offers.length > 0 && (
                        <InfoTooltip
                          label={`${peer.name} 可用 CLI`}
                          content={peer.offers.map((o) => `${o.name} (${o.defaultModel})`).join(' · ')}
                        />
                      )}
                      {peer.lastError && peer.status !== 'online' && (
                        <span className="truncate text-[10.5px] text-rose-500">{peer.lastError}</span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleRemovePeer(peer.id, peer.name)}
                      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--cw-border)] px-2.5 py-1 text-[11px] text-[var(--cw-text-muted)] transition hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-500"
                    >
                      <X className="h-3 w-3" />
                      <span>断开</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Card 2: 5-Minute Pairing Ticket & Pending Approvals */}
          <div className="cw-glass rounded-2xl p-5 text-xs">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Link2 className="h-4 w-4 text-emerald-400" />
                <span className="text-sm font-semibold text-[var(--cw-text)]">设备配对与审批</span>
                <InfoTooltip
                  label="单次配对说明"
                  content="每次生成的链接仅 5 分钟有效且仅限消费一次，对端提交 Ed25519 签名后仍需在此点击批准。"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={creatingTicket}
                  onClick={() => void handleCreateTicket('owner_device')}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--cw-text)] px-3 py-1.5 font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-50"
                >
                  <Smartphone className="h-3.5 w-3.5" />
                  <span>生成我的手机/电脑配对链接</span>
                </button>
                {activeProject && (
                  <button
                    type="button"
                    disabled={creatingTicket}
                    onClick={() => void handleCreateTicket('project_member')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-3 py-1.5 font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)] disabled:opacity-50"
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    <span>邀请加入「{activeProject.name}」</span>
                  </button>
                )}
              </div>
            </div>

            {ticket && (
              <div className="mb-3 rounded-xl border border-emerald-500/30 bg-emerald-500/8 p-3">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-emerald-500">
                    <KeyRound className="h-3.5 w-3.5" />
                    <span>
                      {ticket.kind === 'owner_device'
                        ? '自有设备单次配对票据'
                        : ticket.kind === 'friend_cli'
                          ? 'CLI 借用单次链接'
                          : '项目协作邀请票据'}
                    </span>
                  </span>
                  <span className="font-mono text-[11px] text-emerald-500">
                    {ticket.expiresAt > nowMs
                      ? `剩余 ${formatRemaining(ticket.expiresAt, nowMs)}`
                      : '已过期'}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    readOnly
                    value={ticket.pairUrl}
                    className="min-w-0 flex-1 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/70 px-2.5 py-1.5 font-mono text-[11px] outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handleCopyText(ticket.pairUrl, '已复制配对链接')}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500"
                  >
                    <Copy className="h-3 w-3" />
                    <span>复制</span>
                  </button>
                </div>
              </div>
            )}

            {approvedTokenInfo && (
              <div className="mb-3 rounded-xl border border-sky-500/30 bg-sky-500/10 p-3">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="font-medium text-sky-400">
                    已为「{approvedTokenInfo.name}」签发直连 Token（仅显示一次）
                  </span>
                  <button
                    type="button"
                    onClick={() => setApprovedTokenInfo(null)}
                    className="rounded p-0.5 text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    readOnly
                    value={approvedTokenInfo.token}
                    className="min-w-0 flex-1 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/70 px-2.5 py-1 font-mono text-[11px] outline-none"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      void handleCopyText(approvedTokenInfo.token, '已复制 Device Token')
                    }
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-sky-600 px-2.5 py-1 font-medium text-white hover:bg-sky-500"
                  >
                    <Copy className="h-3 w-3" />
                    <span>复制 Token</span>
                  </button>
                </div>
              </div>
            )}

            {pendingPairingClaims.length > 0 && (
              <div className="space-y-2">
                {pendingPairingClaims.map((claim) => {
                  const chosenRole: ProjectMemberRole =
                    claimRoleChoice[claim.claimId] ?? claim.suggestedRole;
                  return (
                    <div
                      key={claim.claimId}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3"
                    >
                      <div>
                        <div className="flex flex-wrap items-center gap-2 font-medium text-[var(--cw-text)]">
                          <span>{claim.displayName}</span>
                          <span className="rounded-full bg-[var(--cw-card-soft)] px-2 py-0.5 text-[10px]">
                            {claim.kind === 'owner_device'
                              ? 'Owner 设备'
                              : claim.kind === 'friend_cli'
                                ? 'CLI 借用'
                                : '项目协作'}
                          </span>
                          {claim.githubUsername && (
                            <span
                              className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
                                claim.githubVerified
                                  ? 'bg-emerald-500/15 text-emerald-500'
                                  : 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]'
                              }`}
                            >
                              GH @{claim.githubUsername}
                              {claim.githubPermission ? ` · ${claim.githubPermission}` : ''}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 font-mono text-[10.5px] text-[var(--cw-text-muted)]">
                          {claim.peerPubkey.slice(0, 20)}…
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {claim.kind === 'project_member' && (
                          <select
                            value={chosenRole}
                            onChange={(e) =>
                              setClaimRoleChoice((prev) => ({
                                ...prev,
                                [claim.claimId]: e.target.value as ProjectMemberRole,
                              }))
                            }
                            className="rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-1 text-[11px] text-[var(--cw-text)] outline-none"
                          >
                            <option value="contributor">协作者</option>
                            <option value="observer">只读</option>
                            <option value="owner">管理员</option>
                          </select>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            void handleResolveClaim(
                              claim.claimId,
                              true,
                              claim.kind === 'project_member' ? chosenRole : undefined
                            )
                          }
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500"
                        >
                          <Check className="h-3.5 w-3.5" />
                          <span>批准</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleResolveClaim(claim.claimId, false)}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border)] px-3 py-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-rose-500"
                        >
                          <X className="h-3.5 w-3.5" />
                          <span>拒绝</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Card 4: Project Members & PMO Control Mode */}
          {activeProject && (
            <div className="cw-glass rounded-2xl p-5 text-xs">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Users className="h-4 w-4 text-sky-400" />
                  <span className="text-sm font-semibold text-[var(--cw-text)]">
                    项目成员 · {activeProject.name} ({projectMembers.length})
                  </span>
                </div>

                <div className="inline-flex rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => void handleChangePmoCollabMode('open_queue')}
                    className={`rounded-lg px-2.5 py-1 transition ${
                      pmoCollabMode === 'open_queue'
                        ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-xs'
                        : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                    }`}
                  >
                    PMO 全员可提需求
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleChangePmoCollabMode('owner_only')}
                    className={`rounded-lg px-2.5 py-1 transition ${
                      pmoCollabMode === 'owner_only'
                        ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-xs'
                        : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                    }`}
                  >
                    仅 Owner 控 PMO
                  </button>
                </div>
              </div>

              {projectMembers.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--cw-border)] py-5 text-center text-[var(--cw-text-faint)]">
                  仅本机 Owner，点击上方「邀请加入」即可拉好友协作
                </div>
              ) : (
                <div className="divide-y divide-[var(--cw-border)]">
                  {projectMembers.map((member) => {
                    const isLocalHost = member.peerPubkey === relayIdentity?.pubkey;
                    return (
                      <div
                        key={member.peerPubkey}
                        className="flex items-center justify-between gap-3 py-2.5"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="font-medium text-[var(--cw-text)]">
                            {member.displayName || (isLocalHost ? '本机 Owner' : `${member.peerPubkey.slice(0, 14)}…`)}
                          </span>
                          {member.githubUsername && (
                            <span
                              className={`rounded-full px-2 py-0.5 font-mono text-[10px] ${
                                member.githubVerified
                                  ? 'bg-emerald-500/15 text-emerald-500'
                                  : 'bg-[var(--cw-card-soft)] text-[var(--cw-text-muted)]'
                              }`}
                            >
                              @{member.githubUsername}
                              {member.githubPermission ? ` · ${member.githubPermission}` : ''}
                            </span>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {isLocalHost ? (
                            <span className="rounded bg-[var(--cw-active-pill)] px-2 py-0.5 text-[10.5px] text-[var(--cw-active-pill-text)]">
                              Owner
                            </span>
                          ) : (
                            <>
                              <select
                                value={member.role}
                                onChange={(e) =>
                                  void handleChangeMemberRole(
                                    member.peerPubkey,
                                    e.target.value as ProjectMemberRole
                                  )
                                }
                                className="rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-1 text-[11px] text-[var(--cw-text)] outline-none"
                              >
                                <option value="owner">管理员</option>
                                <option value="contributor">协作者</option>
                                <option value="observer">只读</option>
                              </select>
                              <button
                                type="button"
                                title="移除成员"
                                onClick={() => void handleRemoveMember(member.peerPubkey)}
                                className="rounded-lg p-1 text-[var(--cw-text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Card 3: Trusted Devices & Kill Switch */}
          <div className="cw-glass rounded-2xl p-5 text-xs">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-emerald-500" />
                <span className="text-sm font-semibold text-[var(--cw-text)]">
                  已信任设备 ({activeDevices.length})
                </span>
              </div>

              {activeDevices.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleKillSwitch()}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 font-medium transition ${
                    confirmKillSwitch
                      ? 'bg-rose-600 text-white'
                      : 'border border-rose-500/35 bg-rose-500/10 text-rose-500 hover:bg-rose-500/20'
                  }`}
                >
                  <Power className="h-3.5 w-3.5" />
                  <span>{confirmKillSwitch ? '再次点击确认吊销全部设备' : '一键总闸'}</span>
                </button>
              )}
            </div>

            {trustedDevices.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--cw-border)] py-6 text-center text-[var(--cw-text-faint)]">
                暂无已配对的远程设备
              </div>
            ) : (
              <div className="divide-y divide-[var(--cw-border)]">
                {trustedDevices.map((dev) => (
                  <div
                    key={dev.id}
                    className="flex items-center justify-between gap-3 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-[var(--cw-text)]">
                          {dev.displayName}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                            dev.active
                              ? 'bg-emerald-500/15 text-emerald-500'
                              : 'bg-[var(--cw-card-soft)] text-[var(--cw-text-faint)]'
                          }`}
                        >
                          {dev.active ? '已授权' : '已吊销'}
                        </span>
                        {dev.isOwnerDevice && (
                          <span className="rounded bg-[var(--cw-active-pill)] px-1.5 py-0.5 text-[10px] text-[var(--cw-active-pill-text)]">
                            Owner
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                        {dev.peerPubkey.slice(0, 18)}…
                        {dev.lastSeenAt
                          ? ` · 最近活跃 ${new Date(dev.lastSeenAt).toLocaleString()}`
                          : ''}
                      </div>
                    </div>

                    {dev.active && (
                      <button
                        type="button"
                        onClick={() => void handleRevokeDevice(dev.id)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--cw-border)] px-2.5 py-1 text-[11px] text-[var(--cw-text-muted)] transition hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <Trash2 className="h-3 w-3" />
                        <span>踢出</span>
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
      <RemoteGuideModal
        open={guideOpen}
        initialTab={guideTab}
        onClose={() => setGuideOpen(false)}
      />
    </div>
  );
};
