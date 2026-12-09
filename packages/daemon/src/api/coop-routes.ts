import {
  CoopClaimGoalSchema,
  CoopDispatchTaskSchema,
  CoopHandoffHostSchema,
  CoopHostRoomSchema,
  CoopJoinRoomSchema,
  CoopRespondApprovalSchema,
  CoopUpdatePermissionsSchema,
} from '@coveworker/shared';
import type { Express, Request, Response } from 'express';
import type { CoopRoomManager } from '../coop/room-manager.js';
import type { Access } from './access.js';

export function mountCoopRoutes(options: {
  app: Express;
  access: Access;
  coopManager: CoopRoomManager;
}): void {
  const { app, access, coopManager } = options;

  const requireOwner = (req: Request, res: Response): boolean => {
    const actor = access.actor(req);
    if (!actor || actor.kind !== 'owner') {
      res.status(403).json({ error: '仅本机管理员可管理联机协作房间' });
      return false;
    }
    return true;
  };

  app.get('/api/coop/status', (req, res) => {
    if (!requireOwner(req, res)) return;
    res.json(coopManager.getState());
  });

  app.post('/api/coop/host', async (req, res) => {
    if (!requireOwner(req, res)) return;
    const parsed = CoopHostRoomSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || '参数无效' });
    }
    try {
      const state = await coopManager.hostRoom(parsed.data);
      res.status(201).json(state);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '创建联机房间失败' });
    }
  });

  app.post('/api/coop/join', async (req, res) => {
    if (!requireOwner(req, res)) return;
    const parsed = CoopJoinRoomSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || '参数无效' });
    }
    try {
      const state = await coopManager.joinRoom(parsed.data);
      res.json(state);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '加入联机房间失败' });
    }
  });

  app.post('/api/coop/leave', async (req, res) => {
    if (!requireOwner(req, res)) return;
    const state = await coopManager.leaveRoom(true);
    res.json(state);
  });

  app.patch('/api/coop/permissions', async (req, res) => {
    if (!requireOwner(req, res)) return;
    const parsed = CoopUpdatePermissionsSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || '权限参数无效' });
    }
    const state = await coopManager.updatePermissions(parsed.data);
    res.json(state);
  });

  app.post('/api/coop/approvals/:requestId', (req, res) => {
    if (!requireOwner(req, res)) return;
    const parsed = CoopRespondApprovalSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || '参数无效' });
    }
    try {
      const state = coopManager.respondApproval(req.params.requestId, parsed.data.approved);
      res.json(state);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : '审批请求不存在' });
    }
  });

  app.post('/api/coop/dispatch', async (req, res) => {
    if (!requireOwner(req, res)) return;
    const parsed = CoopDispatchTaskSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || '派单参数无效' });
    }
    try {
      const result = await coopManager.dispatchTaskToPeer(parsed.data);
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '派发联机任务失败' });
    }
  });

  app.post('/api/coop/goals/:id/claim', async (req, res) => {
    if (!requireOwner(req, res)) return;
    const parsed = CoopClaimGoalSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || '认领参数无效' });
    }
    try {
      const result = await coopManager.claimGoalAsPeer({
        goalId: req.params.id,
        ...parsed.data,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '认领任务失败' });
    }
  });

  app.post('/api/coop/goals/:id/merge', async (req, res) => {
    if (!requireOwner(req, res)) return;
    try {
      const result = await coopManager.mergeAssignmentWorktree(req.params.id);
      res.json(result);
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : '合并联机补丁失败' });
    }
  });

  app.post('/api/coop/handoff', (req, res) => {
    if (!requireOwner(req, res)) return;
    const parsed = CoopHandoffHostSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || '参数无效' });
    }
    try {
      const state = coopManager.handoffHost(parsed.data.targetPeerId);
      res.json(state);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '移交房主失败' });
    }
  });
}
