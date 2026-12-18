import type {
  AppUpdateState,
  ChatAttachment,
  ChatMessage,
  CliInjectionPreview,
  CliSharePolicy,
  Decision,
  DeliveryDiagnostics,
  DeliveryProfile,
  DeliveryRun,
  EngineConfig,
  Goal,
  GoalCommsGraph,
  GoalDependency,
  GoalDependencyKind,
  GoalTrack,
  Idea,
  LoopJob,
  MemoryDomain,
  NodeIdentityInfo,
  PairingTicketInfo,
  PairingTicketKind,
  PeerWorkerConnection,
  PendingPairingRequest,
  PmoCollabMode,
  PmoIncident,
  PmoIncidentStatus,
  Project,
  ProjectBoardSnapshot,
  ProjectDomainMemory,
  ProjectMemberInfo,
  ProjectMemberRole,
  ProjectRsiRule,
  ProjectRuleFile,
  QuestionPromptCard,
  QueuedChatMessage,
  QuotaWindowSummary,
  RelayConfig,
  RelayRuntimeStatus,
  RemoteChannelConfig,
  RemoteChannelId,
  RemoteHostedJobInfo,
  RemoteTrustTier,
  Role,
  RsiProposal,
  Session,
  SessionReport,
  SkillDescriptor,
  SkillTier,
  TaskRun,
  TransportMode,
  TrustedDeviceInfo,
  WorkerNodeInfo,
  WorktreeDiff,
  WorktreeRecord,
} from '@coveworker/shared';
import {
  getActiveRemoteHost,
  normalizeHttpBase,
  sharedRelayTunnel,
} from './remote-hosts';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const remoteHost = getActiveRemoteHost();
  if (remoteHost && !url.startsWith('/api/relay/pair/claim')) {
    if (remoteHost.mode === 'relay') {
      const resp = await sharedRelayTunnel.requestHttp(
        remoteHost,
        init?.method || 'GET',
        url,
        typeof init?.body === 'string' ? init.body : undefined
      );
      if (resp.status < 200 || resp.status >= 300) {
        let msg = `HTTP ${resp.status}`;
        try {
          const errBody = JSON.parse(resp.body) as { error?: string };
          if (errBody.error) msg = errBody.error;
        } catch {
          // ignore json parse error
        }
        throw new Error(msg);
      }
      return (resp.body ? JSON.parse(resp.body) : {}) as T;
    }

    if (remoteHost.directUrl) {
      const targetUrl = `${normalizeHttpBase(remoteHost.directUrl)}${url}`;
      const res = await fetch(targetUrl, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${remoteHost.deviceToken}`,
          ...(init?.headers || {}),
        },
      });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const errBody = (await res.json()) as { error?: string };
          if (errBody.error) msg = errBody.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      return (await res.json()) as T;
    }
  }

  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const errBody = (await res.json()) as { error?: string };
      if (errBody.error) msg = errBody.error;
    } catch {
      // ignore json parse error
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export const api = {
  pickFolder: () =>
    request<{
      cancelled: boolean;
      path: string | null;
      name?: string;
      defaultBranch?: string;
    }>('/api/system/pick-folder', { method: 'POST' }),
  getProjects: () => request<Project[]>('/api/projects'),
  createProject: (body: {
    name: string;
    repoPath: string;
    defaultBranch?: string;
    firstPrinciples?: string;
  }) => request<Project>('/api/projects', { method: 'POST', body: JSON.stringify(body) }),
  updateProject: (
    projectId: string,
    body: {
      name?: string;
      repoPath?: string;
      defaultBranch?: string;
      firstPrinciples?: string;
    }
  ) =>
    request<Project>(`/api/projects/${projectId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteProject: (projectId: string) =>
    request<{ ok: boolean }>(`/api/projects/${projectId}`, { method: 'DELETE' }),
  updatePrinciples: (projectId: string, firstPrinciples: string) =>
    request<Project>(`/api/projects/${projectId}/principles`, {
      method: 'PATCH',
      body: JSON.stringify({ firstPrinciples }),
    }),
  getBoard: (projectId: string) =>
    request<ProjectBoardSnapshot>(`/api/projects/${projectId}/board`),
  exportBoard: (projectId: string) =>
    request<{ ok: boolean; markdown: string }>(`/api/projects/${projectId}/export-board`, {
      method: 'POST',
    }),
  getDeliveryProfile: (projectId: string) =>
    request<{
      profile: DeliveryProfile;
      diagnostics: DeliveryDiagnostics;
    }>(`/api/projects/${projectId}/delivery-profile`),
  updateDeliveryProfile: (projectId: string, profile: Partial<DeliveryProfile>) =>
    request<Project>(`/api/projects/${projectId}/delivery-profile`, {
      method: 'PATCH',
      body: JSON.stringify(profile),
    }),

  getRoles: () => request<Role[]>('/api/roles'),
  createRole: (body: Omit<Role, 'id' | 'sortOrder'>) =>
    request<Role>('/api/roles', { method: 'POST', body: JSON.stringify(body) }),
  updateRole: (roleId: string, body: Partial<Role>) =>
    request<Role>(`/api/roles/${roleId}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteRole: (roleId: string) =>
    request<{ ok: boolean; deletedId: string; roles: Role[] }>(`/api/roles/${roleId}`, {
      method: 'DELETE',
    }),
  getRoleRecommendations: () =>
    request<{
      onlineEngines: number;
      presets: Array<{
        id: string;
        name: string;
        tagline: string;
        recommended?: boolean;
        assignments: Array<{
          roleId: string;
          roleName: string;
          roleSlug: string;
          accentColor: string;
          avatarKey: string;
          engineId: string;
          engineName: string;
          model: string;
          effort: 'low' | 'medium' | 'high' | 'xhigh';
          fallbackChain: Array<{ engineId: string; model: string; effort: string }>;
          reason: string;
        }>;
      }>;
    }>('/api/roles/recommendations'),
  applyRoleRecommendation: (
    assignments: Array<{
      roleId: string;
      primaryEngineId: string;
      primaryModel: string;
      primaryEffort: string;
      fallbackChain: unknown[];
    }>
  ) =>
    request<{ ok: boolean; roles: Role[] }>('/api/roles/apply-recommendation', {
      method: 'POST',
      body: JSON.stringify({ assignments }),
    }),
  installEngine: (engineId: string) =>
    request<{ ok: boolean; command: string; output: string; engines: EngineConfig[] }>(
      `/api/engines/${engineId}/install`,
      { method: 'POST' }
    ),
  getRoleInjectionPreview: (roleId: string, projectId: string) =>
    request<CliInjectionPreview>(
      `/api/roles/${roleId}/injection-preview?projectId=${encodeURIComponent(projectId)}`
    ),

  createGoal: (body: Partial<Goal> & { projectId: string; title: string }) =>
    request<Goal>('/api/goals', { method: 'POST', body: JSON.stringify(body) }),
  updateGoal: (goalId: string, body: Partial<Goal>) =>
    request<Goal>(`/api/goals/${goalId}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteGoal: (goalId: string) =>
    request<{ ok: boolean }>(`/api/goals/${goalId}`, { method: 'DELETE' }),
  getDependencies: (projectId: string) =>
    request<GoalDependency[]>(`/api/projects/${projectId}/dependencies`),
  createDependency: (body: {
    projectId: string;
    fromGoalId: string;
    toGoalId: string;
    kind?: GoalDependencyKind;
  }) =>
    request<GoalDependency>('/api/dependencies', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteDependency: (dependencyId: string) =>
    request<{ ok: boolean; id: string }>(`/api/dependencies/${dependencyId}`, {
      method: 'DELETE',
    }),
  summonTaskGenie: (goalId: string, roleId: string) =>
    request<Session>(`/api/goals/${goalId}/summon-genie`, {
      method: 'POST',
      body: JSON.stringify({ roleId }),
    }),
  handoffNextStage: (goalId: string) =>
    request<{ goal: Goal; session: Session; message?: ChatMessage }>(
      `/api/goals/${goalId}/handoff-next`,
      { method: 'POST' }
    ),
  getGoalComms: (goalId: string) =>
    request<GoalCommsGraph>(`/api/goals/${goalId}/comms`),
  getTaskCapsule: (goalId: string) =>
    request<{
      goalId: string;
      projectId: string;
      factsLayer: string;
      handoffLayer: string;
      fileMap: string[];
      verifiedCommands: string[];
      updatedAt: number;
    }>(`/api/goals/${goalId}/capsule`),

  getDomainMemories: (projectId: string) =>
    request<{ projectId: string; memories: ProjectDomainMemory[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/domain-memories`
    ),
  upsertDomainMemory: (
    projectId: string,
    domain: MemoryDomain,
    body: {
      architecture?: string;
      keyFiles?: string[];
      verifiedCommands?: string[];
      pitfalls?: string[];
    }
  ) =>
    request<ProjectDomainMemory>(
      `/api/projects/${encodeURIComponent(projectId)}/domain-memories/${encodeURIComponent(domain)}`,
      { method: 'PUT', body: JSON.stringify(body) }
    ),
  deleteDomainMemory: (projectId: string, domain: MemoryDomain) =>
    request<{ ok: boolean; deleted: boolean; domain: MemoryDomain }>(
      `/api/projects/${encodeURIComponent(projectId)}/domain-memories/${encodeURIComponent(domain)}`,
      { method: 'DELETE' }
    ),

  getRsiRules: (projectId: string) =>
    request<{ projectId: string; rules: ProjectRsiRule[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/rsi-rules`
    ),
  applyRsiProposal: (
    projectId: string,
    proposal: RsiProposal,
    sourceGoalId?: string | null
  ) =>
    request<{
      applied: boolean;
      kind: RsiProposal['kind'];
      message: string;
      updatedRoleIds?: string[];
      updatedDomain?: MemoryDomain;
      rule?: ProjectRsiRule;
      activeRules: ProjectRsiRule[];
    }>(`/api/projects/${encodeURIComponent(projectId)}/rsi/apply`, {
      method: 'POST',
      body: JSON.stringify({ proposal, sourceGoalId }),
    }),
  toggleRsiRule: (projectId: string, ruleId: string, enabled: boolean) =>
    request<{ rule: ProjectRsiRule; rules: ProjectRsiRule[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/rsi-rules/${encodeURIComponent(ruleId)}`,
      { method: 'PATCH', body: JSON.stringify({ enabled }) }
    ),
  deleteRsiRule: (projectId: string, ruleId: string) =>
    request<{ ok: boolean; deleted: boolean; rules: ProjectRsiRule[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/rsi-rules/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' }
    ),

  createIdea: (projectId: string, content: string) =>
    request<Idea>('/api/ideas', {
      method: 'POST',
      body: JSON.stringify({ projectId, content }),
    }),
  updateIdea: (ideaId: string, body: Partial<Idea>) =>
    request<Idea>(`/api/ideas/${ideaId}`, { method: 'PATCH', body: JSON.stringify(body) }),
  triageIdeas: (projectId: string) =>
    request<{ updatedIdeas: Idea[]; createdGoals: Goal[] }>(
      `/api/projects/${projectId}/ideas/triage`,
      { method: 'POST' }
    ),

  resolveDecision: (
    decisionId: string,
    body: {
      status: 'approved' | 'rejected' | 'revised' | 'dismissed';
      resolvedOptionId?: string;
      resolutionNote?: string;
    }
  ) =>
    request<Decision>(`/api/decisions/${decisionId}/resolve`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  getSessions: (projectId: string) =>
    request<Session[]>(`/api/sessions?projectId=${encodeURIComponent(projectId)}`),
  createSession: (body: {
    projectId: string;
    title?: string;
    mode?: Session['mode'];
    pmoRole?: Session['pmoRole'];
    roleId?: string;
    goalId?: string | null;
  }) => request<Session>('/api/sessions', { method: 'POST', body: JSON.stringify(body) }),
  rotatePrimaryPmo: (projectId: string) =>
    request<{
      previous: Session | null;
      current: Session;
      handoffSummary: string;
      summarySource?: 'agent' | 'fallback';
    }>(`/api/projects/${projectId}/pmo/rotate`, { method: 'POST' }),
  launchTask: (
    projectId: string,
    body: {
      content: string;
      title?: string;
      track?: GoalTrack;
      parentGoalId?: string | null;
      roleId?: string;
      modelOverride?: string;
      effortOverride?: string;
      permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
      attachments?: ChatAttachment[];
    }
  ) =>
    request<{
      goal: Goal;
      session: Session;
      chatResult: {
        userMessage: ChatMessage;
        assistantMessages: ChatMessage[];
        runs: TaskRun[];
      };
    }>(`/api/projects/${projectId}/tasks/launch`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  uploadFile: async (file: File): Promise<ChatAttachment> => {
    const dataBase64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取文件失败'));
      reader.readAsDataURL(file);
    });
    return request<ChatAttachment>('/api/uploads', {
      method: 'POST',
      body: JSON.stringify({
        fileName: file.name || 'attachment',
        mimeType: file.type || 'application/octet-stream',
        dataBase64,
      }),
    });
  },
  getMessages: (sessionId: string) =>
    request<ChatMessage[]>(`/api/sessions/${sessionId}/messages`),
  sendChat: (
    sessionId: string,
    body: {
      content: string;
      roleId?: string;
      modelOverride?: string;
      effortOverride?: string;
      permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
      goalId?: string;
      attachments?: ChatAttachment[];
      async?: boolean;
    }
  ) =>
    request<
      | {
          accepted: true;
          queued?: boolean;
          sessionId: string;
          item?: QueuedChatMessage;
        }
      | {
          userMessage: ChatMessage;
          assistantMessages: ChatMessage[];
          runs: TaskRun[];
        }
    >(`/api/sessions/${sessionId}/chat`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getSessionQueue: (sessionId: string) =>
    request<{ items: QueuedChatMessage[] }>(`/api/sessions/${sessionId}/queue`),
  getSessionReports: (sessionId: string, limit = 50) =>
    request<{ sessionId: string; reports: SessionReport[]; unreadCount: number }>(
      `/api/sessions/${sessionId}/reports?limit=${limit}`
    ),
  enqueueChat: (
    sessionId: string,
    body: {
      content: string;
      roleId?: string;
      modelOverride?: string;
      effortOverride?: string;
      permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
      goalId?: string;
      attachments?: ChatAttachment[];
    }
  ) =>
    request<{ queued: true; item: QueuedChatMessage; items: QueuedChatMessage[] }>(
      `/api/sessions/${sessionId}/queue`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),
  removeQueuedChat: (sessionId: string, queueId: string) =>
    request<{ ok: boolean; items: QueuedChatMessage[] }>(
      `/api/sessions/${sessionId}/queue/${encodeURIComponent(queueId)}`,
      { method: 'DELETE' }
    ),
  steerChat: (
    sessionId: string,
    body: {
      queueId?: string;
      content?: string;
      roleId?: string;
      modelOverride?: string;
      effortOverride?: string;
      permissionPreset?: 'auto' | 'skip_confirm' | 'read_only';
      goalId?: string;
      attachments?: ChatAttachment[];
    }
  ) =>
    request<{ steered: true; sessionId: string; cancelledActiveRuns: number }>(
      `/api/sessions/${sessionId}/steer`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),
  compactSession: (sessionId: string) =>
    request<{
      session: Session;
      summaryMessageId: string;
      summarySource?: 'agent' | 'fallback';
    }>(`/api/sessions/${sessionId}/compact`, { method: 'POST' }),
  cancelSession: (sessionId: string) =>
    request<{ ok: boolean; cancelled: number }>(`/api/sessions/${sessionId}/cancel`, {
      method: 'POST',
    }),
  resumeSession: (sessionId: string, asyncMode = true) =>
    request<{ accepted?: boolean; status?: string }>(`/api/sessions/${sessionId}/resume`, {
      method: 'POST',
      body: JSON.stringify({ async: asyncMode }),
    }),
  updateSession: (sessionId: string, body: { title?: string; archived?: boolean }) =>
    request<Session>(`/api/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteSession: (sessionId: string) =>
    request<{ ok: boolean; id: string; projectId: string }>(`/api/sessions/${sessionId}`, {
      method: 'DELETE',
    }),
  cleanupEmptySessions: (projectId: string) =>
    request<{ ok: boolean; deletedIds: string[] }>(
      `/api/projects/${projectId}/sessions/cleanup-empty`,
      { method: 'POST' }
    ),
  answerQuestionCard: (sessionId: string, qid: string, answers: Record<string, string>) =>
    request<{ ok: boolean; questionCard: QuestionPromptCard; formattedReply: string }>(
      `/api/sessions/${sessionId}/questions/${qid}/answer`,
      { method: 'POST', body: JSON.stringify({ answers }) }
    ),

  getLoops: (sessionId?: string) =>
    request<LoopJob[]>(
      sessionId ? `/api/loops?sessionId=${encodeURIComponent(sessionId)}` : '/api/loops'
    ),
  createLoop: (body: {
    projectId: string;
    sessionId: string;
    goalId?: string | null;
    prompt: string;
    intervalSec: number;
    maxRuns?: number;
  }) => request<LoopJob>('/api/loops', { method: 'POST', body: JSON.stringify(body) }),
  pauseLoop: (loopId: string) =>
    request<LoopJob>(`/api/loops/${loopId}/pause`, { method: 'POST' }),
  resumeLoop: (loopId: string) =>
    request<LoopJob>(`/api/loops/${loopId}/resume`, { method: 'POST' }),
  deleteLoop: (loopId: string) =>
    request<{ ok: boolean }>(`/api/loops/${loopId}`, { method: 'DELETE' }),

  getSkills: (projectId: string) =>
    request<{
      skills: SkillDescriptor[];
      ruleFiles: ProjectRuleFile[];
      baseSkillNames?: string[];
    }>(`/api/skills?projectId=${encodeURIComponent(projectId)}`),
  getSkillContent: (filePath: string, projectId: string) =>
    request<{ filePath: string; content: string }>(
      `/api/skills/content?path=${encodeURIComponent(filePath)}&projectId=${encodeURIComponent(projectId)}`
    ),
  updateSkillPolicy: (skillName: string, tier: SkillTier) =>
    request<{ ok: boolean; skillName: string; tier: SkillTier }>(
      `/api/skills/${encodeURIComponent(skillName)}/policy`,
      { method: 'PATCH', body: JSON.stringify({ tier }) }
    ),
  updateIncidentStatus: (incidentId: string, status: PmoIncidentStatus) =>
    request<PmoIncident>(`/api/incidents/${encodeURIComponent(incidentId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),

  getWorktreeDiff: (worktreeId: string) =>
    request<WorktreeDiff>(`/api/worktrees/${worktreeId}/diff`),
  cleanupWorktree: (worktreeId: string, deleteBranch = false) =>
    request<WorktreeRecord>(`/api/worktrees/${worktreeId}/cleanup`, {
      method: 'POST',
      body: JSON.stringify({ deleteBranch }),
    }),
  mergeWorktreeLocal: (worktreeId: string, commitMessage?: string) =>
    request<{
      worktree: WorktreeRecord;
      mergedBranch: string;
      targetBranch: string;
      commitSha: string;
    }>(`/api/worktrees/${worktreeId}/merge-local`, {
      method: 'POST',
      body: JSON.stringify({ commitMessage }),
    }),

  getEngines: () => request<EngineConfig[]>('/api/engines'),
  checkEngines: () => request<EngineConfig[]>('/api/engines/check', { method: 'POST' }),
  refreshEngineModels: (engineId: string) =>
    request<{
      engine: EngineConfig;
      engines: EngineConfig[];
      addedModels: string[];
      removedModels: string[];
    }>(`/api/engines/${encodeURIComponent(engineId)}/refresh-models`, {
      method: 'POST',
    }),
  createEngine: (body: Partial<EngineConfig> & { id: string; name: string; binaryPath: string }) =>
    request<EngineConfig>('/api/engines', { method: 'POST', body: JSON.stringify(body) }),
  updateEngine: (engineId: string, body: Partial<EngineConfig>) =>
    request<EngineConfig>(`/api/engines/${engineId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deleteEngine: (engineId: string) =>
    request<{ ok: boolean; id: string; engines: EngineConfig[] }>(`/api/engines/${engineId}`, {
      method: 'DELETE',
    }),
  probeCliApi: (body: {
    apiKey?: string;
    baseUrl?: string;
    protocolHint?: 'auto' | 'anthropic' | 'openai' | 'gemini';
  }) =>
    request<{
      ok: boolean;
      protocol?: 'anthropic' | 'openai' | 'gemini';
      targetCliType?: 'claude' | 'codex' | 'gemini';
      providerName?: string;
      baseUrl?: string;
      defaultModel?: string;
      availableModels?: string[];
      latencyMs?: number;
      needBaseUrl?: boolean;
      message: string;
    }>('/api/engines/probe-cli-api', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  autoConnectCliApi: (body: {
    apiKey: string;
    baseUrl?: string;
    alias?: string;
    engineId?: string;
    protocolHint?: 'auto' | 'anthropic' | 'openai' | 'gemini';
  }) =>
    request<{
      ok: boolean;
      engine?: EngineConfig | null;
      engines?: EngineConfig[];
      cliInstalled?: boolean;
      installHint?: string;
      latencyMs?: number;
      needBaseUrl?: boolean;
      message: string;
    }>('/api/engines/autoconnect-cli', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  getQuota: () => request<QuotaWindowSummary[]>('/api/quota'),
  getWorkers: () => request<WorkerNodeInfo[]>('/api/workers'),
  getArtifact: (artifactId: string) =>
    request<{
      id: string;
      toolName: string;
      rawOutput: string;
      byteLength: number;
      lineCount: number;
    }>(`/api/artifacts/${artifactId}`),

  getDeliveryRuns: (projectId: string) =>
    request<DeliveryRun[]>(`/api/projects/${projectId}/delivery-runs`),
  triggerDeliveryRun: (
    projectId: string,
    body: { goalId?: string; worktreeId?: string; dryRun?: boolean }
  ) =>
    request<DeliveryRun>(`/api/projects/${projectId}/delivery/run`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  getChannels: () => request<RemoteChannelConfig[]>('/api/channels'),
  updateChannel: (
    id: RemoteChannelId,
    body: { enabled?: boolean; config?: RemoteChannelConfig['config'] }
  ) =>
    request<RemoteChannelConfig>(`/api/channels/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  testChannel: (id: RemoteChannelId) =>
    request<{ ok: boolean; message: string }>(`/api/channels/${id}/test`, {
      method: 'POST',
    }),

  getUpdateState: () => request<AppUpdateState>('/api/system/update'),
  checkForUpdates: () =>
    request<AppUpdateState>('/api/system/update/check', { method: 'POST' }),
  applyUpdate: (body?: { autoStash?: boolean; wait?: boolean }) =>
    request<AppUpdateState>('/api/system/update/apply', {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),
  updateUpdaterConfig: (body: { autoCheckEnabled?: boolean; checkIntervalMs?: number }) =>
    request<AppUpdateState>('/api/system/update/config', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  getRelayStatus: () =>
    request<{
      identity: NodeIdentityInfo;
      config: RelayConfig;
      runtime: RelayRuntimeStatus;
      pendingClaims: PendingPairingRequest[];
      devices: TrustedDeviceInfo[];
    }>('/api/relay/status'),
  updateRelayConfig: (body: {
    enabled?: boolean;
    mode?: TransportMode;
    relayUrl?: string;
    relaySecret?: string | null;
    directUrl?: string;
  }) =>
    request<{ config: RelayConfig; runtime: RelayRuntimeStatus }>('/api/relay/config', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  createPairingTicket: (body: {
    kind?: PairingTicketKind;
    projectId?: string | null;
    ttlSec?: number;
    suggestedRole?: ProjectMemberRole;
    dailyRunLimit?: number | null;
    dailyTokenLimit?: number | null;
  }) =>
    request<PairingTicketInfo>('/api/relay/pair/ticket', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  resolvePairingClaim: (body: {
    claimId: string;
    approve: boolean;
    displayName?: string;
    role?: ProjectMemberRole;
  }) =>
    request<{
      ok: boolean;
      approved: boolean;
      device?: TrustedDeviceInfo;
      deviceToken?: string;
    }>('/api/relay/pair/resolve', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getTrustedDevices: () => request<TrustedDeviceInfo[]>('/api/relay/devices'),
  revokeDevice: (deviceId: string, reason?: string) =>
    request<{ ok: boolean; id: string }>(
      `/api/relay/devices/${encodeURIComponent(deviceId)}/revoke`,
      {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }
    ),
  revokeAllDevices: () =>
    request<{ ok: boolean; revokedCount: number }>('/api/relay/devices/revoke-all', {
      method: 'POST',
    }),
  getProjectMembers: (projectId: string) =>
    request<ProjectMemberInfo[]>(`/api/projects/${encodeURIComponent(projectId)}/members`),
  updateProjectMemberRole: (projectId: string, peerPubkey: string, role: ProjectMemberRole) =>
    request<{ ok: boolean; members: ProjectMemberInfo[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(peerPubkey)}`,
      { method: 'PATCH', body: JSON.stringify({ role }) }
    ),
  removeProjectMember: (projectId: string, peerPubkey: string) =>
    request<{ ok: boolean; members: ProjectMemberInfo[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(peerPubkey)}`,
      { method: 'DELETE' }
    ),
  getProjectCollabSettings: (projectId: string) =>
    request<{ pmoCollabMode: PmoCollabMode }>(
      `/api/projects/${encodeURIComponent(projectId)}/collab-settings`
    ),
  updateProjectCollabSettings: (projectId: string, pmoCollabMode: PmoCollabMode) =>
    request<{ pmoCollabMode: PmoCollabMode }>(
      `/api/projects/${encodeURIComponent(projectId)}/collab-settings`,
      { method: 'PATCH', body: JSON.stringify({ pmoCollabMode }) }
    ),

  getSharePolicy: () => request<CliSharePolicy | null>('/api/relay/share-policy'),
  updateSharePolicy: (
    body: Partial<
      Pick<
        CliSharePolicy,
        | 'enabled'
        | 'trustTier'
        | 'sharedEngineIds'
        | 'maxConcurrentJobs'
        | 'defaultDailyRunLimit'
        | 'defaultDailyTokenLimit'
      >
    >
  ) =>
    request<CliSharePolicy>('/api/relay/share-policy', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  instantShareCli: (body?: {
    trustTier?: RemoteTrustTier;
    label?: string;
    expiresInHours?: number;
  }) =>
    request<{
      mode: 'relay' | 'direct';
      shareUrl: string;
      expiresAt: number | null;
      offersCount: number;
      policy: CliSharePolicy;
      lanBound: boolean;
      detectedAddress: string;
      listenPort: number;
    }>('/api/relay/instant-share', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  getHostedJobs: () => request<RemoteHostedJobInfo[]>('/api/relay/hosted-jobs'),
  stopHostedJob: (runId: string) =>
    request<{ ok: boolean; runId: string }>(
      `/api/relay/hosted-jobs/${encodeURIComponent(runId)}/stop`,
      { method: 'POST' }
    ),
  getPeerWorkers: () => request<PeerWorkerConnection[]>('/api/relay/peer-workers'),
  connectPeerWorker: (body: {
    name: string;
    pairUrl?: string;
    mode?: TransportMode;
    trustTier?: RemoteTrustTier;
    relayUrl?: string;
    relaySecret?: string;
    directUrl?: string;
    roomId?: string;
    deviceToken?: string;
  }) =>
    request<PeerWorkerConnection>('/api/relay/peer-workers/connect', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  removePeerWorker: (id: string) =>
    request<{ ok: boolean; id: string }>(
      `/api/relay/peer-workers/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    ),
};
