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
   * + Agent-synthesized structured handover summary (or improved structured fallback),
   * resets external CLI session ID so next turn injects the anchor cleanly at low cost.
   */
  compactSession(
    sessionId: string,
    options?: {
      summaryBody?: string | null;
      summarySource?: 'agent' | 'fallback';
      trigger?: 'manual' | 'auto';
      engineId?: string;
      model?: string;
    }
  ): { session: Session; summaryMessageId: string; summarySource: 'agent' | 'fallback' } {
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
      .prepare(
        `SELECT * FROM goals WHERE project_id = ? AND status != 'done' ORDER BY sort_order ASC LIMIT 12`
      )
      .all(session.projectId) as Record<string, unknown>[];
    const goals = goalRows.map(mapGoalRow);

    const msgRows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId) as Record<string, unknown>[];
    const messages = msgRows.map(mapMessageRow);

    const goalLines = goals
      .map((g) => `- [${g.track === 'side' ? '支线' : '主线'}/${g.status}] ${g.title} (${g.id})`)
      .join('\n');

    const agentBody = options?.summaryBody?.trim() || '';
    const summarySource: 'agent' | 'fallback' =
      agentBody.length > 0 ? (options?.summarySource ?? 'agent') : 'fallback';
    const trigger: 'manual' | 'auto' = options?.trigger ?? 'manual';

    let digestSection: string;
    if (agentBody.length > 0) {
      digestSection = `**锚点三 · Agent 结构化交接摘要：**\n${agentBody}`;
    } else {
      const priorAnchors = messages.filter((m) => {
        const kind = (m.metadata as Record<string, unknown> | null)?.kind;
        return kind === 'compaction_anchor' || kind === 'pmo_rotation_anchor';
      });
      const lastAnchor = priorAnchors.length > 0 ? priorAnchors[priorAnchors.length - 1] : null;
      const nonSystemMsgs = messages.filter(
        (m) => m.senderType === 'user' || m.senderType === 'role'
      );
      const recentSnippets = nonSystemMsgs
        .slice(-10)
        .map((m) => {
          const text = m.content.replace(/\s+/g, ' ').trim();
          const clipped = text.length > 320 ? `${text.slice(0, 320)}…` : text;
          return `- ${m.senderType === 'user' ? '用户' : 'Agent'}: ${clipped}`;
        })
        .join('\n');

      const parts: string[] = [];
      if (lastAnchor) {
        const prevClipped = lastAnchor.content.trim().slice(0, 1200);
        parts.push(`**前置交接锚点摘录：**\n${prevClipped}`);
      }
      parts.push(`**锚点三 · 压缩前对话纪要（规则兜底）：**\n${recentSnippets || '（无前置记录）'}`);
      digestSection = parts.join('\n\n');
    }

    const titleLine =
      trigger === 'auto'
        ? '### 上下文已自动锚点压缩（已重置底层 CLI 冗余历史，下一轮自动注入）'
        : '### 上下文已锚点压缩（已重置底层 CLI 冗余历史，下一轮自动注入）';

    const anchorText = [
      titleLine,
      '',
      '**锚点一 · 项目第一性原理：**',
      project.firstPrinciples || '（暂未设置）',
      '',
      '**锚点二 · 看板当前活跃目标：**',
      goalLines || '（暂无进行中目标）',
      '',
      digestSection,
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
        JSON.stringify({
          kind: 'compaction_anchor',
          summarySource,
          trigger,
          ...(options?.engineId ? { engineId: options.engineId } : {}),
          ...(options?.model ? { model: options.model } : {}),
        }),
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

    return { session: updatedSession, summaryMessageId, summarySource };
  }
}
