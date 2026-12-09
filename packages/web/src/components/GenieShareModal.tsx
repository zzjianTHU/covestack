import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Copy,
  Eye,
  GitBranch,
  KeyRound,
  Laptop,
  Pencil,
  Plus,
  Server,
  Shield,
  Trash2,
  UserCheck,
  UserMinus,
  Users,
  X,
} from 'lucide-react';
import type { PublishedAgent, WorkspaceMember } from '@coveworker/shared';
import { api, type AgentDraft } from '../lib/api';
import { resolveRoleVisual } from '../lib/roleVisuals';
import { useCoveStore } from '../store/useCoveStore';
import { MascotAvatar } from './MascotAvatar';
import { GlassSelect } from './ui/GlassSelect';

const QUOTA_PRESETS = [
  { label: '轻量审阅', runs: 30, tokens: 500_000 },
  { label: '日常研发', runs: 80, tokens: 2_000_000 },
  { label: '高强度冲刺', runs: 200, tokens: 6_000_000 },
];

export const GenieShareModal: React.FC = () => {
  const {
    shareModalOpen,
    shareModalTab,
    shareRoleId,
    closeShareModal,
    openShareModal,
    activeProjectId,
    projects,
    roles,
    nodes,
    publishedAgents,
    refreshCollaboration,
    applyAccessToken,
    showToast,
  } = useCoveStore();

  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);

  // Publish Genie Editor State
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [roleId, setRoleId] = useState<string>('');
  const [agentName, setAgentName] = useState('');
  const [description, setDescription] = useState('');
  const [permission, setPermission] = useState<'read_only' | 'worktree_write'>('read_only');
  const [allowHandoff, setAllowHandoff] = useState(true);
  const [dailyRunLimit, setDailyRunLimit] = useState(80);
  const [dailyTokenLimit, setDailyTokenLimit] = useState(2_000_000);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [restrictMembers, setRestrictMembers] = useState(false);
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [savingAgent, setSavingAgent] = useState(false);

  // Member Creation & Revocation State
  const [newMemberName, setNewMemberName] = useState('');
  const [autoGrantSharedAgents, setAutoGrantSharedAgents] = useState(true);
  const [creatingMember, setCreatingMember] = useState(false);
  const [issuedCredential, setIssuedCredential] = useState<{
    memberName: string;
    token: string;
  } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [revokePreview, setRevokePreview] = useState<{
    member: WorkspaceMember;
    queuedRuns: number;
    runningRuns: number;
    terminateRunning: boolean;
  } | null>(null);
  const [revoking, setRevoking] = useState(false);

  const activeProject = projects.find((p) => p.id === activeProjectId);
  const activeMembers = useMemo(() => members.filter((m) => m.active), [members]);

  const loadMembers = async () => {
    if (!activeProjectId) return;
    setLoadingMembers(true);
    try {
      const list = await api.getMembers(activeProjectId);
      setMembers(list);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '读取成员列表失败');
    } finally {
      setLoadingMembers(false);
    }
  };

  const resetFormFromRole = (targetRoleId?: string | null) => {
    const chosenRole =
      roles.find((r) => r.id === targetRoleId) ||
      roles.find((r) => !r.isCoordinator) ||
      roles[0];
    const defaultNodeId = nodes[0]?.id ? [nodes[0].id] : [];
    setEditingAgentId(null);
    setRoleId(chosenRole?.id || 'role-reviewer');
    setAgentName(chosenRole ? chosenRole.name : '审查官');
    setDescription(chosenRole?.description || '');
    setPermission(chosenRole?.permission === 'read_only' ? 'read_only' : 'worktree_write');
    setAllowHandoff(true);
    setDailyRunLimit(80);
    setDailyTokenLimit(2_000_000);
    setSelectedNodeIds(defaultNodeId);
    setRestrictMembers(false);
    setSelectedMemberIds([]);
    setEnabled(true);
  };

  const loadAgentIntoForm = (agent: PublishedAgent) => {
    setEditingAgentId(agent.id);
    setRoleId(agent.roleId);
    setAgentName(agent.name);
    setDescription(agent.description || '');
    setPermission(agent.permission);
    setAllowHandoff(agent.allowHandoff);
    setDailyRunLimit(agent.dailyRunLimit);
    setDailyTokenLimit(agent.dailyTokenLimit);
    setSelectedNodeIds(agent.nodeIds);
    const grantedIds = agent.memberIds || [];
    const coversAllActive =
      activeMembers.length > 0 && activeMembers.every((m) => grantedIds.includes(m.id));
    setRestrictMembers(!coversAllActive && grantedIds.length > 0);
    setSelectedMemberIds(grantedIds);
    setEnabled(agent.enabled);
  };

  useEffect(() => {
    if (!shareModalOpen) return;
    void loadMembers();
    void refreshCollaboration(activeProjectId);
    setIssuedCredential(null);
    setRevokePreview(null);

    if (shareRoleId) {
      const existingForRole = publishedAgents.find((a) => a.roleId === shareRoleId);
      if (existingForRole) {
        loadAgentIntoForm(existingForRole);
      } else {
        resetFormFromRole(shareRoleId);
      }
    } else {
      resetFormFromRole(null);
    }
  }, [shareModalOpen, shareRoleId, activeProjectId]);

  if (!shareModalOpen) return null;

  const toggleNodeId = (id: string) => {
    setSelectedNodeIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const toggleMemberId = (id: string) => {
    setSelectedMemberIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const handleSavePublishedAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!agentName.trim() || selectedNodeIds.length === 0 || savingAgent) {
      if (selectedNodeIds.length === 0) {
        showToast('请至少勾选一台允许运行的算力节点');
      }
      return;
    }
    if (restrictMembers && selectedMemberIds.length === 0) {
      showToast('已开启指定成员可见，请至少勾选一位成员');
      return;
    }
    setSavingAgent(true);
    const effectiveMemberIds = restrictMembers
      ? selectedMemberIds
      : activeMembers.map((m) => m.id);
    const draft: AgentDraft = {
      roleId,
      name: agentName.trim(),
      description: description.trim(),
      permission,
      allowHandoff,
      dailyRunLimit: Math.max(1, Number(dailyRunLimit) || 50),
      dailyTokenLimit: Math.max(1000, Number(dailyTokenLimit) || 1_000_000),
      nodeIds: selectedNodeIds,
      memberIds: effectiveMemberIds,
      enabled,
    };
    try {
      if (editingAgentId) {
        await api.updatePublishedAgent(editingAgentId, draft);
        showToast(`已更新共享 Genie「${draft.name}」`);
      } else {
        await api.createPublishedAgent(activeProjectId, draft);
        showToast(`已发布共享 Genie「${draft.name}」`);
      }
      await refreshCollaboration(activeProjectId);
      resetFormFromRole(null);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存共享 Genie 失败');
    } finally {
      setSavingAgent(false);
    }
  };

  const handleToggleAgentEnabled = async (agent: PublishedAgent) => {
    try {
      await api.updatePublishedAgent(agent.id, { enabled: !agent.enabled });
      await refreshCollaboration(activeProjectId);
      showToast(!agent.enabled ? `已启用「${agent.name}」` : `已暂停「${agent.name}」`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新状态失败');
    }
  };

  const handleDeleteAgent = async (agent: PublishedAgent) => {
    try {
      await api.deletePublishedAgent(agent.id);
      await refreshCollaboration(activeProjectId);
      if (editingAgentId === agent.id) {
        resetFormFromRole(null);
      }
      showToast(`已停止共享「${agent.name}」`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '移除共享配置失败');
    }
  };

  const handleCreateMember = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newMemberName.trim();
    if (!trimmed || creatingMember) return;
    setCreatingMember(true);
    try {
      const res = await api.createMember(activeProjectId, trimmed);
      if (autoGrantSharedAgents && publishedAgents.length > 0) {
        await Promise.all(
          publishedAgents
            .filter((a) => a.enabled)
            .map((a) =>
              api.updatePublishedAgent(a.id, {
                memberIds: Array.from(new Set([...(a.memberIds || []), res.member.id])),
              })
            )
        );
      }
      setNewMemberName('');
      setIssuedCredential({ memberName: res.member.name, token: res.token });
      setCopiedToken(false);
      await Promise.all([loadMembers(), refreshCollaboration(activeProjectId)]);
      showToast(`已为 ${res.member.name} 签发访问凭证`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '签发成员凭证失败');
    } finally {
      setCreatingMember(false);
    }
  };

  const handleCopyToken = async (token: string) => {
    try {
      await navigator.clipboard.writeText(token);
      setCopiedToken(true);
      showToast('已复制成员访问凭证');
    } catch {
      showToast('请手动选中凭证文本复制');
    }
  };

  const handleStartRevoke = async (member: WorkspaceMember) => {
    try {
      const preview = await api.previewRevokeMember(member.id);
      setRevokePreview({
        member,
        queuedRuns: preview.queuedRuns,
        runningRuns: preview.runningRuns,
        terminateRunning: preview.runningRuns > 0,
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : '读取成员运行状态失败');
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokePreview || revoking) return;
    setRevoking(true);
    try {
      await api.revokeMember(revokePreview.member.id, revokePreview.terminateRunning);
      setRevokePreview(null);
      await Promise.all([loadMembers(), refreshCollaboration(activeProjectId)]);
      showToast(`已撤销 ${revokePreview.member.name} 的访问权限`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '撤销成员失败');
    } finally {
      setRevoking(false);
    }
  };

  return createPortal(
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) closeShareModal();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-md"
    >
      <div className="cw-popover cw-modal-pop flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-[26px]">
        {/* Header with Segmented Apple Pill Switcher */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--cw-border)] px-6 py-4">
          <div>
            <h2 className="text-[15px] font-semibold tracking-tight text-[var(--cw-text)]">
              团队协作与订阅托管共享
            </h2>
            <p className="mt-0.5 text-[11.5px] text-[var(--cw-text-muted)]">
              项目：{activeProject?.name || '当前工作区'} · 绑定执行节点（含海外 SSH 节点）、仓库权限与 24h 配额
            </p>
          </div>

          <div className="flex items-center gap-2">
            <div className="inline-flex rounded-lg bg-[var(--cw-card-soft)] p-0.5 text-xs">
              <button
                type="button"
                onClick={() => openShareModal({ tab: 'publish', roleId: shareRoleId })}
                className={`rounded-md px-3 py-1.5 transition ${
                  shareModalTab === 'publish'
                    ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                    : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                }`}
              >
                共享 Genie ({publishedAgents.length})
              </button>
              <button
                type="button"
                onClick={() => openShareModal({ tab: 'members', roleId: shareRoleId })}
                className={`rounded-md px-3 py-1.5 transition ${
                  shareModalTab === 'members'
                    ? 'bg-[var(--cw-surface-strong)] font-medium text-[var(--cw-text)] shadow-xs'
                    : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                }`}
              >
                成员凭证 ({activeMembers.length})
              </button>
            </div>

            <button
              type="button"
              onClick={closeShareModal}
              aria-label="关闭窗口"
              className="rounded-full p-1.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 text-xs">
          {shareModalTab === 'publish' ? (
            <div className="space-y-5">
              {/* Existing Published Genies List */}
              {publishedAgents.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between px-0.5">
                    <span className="text-[11px] font-medium text-[var(--cw-text-muted)]">
                      已发布的共享 Genie
                    </span>
                    {editingAgentId && (
                      <button
                        type="button"
                        onClick={() => resetFormFromRole(null)}
                        className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] text-[var(--cw-accent)] hover:bg-[var(--cw-surface-hover)]"
                      >
                        <Plus className="h-3 w-3" />
                        <span>新建另一个发布</span>
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    {publishedAgents.map((agent) => {
                      const vis = resolveRoleVisual(agent.roleId, roles);
                      const isEditing = editingAgentId === agent.id;
                      const nodeNames = agent.nodeIds
                        .map((nid) => nodes.find((n) => n.id === nid)?.name || nid)
                        .join('、');
                      const memberScope =
                        agent.memberIds && agent.memberIds.length > 0
                          ? `已授权 ${agent.memberIds.length} 人`
                          : '尚未授权成员';
                      return (
                        <div
                          key={agent.id}
                          className={`cw-soft-card flex flex-col justify-between gap-2.5 border p-3.5 transition ${
                            isEditing
                              ? 'border-blue-500/60 bg-[var(--cw-active-pill)]/35'
                              : 'border-[var(--cw-border)]'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <MascotAvatar
                                avatarKey={vis.avatarKey}
                                accentColor={vis.accentColor}
                                size={30}
                              />
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="truncate text-[13px] font-semibold text-[var(--cw-text)]">
                                    {agent.name}
                                  </span>
                                  <span
                                    className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                      agent.permission === 'read_only'
                                        ? 'bg-[var(--cw-surface)] text-[var(--cw-text-muted)]'
                                        : 'bg-emerald-500/15 text-emerald-500'
                                    }`}
                                  >
                                    {agent.permission === 'read_only' ? '只读' : '独立分支可写'}
                                  </span>
                                </div>
                                <div className="mt-0.5 truncate text-[11px] text-[var(--cw-text-muted)]">
                                  {nodeNames || '未绑定节点'} · {memberScope}
                                </div>
                              </div>
                            </div>

                            <button
                              type="button"
                              onClick={() => void handleToggleAgentEnabled(agent)}
                              className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10.5px] font-medium transition ${
                                agent.enabled
                                  ? 'bg-emerald-500/15 text-emerald-500 hover:bg-emerald-500/25'
                                  : 'bg-[var(--cw-surface)] text-[var(--cw-text-faint)] hover:text-[var(--cw-text)]'
                              }`}
                            >
                              {agent.enabled ? '已启用' : '已暂停'}
                            </button>
                          </div>

                          <div className="flex items-center justify-between border-t border-[var(--cw-border)] pt-2 text-[11px] text-[var(--cw-text-muted)]">
                            <span className="tabular-nums">
                              24h 限额：{agent.dailyRunLimit} 次 ·{' '}
                              {Math.round(agent.dailyTokenLimit / 1000)}k tok
                            </span>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => loadAgentIntoForm(agent)}
                                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[var(--cw-text-muted)] transition hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
                              >
                                <Pencil className="h-3 w-3" />
                                <span>编辑</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDeleteAgent(agent)}
                                className="rounded-full p-1 text-[var(--cw-text-faint)] transition hover:bg-rose-500/15 hover:text-rose-400"
                                title="停止共享"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Editor Form */}
              <form
                onSubmit={handleSavePublishedAgent}
                className="cw-soft-card space-y-4 border border-[var(--cw-border)] p-4"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-semibold text-[var(--cw-text)]">
                    {editingAgentId ? '编辑共享 Genie' : '发布共享 Genie'}
                  </span>
                  {activeMembers.length === 0 && (
                    <button
                      type="button"
                      onClick={() => openShareModal({ tab: 'members', roleId })}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--cw-border-strong)] bg-[var(--cw-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--cw-text)] hover:bg-[var(--cw-surface-hover)]"
                    >
                      <KeyRound className="h-3 w-3" />
                      <span>先去签发成员凭证</span>
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                  <div>
                    <label className="mb-1.5 block text-[11px] font-medium text-[var(--cw-text-muted)]">
                      底层角色模板
                    </label>
                    <GlassSelect
                      className="w-full"
                      value={roleId}
                      onChange={(val) => {
                        setRoleId(val);
                        const matched = roles.find((r) => r.id === val);
                        if (matched && !editingAgentId) {
                          setAgentName(matched.name);
                          setDescription(matched.description);
                          setPermission(
                            matched.permission === 'read_only' ? 'read_only' : 'worktree_write'
                          );
                        }
                      }}
                      options={roles.map((r) => ({
                        value: r.id,
                        label: r.name,
                        subLabel: `${r.primaryModel} · ${r.primaryEngineId}`,
                        icon: (
                          <MascotAvatar
                            avatarKey={r.avatarKey}
                            accentColor={r.accentColor}
                            size={18}
                          />
                        ),
                      }))}
                    />
                  </div>

                  <div>
                    <label className="mb-1.5 block text-[11px] font-medium text-[var(--cw-text-muted)]">
                      对成员展示的名称
                    </label>
                    <input
                      required
                      value={agentName}
                      onChange={(e) => setAgentName(e.target.value)}
                      placeholder="例如：审查官 · Claude Code"
                      className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 text-xs text-[var(--cw-text)] outline-none focus:border-[var(--cw-accent)]"
                    />
                  </div>
                </div>

                <div>
                  <label className="mb-1.5 block text-[11px] font-medium text-[var(--cw-text-muted)]">
                    职责说明（同事选择时可见）
                  </label>
                  <input
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="一句话说明它能帮同事做什么、审阅或修改哪类代码"
                    className="w-full rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2 text-xs text-[var(--cw-text)] outline-none focus:border-[var(--cw-accent)]"
                  />
                </div>

                {/* Permission & Handoff Controls */}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1.5 block text-[11px] font-medium text-[var(--cw-text-muted)]">
                      代码仓库操作权限
                    </label>
                    <div className="grid grid-cols-2 rounded-full bg-[var(--cw-surface)] p-0.5 ring-1 ring-[var(--cw-border)]">
                      <button
                        type="button"
                        onClick={() => setPermission('read_only')}
                        className={`inline-flex items-center justify-center gap-1.5 rounded-full py-1.5 text-[11.5px] transition ${
                          permission === 'read_only'
                            ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                            : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                        }`}
                      >
                        <Shield className="h-3 w-3" />
                        <span>只读审阅</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setPermission('worktree_write')}
                        className={`inline-flex items-center justify-center gap-1.5 rounded-full py-1.5 text-[11.5px] transition ${
                          permission === 'worktree_write'
                            ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                            : 'text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                        }`}
                      >
                        <GitBranch className="h-3 w-3" />
                        <span>独立分支可写</span>
                      </button>
                    </div>
                  </div>

                  <div className="flex items-end">
                    <label className="flex w-full cursor-pointer items-center justify-between rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3.5 py-2">
                      <span className="text-[11.5px] text-[var(--cw-text)]">
                        允许将改动接力给其他共享 Genie
                      </span>
                      <input
                        type="checkbox"
                        checked={allowHandoff}
                        onChange={(e) => setAllowHandoff(e.target.checked)}
                        className="h-3.5 w-3.5 accent-zinc-900 dark:accent-zinc-100"
                      />
                    </label>
                  </div>
                </div>

                {/* Allowed Execution Nodes (Tactile Checkmark Cards, Zero <select multiple>) */}
                <div>
                  <label className="mb-1.5 block text-[11px] font-medium text-[var(--cw-text-muted)]">
                    允许运行的算力节点（可多选，单节点自动为您和同事选中）
                  </label>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {nodes.map((node) => {
                      const checked = selectedNodeIds.includes(node.id);
                      return (
                        <button
                          key={node.id}
                          type="button"
                          onClick={() => toggleNodeId(node.id)}
                          className={`flex items-center justify-between gap-2.5 rounded-xl border px-3 py-2.5 text-left transition ${
                            checked
                              ? 'border-[var(--cw-text)] bg-[var(--cw-active-pill)] text-[var(--cw-text)]'
                              : 'border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text-muted)] hover:border-[var(--cw-border-strong)]'
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            {node.kind === 'local' ? (
                              <Laptop className="h-4 w-4 shrink-0 text-[var(--cw-text-muted)]" />
                            ) : (
                              <Server className="h-4 w-4 shrink-0 text-[var(--cw-text-muted)]" />
                            )}
                            <div className="min-w-0">
                              <div className="truncate text-xs font-medium text-[var(--cw-text)]">
                                {node.name}
                              </div>
                              <div className="truncate font-mono text-[10.5px] text-[var(--cw-text-faint)]">
                                {node.branch || 'main'}
                                {node.headSha ? ` @ ${node.headSha.slice(0, 7)}` : ''} ·{' '}
                                {node.status === 'online' ? '就绪' : '待检测'}
                              </div>
                            </div>
                          </div>
                          <span
                            className={`flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full border ${
                              checked
                                ? 'border-[var(--cw-text)] bg-[var(--cw-text)] text-[var(--cw-bg)]'
                                : 'border-[var(--cw-border-strong)]'
                            }`}
                          >
                            {checked && <Check className="h-3 w-3" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Member Grant Scope */}
                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <label className="text-[11px] font-medium text-[var(--cw-text-muted)]">
                      可使用该共享 Genie 的成员范围
                    </label>
                    <div className="inline-flex rounded-full bg-[var(--cw-surface)] p-0.5 text-[11px] ring-1 ring-[var(--cw-border)]">
                      <button
                        type="button"
                        onClick={() => setRestrictMembers(false)}
                        className={`rounded-full px-2.5 py-0.5 transition ${
                          !restrictMembers
                            ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                            : 'text-[var(--cw-text-muted)]'
                        }`}
                      >
                        全体当前成员 ({activeMembers.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setRestrictMembers(true)}
                        className={`rounded-full px-2.5 py-0.5 transition ${
                          restrictMembers
                            ? 'bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                            : 'text-[var(--cw-text-muted)]'
                        }`}
                      >
                        指定成员
                      </button>
                    </div>
                  </div>

                  {restrictMembers && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {activeMembers.length === 0 ? (
                        <span className="text-[11px] text-[var(--cw-text-faint)]">
                          当前尚未签发成员凭证，请切到上方「成员凭证」标签页添加同事
                        </span>
                      ) : (
                        activeMembers.map((m) => {
                          const checked = selectedMemberIds.includes(m.id);
                          return (
                            <button
                              key={m.id}
                              type="button"
                              onClick={() => toggleMemberId(m.id)}
                              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11.5px] transition ${
                                checked
                                  ? 'border-blue-500/60 bg-[var(--cw-active-pill)] font-medium text-[var(--cw-active-pill-text)]'
                                  : 'border-[var(--cw-border)] bg-[var(--cw-surface)] text-[var(--cw-text-muted)] hover:text-[var(--cw-text)]'
                              }`}
                            >
                              <UserCheck className="h-3 w-3" />
                              <span>{m.name}</span>
                              {checked && <Check className="h-3 w-3" />}
                            </button>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>

                {/* 24h Quota Limits */}
                <div>
                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                    <label className="text-[11px] font-medium text-[var(--cw-text-muted)]">
                      每位成员 24 小时调用配额（节点离线或环境故障不扣额度）
                    </label>
                    <div className="flex items-center gap-1">
                      {QUOTA_PRESETS.map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          onClick={() => {
                            setDailyRunLimit(preset.runs);
                            setDailyTokenLimit(preset.tokens);
                          }}
                          className="rounded-full bg-[var(--cw-surface)] px-2.5 py-0.5 text-[10.5px] text-[var(--cw-text-muted)] ring-1 ring-[var(--cw-border)] transition hover:text-[var(--cw-text)]"
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="flex items-center justify-between rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2">
                      <span className="text-[11px] text-[var(--cw-text-muted)]">调用次数上限</span>
                      <input
                        type="number"
                        min={1}
                        value={dailyRunLimit}
                        onChange={(e) => setDailyRunLimit(Number(e.target.value))}
                        className="w-20 bg-transparent text-right font-mono text-xs tabular-nums text-[var(--cw-text)] outline-none"
                      />
                    </div>
                    <div className="flex items-center justify-between rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3 py-2">
                      <span className="text-[11px] text-[var(--cw-text-muted)]">Token 上限</span>
                      <input
                        type="number"
                        min={1000}
                        step={50000}
                        value={dailyTokenLimit}
                        onChange={(e) => setDailyTokenLimit(Number(e.target.value))}
                        className="w-28 bg-transparent text-right font-mono text-xs tabular-nums text-[var(--cw-text)] outline-none"
                      />
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-end gap-2 pt-1">
                  {editingAgentId && (
                    <button
                      type="button"
                      onClick={() => resetFormFromRole(null)}
                      className="rounded-full px-3.5 py-1.5 text-xs text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                    >
                      取消编辑
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={savingAgent}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--cw-text)] px-4 py-2 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-40"
                  >
                    <Users className="h-3.5 w-3.5" />
                    <span>
                      {savingAgent
                        ? '正在保存…'
                        : editingAgentId
                          ? '保存共享更改'
                          : '发布共享 Genie'}
                    </span>
                  </button>
                </div>
              </form>
            </div>
          ) : (
            <div className="space-y-5">
              {/* Issue New Member Token */}
              <form
                onSubmit={handleCreateMember}
                className="cw-soft-card space-y-2.5 border border-[var(--cw-border)] p-3.5"
              >
                <div className="flex flex-wrap items-center gap-2.5">
                  <input
                    required
                    value={newMemberName}
                    onChange={(e) => setNewMemberName(e.target.value)}
                    placeholder="输入协作成员名称（如 Bennie-CN、Alex）…"
                    className="min-w-[200px] flex-1 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-surface)] px-3.5 py-2 text-xs text-[var(--cw-text)] outline-none focus:border-[var(--cw-border-strong)]"
                  />
                  <button
                    type="submit"
                    disabled={!newMemberName.trim() || creatingMember}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--cw-text)] px-4 py-2 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90 disabled:opacity-40"
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    <span>{creatingMember ? '签发中…' : '签发访问凭证'}</span>
                  </button>
                </div>
                {publishedAgents.length > 0 && (
                  <label className="flex cursor-pointer items-center gap-2 px-1 text-[11px] text-[var(--cw-text-muted)]">
                    <input
                      type="checkbox"
                      checked={autoGrantSharedAgents}
                      onChange={(e) => setAutoGrantSharedAgents(e.target.checked)}
                      className="h-3.5 w-3.5 accent-zinc-900 dark:accent-zinc-100"
                    />
                    <span>同时授权调用当前已启用的全部共享 Genie ({publishedAgents.filter((a) => a.enabled).length} 个)</span>
                  </label>
                )}
              </form>

              {/* One-Time Newly Issued Token Card */}
              {issuedCredential && (
                <div className="cw-glass space-y-2.5 rounded-2xl border border-emerald-500/35 p-4">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-emerald-500">
                      已为 {issuedCredential.memberName} 生成专属访问凭证（仅明文显示一次）
                    </span>
                    <button
                      type="button"
                      onClick={() => setIssuedCredential(null)}
                      className="rounded-full p-1 text-[var(--cw-text-faint)] hover:bg-[var(--cw-surface-hover)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="min-w-0 flex-1 overflow-x-auto rounded-xl bg-[var(--cw-code-bg)] px-3 py-2 font-mono text-[11.5px] select-all text-[var(--cw-text)]">
                      {issuedCredential.token}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopyToken(issuedCredential.token)}
                      className="inline-flex items-center gap-1 rounded-full bg-[var(--cw-surface-strong)] px-3.5 py-2 text-xs font-medium text-[var(--cw-text)] ring-1 ring-[var(--cw-border-strong)] transition hover:bg-[var(--cw-surface-hover)]"
                    >
                      {copiedToken ? (
                        <Check className="h-3.5 w-3.5 text-emerald-500" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      <span>{copiedToken ? '已复制' : '复制凭证'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        const tok = issuedCredential.token;
                        closeShareModal();
                        await applyAccessToken(tok, false);
                        showToast(`已切换为成员「${issuedCredential.memberName}」视角`);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--cw-text)] px-3.5 py-2 text-xs font-medium text-[var(--cw-bg)] transition hover:opacity-90"
                    >
                      <Eye className="h-3.5 w-3.5" />
                      <span>体验该成员视角</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Revoke Impact Confirmation Banner */}
              {revokePreview && (
                <div className="cw-glass space-y-3 rounded-2xl border border-rose-500/35 p-4">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-rose-400">
                      确认撤销成员「{revokePreview.member.name}」的访问权限？
                    </span>
                    <span className="tabular-nums text-[11px] text-[var(--cw-text-muted)]">
                      排队中 {revokePreview.queuedRuns} · 运行中 {revokePreview.runningRuns}
                    </span>
                  </div>
                  <p className="text-[11.5px] leading-relaxed text-[var(--cw-text-muted)]">
                    撤销后该凭证与实时连接将立即失效，排队任务自动取消，已产生的沙箱预览链接同步作废。
                  </p>
                  {revokePreview.runningRuns > 0 && (
                    <label className="flex cursor-pointer items-center gap-2 rounded-xl bg-[var(--cw-card-soft)] px-3 py-2 text-[11.5px]">
                      <input
                        type="checkbox"
                        checked={revokePreview.terminateRunning}
                        onChange={(e) =>
                          setRevokePreview((prev) =>
                            prev ? { ...prev, terminateRunning: e.target.checked } : null
                          )
                        }
                        className="h-3.5 w-3.5 accent-rose-600"
                      />
                      <span>同时立即终止该成员正在执行的 {revokePreview.runningRuns} 个任务</span>
                    </label>
                  )}
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setRevokePreview(null)}
                      className="rounded-full px-3.5 py-1.5 text-xs text-[var(--cw-text-muted)] hover:bg-[var(--cw-surface-hover)]"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={revoking}
                      onClick={() => void handleConfirmRevoke()}
                      className="rounded-full bg-rose-600 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-rose-500 disabled:opacity-40"
                    >
                      {revoking ? '撤销中…' : '确认立即撤销'}
                    </button>
                  </div>
                </div>
              )}

              {/* Active & Revoked Members List */}
              <div className="space-y-2">
                <div className="text-[11px] font-medium text-[var(--cw-text-muted)]">
                  工作区成员 ({activeMembers.length} 位有效)
                </div>

                {loadingMembers ? (
                  <div className="cw-soft-card p-6 text-center text-[var(--cw-text-faint)]">
                    正在读取成员列表…
                  </div>
                ) : members.length === 0 ? (
                  <div className="cw-soft-card p-6 text-center text-[var(--cw-text-faint)]">
                    尚未添加协作成员，在上方输入同事姓名即可签发隔离访问凭证
                  </div>
                ) : (
                  <div className="space-y-2">
                    {members.map((m) => {
                      const accessibleCount = publishedAgents.filter(
                        (a) =>
                          a.enabled &&
                          Array.isArray(a.memberIds) &&
                          a.memberIds.includes(m.id)
                      ).length;
                      return (
                        <div
                          key={m.id}
                          className="cw-soft-card flex items-center justify-between gap-3 border border-[var(--cw-border)] px-4 py-3"
                        >
                          <div className="flex min-w-0 items-center gap-3">
                            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--cw-surface-strong)] text-xs font-semibold text-[var(--cw-text)] ring-1 ring-[var(--cw-border)]">
                              {m.name.slice(0, 1).toUpperCase()}
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="truncate text-[13px] font-medium text-[var(--cw-text)]">
                                  {m.name}
                                </span>
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                    m.active
                                      ? 'bg-emerald-500/15 text-emerald-500'
                                      : 'bg-[var(--cw-surface)] text-[var(--cw-text-faint)]'
                                  }`}
                                >
                                  {m.active ? '有效' : '已撤销'}
                                </span>
                              </div>
                              <div className="mt-0.5 text-[11px] text-[var(--cw-text-muted)]">
                                {m.active
                                  ? `已授权 ${accessibleCount} 个共享 Genie`
                                  : '凭证已失效'}
                              </div>
                            </div>
                          </div>

                          {m.active && (
                            <button
                              type="button"
                              onClick={() => void handleStartRevoke(m)}
                              className="inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-[11.5px] text-rose-400 transition hover:bg-rose-500/12"
                            >
                              <UserMinus className="h-3.5 w-3.5" />
                              <span>撤销权限</span>
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};
