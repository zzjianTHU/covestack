import { randomUUID } from 'node:crypto';
import type { ServerWsEvent, Session } from '@coveworker/shared';
import { mapGoalRow, mapMessageRow, mapProjectRow, mapSessionRow, type DbHandle } from '../db/database.js';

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

  /**
   * Unconditionally persist full text into SQLite tool_artifacts and return its reference ID.
   */
  archiveTextArtifact(
    runId: string,
    toolName: string,
    rawOutput: string
  ): { artifactId: string; lineCount: number; byteLength: number } {
    const artifactId = `art-${randomUUID().slice(0, 10)}`;
    const lineCount = rawOutput.split('\n').length;
    const byteLength = Buffer.byteLength(rawOutput, 'utf8');
    this.db
      .prepare(
        `INSERT INTO tool_artifacts (id, run_id, tool_name, raw_output, byte_length, line_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(artifactId, runId, toolName, rawOutput, byteLength, lineCount, Date.now());
    return { artifactId, lineCount, byteLength };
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

  addSessionTokens(sessionId: string, deltaTokens: number): Session | null {
    if (deltaTokens > 0) {
      this.db
        .prepare('UPDATE sessions SET token_used = token_used + ?, updated_at = ? WHERE id = ?')
        .run(deltaTokens, Date.now(), sessionId);
    }
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const session = mapSessionRow(row);
    this.broadcast?.({ type: 'session:updated', payload: { session } });
    return session;
  }

  /**
   * Anchor-preserving compaction: pins Project First Principles + active Goal snapshot
   * + condensed recent conversation summary, resets external CLI session ID so next turn
   * stays crisp and low-cost.
   */
  compactSession(sessionId: string): { session: Session; summaryMessageId: string } {
    const sessRow = this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!sessRow) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const session = mapSessionRow(sessRow);
    const projRow = this.db
      .prepare('SELECT * FROM projects WHERE id = ?')
      .get(session.projectId) as Record<string, unknown>;
    const project = mapProjectRow(projRow);

    const goalRows = this.db
      .prepare('SELECT * FROM goals WHERE project_id = ? ORDER BY sort_order ASC LIMIT 12')
      .all(session.projectId) as Record<string, unknown>[];
    const goals = goalRows.map(mapGoalRow);

    const msgRows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId) as Record<string, unknown>[];
    const messages = msgRows.map(mapMessageRow);

    const recentSnippets = messages
      .slice(-6)
      .map((m) => `- ${m.senderType === 'user' ? '用户' : '协同摘要'}: ${m.content.replace(/\s+/g, ' ').slice(0, 90)}`)
      .join('\n');

    const goalLines = goals
      .map((g) => `- [${g.horizon}/${g.status}] ${g.title}`)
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
      recentSnippets || '（无前置记录）',
    ].join('\n');

    const compactedTokens = Math.max(450, Math.ceil(anchorText.length / 2));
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

    const updatedRow = this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(sessionId) as Record<string, unknown>;
    const updatedSession = mapSessionRow(updatedRow);

    this.broadcast?.({ type: 'session:updated', payload: { session: updatedSession } });
    this.broadcast?.({
      type: 'message:created',
      payload: { sessionId, messageId: summaryMessageId },
    });

    return { session: updatedSession, summaryMessageId };
  }
}
