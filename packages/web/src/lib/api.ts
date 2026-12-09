import type {
  ActorIdentity,
  AppUpdateState,
  ChatAttachment,
  ChatMessage,
  CliInjectionPreview,
  CoopGeniePermission,
  CoopRoomState,
  CoopTaskAssignment,
  Decision,
  DeliveryDiagnostics,
  DeliveryProfile,
  DeliveryRun,
  DiffLineAnnotation,
  EngineConfig,
  ExecNode,
  Goal,
  GoalDependency,
  GoalDependencyKind,
  GoalTrack,
  Idea,
  LoopJob,
  NodeProbeResult,
  PmoIncident,
  PmoIncidentStatus,
  Project,
  ProjectBoardSnapshot,
  ProjectRuleFile,
  PublishedAgent,
  QuestionPromptCard,
  QuotaWindowSummary,
  RemoteChannelConfig,
  RemoteChannelId,
  Role,
  Session,
  SkillDescriptor,
  SkillTier,
  TaskRun,
  WorkerNodeInfo,
  WorkspaceMember,
  WorktreeDiff,
  WorktreeFileDiff,
  WorktreeFileManifest,
  WorktreeRecord,
} from '@coveworker/shared';

const ACCESS_TOKEN_KEY = 'cove-access-token';

export function accessToken(): string {
  if (typeof window === 'undefined') return '';
  return (
    sessionStorage.getItem(ACCESS_TOKEN_KEY) ||
    localStorage.getItem(ACCESS_TOKEN_KEY) ||
    ''
  );
}

export function setStoredAccessToken(token: string, persistAcrossTabs = false): void {
  const trimmed = token.trim();
  if (!trimmed) {
    clearStoredAccessToken();
    return;
  }
  sessionStorage.setItem(ACCESS_TOKEN_KEY, trimmed);
  if (persistAcrossTabs) {
    localStorage.setItem(ACCESS_TOKEN_KEY, trimmed);
  } else {
    localStorage.removeItem(ACCESS_TOKEN_KEY);
  }
}

export function clearStoredAccessToken(): void {
  sessionStorage.removeItem(ACCESS_TOKEN_KEY);
  localStorage.removeItem(ACCESS_TOKEN_KEY);
}

export function generateClientRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export interface NeedsYou {
  pendingQuestions: QuestionPromptCard[];
  pendingDecisions?: Decision[];
  mergeRequests?: Decision[];
  stalledGoals?: Goal[];
}

export type NodeDraft = Pick<
  ExecNode,
  'name' | 'kind' | 'repoPath' | 'maxConcurrency' | 'sshHost'
>;

export type AgentDraft = Pick<
  PublishedAgent,
  | 'name'
  | 'roleId'
  | 'description'
  | 'permission'
  | 'allowHandoff'
  | 'dailyRunLimit'
  | 'dailyTokenLimit'
  | 'nodeIds'
  | 'memberIds'
  | 'enabled'
>;

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const tok = accessToken();
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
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
    throw new ApiError(res.status, msg);
  }
  return (await res.json()) as T;
}

export const api = {
  // Identity & Multi-player Collaboration
  getWhoAmI: () =>
    request<{
      actor: ActorIdentity;
      projects: Project[];
      nodes: ExecNode[];
      publishedAgents: PublishedAgent[];
    }>('/api/auth/whoami'),
  getNeedsYou: (projectId: string) =>
    request<NeedsYou>(`/api/projects/${projectId}/needs-you`),
  getNodes: (projectId: string) =>
    request<ExecNode[]>(`/api/projects/${projectId}/nodes`),
  probeDraftNode: (projectId: string, body: NodeDraft) =>
    request<NodeProbeResult>(`/api/projects/${projectId}/nodes/probe`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createNode: (projectId: string, body: NodeDraft) =>
    request<ExecNode>(`/api/projects/${projectId}/nodes`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  probeNode: (nodeId: string) =>
    request<NodeProbeResult>(`/api/nodes/${nodeId}/probe`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  deleteNode: (nodeId: string) =>
    request<{ ok: boolean }>(`/api/nodes/${nodeId}`, { method: 'DELETE' }),
  getMembers: (projectId: string) =>
    request<WorkspaceMember[]>(`/api/projects/${projectId}/members`),
  createMember: (projectId: string, name: string) =>
    request<{ member: WorkspaceMember; token: string }>(
      `/api/projects/${projectId}/members`,
      {
        method: 'POST',
        body: JSON.stringify({ name }),
      }
    ),
  previewRevokeMember: (memberId: string) =>
    request<{ memberId: string; queuedRuns: number; runningRuns: number }>(
      `/api/members/${memberId}/revoke-preview`
    ),
  revokeMember: (memberId: string, terminateRunning: boolean) =>
    request<{ ok: boolean }>(`/api/members/${memberId}/revoke`, {
      method: 'POST',
      body: JSON.stringify({ terminateRunning }),
    }),
  getPublishedAgents: (projectId: string) =>
    request<PublishedAgent[]>(`/api/projects/${projectId}/published-agents`),
  createPublishedAgent: (projectId: string, body: AgentDraft) =>
    request<PublishedAgent>(`/api/projects/${projectId}/published-agents`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updatePublishedAgent: (agentId: string, body: Partial<AgentDraft>) =>
    request<PublishedAgent>(`/api/published-agents/${agentId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  deletePublishedAgent: (agentId: string) =>
    request<{ ok: boolean }>(`/api/published-agents/${agentId}`, {
      method: 'DELETE',
    }),
  shareSession: (sessionId: string, shared: boolean) =>
    request<Session>(`/api/sessions/${sessionId}/share`, {
      method: 'POST',
      body: JSON.stringify({ shared }),
    }),
  handoffSession: (
    sessionId: string,
    body: {
      targetPublishedAgentId: string;
      targetExecNodeId?: string;
      handoffNote?: string;
      acceptanceCriteria?: string;
      clientRequestId?: string;
    }
  ) =>
    request<{
      goal?: Goal;
      session: Session;
      chatResult?: {
        userMessage: ChatMessage;
        assistantMessages: ChatMessage[];
        runs: TaskRun[];
      };
    }>(`/api/sessions/${sessionId}/handoff`, {
      method: 'POST',
      body: JSON.stringify({
        clientRequestId: generateClientRequestId(),
        ...body,
      }),
    }),
  fanoutTask: (
    projectId: string,
    body: {
      content: string;
      title?: string;
      track?: GoalTrack;
      targets: Array<{ publishedAgentId: string; execNodeId?: string }>;
      clientRequestId?: string;
    }
  ) =>
    request<{
      goal: Goal;
      branches: Array<{ session: Session; run: TaskRun }>;
    }>(`/api/projects/${projectId}/tasks/fanout`, {
      method: 'POST',
      body: JSON.stringify({
        clientRequestId: generateClientRequestId(),
        ...body,
      }),
    }),
  sendDiffFeedback: (
    sessionId: string,
    body: {
      annotations: DiffLineAnnotation[];
      generalNote?: string;
      clientRequestId?: string;
    }
  ) =>
    request(`/api/sessions/${sessionId}/diff-feedback`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  requestMerge: (
    sessionId: string,
    body: { note?: string; clientRequestId?: string } = {}
  ) =>
    request<Decision>(`/api/sessions/${sessionId}/request-merge`, {
      method: 'POST',
      body: JSON.stringify({
        clientRequestId: generateClientRequestId(),
        ...body,
      }),
    }),
  getWorktreeFiles: (worktreeId: string) =>
    request<WorktreeFileManifest>(`/api/worktrees/${worktreeId}/diff/files`),
  getWorktreeFileDiff: (worktreeId: string, filePath: string) =>
    request<WorktreeFileDiff>(
      `/api/worktrees/${worktreeId}/diff/file?path=${encodeURIComponent(filePath)}`
    ),
  getWorktreePatch: (worktreeId: string) =>
    request<{
      patch: string;
      patchDigest: string;
      baseCommitSha: string;
      sourceHeadSha: string;
      filesChanged: string[];
    }>(`/api/worktrees/${worktreeId}/patch`),

  // Projects & System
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

  // Genies & Engines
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

  // Goals & Dependencies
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

  // Ideas & Decisions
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
      status: 'approved' | 'rejected' | 'revised';
      resolvedOptionId?: string;
      resolutionNote?: string;
    }
  ) =>
    request<Decision>(`/api/decisions/${decisionId}/resolve`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Sessions & Chat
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
    request<{ previous: Session | null; current: Session; handoffSummary: string }>(
      `/api/projects/${projectId}/pmo/rotate`,
      { method: 'POST' }
    ),
  launchTask: (
    projectId: string,
    body: {
      content: string;
      publishedAgentId?: string;
      execNodeId?: string;
      syncLocalChanges?: boolean;
      clientRequestId?: string;
      title?: string;
      track?: GoalTrack;
      parentGoalId?: string | null;
      roleId?: string;
      engineOverride?: string;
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
      body: JSON.stringify({
        clientRequestId: generateClientRequestId(),
        ...body,
      }),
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
      publishedAgentId?: string;
      execNodeId?: string;
      syncLocalChanges?: boolean;
      clientRequestId?: string;
      roleId?: string;
      engineOverride?: string;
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
          sessionId: string;
        }
      | {
          userMessage: ChatMessage;
          assistantMessages: ChatMessage[];
          runs: TaskRun[];
        }
    >(`/api/sessions/${sessionId}/chat`, {
      method: 'POST',
      body: JSON.stringify({
        clientRequestId: generateClientRequestId(),
        ...body,
      }),
    }),
  compactSession: (sessionId: string) =>
    request<{ session: Session; summaryMessageId: string }>(
      `/api/sessions/${sessionId}/compact`,
      { method: 'POST' }
    ),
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

  // Loops & Skills & Worktrees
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
  mergeWorktreeLocal: (
    worktreeId: string,
    opts?: { commitMessage?: string; autoStash?: boolean } | string
  ) => {
    const body =
      typeof opts === 'string'
        ? { commitMessage: opts }
        : { commitMessage: opts?.commitMessage, autoStash: opts?.autoStash };
    return request<{
      worktree: WorktreeRecord;
      mergedBranch: string;
      targetBranch: string;
      commitSha: string;
      autoStashed?: boolean;
      stashRestored?: boolean;
    }>(`/api/worktrees/${worktreeId}/merge-local`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  getEngines: () => request<EngineConfig[]>('/api/engines'),
  checkEngines: () => request<EngineConfig[]>('/api/engines/check', { method: 'POST' }),
  autoConnectApiEngine: (body: {
    apiKey: string;
    baseUrl?: string;
    engineId?: string;
    alias?: string;
  }) =>
    request<{
      ok: boolean;
      needBaseUrl?: boolean;
      engine?: EngineConfig | null;
      providerName?: string;
      defaultModel?: string;
      availableModels?: string[];
      latencyMs: number;
      message: string;
    }>('/api/engines/autoconnect-api', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createCliProfile: (body: { type: 'claude' | 'codex' | 'gemini'; name: string }) =>
    request<{
      ok: boolean;
      engine: EngineConfig;
      profileDir: string;
      loginCommand: string;
      engines: EngineConfig[];
    }>('/api/engines/cli-profile', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getPeerNetworkHints: () =>
    request<{
      port: number;
      hostBoundAll: boolean;
      candidates: Array<{ label: string; url: string; kind: 'tailscale' | 'lan' | 'local' }>;
    }>('/api/peer/network-hints'),
  createPeerInvite: (body: {
    engineId: string;
    alias?: string;
    publicUrl?: string;
    dailyRunLimit?: number;
    dailyTokenLimit?: number;
  }) =>
    request<{
      ok: boolean;
      inviteLink: string;
      shareName: string;
      publicUrl: string;
      memberId: string;
      engineId: string;
      dailyRunLimit: number;
      dailyTokenLimit: number;
    }>('/api/peer/create-invite', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  connectPeerInvite: (body: { inviteLink: string; alias?: string }) =>
    request<{
      ok: boolean;
      engine: EngineConfig;
      latencyMs: number;
      message: string;
      engines: EngineConfig[];
    }>('/api/engines/connect-invite', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  probeApiEngine: (body: {
    apiFormat: 'anthropic' | 'openai';
    baseUrl: string;
    apiKey?: string;
    apiKeyEnv?: string;
    engineId?: string;
    model: string;
  }) =>
    request<{
      ok: boolean;
      latencyMs: number;
      apiFormat: 'anthropic' | 'openai';
      endpoint: string;
      model: string;
      message: string;
    }>('/api/engines/probe-api', {
      method: 'POST',
      body: JSON.stringify(body),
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

  // Co-op Room & Subscription / API Task-Isolated Sharing
  getCoopStatus: () => request<CoopRoomState>('/api/coop/status'),
  hostCoopRoom: (body: {
    projectId: string;
    hostName: string;
    relayUrl?: string;
    enablePublicTunnel?: boolean;
    passcode?: string;
    roomCode?: string;
  }) =>
    request<CoopRoomState>('/api/coop/host', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  joinCoopRoom: (body: {
    roomCode: string;
    peerName: string;
    relayUrl: string;
    passcode?: string;
    permissions?: Record<string, CoopGeniePermission>;
    dailyRunLimit?: number;
  }) =>
    request<CoopRoomState>('/api/coop/join', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  leaveCoopRoom: () =>
    request<CoopRoomState>('/api/coop/leave', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  updateCoopPermissions: (body: {
    permissions: Record<string, CoopGeniePermission>;
    dailyRunLimit?: number;
  }) =>
    request<CoopRoomState>('/api/coop/permissions', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  respondCoopApproval: (requestId: string, approved: boolean) =>
    request<CoopRoomState>(`/api/coop/approvals/${requestId}`, {
      method: 'POST',
      body: JSON.stringify({ approved }),
    }),
  dispatchCoopTask: (body: {
    projectId: string;
    goalId?: string;
    title?: string;
    prompt: string;
    targetPeerId: string;
    offerId: string;
    modelOverride?: string;
  }) =>
    request<{ goal: Goal; assignment: CoopTaskAssignment }>('/api/coop/dispatch', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  claimCoopGoal: (
    goalId: string,
    body: { engineId: string; roleId?: string; prompt?: string; modelOverride?: string }
  ) =>
    request<{ ok: boolean }>(`/api/coop/goals/${goalId}/claim`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  mergeCoopGoal: (goalId: string) =>
    request<{ mergedBranch: string; targetBranch: string; commitSha: string }>(
      `/api/coop/goals/${goalId}/merge`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    ),
  handoffCoopHost: (targetPeerId: string) =>
    request<CoopRoomState>('/api/coop/handoff', {
      method: 'POST',
      body: JSON.stringify({ targetPeerId }),
    }),
  openLocalFile: (filePath: string, reveal = false) =>
    request<{ ok: boolean; realPath: string; action: 'revealed' | 'opened' }>(
      '/api/local-file/open',
      {
        method: 'POST',
        body: JSON.stringify({ path: filePath, reveal }),
      }
    ),
};
