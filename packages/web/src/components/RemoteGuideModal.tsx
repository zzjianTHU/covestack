import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  BookOpen,
  Check,
  Cloud,
  Copy,
  Cpu,
  ExternalLink,
  Globe,
  Laptop,
  Server,
  Sparkles,
  Wifi,
  X,
} from 'lucide-react';
import { useCoveStore } from '../store/useCoveStore';

export type RemoteGuideTab = 'ways' | 'relay' | 'steps';

export const SELF_HOST_AGENT_PROMPT = `请帮我在一台轻量服务器或 Cloudflare Workers 上部署 CoveStack 的无状态 WSS 中继服务（源码在本仓库 packages/relay/）：
1. 如用 Cloudflare Workers（免买服务器和域名）：进入 packages/relay/deploy，复制 wrangler.toml.example 为 wrangler.toml，用 npx wrangler secret put RELAY_SECRET 设置随机 32 位密钥后执行 npx wrangler deploy，拿到 https://*.workers.dev 后改成 wss://。
2. 如用 Docker + VPS：在仓库根目录设置 RELAY_SECRET（随机 32 位密钥），执行 docker compose -f packages/relay/deploy/docker-compose.yml up -d --build；并用 Caddy / Nginx / Cloudflare Tunnel 将 127.0.0.1:8787 反代为 HTTPS/WSS 域名。
完成后告诉我最终的 wss://<你的域名> 与 RELAY_SECRET，我会填入 CoveStack 设置 → 远程与中继。`;

const CF_WORKER_CMD = `cd packages/relay/deploy
cp wrangler.toml.example wrangler.toml
npx wrangler secret put RELAY_SECRET
npx wrangler deploy`;

const DOCKER_CMD = `RELAY_SECRET="$(openssl rand -hex 16)" docker compose -f packages/relay/deploy/docker-compose.yml up -d --build`;

interface RemoteGuideModalProps {
  open: boolean;
  initialTab?: RemoteGuideTab;
  onClose: () => void;
}

export const RemoteGuideModal: React.FC<RemoteGuideModalProps> = ({
  open,
  initialTab = 'ways',
  onClose,
}) => {
  const showToast = useCoveStore((s) => s.showToast);
  const [tab, setTab] = useState<RemoteGuideTab>(initialTab);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setCopiedKey(null);
    }
  }, [open, initialTab]);

  if (!open) return null;

  const copyText = async (key: string, text: string, toastMsg: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      showToast(toastMsg);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      showToast('复制失败，请检查剪贴板权限');
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="cw-glass w-full max-w-2xl overflow-hidden rounded-2xl border border-[var(--cw-border-strong)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--cw-border)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-[var(--cw-text-muted)]" />
            <span className="text-sm font-semibold text-[var(--cw-text)]">联机与中继指引</span>
          </div>

          <div className="inline-flex rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] p-0.5 text-[11.5px]">
            <button
              type="button"
              onClick={() => setTab('ways')}
              className={`rounded-lg px-2.5 py-1 transition ${
                tab === 'ways'
                  ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-xs'
                  : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
              }`}
            >
              3 种联机方式
            </button>
            <button
              type="button"
              onClick={() => setTab('relay')}
              className={`rounded-lg px-2.5 py-1 transition ${
                tab === 'relay'
                  ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-xs'
                  : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
              }`}
            >
              获取 WSS 中继
            </button>
            <button
              type="button"
              onClick={() => setTab('steps')}
              className={`rounded-lg px-2.5 py-1 transition ${
                tab === 'steps'
                  ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)] shadow-xs'
                  : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
              }`}
            >
              两机实操
            </button>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="rounded-lg p-1 text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="max-h-[75vh] overflow-y-auto p-5 text-xs">
          {tab === 'ways' && (
            <div className="space-y-3">
              <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/50 p-3.5">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-semibold text-[var(--cw-text)]">
                    <Wifi className="h-4 w-4 text-emerald-500" />
                    <span>1. 同 Wi-Fi 局域网直连</span>
                  </div>
                  <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-medium text-emerald-500">
                    最简单 · 零配置
                  </span>
                </div>
                <p className="leading-relaxed text-[var(--cw-text-muted)]">
                  两台电脑在同一个路由器下，什么都不用装。被借用电脑（如 Windows 台式机）点「一键分享本机算力」，自动带出局域网 IP 口令，另一台电脑直接粘贴即连。
                </p>
              </div>

              <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/50 p-3.5">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-semibold text-[var(--cw-text)]">
                    <Globe className="h-4 w-4 text-sky-400" />
                    <span>2. Tailscale 跨网直连</span>
                  </div>
                  <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10.5px] font-medium text-sky-400">
                    推荐 · 自有设备 / 24×7 服务器
                  </span>
                </div>
                <ul className="space-y-1.5 leading-relaxed text-[var(--cw-text-muted)]">
                  <li>
                    • <strong className="text-[var(--cw-text)]">自己的多台设备</strong>：Mac、Windows、服务器安装{' '}
                    <a
                      href="https://tailscale.com/download"
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-0.5 text-sky-400 hover:underline"
                    >
                      Tailscale
                      <ExternalLink className="h-3 w-3" />
                    </a>{' '}
                    并登录<strong className="text-[var(--cw-text)]">同一个账号</strong>（免费版最多 100 台设备）。
                  </li>
                  <li>
                    • <strong className="text-[var(--cw-text)]">和朋友互通</strong>：不必共用账号，在 Tailscale 控制台对该机器点{' '}
                    <code className="rounded bg-[var(--cw-bg)]/70 px-1 py-0.5 font-mono text-[11px]">Share...</code>{' '}
                    即可单独共享一台设备。
                  </li>
                  <li>
                    • 状态栏显示 Connected（获得 <code className="font-mono text-[11px]">100.x.x.x</code>）后，点「一键分享本机算力」会自动优先选 Tailscale 地址，跨公网点对点直连、零中继。
                  </li>
                </ul>
              </div>

              <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/50 p-3.5">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-semibold text-[var(--cw-text)]">
                    <Cloud className="h-4 w-4 text-violet-400" />
                    <span>3. 自建 WSS 中继</span>
                  </div>
                  <span className="rounded-full bg-violet-500/15 px-2 py-0.5 text-[10.5px] font-medium text-violet-400">
                    跨公网借好友 / 手机控机 · 对方零安装
                  </span>
                </div>
                <p className="leading-relaxed text-[var(--cw-text-muted)]">
                  只要你部署一次无状态中继（约 3 分钟，不存任何代码和消息），好友和手机都不用装 Tailscale，也不用填中继地址，发一个 5 分钟有效口令就能直接连通。
                </p>
                <button
                  type="button"
                  onClick={() => setTab('relay')}
                  className="mt-2 inline-flex items-center gap-1 text-[11.5px] font-medium text-sky-400 hover:underline"
                >
                  查看怎么获取 WSS 中继地址 →
                </button>
              </div>
            </div>
          )}

          {tab === 'relay' && (
            <div className="space-y-3.5">
              <div className="rounded-xl border border-sky-500/25 bg-sky-500/8 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-semibold text-[var(--cw-text)]">
                    <Sparkles className="h-4 w-4 text-sky-400" />
                    <span>最省心：让本地 Agent 自动帮你部署</span>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      void copyText(
                        'agent-prompt',
                        SELF_HOST_AGENT_PROMPT,
                        '已复制部署 Prompt，直接发给聊天里的本地 Agent 执行即可'
                      )
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--cw-text)] px-3 py-1.5 text-[11px] font-medium text-[var(--cw-bg)] hover:opacity-90"
                  >
                    {copiedKey === 'agent-prompt' ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    <span>{copiedKey === 'agent-prompt' ? '已复制' : '复制部署 Prompt'}</span>
                  </button>
                </div>
                <p className="mt-1.5 text-[11.5px] leading-relaxed text-[var(--cw-text-muted)]">
                  复制后发给你的 Claude / Codex / Gemini，它会自动完成部署并把最终的{' '}
                  <code className="font-mono text-[var(--cw-text)]">wss://...</code> 与{' '}
                  <code className="font-mono text-[var(--cw-text)]">RELAY_SECRET</code> 交给你填入本页。
                </p>
              </div>

              <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/50 p-3.5">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--cw-text)]">
                    方式 A · Cloudflare Workers（免买服务器、免买域名）
                  </span>
                  <button
                    type="button"
                    onClick={() => void copyText('cf-cmd', CF_WORKER_CMD, '已复制 Cloudflare Workers 部署命令')}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border)] px-2 py-1 text-[11px] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]"
                  >
                    {copiedKey === 'cf-cmd' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    <span>复制命令</span>
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/80 p-2.5 font-mono text-[11px] leading-relaxed text-[var(--cw-text)]">
                  {CF_WORKER_CMD}
                </pre>
                <p className="mt-2 text-[11.5px] leading-relaxed text-[var(--cw-text-muted)]">
                  部署完成后终端会打印 <code className="font-mono text-[var(--cw-text)]">https://coveworker-relay.xxx.workers.dev</code>，把开头的{' '}
                  <code className="font-mono text-[var(--cw-text)]">https://</code> 改成{' '}
                  <code className="font-mono text-[var(--cw-text)]">wss://</code>，连同你刚才输入的{' '}
                  <code className="font-mono text-[var(--cw-text)]">RELAY_SECRET</code> 填回「传输通道配置」并打开开关即可。
                </p>
              </div>

              <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/50 p-3.5">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="font-semibold text-[var(--cw-text)]">
                    方式 B · 自有轻量服务器 / VPS（Docker，1C1G 即可）
                  </span>
                  <button
                    type="button"
                    onClick={() => void copyText('docker-cmd', DOCKER_CMD, '已复制 Docker 部署命令')}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border)] px-2 py-1 text-[11px] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]"
                  >
                    {copiedKey === 'docker-cmd' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    <span>复制命令</span>
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-lg border border-[var(--cw-border)] bg-[var(--cw-bg)]/80 p-2.5 font-mono text-[11px] leading-relaxed text-[var(--cw-text)]">
                  {DOCKER_CMD}
                </pre>
                <p className="mt-2 text-[11.5px] leading-relaxed text-[var(--cw-text-muted)]">
                  容器默认监听 <code className="font-mono text-[var(--cw-text)]">127.0.0.1:8787</code>，前面套一层 Caddy（自动签证书）或 Cloudflare Tunnel 反代成 HTTPS 域名，即获得{' '}
                  <code className="font-mono text-[var(--cw-text)]">wss://relay.你的域名</code>。
                </p>
              </div>
            </div>
          )}

          {tab === 'steps' && (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/50 p-3.5">
                <div className="mb-2 flex items-center gap-2 font-semibold text-[var(--cw-text)]">
                  <Cpu className="h-4 w-4 text-emerald-500" />
                  <span>借用算力（改我本机代码）</span>
                </div>
                <ol className="space-y-2 leading-relaxed text-[var(--cw-text-muted)]">
                  <li>
                    <strong className="text-[var(--cw-text)]">1. 对方电脑（如 Windows 台式机）</strong>
                    ：打开 CoveStack → 设置 → 远程与中继 → 点「一键分享本机算力」，自动复制口令。
                  </li>
                  <li>
                    <strong className="text-[var(--cw-text)]">2. 我的电脑（如 Mac 笔记本）</strong>
                    ：点「借用算力」→ 粘贴口令 → 点击「接入对方 CLI」。
                  </li>
                  <li>
                    <strong className="text-[var(--cw-text)]">3. 开始干活</strong>
                    ：对方所有可用 CLI 会自动出现在你的引擎列表，给任意 Genie 指定它即可直接修改你本机项目。
                  </li>
                </ol>
              </div>

              <div className="rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/50 p-3.5">
                <div className="mb-2 flex items-center gap-2 font-semibold text-[var(--cw-text)]">
                  <Server className="h-4 w-4 text-sky-400" />
                  <span>远程控机（遥控 24×7 服务器）</span>
                </div>
                <ol className="space-y-2 leading-relaxed text-[var(--cw-text-muted)]">
                  <li>
                    <strong className="text-[var(--cw-text)]">1. 24×7 服务器端</strong>
                    ：打开设置 → 远程与中继 →「配对管理」→ 点「配对我的新设备」生成 5 分钟口令。
                  </li>
                  <li>
                    <strong className="text-[var(--cw-text)]">2. 笔记本 / 手机</strong>
                    ：点「远程控机」→ 粘贴口令 → 发起配对。
                  </li>
                  <li>
                    <strong className="text-[var(--cw-text)]">3. 审批切换</strong>
                    ：服务器端在待审批列表点「批准」，即可从左上角随时切换操控服务器的项目与 PMO。
                  </li>
                </ol>
              </div>

              <div className="flex items-center gap-2 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)]/30 px-3.5 py-2.5 text-[11.5px] text-[var(--cw-text-muted)] md:col-span-2">
                <Laptop className="h-4 w-4 shrink-0 text-[var(--cw-text-muted)]" />
                <span>
                  <strong className="text-[var(--cw-text)]">Windows 一键安装命令</strong>：在 PowerShell 运行{' '}
                  <code className="font-mono text-[var(--cw-text)]">
                    irm https://raw.githubusercontent.com/zzjianTHU/covestack/main/scripts/install-windows.ps1 | iex
                  </code>
                </span>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
