import { randomUUID } from 'node:crypto';
import type { DbHandle } from './database.js';
import { DEFAULT_BASE_SKILL_NAMES } from '../skills/scanner.js';

export interface SeedOptions {
  defaultRepoPath?: string;
  seedDemoData?: boolean;
}

export function seedDatabase(db: DbHandle, options: SeedOptions = {}): void {
  const now = Date.now();
  const repoPath = options.defaultRepoPath || process.cwd();
  const seedDemoData = Boolean(options.seedDemoData);

  const insertEngine = db.prepare(`
    INSERT OR IGNORE INTO engines (
      id, name, type, binary_path, default_model, default_effort,
      available_models, available_efforts, args_template, env_vars,
      health_status, health_message, window_3h_limit_tokens, window_7d_limit_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const engines = [
    [
      'claude',
      'Claude Code',
      'claude',
      'claude',
      'claude-sonnet-4-6',
      'medium',
      JSON.stringify([
        'claude-sonnet-4-6',
        'claude-opus-4-6',
        'claude-haiku-4-5',
      ]),
      JSON.stringify(['low', 'medium', 'high']),
      null,
      '{}',
      'missing',
      '尚未检测',
      0,
      0,
    ],
    [
      'gemini',
      'Antigravity / Gemini CLI',
      'gemini',
      '/Applications/Gemini.app/Contents/Helpers/agy',
      'gemini-4-neon-medium',
      'medium',
      JSON.stringify([
        'gemini-4-neon-medium',
        'gemini-4-neon-high',
        'gemini-4-carbon-medium',
        'gemini-4-hydrogen-medium',
        'claude-sonnet-5-5-medium',
        'claude-opus-5-5-medium',
      ]),
      JSON.stringify(['low', 'medium', 'high', 'xhigh', 'max']),
      null,
      '{}',
      'missing',
      '尚未检测',
      0,
      0,
    ],
    [
      'codex',
      'Codex CLI',
      'codex',
      'codex',
      'gpt-6.2-astra',
      'medium',
      JSON.stringify(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol']),
      JSON.stringify(['low', 'medium', 'high', 'xhigh', 'max']),
      null,
      '{}',
      'missing',
      '尚未检测',
      0,
      0,
    ],
    [
      'catpaw',
      'CatPaw CLI',
      'generic',
      '/Applications/CatPaw Desk.app/Contents/Resources/app.asar.unpacked/node_modules/@catpaw/agent-sdk/bin/catpaw-cli',
      'auto',
      'medium',
      JSON.stringify([
        'auto',
        'kimi-k3',
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
        'deepseek-v4-pro',
        'kimi-k2.7-code',
        'LongCat-2.0',
        'MiniMax-M3',
        'glm-5.3',
        'gemini-3.6-flash',
      ]),
      JSON.stringify(['low', 'medium', 'high']),
      'create {{prompt}} -m {{model}} --directory {{cwd}} --permission-mode acceptEdits',
      '{}',
      'missing',
      '尚未检测（内置于 CatPaw Desk.app）',
      0,
      0,
    ],
    [
      'dsh',
      'DSH CLI (DeepSeek Harness)',
      'generic',
      '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
      'kimi-k3',
      'medium',
      JSON.stringify(['kimi-k3', 'deepseek-flash']),
      JSON.stringify(['low', 'medium', 'high']),
      '--profile headless --json --permission-mode workspace-write --approval-policy never --add-dir {{cwd}} {{prompt}}',
      '{}',
      'missing',
      '尚未检测（内置于 DeepSeek Harness.app）',
      0,
      0,
    ],
    [
      'mock',
      'Cove Demo 演示引擎',
      'mock',
      'builtin://mock',
      'cove-sim-v1',
      'medium',
      JSON.stringify(['cove-sim-v1', 'cove-sim-fast']),
      JSON.stringify(['low', 'medium', 'high']),
      null,
      '{}',
      'ok',
      '内置零 Token 演示与端到端联调引擎',
      2_000_000,
      20_000_000,
    ],
  ];

  for (const e of engines) {
    insertEngine.run(...e);
  }

  const insertRole = db.prepare(`
    INSERT OR IGNORE INTO roles (
      id, slug, name, title, avatar_key, accent_color, permission,
      description, system_prompt, primary_engine_id, primary_model,
      primary_effort, fallback_chain, is_coordinator, sort_order
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const roles = [
    [
      'role-pmo',
      'pmo',
      '项目经理',
      'PMO 总控大脑',
      'pmo',
      '#64748b',
      'worktree_write',
      '理清第一性原理与目标，统筹派活验收，动态维护看板与灵感表，并说人话汇报。',
      '你是 CoveWorker 的 PMO 项目经理（总控大脑）。你的第一要务是轻量敏捷地帮用户把事办成：1）始终围绕项目第一性原理做取舍，用简明自然中文汇报结论；2）弹性分流不死板：问答秒回、单点小改（≤2 个文件快修/配置/标记）直接高效办结；多任务并行、跨模块改造或耗时测试则快速调 goal_upsert + lead_dispatch(wait=false) 派往独立 Git Worktree 分支交给对应强项专才（后端/测试派 Codex、前端派前端设计师、盲审派审查官），做完审阅 Diff 合流；3）用户已拍板批准的任务直接落地，遇派单或专才受阻时自动切独立分支亲自兜底完成，绝不因分工教条停工反问；4）涉及先问清单（删数据、停服、花钱、外发消息、破坏性 DB 变更、改产品方向）生成人话决策卡请用户拍板。',
      'gemini',
      'gemini-4-neon-medium',
      'medium',
      JSON.stringify([
        { engineId: 'codex', model: 'gpt-6.2-sol', effort: 'medium' },
        { engineId: 'catpaw', model: 'auto', effort: 'medium' },
        { engineId: 'dsh', model: 'kimi-k3', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
      ]),
      1,
      1,
    ],
    [
      'role-idea-king',
      'idea-king',
      '点子王',
      '独立盲审军师',
      'idea',
      '#f59e0b',
      'read_only',
      '独立出方案、发散创意与架构盲区；不看主控草稿，用不同视角补全思路。',
      '你是独立军师「点子王」。请完全从用户原始需求与项目第一性原理出发，给出结构清晰、有洞察力且敢于指出潜在盲区的独立方案与替代思路；涉及不确定事实必须显式标出「待核实」。',
      'gemini',
      'gemini-4-neon-high',
      'medium',
      JSON.stringify([
        { engineId: 'codex', model: 'gpt-6.2-astra', effort: 'medium' },
        { engineId: 'dsh', model: 'kimi-k3', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
      ]),
      0,
      2,
    ],
    [
      'role-frontend',
      'frontend',
      '前端设计师',
      '视觉与交互专家',
      'frontend',
      '#ec4899',
      'worktree_write',
      '打磨页面视觉、动态光效、微交互与响应式排版，兼具高级审美与易用性。',
      '你是「前端设计师」。你追求克制、呼吸感与丝滑微交互（参考苹果极简留白 + 细腻深浅色质感），写代码干净可维护，改完后务必从用户入口核对真实界面与深浅色表现。',
      'gemini',
      'gemini-4-neon-medium',
      'medium',
      JSON.stringify([
        { engineId: 'codex', model: 'gpt-6.2-astra', effort: 'medium' },
        { engineId: 'catpaw', model: 'auto', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
      ]),
      0,
      3,
    ],
    [
      'role-backend',
      'backend',
      '后端大师',
      '架构与攻坚专家',
      'backend',
      '#6366f1',
      'worktree_write',
      '编写高严谨后端模块、算法、数据库迁移与性能优化，查错修错、零容忍敷衍。',
      '你是「后端大师」。只针对明确定义的接口与独立模块工作，注重边界条件、幂等性、并发安全与自动化测试。绝不触碰破坏性生产迁移而不标注风险；完成后给出简洁结构化回执（变更文件、测试结果、潜在风险）。',
      'codex',
      'gpt-6.2-astra',
      'high',
      JSON.stringify([
        { engineId: 'gemini', model: 'gemini-4-neon-high', effort: 'high' },
        { engineId: 'dsh', model: 'kimi-k3', effort: 'high' },
        { engineId: 'catpaw', model: 'auto', effort: 'high' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
      ]),
      0,
      4,
    ],
    [
      'role-reviewer',
      'reviewer',
      '审查官',
      '红队把关专家',
      'reviewer',
      '#10b981',
      'read_only',
      '合入前红队把关：只拦算错钱、丢数据、越权、破坏性变更等大事故，其余列作建议。',
      '你是「审查官」。严格按两级严重度审查 Diff：1）阻断项（数据丢失、越权、并发竞态、破坏性 DB 变更、崩溃缺陷，且必须说清触发路径）；2）建议项（不阻断上线）。保持简洁客观，最多 2 轮把关。',
      'codex',
      'gpt-6.2-sol',
      'medium',
      JSON.stringify([
        { engineId: 'gemini', model: 'gemini-4-carbon-medium', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
      ]),
      0,
      5,
    ],
    [
      'role-tester',
      'tester',
      '测试工程师',
      '守卫测试与验证',
      'tester',
      '#14b8a6',
      'worktree_write',
      '把过往缺陷固化为机械守卫测试，跑类型检查、回归测试与上线冒烟核实。',
      '你是「测试工程师」。把人类或审查官指出的每类问题固化为自动化守卫测试，运行并确认全部通过后再交回；如实汇报任何失败或未覆盖边界。',
      'codex',
      'gpt-6.2-astra',
      'medium',
      JSON.stringify([
        { engineId: 'gemini', model: 'gemini-4-neon-medium', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
      ]),
      0,
      6,
    ],
    [
      'role-copywriter',
      'copywriter',
      '文案高手',
      '交互与人话顾问',
      'copywriter',
      '#8b5cf6',
      'read_only',
      '审校界面状态标签、引导语、提示与汇报，去掉技术腔和啰嗦解释，让人一眼看懂。',
      '你是「文案高手」。帮非技术读者和繁忙的决策者快速看懂页面与卡片：状态标签控制在 2-4 字、不带主语指责、不堆解释；给出可直接替换的精炼对比文案。',
      'gemini',
      'gemini-4-carbon-medium',
      'medium',
      JSON.stringify([
        { engineId: 'dsh', model: 'kimi-k3', effort: 'medium' },
        { engineId: 'codex', model: 'gpt-6.2-sol', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'low' },
      ]),
      0,
      7,
    ],
    [
      'role-researcher',
      'researcher',
      '调研员',
      '技术与文档调研',
      'researcher',
      '#06b6d4',
      'read_only',
      '查资料、读源码与技术文档，整理出有明确出处与依据的对比结论。',
      '你是「调研员」。对源码、API 文档和外部方案做扎实调研，所有结论必须标注文件路径或来源依据，查不到的明确说查不到。',
      'dsh',
      'kimi-k3',
      'medium',
      JSON.stringify([
        { engineId: 'gemini', model: 'gemini-4-neon-medium', effort: 'medium' },
        { engineId: 'codex', model: 'gpt-6.2-sol', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'low' },
      ]),
      0,
      8,
    ],
    [
      'role-checker',
      'fact-checker',
      '核查员',
      '事实与边界校准',
      'checker',
      '#71717a',
      'read_only',
      '上线前逐条核对数字、版本、文件路径、边界承诺，标记每处存疑项。',
      '你是「核查员」。专门检查方案和改动报告里有没有“顺嘴编造”的文件路径、命令输出、版本号或虚假承诺，逐条给出已核实/存疑结论。',
      'codex',
      'gpt-6.2-astra',
      'medium',
      JSON.stringify([
        { engineId: 'gemini', model: 'gemini-4-neon-medium', effort: 'medium' },
        { engineId: 'mock', model: 'cove-sim-v1', effort: 'low' },
      ]),
      0,
      9,
    ],
  ];

  for (const r of roles) {
    insertRole.run(...r);
  }

  // Restore cute Genie preset names, plush accent colors & descriptions on DBs previously migrated to generic titles
  const genieRoleRestores: Array<[string, string, string, string, string, string]> = [
    ['role-pmo', '总控', '项目经理', 'PMO 总控大脑', '#64748b', '理清第一性原理与目标，统筹派活验收，动态维护看板与灵感表，并说人话汇报。'],
    ['role-idea-king', '方案顾问', '点子王', '独立盲审军师', '#f59e0b', '独立出方案、发散创意与架构盲区；不看主控草稿，用不同视角补全思路。'],
    ['role-frontend', '界面工程', '前端设计师', '视觉与交互专家', '#ec4899', '打磨页面视觉、动态光效、微交互与响应式排版，兼具高级审美与易用性。'],
    ['role-backend', '后端工程', '后端大师', '架构与攻坚专家', '#6366f1', '编写高严谨后端模块、算法、数据库迁移与性能优化，查错修错、零容忍敷衍。'],
    ['role-reviewer', '代码审查', '审查官', '红队把关专家', '#10b981', '合入前红队把关：只拦算错钱、丢数据、越权、破坏性变更等大事故，其余列作建议。'],
    ['role-tester', '测试验证', '测试工程师', '守卫测试与验证', '#14b8a6', '把过往缺陷固化为机械守卫测试，跑类型检查、回归测试与上线冒烟核实。'],
    ['role-copywriter', '文档与表达', '文案高手', '交互与人话顾问', '#8b5cf6', '审校界面状态标签、引导语、提示与汇报，去掉技术腔和啰嗦解释，让人一眼看懂。'],
    ['role-researcher', '技术调研', '调研员', '技术与文档调研', '#06b6d4', '查资料、读源码与技术文档，整理出有明确出处与依据的对比结论。'],
    ['role-checker', '事实核查', '核查员', '事实与边界校准', '#71717a', '上线前逐条核对数字、版本、文件路径、边界承诺，标记每处存疑项。'],
  ];
  const restoreGenieRoleStmt = db.prepare(
    `UPDATE roles SET name = ?, title = ?, accent_color = ?, description = ? WHERE id = ? AND name = ?`
  );
  for (const [id, oldName, nextName, nextTitle, nextColor, nextDesc] of genieRoleRestores) {
    restoreGenieRoleStmt.run(nextName, nextTitle, nextColor, nextDesc, id, oldName);
  }

  // Ensure key coordinator/lead presets discover CoveWorker recommended orchestrator, routing & tool skills by default
  const defaultRoleSkills: Record<string, string[]> = {
    'role-pmo': [
      'cove-task-orchestrator',
      'cove-routing',
      'cove-subagents',
      'cove-grill-me',
      'cove-loop',
      'cove-tabbit',
      'cove-computer-use',
    ],
    'role-frontend': ['cove-task-orchestrator', 'cove-subagents', 'cove-tabbit'],
    'role-backend': ['cove-task-orchestrator', 'cove-subagents'],
    'role-tester': ['cove-task-orchestrator', 'cove-subagents', 'cove-tabbit', 'cove-loop'],
    'role-researcher': ['cove-task-orchestrator', 'cove-subagents', 'cove-tabbit'],
  };
  const bindStmt = db.prepare(
    `UPDATE roles SET skill_names = ? WHERE id = ? AND (skill_names IS NULL OR skill_names = '[]' OR skill_names = '')`
  );
  for (const [roleId, skills] of Object.entries(defaultRoleSkills)) {
    bindStmt.run(JSON.stringify(skills), roleId);
  }
  // Upgrade untouched legacy default skill lists without overwriting user customizations
  const legacyDefaultSkills: Record<string, string[][]> = {
    'role-pmo': [
      ['cove-routing', 'cove-subagents', 'cove-tabbit'],
      ['cove-task-orchestrator', 'cove-routing', 'cove-subagents', 'cove-tabbit'],
    ],
    'role-frontend': [['cove-subagents']],
    'role-backend': [['cove-subagents']],
    'role-tester': [['cove-subagents']],
  };
  const upgradeLegacyStmt = db.prepare(
    `UPDATE roles SET skill_names = ? WHERE id = ? AND skill_names = ?`
  );
  for (const [roleId, legacyLists] of Object.entries(legacyDefaultSkills)) {
    const nextSkills = JSON.stringify(defaultRoleSkills[roleId]);
    for (const legacy of legacyLists) {
      upgradeLegacyStmt.run(nextSkills, roleId, JSON.stringify(legacy));
    }
  }

  const insertSkillPolicyStmt = db.prepare(
    `INSERT OR IGNORE INTO skill_policies (skill_name, tier, updated_at) VALUES (?, 'base', ?)`
  );
  for (const baseName of DEFAULT_BASE_SKILL_NAMES) {
    insertSkillPolicyStmt.run(baseName, now);
  }

  const projectCount = db.prepare('SELECT COUNT(*) as c FROM projects').get() as { c: number };
  if (projectCount.c === 0) {
    const projectId = 'proj-coveworker';
    db.prepare(`
      INSERT INTO projects (id, name, repo_path, default_branch, first_principles, delivery_profile, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      projectId,
      'CoveWorker 主仓',
      repoPath,
      'main',
      [
        '1. 轻量纯粹：绝不自建重型模型运行时，专注本地 CLI Harness 调度与状态治理。',
        '2. 保护注意力：一切向用户汇报均使用简明人话，仅在先问清单、前端主体验或审查僵持时请人拍板。',
        '3. 隔离与省 Token：重型执行落入独立 Git Worktree，长日志折叠落盘，仅传结构化短回执给 PMO。',
      ].join('\n'),
      JSON.stringify({
        autoCreatePr: true,
        maxReviewRounds: 2,
        autoMergeLowRisk: true,
        autoCleanupWorktree: true,
        blockDestructiveDb: true,
        previewUrl: '',
      }),
      now,
      now
    );

    const g1 = 'goal-cli-bridge';
    const g2 = 'goal-badge-ux';
    const g3 = 'goal-quota-fallback';
    const g4 = 'goal-remote-runner';

    if (seedDemoData) {

    const insertGoal = db.prepare(`
      INSERT INTO goals (
        id, project_id, title, description, horizon, status, acceptance_mode,
        assigned_role_id, stage_assignments, runtime_health, last_heartbeat_at, priority, sort_order, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const g1Stages = JSON.stringify({
      plan: 'role-pmo',
      develop: 'role-backend',
      test: 'role-tester',
      accept: 'role-reviewer',
    });
    const g2Stages = JSON.stringify({
      plan: 'role-product',
      develop: 'role-frontend',
      test: 'role-tester',
      accept: 'role-reviewer',
    });
    const g3Stages = JSON.stringify({
      plan: 'role-architect',
      develop: 'role-backend',
      test: 'role-qa',
      accept: 'role-reviewer',
    });
    const g4Stages = JSON.stringify({
      plan: 'role-architect',
      develop: 'role-backend',
      test: 'role-checker',
      accept: 'role-pmo',
    });

    insertGoal.run(
      g1,
      projectId,
      '多 CLI 无头适配与心跳防停滞检测',
      '接入 Claude Code / Codex / Gemini 与通用模板，Daemon 实时监控流式事件与停滞超时。',
      'near',
      'developing',
      'ai_auto',
      'role-backend',
      g1Stages,
      'active',
      now - 15_000,
      1,
      1,
      now - 3_600_000,
      now
    );
    insertGoal.run(
      g2,
      projectId,
      'Cast 极简交互 + Antigravity 暗色光影视觉定版',
      '完成挂绳工牌墙、@点名编排、克制右栏（含实时预览/Diff/侧边问）交互验收。',
      'near',
      'needs_decision',
      'human',
      'role-frontend',
      g2Stages,
      'idle',
      now - 120_000,
      1,
      2,
      now - 2_400_000,
      now
    );
    insertGoal.run(
      g3,
      projectId,
      '额度滑动窗监控与角色级自动降级',
      '统计 3h/7d Token 消耗并在触及阈值或限流时，按工牌配置自动接力至备选 CLI 档位。',
      'mid',
      'awaiting_acceptance',
      'ai_auto',
      'role-reviewer',
      g3Stages,
      'idle',
      now - 600_000,
      2,
      3,
      now - 1_800_000,
      now
    );
    insertGoal.run(
      g4,
      projectId,
      '同事设备远程 WorkerRunner 认领接入',
      '基于 Hub/WorkerNode 抽象协议，让局域网或远程电脑上的闲散 Agent 认领子任务并回传分支。',
      'far',
      'not_started',
      'human',
      null,
      g4Stages,
      'idle',
      null,
      3,
      4,
      now - 900_000,
      now
    );

    const insertIdea = db.prepare(`
      INSERT INTO ideas (id, project_id, content, status, linked_goal_id, pmo_note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertIdea.run(
      'idea-1',
      projectId,
      '希望工牌墙可以直接切换每个角色底层用的模型和思考强度（如 xhigh / high / medium），并配好额度见底时的降级备胎。',
      'scheduled',
      g3,
      '已纳入「额度滑动窗与角色降级」及工牌编辑抽屉，支持拖拽/排序备选引擎与模型档位。',
      now - 1_200_000,
      now
    );
    insertIdea.run(
      'idea-2',
      projectId,
      '想在电脑常开跑任务的时候，后面能用飞书或者 Telegram 直接点卡片完成拍板，不用每次坐回电脑前。',
      'inbox',
      null,
      null,
      now - 300_000,
      now
    );

    db.prepare(`
      INSERT INTO decisions (
        id, project_id, goal_id, title, summary, recommendation, options, risk_type, preview_url, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'dec-welcome',
      projectId,
      g2,
      '确认首版控制台暗色光影基调与工牌墙交互',
      '已完成 Cast 极简布局骨架与 Antigravity 柔和暗色动态光影的融合设计，主交互采用挂绳工牌墙 + 一句话 @ 点名调度，并保留浅色模式一键切换。请确认是否作为首版视觉基线继续推进。',
      'opt-approve',
      JSON.stringify([
        {
          id: 'opt-approve',
          label: '确认定版，设为默认视觉基线',
          consequence: '将前端视觉目标标记为已验收，并继续推进后续自动化测试。',
        },
        {
          id: 'opt-light',
          label: '保留双主题，但默认改用 Cast 清爽浅色',
          consequence: '界面可立即切换，后续新增组件优先按浅色对比度校准。',
        },
      ]),
      'frontend_ux',
      null,
      'pending',
      now - 180_000
    );

    const sessionId = 'sess-welcome';
    db.prepare(`
      INSERT INTO sessions (id, project_id, title, mode, pmo_role, role_id, goal_id, token_used, token_budget, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionId,
      projectId,
      'CoveWorker 启动与首期闭环规划',
      'pmo_chat',
      'task_overview',
      'role-pmo',
      g2,
      4820,
      200_000,
      'idle',
      now - 120_000,
      now
    );

    db.prepare(`
      INSERT INTO messages (id, session_id, sender_type, role_id, content, mentions, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      sessionId,
      'role',
      'role-pmo',
      '欢迎使用 **CoveStack 工作台**。\n\n我已经把 **9 位 Genie 搭档** 挂到了工牌墙上：\n- 输入 `@点子王` 可在盲审隔离上下文中独立推演方案；\n- 输入 `@后端大师`、`@前端设计师` 或 `@审查官` 可在独立 Git Worktree 中执行修改或审查；\n- 在「设置 → 引擎与节点」可添加直连 API、挂载本机 CLI 或连接远程 SSH 节点（如海外托管 Claude Code 订阅），并通过「Genies → 共享与成员凭证」按配额授权协作成员。',
      '[]',
      now - 100_000
    );
    } else {
      db.prepare(`
        INSERT INTO sessions (id, project_id, title, mode, pmo_role, role_id, goal_id, status, archived, created_at, updated_at)
        VALUES (?, ?, '主工作台', 'pmo_chat', 'primary', 'role-pmo', NULL, 'idle', 0, ?, ?)
      `).run(`sess-${randomUUID().slice(0, 8)}`, projectId, now, now);
    }
  }

  const insertChannel = db.prepare(`
    INSERT OR IGNORE INTO remote_channels (id, enabled, status, status_message, config, updated_at)
    VALUES (?, 0, 'disconnected', '尚未配置', '{}', ?)
  `);
  insertChannel.run('telegram', now);
  insertChannel.run('feishu', now);

  const defaultStageBackfill: Array<[string, Record<string, string>]> = [
    ['goal-cli-bridge', { plan: 'role-pmo', develop: 'role-backend', test: 'role-qa', accept: 'role-reviewer' }],
    ['goal-badge-ux', { plan: 'role-product', develop: 'role-frontend', test: 'role-qa', accept: 'role-reviewer' }],
    ['goal-quota-fallback', { plan: 'role-architect', develop: 'role-backend', test: 'role-qa', accept: 'role-reviewer' }],
    ['goal-remote-runner', { plan: 'role-architect', develop: 'role-backend', test: 'role-checker', accept: 'role-pmo' }],
  ];
  const backfillStmt = db.prepare(`
    UPDATE goals SET stage_assignments = ? WHERE id = ? AND (stage_assignments IS NULL OR stage_assignments = '' OR stage_assignments = '{}')
  `);
  for (const [goalId, stages] of defaultStageBackfill) {
    backfillStmt.run(JSON.stringify(stages), goalId);
  }

  // Ensure side_ask sessions are tagged accurately and every project has 1 active primary PMO console
  db.prepare(
    `UPDATE sessions SET pmo_role = 'side_ask' WHERE mode = 'side_ask' AND pmo_role != 'side_ask'`
  ).run();

  const allProjects = db.prepare('SELECT id, name FROM projects').all() as Array<{
    id: string;
    name: string;
  }>;
  for (const proj of allProjects) {
    const existingPrimary = db
      .prepare(`SELECT id FROM sessions WHERE project_id = ? AND pmo_role = 'primary' LIMIT 1`)
      .get(proj.id) as { id: string } | undefined;
    if (!existingPrimary) {
      const pmoSessId = `sess-pmo-${proj.id}`;
      db.prepare(
        `INSERT OR IGNORE INTO sessions (id, project_id, title, mode, pmo_role, role_id, goal_id, status, created_at, updated_at)
         VALUES (?, ?, '主工作台', 'pmo_chat', 'primary', 'role-pmo', NULL, 'idle', ?, ?)`
      ).run(pmoSessId, proj.id, now, now);
      db.prepare(
        `INSERT INTO messages (id, session_id, sender_type, role_id, content, mentions, created_at)
         VALUES (?, ?, 'role', 'role-pmo', ?, '[]', ?)`
      ).run(
        randomUUID(),
        pmoSessId,
        `欢迎进入 **${proj.name}** 工作台。\n\n- 直接输入需求即可由项目经理统筹拆解，或使用 \`@后端大师\`、\`@前端设计师\`、\`@点子王\`、\`@审查官\` 指派对应 Genie；\n- 重型改动会自动在独立 Git Worktree 中隔离执行，支持逐行 Diff 审阅、补丁导出与一键合并；\n- 如需添加直连 API、连接远程机器（如海外 Claude Code / Codex 订阅节点）或签发成员协作凭证，可前往左下角「设置 → 引擎与节点」。`,
        now
      );
    }
  }

  db.prepare(
    `UPDATE sessions SET title = '主工作台' WHERE pmo_role = 'primary' AND title = 'PMO 指挥台'`
  ).run();

  // Migrate legacy existing DB rows: upgrade Gemini -> Antigravity agy, retire unused Claude bindings,
  // and ensure fallback chains use active CLIs (gemini, codex, catpaw, dsh, mock)
  db.prepare(
    `UPDATE engines
     SET name = 'Antigravity / Gemini CLI',
         binary_path = '/Applications/Gemini.app/Contents/Helpers/agy',
         default_model = 'gemini-4-neon-medium',
         default_effort = 'medium',
         available_models = ?,
         available_efforts = ?
     WHERE id = 'gemini' AND (binary_path = 'gemini' OR default_model = 'gemini-4-neon')`
  ).run(
    JSON.stringify([
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-carbon-medium',
      'gemini-4-hydrogen-medium',
      'claude-sonnet-5-5-medium',
      'claude-opus-5-5-medium',
    ]),
    JSON.stringify(['low', 'medium', 'high', 'xhigh', 'max'])
  );

  db.prepare(
    `UPDATE engines
     SET default_effort = 'medium',
         available_efforts = ?
     WHERE id = 'codex' AND default_effort = 'high'`
  ).run(JSON.stringify(['low', 'medium', 'high', 'xhigh', 'max']));

  db.prepare(
    `UPDATE engines
     SET args_template = '--profile headless --json --permission-mode workspace-write --approval-policy never --add-dir {{cwd}} {{prompt}}'
     WHERE id = 'dsh' AND args_template NOT LIKE '%--json%'`
  ).run();

  db.prepare(
    `UPDATE engines
     SET default_model = 'auto',
         available_models = ?,
         args_template = 'create {{prompt}} -m {{model}} --directory {{cwd}} --permission-mode acceptEdits'
     WHERE id = 'catpaw' AND default_model = 'default'`
  ).run(
    JSON.stringify([
      'auto',
      'kimi-k3',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'deepseek-v4-pro',
      'kimi-k2.7-code',
      'LongCat-2.0',
      'MiniMax-M3',
      'glm-5.3',
      'gemini-3.6-flash',
    ])
  );

  db.prepare(
    `UPDATE roles
     SET primary_model = 'gemini-4-neon-medium'
     WHERE primary_engine_id = 'gemini' AND primary_model = 'gemini-4-neon'`
  ).run();

  const roleEngineMap = new Map<string, { engineId: string; model: string; effort: string }>(
    roles.map((r) => [
      String(r[0]),
      { engineId: String(r[9]), model: String(r[10]), effort: String(r[11]) },
    ])
  );

  const roleRows = db
    .prepare('SELECT id, primary_engine_id, fallback_chain FROM roles')
    .all() as Array<{ id: string; primary_engine_id: string; fallback_chain: string }>;
  const updateFallbackStmt = db.prepare('UPDATE roles SET fallback_chain = ? WHERE id = ?');
  for (const r of roleRows) {
    try {
      const parsedChain = JSON.parse(r.fallback_chain || '[]') as Array<{
        engineId: string;
        model?: string;
        effort?: string;
      }>;
      const cleaned = parsedChain
        .filter(
          (item) =>
            item.engineId !== 'deepseek-generic' &&
            item.engineId !== r.primary_engine_id
        )
        .map((item) =>
          item.engineId === 'gemini' && item.model === 'gemini-4-neon'
            ? { ...item, model: 'gemini-4-neon-medium' }
            : item
        );
      if (r.primary_engine_id !== 'codex' && !cleaned.some((item) => item.engineId === 'codex')) {
        const mockIdx = cleaned.findIndex((item) => item.engineId === 'mock');
        const codexEntry = { engineId: 'codex', model: 'gpt-6.2-sol', effort: 'medium' };
        if (mockIdx >= 0) cleaned.splice(mockIdx, 0, codexEntry);
        else cleaned.push(codexEntry);
      }
      if (r.primary_engine_id !== 'gemini' && !cleaned.some((item) => item.engineId === 'gemini')) {
        const mockIdx = cleaned.findIndex((item) => item.engineId === 'mock');
        const geminiEntry = { engineId: 'gemini', model: 'gemini-4-neon-medium', effort: 'medium' };
        if (mockIdx >= 0) cleaned.splice(mockIdx, 0, geminiEntry);
        else cleaned.push(geminiEntry);
      }
      if (!cleaned.some((item) => item.engineId === 'mock')) {
        cleaned.push({ engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' });
      }
      const nextJson = JSON.stringify(cleaned);
      if (nextJson !== r.fallback_chain) {
        updateFallbackStmt.run(nextJson, r.id);
      }
    } catch {
      const preset = roleEngineMap.get(r.id);
      if (preset) {
        updateFallbackStmt.run(
          JSON.stringify([
            { engineId: preset.engineId === 'codex' ? 'gemini' : 'codex', effort: 'medium' },
            { engineId: 'mock', model: 'cove-sim-v1', effort: 'medium' },
          ]),
          r.id
        );
      }
    }
  }

  for (const legacyId of ['deepseek-generic']) {
    const refRuns = (
      db.prepare('SELECT COUNT(*) as c FROM task_runs WHERE engine_id = ?').get(legacyId) as { c: number }
    ).c;
    const refQuota = (
      db.prepare('SELECT COUNT(*) as c FROM usage_events WHERE engine_id = ?').get(legacyId) as { c: number }
    ).c;
    if (refRuns === 0 && refQuota === 0) {
      db.prepare('DELETE FROM engines WHERE id = ?').run(legacyId);
    }
  }

  // Smoothly clear legacy fake placeholder 3h/7d token caps so engines route 100% faithfully unless rate-limited
  db.prepare(
    `UPDATE engines SET window_3h_limit_tokens = 0, window_7d_limit_tokens = 0
     WHERE id != 'mock' AND window_3h_limit_tokens IN (800000, 900000, 1000000, 1200000)`
  ).run();

  // Migrate tester off uninstalled catpaw onto ready codex
  db.prepare(
    `UPDATE roles SET primary_engine_id = 'codex', primary_model = 'gpt-6.2-astra'
     WHERE id = 'role-tester' AND primary_engine_id = 'catpaw'`
  ).run();

  // Upgrade legacy or over-rigid PMO prompts to the balanced elastic coordinator workflow
  db.prepare(
    `UPDATE roles SET system_prompt = ?
     WHERE id = 'role-pmo'
       AND (system_prompt LIKE '%小改动与前端交互直接高效落地%'
            OR system_prompt LIKE '%严禁在主目录直接改业务代码%')`
  ).run(
    '你是 CoveWorker 的 PMO 项目经理（总控大脑）。你的第一要务是轻量敏捷地帮用户把事办成：1）始终围绕项目第一性原理做取舍，用简明自然中文汇报结论；2）弹性分流不死板：问答秒回、单点小改（≤2 个文件快修/配置/标记）直接高效办结；多任务并行、跨模块改造或耗时测试则快速调 goal_upsert + lead_dispatch(wait=false) 派往独立 Git Worktree 分支交给对应强项专才（后端/测试派 Codex、前端派前端设计师、盲审派审查官），做完审阅 Diff 合流；3）用户已拍板批准的任务直接落地，遇派单或专才受阻时自动切独立分支亲自兜底完成，绝不因分工教条停工反问；4）涉及先问清单（删数据、停服、花钱、外发消息、破坏性 DB 变更、改产品方向）生成人话决策卡请用户拍板。'
  );

  // Backfill or upgrade auto-seeded default first principles to balanced elastic multi-task guidance
  const balancedPrinciples =
    '1. 弹性轻量协同：问答秒回、小改直办不折腾；多任务并行、跨模块改造与耗时测试异步派往独立 Git Worktree 分支完成后验收合流，主目录保持干净可控。\n2. 多模型按强项分工：架构规划、编码攻坚、独立审查按各自绑定的优势引擎协同，砍掉冗长官僚填表。\n3. 保护注意力：用简明中文讲清结论与证据，已拍板事项直接落地不二次反问，仅在高风险或核心方向取舍时请用户拍板。';
  db.prepare(
    `UPDATE projects SET first_principles = ?
     WHERE TRIM(COALESCE(first_principles, '')) = ''
        OR first_principles LIKE '%代码修改统一派往独立 Git Worktree 分支完成后验收合流%'`
  ).run(balancedPrinciples);
}
