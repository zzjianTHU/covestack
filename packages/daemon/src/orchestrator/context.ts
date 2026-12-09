import { randomUUID } from 'node:crypto';
import type { ServerWsEvent, Session } from '@coveworker/shared';
import { mapGoalRow, mapProjectRow, mapSessionRow, type DbHandle } from '../db/database.js';

const HORIZON_LABELS: Record<string, string> = {
  near: '近期',
  mid: '中期',
  far: '远期',
};

const GOAL_STATUS_LABELS: Record<string, string> = {
  not_started: '待开始',
  planning: '规划中',
  developing: '进行中',
  testing: '测试中',
  awaiting_acceptance: '待验收',
  blocked: '受阻',
  done: '已完成',
};

const COLLAPSE_THRESHOLD_CHARS = 2000;

export interface CollapsedArtifactResult {
  collapsed: boolean;
  artifactId?: string;
  summary: string;
}

export class ContextManager {
  constructor(
    private readonly db: DbHandle,
    private readonly broadcast?: (event: ServerWsEvent) => void
  ) {}

  /**
   * Collapse verbose tool outputs > 2000 chars into SQLite tool_artifacts,
   * returning a compact preview so main orchestration context stays lean.
   */
  collapseToolOutput(
    runId: string,
    toolName: string,
    rawOutput: string
  ): CollapsedArtifactResult {
    if (rawOutput.length <= COLLAPSE_THRESHOLD_CHARS) {
      return {
        collapsed: false,
        summary: rawOutput.trim().slice(0, 260),
      };
    }

    const artifactId = `art-${randomUUID().slice(0, 10)}`;
    const lineCount = rawOutput.split('\n').length;
    const byteLength = Buffer.byteLength(rawOutput, 'utf8');

    this.db
      .prepare(
        `INSERT INTO tool_artifacts (id, run_id, tool_name, raw_output, byte_length, line_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(artifactId, runId, toolName, rawOutput, byteLength, lineCount, Date.now());

    const head = rawOutput.slice(0, 180).replace(/\s+/g, ' ').trim();
    return {
      collapsed: true,
      artifactId,
      summary: `${head}…（共 ${lineCount} 行 / ${Math.ceil(byteLength / 1024)}KB，已折叠归档 #${artifactId}）`,
    };
  }

  getArtifact(artifactId: string): {
    id: string;
    runId: string;
    toolName: string;
    rawOutput: string;
    byteLength: number;
    lineCount: number;
    createdAt: number;
  } | null {
    const row = this.db
      .prepare('SELECT * FROM tool_artifacts WHERE id = ?')
      .get(artifactId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      runId: String(row.run_id),
      toolName: String(row.tool_name),
      rawOutput: String(row.raw_output),
      byteLength: Number(row.byte_length),
      lineCount: Number(row.line_count),
      createdAt: Number(row.created_at),
    };
  }

  addSessionTokens(sessionId: string, deltaTokens: number, generation?: number): Session | null {
    return this.updateContext(sessionId, deltaTokens, false, generation)?.session ?? null;
  }

  compactSession(sessionId: string): { session: Session; summaryMessageId: string } {
    const result = this.updateContext(sessionId, 0, true);
    if (!result?.summaryMessageId) throw new Error(`Session not found: ${sessionId}`);
    return { session: result.session, summaryMessageId: result.summaryMessageId };
  }

  private updateContext(sessionId: string, delta: number, force: boolean, generation?: number) {
    let session: Session | undefined;
    let summaryMessageId: string | undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as Record<string, unknown> | undefined;
      if (row) {
        session = mapSessionRow(row);
        // Late completions from a retired CLI conversation still count in quota, not in the new window.
        if (generation === undefined || session.compactionCount === generation) {
          if (Number.isFinite(delta) && delta > 0) {
            session.tokenUsed += Math.ceil(delta);
            session.updatedAt = Date.now();
            this.db.prepare('UPDATE sessions SET token_used = ?, updated_at = ? WHERE id = ?')
              .run(session.tokenUsed, session.updatedAt, sessionId);
          }
          const highWater = Math.ceil(session.tokenBudget * 0.8);
          if (force || (session.mode === 'pmo_chat' && !session.archived && highWater > 0 && session.tokenUsed >= highWater)) {
            summaryMessageId = this.writeAnchor(session, force);
          }
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (!session) return null;
    this.broadcast?.({ type: 'session:updated', payload: { session } });
    if (summaryMessageId) this.broadcast?.({ type: 'message:created', payload: { sessionId, messageId: summaryMessageId } });
    return { session, summaryMessageId };
  }

  private writeAnchor(session: Session, force: boolean): string | undefined {
    const sessionId = session.id;
    const roleMsgCountRow = this.db
      .prepare("SELECT COUNT(*) AS c FROM messages WHERE session_id = ? AND sender_type = 'role'")
      .get(sessionId) as { c: number } | undefined;
    if (!force && (roleMsgCountRow?.c ?? 0) === 0) {
      return undefined;
    }

    const projRow = this.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(session.projectId) as Record<string, unknown>;
    const project = mapProjectRow(projRow);

    const goalRows = this.db
      .prepare("SELECT * FROM goals WHERE project_id = ? ORDER BY id = ? DESC, status = 'done', sort_order ASC LIMIT 12")
      .all(session.projectId, session.goalId ?? null) as Record<string, unknown>[];
    const goals = goalRows.map(mapGoalRow);

    const recent = this.db.prepare(
      `SELECT id, sender_type, substr(content, 1, 350) AS excerpt FROM messages
       WHERE session_id = ? AND sender_type IN ('user', 'role')
       ORDER BY created_at DESC, rowid DESC LIMIT 8`
    ).all(sessionId) as Array<{ id: string; sender_type: string; excerpt: string }>;
    const recentSnippets = recent
      .reverse()
      .filter((m) => !/^(?:⚠️|🚨)\s*本轮执行失败/u.test(m.excerpt.trim()))
      .slice(-6)
      .map((m) => {
        const clean = m.excerpt.replace(/\s+/g, ' ').trim();
        return `- **${m.sender_type === 'user' ? '用户' : '协同回复'}**：${clean}`;
      })
      .join('\n');
    const original = this.db.prepare(
      "SELECT id, substr(content, 1, 1200) AS excerpt FROM messages WHERE session_id = ? AND sender_type = 'user' ORDER BY created_at, rowid LIMIT 1"
    ).get(sessionId) as { id: string; excerpt: string } | undefined;
    const latestRun = this.db.prepare(
      "SELECT id, substr(handoff_summary, 1, 500) AS summary FROM task_runs WHERE session_id = ? AND status = 'completed' ORDER BY finished_at DESC LIMIT 1"
    ).get(sessionId) as { id: string; summary: string | null } | undefined;
    const goalLines = goals
      .map((g) => {
        const hLabel = HORIZON_LABELS[g.horizon] || g.horizon;
        const sLabel = GOAL_STATUS_LABELS[g.status] || g.status;
        return `- [${hLabel} · ${sLabel}] ${g.title}`;
      })
      .join('\n');

    const anchorText = [
      '### 上下文已锚点压缩（已重置底层 CLI 冗余历史）',
      '',
      '**锚点一 · 项目第一性原理：**',
      project.firstPrinciples || '（暂未设置）',
      '',
      '**锚点二 · 看板当前目标快照：**',
      goalLines || '（暂无目标）',
      '',
      '**锚点三 · 压缩前关键对话纪要：**',
      original ? `- **初始目标**：${original.excerpt.replace(/\s+/g, ' ').trim()}` : '',
      latestRun?.summary ? `- **最近阶段产出**：${latestRun.summary.replace(/\s+/g, ' ').trim()}` : '',
      recentSnippets || '（无有效前置对话）',
    ]
      .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
      .join('\n');

    const compactedTokens = Math.max(450, Math.ceil(anchorText.length / 2));
    if (!force && session.tokenUsed - compactedTokens < Math.max(1, Math.ceil(session.tokenBudget * 0.1))) return undefined;
    const now = Date.now();
    const summaryMessageId = `msg-${randomUUID().slice(0, 10)}`;

    this.db
      .prepare(
        `UPDATE sessions
         SET external_session_id = NULL,
             token_used = ?,
             compaction_count = compaction_count + 1,
             updated_at = ?
         WHERE id = ?`
      )
      .run(compactedTokens, now, sessionId);

    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, sender_type, role_id, content, mentions, metadata, created_at)
         VALUES (?, ?, 'system', NULL, ?, '[]', ?, ?)`
      )
      .run(
        summaryMessageId,
        sessionId,
        anchorText,
        JSON.stringify({ kind: 'compaction_anchor' }),
        now
      );

    session.externalSessionId = null;
    session.tokenUsed = compactedTokens;
    session.compactionCount++;
    session.updatedAt = now;
    return summaryMessageId;
  }
}
