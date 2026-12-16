import type { AdapterHealthResult, AdapterRunOptions, CliAdapter } from './base.js';

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Aborted'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function buildRoleReply(options: AdapterRunOptions): string {
  const slug = options.roleSlug || 'pmo';
  const prompt = options.prompt.trim();

  if (prompt.includes('[COVE_HANDOVER_SUMMARY]')) {
    return [
      '**1. 核心目标与当前阶段**',
      '- 持续推进当前会话目标，已完成前置调研并准备进入下一执行阶段。',
      '',
      '**2. 已拍板决策与硬性约束（不可违背）**',
      '- 严格遵循项目第一性原理与用户最新指令，不擅自修改受保护分支或跳过验收。',
      '',
      '**3. 已验证事实与关键路径/产物**',
      '- 已核对上下文中的最近对话记录与看板目标快照。',
      '',
      '**4. 进行中任务与活跃子会话**',
      '- 保持与当前活跃 Goal 及子专才状态同步。',
      '',
      '**5. 下一步行动与未决风险**',
      '- 承接上一阶段进展直接继续推进，如有阻断及时上报或发决策卡。',
    ].join('\n');
  }

  if (prompt.includes('[BLOCKER_TEST]')) {
    return [
      '结论：本轮阻塞在浏览器接入，端到端验收未完成。',
      '',
      '阻断复现',
      '对 wave1-e2e-qa 调用 tabbit_diagnose，工具返回 interactive approval is unavailable in exec mode。',
    ].join('\n');
  }

  if (slug === 'idea-king') {
    return [
      '### 独立方案（未参考主控草稿）',
      '',
      '基于第一性原理与当前目标，我给出三个核心设计取舍：',
      '1. **异步优先，人类只做里程碑拍板**：把可自动验证的改动全部交给隔离工作树跑完，只把涉及体验和不可逆边界的动作转成简明决策卡。',
      '2. **状态客观化**：活跃/停滞状态完全由心跳和命令输出流驱动，不靠模型自己汇报。',
      '3. **待核实项**：需确认当前仓库是否已有 CI/CD 部署脚本可直接挂接，避免重复造轮子。',
    ].join('\n');
  }

  if (slug === 'backend') {
    return [
      `已完成独立工作树任务拆解与后端边界实现（工作目录：\`${options.cwd}\`）。`,
      '',
      '- **结构化回执**：核心逻辑保持幂等，已避开破坏性数据库操作。',
      '- **测试建议**：建议交由 `@测试工程师` 补一条边界回归守卫测试后合并。',
    ].join('\n');
  }

  if (slug === 'reviewer') {
    return [
      '### 红队代码审查结论（第 1 / 2 轮）',
      '',
      '- **阻断项（0 条）**：未发现丢数据、越权或破坏性数据库变更风险。',
      '- **建议项（1 条，不阻断上线）**：对长输出建议继续走 Daemon 工件折叠落盘，保持 PMO 上下文轻量。',
      '',
      '**结论：准许推进测试与合并。**',
    ].join('\n');
  }

  if (slug === 'tester') {
    return '已针对该模块运行类型检查与核心守卫测试，全部用例通过，未见回归异常。';
  }

  if (slug === 'copywriter') {
    return [
      '### 文案与交互精简建议',
      '',
      '- 状态标签统一收敛为 **2–4 个字**（如 `实时开发中`、`已停滞`、`待我拍板`），去掉带指责感的主语。',
      '- 决策卡片首句先说「对你有什么影响」和「推荐选哪项」，技术细节收进折叠区。',
    ].join('\n');
  }

  if (slug === 'frontend') {
    return '已按 Cast 极简排版与 Antigravity 暗色光影规范调整页面节奏，左侧工牌与右侧审阅区已对齐视觉比例，可在右侧「Diff 与预览」直接查看效果。';
  }

  return [
    `已收到你的需求：**「${prompt.slice(0, 60)}${prompt.length > 60 ? '...' : ''}」**。`,
    '',
    '作为你的 **PMO 项目经理**，我已按第一性原理完成评估：',
    '- 日常小改动与交互调整会直接在当前主线高效推进；',
    '- 若需对比方案或隔离重型开发，你可以随时在输入框 `@点子王`、`@后端大师` 或 `@审查官` 并行协同；',
    '- 本次演示由内置 **Cove Demo 引擎**（零 Token 消耗）流畅驱动。',
  ].join('\n');
}

export class MockAdapter implements CliAdapter {
  type = 'mock' as const;

  async checkHealth(engine: AdapterRunOptions['engine']): Promise<AdapterHealthResult> {
    return {
      status: 'ok',
      binaryPath: engine.binaryPath || 'builtin://mock',
      version: '1.0.0-sim',
      message: '内置零 Token 演示与联调引擎已就绪',
    };
  }

  async run(options: AdapterRunOptions): Promise<string> {
    if (options.prompt.includes('[FAIL_TEST]')) {
      throw new Error('Simulated specialist runtime failure');
    }

    if (options.prompt.includes('[RATE_LIMIT_TEST]')) {
      options.onEvent({
        type: 'rate_limit',
        message: '429 rate limit exceeded (simulated)',
        cooldownMs: 60_000,
      });
      throw new Error('429 rate limit exceeded (simulated)');
    }

    if (options.prompt.includes('[STALL_TEST]')) {
      options.onEvent({ type: 'trace_step', kind: 'thinking', label: '进入模拟长时间等待' });
      await sleep(3500, options.abortSignal);
    }

    options.onEvent({
      type: 'session_id',
      sessionId: `mock-sess-${options.roleSlug || 'pmo'}`,
    });
    options.onEvent({
      type: 'trace_step',
      kind: 'thinking',
      label: '读取项目第一性原理与看板快照',
    });

    await sleep(80, options.abortSignal);

    if (options.prompt.includes('[LARGE_OUTPUT_TEST]')) {
      const large = Array.from({ length: 120 }, (_, i) => `LOG line #${i + 1}: checking module integrity...`).join('\n');
      options.onEvent({
        type: 'tool_output',
        toolName: 'mock_build_log',
        rawOutput: large,
      });
    } else {
      options.onEvent({
        type: 'trace_step',
        kind: 'tool',
        label: '校验仓库状态与角色边界',
      });
    }

    const reply = buildRoleReply(options);
    const chunks = reply.match(/.{1,18}/gs) || [reply];
    for (const chunk of chunks) {
      await sleep(25, options.abortSignal);
      options.onEvent({ type: 'text_delta', delta: chunk });
    }

    options.onEvent({
      type: 'usage',
      inputTokens: Math.max(120, Math.ceil(options.prompt.length / 2)),
      outputTokens: Math.max(90, Math.ceil(reply.length / 2)),
    });
    options.onEvent({ type: 'done', finalText: reply });
    return reply;
  }
}
