import type {
  AppUpdateState,
  ChatAttachment,
  ChatMessage,
  CliInjectionPreview,
  Decision,
  DeliveryDiagnostics,
  DeliveryProfile,
  DeliveryRun,
  EngineConfig,
  Goal,
  GoalDependency,
  GoalDependencyKind,
  GoalTrack,
  Idea,
  LoopJob,
  PmoIncident,
  PmoIncidentStatus,
  Project,
  ProjectBoardSnapshot,
  ProjectRuleFile,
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
  WorktreeDiff,
  WorktreeRecord,
} from '@coveworker/shared';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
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
    request<{ previous: Session | null; current: Session; handoffSummary: string }>(
      `/api/projects/${projectId}/pmo/rotate`,
      { method: 'POST' }
    ),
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
          sessionId: string;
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
};
