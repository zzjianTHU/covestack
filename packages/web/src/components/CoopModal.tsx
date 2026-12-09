import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowRightLeft,
  Check,
  Copy,
  GitBranch,
  GitMerge,
  Loader2,
  LogOut,
  Send,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import type {
  CoopGeniePermission,
  CoopSharedEngineOffer,
  EngineConfig,
} from '@coveworker/shared';
import { api } from '../lib/api';
import { useCoveStore } from '../store/useCoveStore';
import { EngineBrandIcon, resolveEngineVendor } from './ui/EngineBrandIcon';
import { GlassSelect } from './ui/GlassSelect';

function encodeRoomInviteBundle(relayUrl: string, roomCode: string): string {
  const payload = JSON.stringify({ r: relayUrl, c: roomCode });
  const b64 = btoa(unescape(encodeURIComponent(payload)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `cove-room://${b64}`;
}

function tryDecodeRoomInviteBundle(raw: string): { relayUrl?: string; roomCode?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('cove-room://')) return null;
  try {
    const b64 = trimmed
      .slice('cove-room://'.length)
      .replace(/-/g, '+')
      .replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const json = decodeURIComponent(escape(atob(padded)));
    const parsed = JSON.parse(json) as { r?: string; c?: string };
    return {
      relayUrl: parsed.r,
      roomCode: parsed.c,
    };
  } catch {
    return null;
  }
}

const PERMISSION_OPTIONS: Array<{ value: CoopGeniePermission; label: string }> = [
  { value: 'off', label: '不开放' },
  { value: 'ask', label: '需我确认' },
  { value: 'auto', label: '免审直连' },
];

export const CoopModal: React.FC = () => {
  const {
    coopModalOpen,
    setCoopModalOpen,
    coopState,
    refreshCoopState,
    refreshBoard,
    activeProjectId,
    projects,
    engines,
    openWorktreeReview,
    showToast,
  } = useCoveStore();

  const [entryTab, setEntryTab] = useState<'host' | 'join'>('host');
  const [selfName, setSelfName] = useState(
    () => localStorage.getItem('cove-coop-nickname') || ''
  );
  const [relayUrlInput, setRelayUrlInput] = useState(
    () => localStorage.getItem('cove-coop-relay-url') || ''
  );
  const [enablePublicTunnel, setEnablePublicTunnel] = useState(false);
  const [showCustomRelayInput, setShowCustomRelayInput] = useState(false);
  const [roomCodeInput, setRoomCodeInput] = useState('');
  const [passcodeInput, setPasscodeInput] = useState('');
  const [dailyLimitDraft, setDailyLimitDraft] = useState(80);
  const [permDraft, setPermDraft] = useState<Record<string, CoopGeniePermission>>({});
  const [submitting, setSubmitting] = useState(false);
  const [copiedInvite, setCopiedInvite] = useState(false);

  // Quick Dispatch Form (Host -> Teammate's Shared Subscription / API Offer)
  const [selectedOfferKey, setSelectedOfferKey] = useState('');
  const [dispatchTitle, setDispatchTitle] = useState('');
  const [dispatchPrompt, setDispatchPrompt] = useState('');
  const [dispatching, setDispatching] = useState(false);
  const [mergingGoalId, setMergingGoalId] = useState<string | null>(null);

  useEffect(() => {
    if (!coopModalOpen) return;
    void refreshCoopState();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCoopModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [coopModalOpen, refreshCoopState, setCoopModalOpen]);

  useEffect(() => {
    if (!coopState) return;
    setPermDraft(coopState.localPermissions || {});
    setDailyLimitDraft(coopState.localDailyRunLimit || 80);
    if (!selfName && coopState.selfName) {
      setSelfName(coopState.selfName);
    }
  }, [coopState]);

  const shareableLocalEngines = useMemo(
    () =>
      engines.filter(
        (e) =>
          e.id !== 'mock' &&
          e.envVars?.COVE_PEER_AGENT !== '1' &&
          (e.healthStatus === 'ok' || permDraft[e.id] === 'ask' || permDraft[e.id] === 'auto')
      ),
    [engines, permDraft]
  );

  const remoteOffers = useMemo(() => {
    if (!coopState) return [];
    const list: Array<CoopSharedEngineOffer & { compositeKey: string }> = [];
    for (const peer of coopState.peers) {
      if (peer.peerId === coopState.selfPeerId || !peer.online) continue;
      for (const offer of peer.offers) {
        if (offer.permission === 'off') continue;
        list.push({
          ...offer,
          peerId: peer.peerId,
          peerName: peer.name,
          compositeKey: `${peer.peerId}::${offer.offerId}`,
        });
      }
    }
    return list;
  }, [coopState]);

  useEffect(() => {
    if (remoteOffers.length > 0 && !remoteOffers.some((o) => o.compositeKey === selectedOfferKey)) {
      setSelectedOfferKey(remoteOffers[0].compositeKey);
    }
  }, [remoteOffers, selectedOfferKey]);

  if (!coopModalOpen) return null;

  const activeProject = projects.find((p) => p.id === activeProjectId);
  const isConnected = Boolean(coopState && coopState.mode !== 'offline');
  const isHost = coopState?.mode === 'host';

  const handleRoomCodeOrBundleInput = (val: string) => {
    const decoded = tryDecodeRoomInviteBundle(val);
    if (decoded) {
      if (decoded.relayUrl) setRelayUrlInput(decoded.relayUrl);
      if (decoded.roomCode) setRoomCodeInput(decoded.roomCode);
      showToast('已自动解析房间码与中继服务器地址');
      return;
    }
    setRoomCodeInput(val);
  };

  const handleHostRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeProjectId) return;
    setSubmitting(true);
    try {
      const nick = selfName.trim() || '房主';
      localStorage.setItem('cove-coop-nickname', nick);
      if (relayUrlInput.trim()) {
        localStorage.setItem('cove-coop-relay-url', relayUrlInput.trim());
      }
      await api.updateCoopPermissions({
        permissions: permDraft,
        dailyRunLimit: dailyLimitDraft,
      });
      const next = await api.hostCoopRoom({
        projectId: activeProjectId,
        hostName: nick,
        relayUrl: relayUrlInput.trim() || undefined,
        enablePublicTunnel: !relayUrlInput.trim() && enablePublicTunnel,
        passcode: passcodeInput.trim() || undefined,
      });
      await refreshCoopState();
      showToast(`联机房间 ${next.roomCode} 已开启`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '开启联机房间失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleJoinRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roomCodeInput.trim() || !relayUrlInput.trim()) {
      showToast('请填写房间邀请串（或填写 6 位房间码与中继地址）');
      return;
    }
    setSubmitting(true);
    try {
      const nick = selfName.trim() || '协作成员';
      localStorage.setItem('cove-coop-nickname', nick);
      localStorage.setItem('cove-coop-relay-url', relayUrlInput.trim());
      const next = await api.joinCoopRoom({
        roomCode: roomCodeInput.trim(),
        peerName: nick,
        relayUrl: relayUrlInput.trim(),
        passcode: passcodeInput.trim() || undefined,
        permissions: permDraft,
        dailyRunLimit: dailyLimitDraft,
      });
      await refreshCoopState();
      showToast(`已加入房间 ${next.roomCode}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '加入房间失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLeaveRoom = async () => {
    setSubmitting(true);
    try {
      await api.leaveCoopRoom();
      await refreshCoopState();
      showToast(isHost ? '已关闭联机房间' : '已离开联机房间');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '断开联机失败');
    } finally {
      setSubmitting(false);
    }
  };

  const handleChangeEnginePerm = async (eng: EngineConfig, nextPerm: CoopGeniePermission) => {
    const updated = { ...permDraft, [eng.id]: nextPerm };
    setPermDraft(updated);
    if (isConnected) {
      try {
        await api.updateCoopPermissions({
          permissions: updated,
          dailyRunLimit: dailyLimitDraft,
        });
        await refreshCoopState();
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新共享权限失败');
      }
    }
  };

  const handleCopyInvite = async () => {
    if (!coopState?.roomCode) return;
    const url = coopState.embeddedRelayUrl || coopState.relayUrl || '';
    const text = url
      ? encodeRoomInviteBundle(url, coopState.roomCode)
      : coopState.roomCode;
    await navigator.clipboard.writeText(text);
    setCopiedInvite(true);
    setTimeout(() => setCopiedInvite(false), 2000);
    showToast('已复制一键进房口令，发给好友直接粘贴即可进房');
  };

  const handleDispatchRemoteTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dispatchPrompt.trim() || !selectedOfferKey || !activeProjectId) return;
    const chosen = remoteOffers.find((o) => o.compositeKey === selectedOfferKey);
    if (!chosen) return;
    setDispatching(true);
    try {
      await api.dispatchCoopTask({
        projectId: activeProjectId,
        title: dispatchTitle.trim() || undefined,
        prompt: dispatchPrompt.trim(),
        targetPeerId: chosen.peerId,
        offerId: chosen.offerId,
      });
      setDispatchTitle('');
      setDispatchPrompt('');
      await refreshBoard();
      await refreshCoopState();
      showToast(`已派发隔离任务至 ${chosen.peerName} 的 ${chosen.engineName}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '派发任务失败');
    } finally {
      setDispatching(false);
    }
  };

  const handleMergeGoal = async (goalId: string) => {
    setMergingGoalId(goalId);
    try {
      const res = await api.mergeCoopGoal(goalId);
      await refreshBoard();
      await refreshCoopState();
      showToast(`PMO 审核合入完成：已合并至 ${res.targetBranch} (${res.commitSha})`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '合并补丁失败');
    } finally {
      setMergingGoalId(null);
    }
  };

  const renderPermissionMatrix = () => (
    <div className="space-y-2 rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-[12.5px] font-semibold tracking-tight text-[var(--cw-text)]">
            共享我本机已认证的订阅 CLI 与 API 引擎
          </div>
          <div className="mt-0.5 text-[11px] text-[var(--cw-text-muted)]">
            任务在隔离沙箱运行本机原生 Harness，账号凭证不出本机，完成后只回传补丁并自动清空沙箱
          </div>
        </div>
        {shareableLocalEngines.length > 0 && (
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={async () => {
                const next: Record<string, CoopGeniePermission> = { ...permDraft };
                for (const eng of shareableLocalEngines) next[eng.id] = 'ask';
                setPermDraft(next);
                if (isConnected) {
                  await api.updateCoopPermissions({
                    permissions: next,
                    dailyRunLimit: dailyLimitDraft,
                  });
                  await refreshCoopState();
                }
              }}
              className="rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)] px-2 py-1 text-[10.5px] font-medium text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]"
            >
              全设为需确认
            </button>
            <button
              type="button"
              onClick={async () => {
                const next: Record<string, CoopGeniePermission> = { ...permDraft };
                for (const eng of shareableLocalEngines) next[eng.id] = 'off';
                setPermDraft(next);
                if (isConnected) {
                  await api.updateCoopPermissions({
                    permissions: next,
                    dailyRunLimit: dailyLimitDraft,
                  });
                  await refreshCoopState();
                }
              }}
              className="rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)] px-2 py-1 text-[10.5px] font-medium text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]"
            >
              全部关闭
            </button>
          </div>
        )}
      </div>

      {shareableLocalEngines.length === 0 ? (
        <div className="rounded-xl bg-[var(--cw-bg)]/60 px-3 py-2.5 text-[11.5px] text-[var(--cw-text-faint)]">
          当前暂无就绪的本机 CLI 或 API 引擎，可先在「设置 → 引擎与节点」完成登录或添加密钥
        </div>
      ) : (
        <div className="space-y-1.5 pt-1">
          {shareableLocalEngines.map((eng) => {
            const vendor = resolveEngineVendor(eng);
            const cur = permDraft[eng.id] || 'off';
            const isSub = eng.type !== 'api';
            return (
              <div
                key={eng.id}
                className="flex items-center justify-between gap-3 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/55 px-3 py-2"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <EngineBrandIcon vendor={vendor} size={18} />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[12px] font-medium text-[var(--cw-text)]">
                        {eng.name}
                      </span>
                      <span className="shrink-0 rounded bg-[var(--cw-surface-hover)] px-1.5 py-0.5 text-[10px] text-[var(--cw-text-muted)]">
                        {isSub ? '本机订阅 CLI' : 'API 引擎'}
                      </span>
                    </div>
                    <div className="truncate font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                      {eng.defaultModel}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1 rounded-lg bg-[var(--cw-surface)] p-0.5">
                  {PERMISSION_OPTIONS.map((opt) => {
                    const active = cur === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => void handleChangeEnginePerm(eng, opt.value)}
                        className={`rounded-md px-2 py-1 text-[10.5px] font-medium transition ${
                          active
                            ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)] shadow-xs'
                            : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  return createPortal(
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) setCoopModalOpen(false);
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm"
    >
      <div className="cw-popover cw-modal-pop flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl shadow-2xl">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--cw-border)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <Users className="h-4 w-4 text-[var(--cw-text-muted)]" />
            <div>
              <h3 className="text-[14px] font-semibold tracking-tight text-[var(--cw-text)]">
                联机协作与订阅算力共享
              </h3>
              <p className="text-[11px] text-[var(--cw-text-muted)]">
                免 Tailscale 组网 · 按任务沙箱隔离跑原装 CLI · 补丁经主机 PMO 审核合入
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭联机窗口"
            onClick={() => setCoopModalOpen(false)}
            className="rounded-full p-1.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          {!isConnected ? (
            <>
              <div className="inline-flex rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-1">
                <button
                  type="button"
                  onClick={() => setEntryTab('host')}
                  className={`rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
                    entryTab === 'host'
                      ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)] shadow-xs'
                      : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                  }`}
                >
                  创建项目房间（房主）
                </button>
                <button
                  type="button"
                  onClick={() => setEntryTab('join')}
                  className={`rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
                    entryTab === 'join'
                      ? 'bg-[var(--cw-active-pill)] text-[var(--cw-active-pill-text)] shadow-xs'
                      : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                  }`}
                >
                  加入好友房间（贡献/协作）
                </button>
              </div>

              {entryTab === 'host' ? (
                <form onSubmit={handleHostRoom} className="space-y-3.5">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--cw-text-muted)]">
                        联机项目组
                      </label>
                      <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 font-medium text-[var(--cw-text)]">
                        {activeProject?.name || '当前项目'}
                      </div>
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--cw-text-muted)]">
                        你的显示昵称
                      </label>
                      <input
                        value={selfName}
                        onChange={(e) => setSelfName(e.target.value)}
                        placeholder="例如：Bennie"
                        className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 outline-none focus:border-[var(--cw-accent)]"
                      />
                    </div>
                  </div>

                  <div className="space-y-2 rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3.5">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-[12.5px] font-semibold tracking-tight text-[var(--cw-text)]">
                          跨城市 / 跨国异地直连（免买服务器 · 免装 Tailscale）
                        </div>
                        <div className="mt-0.5 text-[11px] text-[var(--cw-text-muted)]">
                          开启后自动为内置中继分配公网加密 <code className="font-mono">wss://</code> 隧道并写入进房口令，异地好友直接粘贴口令秒进
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setEnablePublicTunnel((v) => !v)}
                        className={`shrink-0 rounded-full px-3 py-1 text-[11px] font-medium transition ${
                          enablePublicTunnel && !relayUrlInput.trim()
                            ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                            : 'border border-[var(--cw-border)] bg-[var(--cw-bg)] text-[var(--cw-text-muted)]'
                        }`}
                      >
                        {enablePublicTunnel && !relayUrlInput.trim()
                          ? '已开启临时公网隧道（适合海外主机开房）'
                          : '默认局域网直连（点击开启公网隧道）'}
                      </button>
                    </div>

                    <div>
                      <button
                        type="button"
                        onClick={() => setShowCustomRelayInput((v) => !v)}
                        className="text-[11px] text-[var(--cw-text-faint)] hover:text-[var(--cw-text)]"
                      >
                        {showCustomRelayInput || relayUrlInput
                          ? '收起自定义中继服务器地址'
                          : '已有固定云服务器 / Cloudflare Workers 中继？点击填入'}
                      </button>
                      {(showCustomRelayInput || Boolean(relayUrlInput)) && (
                        <input
                          value={relayUrlInput}
                          onChange={(e) => setRelayUrlInput(e.target.value)}
                          placeholder="例如 wss://covestack-relay.yourname.workers.dev"
                          className="mt-1.5 w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                        />
                      )}
                    </div>
                  </div>

                  {renderPermissionMatrix()}

                  <div className="flex justify-end pt-1">
                    <button
                      type="submit"
                      disabled={submitting}
                      className="inline-flex items-center gap-1.5 rounded-full bg-[var(--cw-text)] px-4 py-2 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-50"
                    >
                      {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      <span>开启联机房间</span>
                    </button>
                  </div>
                </form>
              ) : (
                <form onSubmit={handleJoinRoom} className="space-y-3.5">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--cw-text-muted)]">
                        房间邀请口令或 6 位房间码
                      </label>
                      <input
                        required
                        value={roomCodeInput}
                        onChange={(e) => handleRoomCodeOrBundleInput(e.target.value)}
                        placeholder="粘贴 cove-room://... 或 COVE-AB1234"
                        className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-[var(--cw-text-muted)]">
                        你的显示昵称
                      </label>
                      <input
                        required
                        value={selfName}
                        onChange={(e) => setSelfName(e.target.value)}
                        placeholder="例如：Charles"
                        className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 outline-none focus:border-[var(--cw-accent)]"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="mb-1 block text-[11px] text-[var(--cw-text-muted)]">
                      中继服务器地址（粘贴邀请口令会自动填入）
                    </label>
                    <input
                      required
                      value={relayUrlInput}
                      onChange={(e) => setRelayUrlInput(e.target.value)}
                      placeholder="ws://... 或 wss://..."
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono outline-none focus:border-[var(--cw-accent)]"
                    />
                  </div>

                  {renderPermissionMatrix()}

                  <div className="flex justify-end pt-1">
                    <button
                      type="submit"
                      disabled={submitting}
                      className="inline-flex items-center gap-1.5 rounded-full bg-[var(--cw-text)] px-4 py-2 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-50"
                    >
                      {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      <span>加入房间并同步开放引擎</span>
                    </button>
                  </div>
                </form>
              )}
            </>
          ) : (
            <>
              {/* Active Room Summary Banner */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-sm font-semibold text-[var(--cw-text)]">
                      {coopState?.roomCode}
                    </span>
                    <span className="rounded-md bg-emerald-500/12 px-2 py-0.5 text-[10.5px] font-medium text-emerald-600 dark:text-emerald-400">
                      {isHost ? '我是房主 (PMO 主控)' : `已连入 ${coopState?.hostName || '房主'} 的房间`}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--cw-text-muted)]">
                    项目：{coopState?.projectName} · 在线 {coopState?.peers.filter((p) => p.online).length || 1} 人 · 中继{' '}
                    <span className="font-mono">{coopState?.embeddedRelayUrl || coopState?.relayUrl}</span>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyInvite()}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--cw-border)] bg-[var(--cw-bg)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--cw-text)] transition hover:bg-[var(--cw-surface-hover)]"
                  >
                    {copiedInvite ? (
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    <span>复制进房口令</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleLeaveRoom()}
                    disabled={submitting}
                    className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-[11.5px] font-medium text-rose-500 transition hover:bg-rose-500/20"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    <span>{isHost ? '关闭房间' : '离开房间'}</span>
                  </button>
                </div>
              </div>

              {/* Pending Approval Requests for Local Subscription / API */}
              {coopState && coopState.pendingApprovals.length > 0 && (
                <div className="space-y-2 rounded-2xl border border-amber-500/35 bg-amber-500/10 p-3.5">
                  <div className="flex items-center gap-1.5 text-[12px] font-semibold text-amber-600 dark:text-amber-400">
                    <ShieldCheck className="h-4 w-4" />
                    <span>待你确认的算力调用请求</span>
                  </div>
                  {coopState.pendingApprovals.map((req) => (
                    <div
                      key={req.requestId}
                      className="flex items-center justify-between gap-3 rounded-xl bg-[var(--cw-bg)]/85 p-3"
                    >
                      <div className="min-w-0">
                        <div className="text-[12px] font-medium text-[var(--cw-text)]">
                          {req.requesterName} 请求调用你的 <strong>{req.engineName}</strong> 执行任务「{req.taskTitle}」
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-[var(--cw-text-muted)]">
                          {req.promptPreview}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void api.respondCoopApproval(req.requestId, false)}
                          className="rounded-lg border border-[var(--cw-border)] px-2.5 py-1 text-[11px] text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                        >
                          拒绝
                        </button>
                        <button
                          type="button"
                          onClick={() => void api.respondCoopApproval(req.requestId, true)}
                          className="rounded-lg bg-emerald-600 px-3 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
                        >
                          同意调用
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* File Collision Guard Alert */}
              {coopState && coopState.collisions.length > 0 && (
                <div className="rounded-2xl border border-amber-500/35 bg-amber-500/10 p-3 text-[11.5px] text-amber-600 dark:text-amber-400">
                  <div className="flex items-center gap-1.5 font-semibold">
                    <AlertTriangle className="h-3.5 w-3.5" />
                    <span>并行文件修改重叠提醒（主机 PMO 合并时请重点核对 Diff）</span>
                  </div>
                  <div className="mt-1 space-y-0.5 text-[11px]">
                    {coopState.collisions.map((c) => (
                      <div key={c.filePath}>
                        <code className="font-mono">{c.filePath}</code>：{c.owners.join(' 与 ')}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Online Members & Host Dispatch to Friend's Subscription / API */}
              <div className="space-y-2.5 rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3.5">
                <div className="text-[12.5px] font-semibold tracking-tight text-[var(--cw-text)]">
                  房间成员与开放的订阅 / API 节点
                </div>
                <div className="space-y-1.5">
                  {coopState?.peers.map((p) => (
                    <div
                      key={p.peerId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/55 px-3 py-2"
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={`h-2 w-2 rounded-full ${
                            p.online ? 'bg-emerald-500' : 'bg-[var(--cw-text-faint)]'
                          }`}
                        />
                        <span className="text-[12px] font-medium text-[var(--cw-text)]">
                          {p.name}
                          {p.peerId === coopState.selfPeerId ? '（我）' : ''}
                        </span>
                        {p.isHost && (
                          <span className="rounded bg-[var(--cw-surface-hover)] px-1.5 py-0.5 text-[10px] text-[var(--cw-text-muted)]">
                            房主 PMO
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {p.offers.length === 0 ? (
                          <span className="text-[10.5px] text-[var(--cw-text-faint)]">
                            暂未开放本机引擎
                          </span>
                        ) : (
                          p.offers.map((o) => (
                            <span
                              key={o.offerId}
                              className="rounded-md border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2 py-0.5 text-[10.5px] text-[var(--cw-text)]"
                            >
                              {o.engineName}（{o.isSubscriptionCli ? '订阅' : 'API'} · 余 {o.remainingRuns24h}）
                            </span>
                          ))
                        )}
                        {isHost && !p.isHost && p.online && (
                          <button
                            type="button"
                            onClick={() => void api.handoffCoopHost(p.peerId)}
                            title="移交房主权限"
                            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                          >
                            <ArrowRightLeft className="h-3 w-3" />
                            <span>移交房主</span>
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>

                {isHost && remoteOffers.length > 0 && (
                  <form
                    onSubmit={handleDispatchRemoteTask}
                    className="mt-3 space-y-2.5 border-t border-[var(--cw-border)] pt-3"
                  >
                    <div className="text-[12px] font-semibold text-[var(--cw-text)]">
                      调用好友订阅 / API 引擎执行隔离任务（自动回传 Worktree 补丁交由主机 PMO 审核）
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <GlassSelect
                        value={selectedOfferKey}
                        onChange={setSelectedOfferKey}
                        options={remoteOffers.map((o) => ({
                          value: o.compositeKey,
                          label: `${o.peerName} · ${o.engineName} (${o.isSubscriptionCli ? '订阅 CLI' : 'API'})`,
                        }))}
                      />
                      <input
                        value={dispatchTitle}
                        onChange={(e) => setDispatchTitle(e.target.value)}
                        placeholder="任务标题（选填，默认从指令提取）"
                        className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-1.5 text-xs outline-none focus:border-[var(--cw-accent)]"
                      />
                    </div>
                    <div className="flex gap-2">
                      <input
                        required
                        value={dispatchPrompt}
                        onChange={(e) => setDispatchPrompt(e.target.value)}
                        placeholder="输入要交给好友节点在隔离沙箱完成的开发或重构任务…"
                        className="flex-1 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 text-xs outline-none focus:border-[var(--cw-accent)]"
                      />
                      <button
                        type="submit"
                        disabled={dispatching}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--cw-text)] px-3.5 py-2 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-50"
                      >
                        {dispatching ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Send className="h-3.5 w-3.5" />
                        )}
                        <span>派发</span>
                      </button>
                    </div>
                  </form>
                )}
              </div>

              {/* Active Isolated Task Runs & Host PMO Merge Gate */}
              {coopState && coopState.assignments.length > 0 && (
                <div className="space-y-2 rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)] p-3.5">
                  <div className="text-[12.5px] font-semibold tracking-tight text-[var(--cw-text)]">
                    任务级隔离执行与 PMO 合并审核
                  </div>
                  <div className="space-y-1.5">
                    {coopState.assignments.map((a) => (
                      <div
                        key={a.goalId}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/55 px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-[12px] font-medium text-[var(--cw-text)]">
                              {a.taskTitle}
                            </span>
                            <span className="shrink-0 rounded bg-[var(--cw-surface-hover)] px-1.5 py-0.5 text-[10px] text-[var(--cw-text-muted)]">
                              {a.assigneeName} · {a.engineName}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[10.5px] text-[var(--cw-text-faint)]">
                            {a.status === 'pending_approval' && '等待好友点击同意调用…'}
                            {a.status === 'running' && '远端隔离沙箱原生 CLI 执行中…'}
                            {a.status === 'patch_ready' &&
                              `补丁已落入本机隔离 Worktree（变更 ${a.filesTouched.length} 个文件），待主机 PMO 审核`}
                            {a.status === 'merged' && '已由主机 PMO 审核并合入主分支'}
                            {a.status === 'node_offline' && '执行节点离线，可重新派发'}
                            {a.status === 'failed' && `执行未通过：${a.error || '异常'}`}
                          </div>
                        </div>

                        {isHost && a.status === 'patch_ready' && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            {a.worktreeId && (
                              <button
                                type="button"
                                onClick={() => {
                                  openWorktreeReview(a.worktreeId!, 'diff');
                                  setCoopModalOpen(false);
                                }}
                                className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border)] bg-[var(--cw-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]"
                              >
                                <GitBranch className="h-3 w-3" />
                                <span>审阅 Diff</span>
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={mergingGoalId === a.goalId}
                              onClick={() => void handleMergeGoal(a.goalId)}
                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                            >
                              {mergingGoalId === a.goalId ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <GitMerge className="h-3 w-3" />
                              )}
                              <span>PMO 批准合并</span>
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {renderPermissionMatrix()}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
