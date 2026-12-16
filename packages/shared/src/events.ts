import type {
  AppUpdateState,
  Decision,
  DeliveryRun,
  EngineConfig,
  Goal,
  Idea,
  LoopJob,
  PeerWorkerConnection,
  PendingPairingRequest,
  PlanItem,
  QueuedChatMessage,
  QuotaWindowSummary,
  RelayRuntimeStatus,
  RemoteChannelConfig,
  RemoteHostedJobInfo,
  Role,
  Session,
  SessionReport,
  TaskRun,
  TraceStep,
  TrustedDeviceInfo,
  WorkerNodeInfo,
} from './types.js';

export type ServerWsEvent =
  | {
      type: 'run:delta';
      payload: {
        runId: string;
        sessionId: string;
        projectId?: string | null;
        goalId?: string | null;
        roleId: string;
        delta: string;
      };
    }
  | {
      type: 'run:trace';
      payload: {
        runId: string;
        sessionId: string;
        projectId?: string | null;
        goalId?: string | null;
        roleId: string;
        step: TraceStep;
      };
    }
  | {
      type: 'run:plan';
      payload: {
        runId?: string;
        sessionId: string;
        projectId?: string | null;
        goalId?: string | null;
        items: PlanItem[];
      };
    }
  | {
      type: 'run:status';
      payload: {
        run: TaskRun;
      };
    }
  | {
      type: 'session:updated';
      payload: {
        session: Session;
      };
    }
  | {
      type: 'session:queue';
      payload: {
        sessionId: string;
        items: QueuedChatMessage[];
      };
    }
  | {
      type: 'session:reports';
      payload: {
        sessionId: string;
        reports: SessionReport[];
        unreadCount: number;
      };
    }
  | {
      type: 'message:created';
      payload: {
        sessionId: string;
        messageId: string;
      };
    }
  | {
      type: 'board:updated';
      payload: {
        projectId: string;
        goal?: Goal;
      };
    }
  | {
      type: 'idea:updated';
      payload: {
        projectId: string;
        idea?: Idea;
      };
    }
  | {
      type: 'decision:created';
      payload: {
        decision: Decision;
      };
    }
  | {
      type: 'decision:resolved';
      payload: {
        decision: Decision;
      };
    }
  | {
      type: 'quota:updated';
      payload: {
        quotas: QuotaWindowSummary[];
      };
    }
  | {
      type: 'engine:health';
      payload: {
        engines: EngineConfig[];
      };
    }
  | {
      type: 'worker:updated';
      payload: {
        workers: WorkerNodeInfo[];
      };
    }
  | {
      type: 'delivery:updated';
      payload: {
        projectId: string;
        deliveryRun: DeliveryRun;
      };
    }
  | {
      type: 'channel:updated';
      payload: {
        channels: RemoteChannelConfig[];
      };
    }
  | {
      type: 'loop:updated';
      payload: {
        projectId: string;
        sessionId: string;
        loopJob?: LoopJob;
      };
    }
  | {
      type: 'system:update';
      payload: {
        update: AppUpdateState;
      };
    }
  | {
      type: 'roles:updated';
      payload: {
        roles: Role[];
      };
    }
  | {
      type: 'relay:status';
      payload: {
        status: RelayRuntimeStatus;
      };
    }
  | {
      type: 'pairing:pending';
      payload: {
        claim: PendingPairingRequest;
      };
    }
  | {
      type: 'pairing:resolved';
      payload: {
        claimId: string;
        approved: boolean;
        deviceId?: string;
      };
    }
  | {
      type: 'device:updated';
      payload: {
        devices: TrustedDeviceInfo[];
      };
    }
  | {
      type: 'remote_job:updated';
      payload: {
        job: RemoteHostedJobInfo;
      };
    }
  | {
      type: 'remote_job:delta';
      payload: {
        runId: string;
        delta?: string;
        trace?: TraceStep;
      };
    }
  | {
      type: 'peer_workers:updated';
      payload: {
        peers: PeerWorkerConnection[];
      };
    };
