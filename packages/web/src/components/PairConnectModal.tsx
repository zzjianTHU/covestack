import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { RemoteTrustTier } from '@coveworker/shared';
import { ChevronDown, ChevronRight, Cpu, HelpCircle, Loader2, Server, X } from 'lucide-react';
import { api } from '../lib/api';
import {
  buildBrowserPairingPayload,
  getOrCreateBrowserIdentity,
  normalizeHttpBase,
  parsePairUrl,
  submitRelayPairingClaim,
} from '../lib/remote-hosts';
import { useCoveStore } from '../store/useCoveStore';
import { RemoteGuideModal } from './RemoteGuideModal';

export const PairConnectModal: React.FC = () => {
  const {
    pairModalOpen,
    pairModalIntent,
    setPairModalOpen,
    addRemoteHost,
    refreshRelayState,
    refreshEnginesAndQuota,
    showToast,
  } = useCoveStore();

  const [intent, setIntent] = useState<'cli' | 'host'>(pairModalIntent);

  // CLI peer connect state
  const [trustTier, setTrustTier] = useState<RemoteTrustTier>('friend');
  const [cliAlias, setCliAlias] = useState('好友的 Mac');
  const [cliAliasTouched, setCliAliasTouched] = useState(false);
  const [cliPairUrl, setCliPairUrl] = useState('');
  const [cliMoreOpen, setCliMoreOpen] = useState(false);
  const [cliManualMode, setCliManualMode] = useState(false);
  const [cliTransport, setCliTransport] = useState<'direct' | 'relay'>('direct');
  const [cliEndpoint, setCliEndpoint] = useState('');
  const [cliRoomId, setCliRoomId] = useState('');
  const [cliToken, setCliToken] = useState('');

  // Remote host control state
  const [pairUrl, setPairUrl] = useState('');
  const [hostMoreOpen, setHostMoreOpen] = useState(false);
  const [hostManualMode, setHostManualMode] = useState(false);
  const [hostAlias, setHostAlias] = useState('我的 24×7 服务器');
  const [deviceNickname, setDeviceNickname] = useState(() =>
    typeof navigator !== 'undefined' && /iPhone|Android|Mobile/i.test(navigator.userAgent)
      ? '手机 PWA'
      : '远程终端'
  );
  const [githubUsername, setGithubUsername] = useState('');
  const [relaySecretOverride, setRelaySecretOverride] = useState('');
  const [manualMode, setManualMode] = useState<'direct' | 'relay'>('direct');
  const [manualEndpoint, setManualEndpoint] = useState('');
  const [manualRoomId, setManualRoomId] = useState('');
  const [manualToken, setManualToken] = useState('');

  const [connecting, setConnecting] = useState(false);
  const [stageText, setStageText] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);

  useEffect(() => {
    if (!pairModalOpen) return;
    setIntent(pairModalIntent);
    setErrorMsg(null);
    setStageText(null);
    if (typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      if (sp.get('ticket') && sp.get('secret') && sp.get('room')) {
        setIntent('host');
        setHostManualMode(false);
        setPairUrl(window.location.href);
      }
    }
  }, [pairModalOpen, pairModalIntent]);

  if (!pairModalOpen) return null;

  const handleClose = () => {
    if (connecting) return;
    setPairModalOpen(false);
    setErrorMsg(null);
    setStageText(null);
  };

  const handleTrustTierChange = (next: RemoteTrustTier) => {
    setTrustTier(next);
    if (!cliAliasTouched) {
      setCliAlias(next === 'self_24x7' ? '我的 24×7 服务器' : '好友的 Mac');
    }
  };

  const handleCliSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!cliManualMode && !cliPairUrl.trim()) {
      setErrorMsg('请粘贴对方发来的分享口令或配对链接');
      return;
    }
    if (cliManualMode) {
      if (!cliEndpoint.trim() || !cliToken.trim()) {
        setErrorMsg('请填写对端地址与 Device Token');
        return;
      }
      if (cliTransport === 'relay' && !cliRoomId.trim()) {
        setErrorMsg('中继模式需要填写 Room ID');
        return;
      }
    }

    setConnecting(true);
    setStageText(cliManualMode ? '正在建立算力通道...' : '正在连接并同步对方 CLI...');
    try {
      const conn = await api.connectPeerWorker(
        cliManualMode
          ? {
              name: cliAlias.trim() || (trustTier === 'self_24x7' ? '24×7 服务器' : '好友节点'),
              mode: cliTransport,
              trustTier,
              ...(cliTransport === 'direct'
                ? { directUrl: cliEndpoint.trim() }
                : {
                    relayUrl: cliEndpoint.trim(),
                    roomId: cliRoomId.trim(),
                    relaySecret: relaySecretOverride.trim() || undefined,
                  }),
              deviceToken: cliToken.trim(),
            }
          : {
              name: cliAlias.trim() || (trustTier === 'self_24x7' ? '24×7 服务器' : '好友节点'),
              pairUrl: cliPairUrl.trim(),
              trustTier,
              relaySecret: relaySecretOverride.trim() || undefined,
            }
      );

      await Promise.allSettled([refreshRelayState(), refreshEnginesAndQuota()]);
      setPairModalOpen(false);
      setCliPairUrl('');
      setCliToken('');
      showToast(`已接入「${conn.name}」(${conn.offers.length} 个 CLI)`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '借用算力连接失败');
    } finally {
      setConnecting(false);
      setStageText(null);
    }
  };

  const handleHostSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (hostManualMode) {
      if (!manualEndpoint.trim() || !manualToken.trim()) {
        setErrorMsg('请填写服务器地址与 Device Token');
        return;
      }
      if (manualMode === 'relay' && !manualRoomId.trim()) {
        setErrorMsg('中继模式需要填写 Room ID');
        return;
      }
      await addRemoteHost({
        id: `host_${Date.now()}`,
        name: hostAlias.trim() || '远程节点',
        mode: manualMode,
        ...(manualMode === 'direct'
          ? { directUrl: manualEndpoint.trim() }
          : {
              relayUrl: manualEndpoint.trim(),
              roomId: manualRoomId.trim(),
              relaySecret: relaySecretOverride.trim() || undefined,
            }),
        deviceToken: manualToken.trim(),
        addedAt: Date.now(),
      });
      setPairModalOpen(false);
      showToast('已保存远程节点并连接');
      return;
    }

    const parsed = parsePairUrl(pairUrl);
    if (!parsed) {
      setErrorMsg('无法识别该配对链接，请确认包含 room / ticket / secret 参数');
      return;
    }
    if (!parsed.directUrl && !parsed.relayUrl) {
      setErrorMsg('该配对链接未携带直连地址或中继地址');
      return;
    }

    setConnecting(true);
    try {
      setStageText('正在生成设备签名...');
      const id = await getOrCreateBrowserIdentity();
      const timestamp = Date.now();
      const cleanGh = githubUsername.trim().replace(/^@/, '') || undefined;
      const sigPayload = buildBrowserPairingPayload({
        ticketId: parsed.ticketId,
        secret: parsed.secret,
        peerPubkey: id.pubkey,
        displayName: deviceNickname.trim() || '远程客户端',
        timestamp,
        githubUsername: cleanGh,
      });
      const signature = await id.sign(sigPayload);

      if (parsed.directUrl && !parsed.relayUrl) {
        setStageText('已提交直连配对，请在宿主机点击批准...');
        const base = normalizeHttpBase(parsed.directUrl);
        const res = await fetch(`${base}/api/relay/pair/claim`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ticketId: parsed.ticketId,
            secret: parsed.secret,
            peerPubkey: id.pubkey,
            displayName: deviceNickname.trim() || '远程客户端',
            signature,
            timestamp,
            ...(cleanGh ? { githubUsername: cleanGh } : {}),
          }),
        });
        if (!res.ok) {
          const errJson = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(errJson.error || `HTTP ${res.status}`);
        }
        setStageText('已提交，请在宿主机批准后复制 Token 填入「更多选项 → 已有 Token」');
        setConnecting(false);
        return;
      }

      if (!parsed.relayUrl) {
        throw new Error('缺少 Relay URL');
      }

      const effectiveRelaySecret = relaySecretOverride.trim() || parsed.relaySecret || undefined;
      setStageText('已接入中继，等待宿主机批准...');
      const resolved = await submitRelayPairingClaim({
        relayUrl: parsed.relayUrl,
        roomId: parsed.roomId,
        relaySecret: effectiveRelaySecret,
        ticketId: parsed.ticketId,
        secret: parsed.secret,
        peerPubkey: id.pubkey,
        displayName: deviceNickname.trim() || '远程客户端',
        signature,
        timestamp,
        githubUsername: cleanGh,
        onPendingApproval: () => {
          setStageText('请求已送达，请在宿主机点击「批准」...');
        },
      });

      if (!resolved.approved || !resolved.deviceToken) {
        throw new Error('宿主机拒绝了本次配对请求');
      }

      await addRemoteHost({
        id: `host_${Date.now()}`,
        name: hostAlias.trim() || '远程节点',
        mode: 'relay',
        relayUrl: parsed.relayUrl,
        relaySecret: effectiveRelaySecret,
        directUrl: parsed.directUrl,
        roomId: parsed.roomId,
        hostPubkey: parsed.hostPubkey,
        deviceToken: resolved.deviceToken,
        addedAt: Date.now(),
      });
      setPairModalOpen(false);
      setPairUrl('');
      showToast('配对成功，已切换至远程主机');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '配对连接失败');
    } finally {
      setConnecting(false);
      setStageText(null);
    }
  };

  return createPortal(
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="联机与远程接入"
        className="cw-popover cw-modal-pop w-full max-w-md rounded-2xl p-5 text-xs shadow-2xl"
      >
        <div className="mb-4 flex items-center justify-between">
          <div className="inline-flex rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => {
                setIntent('cli');
                setErrorMsg(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 transition ${
                intent === 'cli'
                  ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-xs'
                  : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
              }`}
            >
              <Cpu className="h-3 w-3" />
              <span>借用算力</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIntent('host');
                setErrorMsg(null);
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 transition ${
                intent === 'host'
                  ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-xs'
                  : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
              }`}
            >
              <Server className="h-3 w-3" />
              <span>远程控机</span>
            </button>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              title="查看联机与中继指引"
              aria-label="联机指引"
              onClick={() => setGuideOpen(true)}
              className="rounded-lg p-1 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
            >
              <HelpCircle className="h-4 w-4" />
            </button>
            <button
              type="button"
              aria-label="关闭"
              onClick={handleClose}
              className="rounded-lg p-1 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {intent === 'cli' ? (
          <form onSubmit={handleCliSubmit} className="space-y-3">
            <div className="grid grid-cols-2 gap-2 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => handleTrustTierChange('friend')}
                className={`rounded-lg py-1.5 transition ${
                  trustTier === 'friend'
                    ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-xs'
                    : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                }`}
              >
                🤝 好友算力
              </button>
              <button
                type="button"
                onClick={() => handleTrustTierChange('self_24x7')}
                className={`rounded-lg py-1.5 transition ${
                  trustTier === 'self_24x7'
                    ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-xs'
                    : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                }`}
              >
                ☁️ 我的 24×7
              </button>
            </div>

            {!cliManualMode && (
              <textarea
                rows={2}
                value={cliPairUrl}
                onChange={(e) => setCliPairUrl(e.target.value)}
                placeholder="粘贴对方一键生成的 coveworker://direct?... 或 coveworker://pair?..."
                className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono text-[11px] outline-none focus:border-[var(--cw-accent)]"
              />
            )}

            <div>
              <button
                type="button"
                onClick={() => setCliMoreOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
              >
                {cliMoreOpen ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
                <span>更多选项</span>
              </button>

              {cliMoreOpen && (
                <div className="mt-2 space-y-2.5 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/50 p-3">
                  <input
                    value={cliAlias}
                    onChange={(e) => {
                      setCliAliasTouched(true);
                      setCliAlias(e.target.value);
                    }}
                    placeholder={trustTier === 'self_24x7' ? '节点备注（如：家里 Windows）' : '节点备注（如：好友的 Mac）'}
                    className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 outline-none focus:border-[var(--cw-accent)]"
                  />

                  <div className="flex items-center justify-between">
                    <span className="text-[11px] text-[var(--cw-text-muted)]">改用已有 Token 手动接入</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={cliManualMode}
                      onClick={() => setCliManualMode((v) => !v)}
                      className={`inline-flex h-5 w-9 items-center rounded-full border transition ${
                        cliManualMode
                          ? 'border-emerald-500/40 bg-emerald-500'
                          : 'border-[var(--cw-border-strong)] bg-[var(--cw-card-soft)]'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                          cliManualMode ? 'translate-x-4.5' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                  </div>

                  {cliManualMode && (
                    <>
                      <div className="flex rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/50 p-0.5 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setCliTransport('direct')}
                          className={`flex-1 rounded-md py-1 transition ${
                            cliTransport === 'direct'
                              ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                              : 'text-[var(--cw-text-muted)]'
                          }`}
                        >
                          局域网 / Tailscale 直连
                        </button>
                        <button
                          type="button"
                          onClick={() => setCliTransport('relay')}
                          className={`flex-1 rounded-md py-1 transition ${
                            cliTransport === 'relay'
                              ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                              : 'text-[var(--cw-text-muted)]'
                          }`}
                        >
                          WSS 中继
                        </button>
                      </div>

                      <input
                        value={cliEndpoint}
                        onChange={(e) => setCliEndpoint(e.target.value)}
                        placeholder={
                          cliTransport === 'direct'
                            ? 'http://192.168.x.x:4321 或 http://100.x.x.x:4321'
                            : 'wss://relay.your-domain.com'
                        }
                        className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--cw-accent)]"
                      />

                      {cliTransport === 'relay' && (
                        <input
                          value={cliRoomId}
                          onChange={(e) => setCliRoomId(e.target.value)}
                          placeholder="Room ID (rm_...)"
                          className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--cw-accent)]"
                        />
                      )}

                      <input
                        type="password"
                        value={cliToken}
                        onChange={(e) => setCliToken(e.target.value)}
                        placeholder="Device Token (cwdev_...)"
                        className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--cw-accent)]"
                      />
                    </>
                  )}

                  {(!cliManualMode || cliTransport === 'relay') && (
                    <input
                      type="password"
                      value={relaySecretOverride}
                      onChange={(e) => setRelaySecretOverride(e.target.value)}
                      placeholder="中继密钥 RELAY_SECRET（可选）"
                      className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--cw-accent)]"
                    />
                  )}
                </div>
              )}
            </div>

            {stageText && (
              <div className="flex items-center gap-2 rounded-xl border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-[11px] text-sky-400">
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                <span>{stageText}</span>
              </div>
            )}

            {errorMsg && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-500">
                {errorMsg}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={connecting}
                onClick={handleClose}
                className="rounded-xl px-3 py-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={connecting}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--cw-text)] px-4 py-1.5 font-medium text-[var(--cw-bg)] hover:opacity-90 disabled:opacity-50"
              >
                {connecting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{connecting ? '接入中...' : '立即接入'}</span>
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleHostSubmit} className="space-y-3">
            {!hostManualMode && (
              <textarea
                required
                rows={2}
                value={pairUrl}
                onChange={(e) => setPairUrl(e.target.value)}
                placeholder="粘贴对方发来的配对链接 coveworker://pair?..."
                className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-3 py-2 font-mono text-[11px] outline-none focus:border-[var(--cw-accent)]"
              />
            )}

            <div>
              <button
                type="button"
                onClick={() => setHostMoreOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] text-[var(--cw-text-muted)] transition hover:text-[var(--cw-text)]"
              >
                {hostMoreOpen ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
                <span>更多选项</span>
              </button>

              {hostMoreOpen && (
                <div className="mt-2 space-y-2.5 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/50 p-3">
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      value={hostAlias}
                      onChange={(e) => setHostAlias(e.target.value)}
                      placeholder="对方主机备注名"
                      className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 outline-none focus:border-[var(--cw-accent)]"
                    />
                    <input
                      value={deviceNickname}
                      onChange={(e) => setDeviceNickname(e.target.value)}
                      placeholder="本机昵称"
                      className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 outline-none focus:border-[var(--cw-accent)]"
                    />
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-[11px] text-[var(--cw-text-muted)]">改用已有 Token 直连 / 中继</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={hostManualMode}
                      onClick={() => setHostManualMode((v) => !v)}
                      className={`inline-flex h-5 w-9 items-center rounded-full border transition ${
                        hostManualMode
                          ? 'border-emerald-500/40 bg-emerald-500'
                          : 'border-[var(--cw-border-strong)] bg-[var(--cw-card-soft)]'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform ${
                          hostManualMode ? 'translate-x-4.5' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                  </div>

                  {hostManualMode ? (
                    <>
                      <div className="flex rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/50 p-0.5 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setManualMode('direct')}
                          className={`flex-1 rounded-md py-1 transition ${
                            manualMode === 'direct'
                              ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                              : 'text-[var(--cw-text-muted)]'
                          }`}
                        >
                          局域网 / Tailscale 直连
                        </button>
                        <button
                          type="button"
                          onClick={() => setManualMode('relay')}
                          className={`flex-1 rounded-md py-1 transition ${
                            manualMode === 'relay'
                              ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                              : 'text-[var(--cw-text-muted)]'
                          }`}
                        >
                          WSS 中继
                        </button>
                      </div>

                      <input
                        required
                        value={manualEndpoint}
                        onChange={(e) => setManualEndpoint(e.target.value)}
                        placeholder={
                          manualMode === 'direct'
                            ? 'http://192.168.x.x:4321 或 http://100.x.x.x:4321'
                            : 'wss://relay.your-domain.com'
                        }
                        className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--cw-accent)]"
                      />

                      {manualMode === 'relay' && (
                        <input
                          required
                          value={manualRoomId}
                          onChange={(e) => setManualRoomId(e.target.value)}
                          placeholder="Room ID (rm_...)"
                          className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--cw-accent)]"
                        />
                      )}

                      <input
                        required
                        type="password"
                        value={manualToken}
                        onChange={(e) => setManualToken(e.target.value)}
                        placeholder="Device Token (cwdev_...)"
                        className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--cw-accent)]"
                      />
                    </>
                  ) : (
                    <input
                      value={githubUsername}
                      onChange={(e) => setGithubUsername(e.target.value)}
                      placeholder="GitHub 用户名（可选，加入好友项目时自动核验权限）"
                      className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--cw-accent)]"
                    />
                  )}

                  {(!hostManualMode || manualMode === 'relay') && (
                    <input
                      type="password"
                      value={relaySecretOverride}
                      onChange={(e) => setRelaySecretOverride(e.target.value)}
                      placeholder="中继密钥 RELAY_SECRET（可选）"
                      className="w-full rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/60 px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--cw-accent)]"
                    />
                  )}
                </div>
              )}
            </div>

            {stageText && (
              <div className="flex items-center gap-2 rounded-xl border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-[11px] text-sky-400">
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                <span>{stageText}</span>
              </div>
            )}

            {errorMsg && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-500">
                {errorMsg}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={connecting}
                onClick={handleClose}
                className="rounded-xl px-3 py-1.5 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={connecting}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--cw-text)] px-4 py-1.5 font-medium text-[var(--cw-bg)] hover:opacity-90 disabled:opacity-50"
              >
                {connecting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{hostManualMode ? '保存并连接' : connecting ? '等待批准...' : '发起配对'}</span>
              </button>
            </div>
          </form>
        )}
      </div>
      <RemoteGuideModal
        open={guideOpen}
        initialTab="ways"
        onClose={() => setGuideOpen(false)}
      />
    </div>,
    document.body
  );
};
