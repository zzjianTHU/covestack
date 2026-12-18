export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS engines (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  binary_path TEXT NOT NULL,
  default_model TEXT NOT NULL,
  default_effort TEXT NOT NULL,
  available_models TEXT NOT NULL DEFAULT '[]',
  available_efforts TEXT NOT NULL DEFAULT '["low","medium","high"]',
  args_template TEXT,
  env_vars TEXT NOT NULL DEFAULT '{}',
  health_status TEXT NOT NULL DEFAULT 'missing',
  health_message TEXT NOT NULL DEFAULT '',
  fix_hint TEXT,
  version TEXT,
  window_3h_limit_tokens INTEGER NOT NULL DEFAULT 500000,
  window_7d_limit_tokens INTEGER NOT NULL DEFAULT 5000000,
  cooldown_until INTEGER,
  quota_streak INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER
);

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  avatar_key TEXT NOT NULL,
  accent_color TEXT NOT NULL,
  permission TEXT NOT NULL,
  description TEXT NOT NULL,
  system_prompt TEXT NOT NULL,
  primary_engine_id TEXT NOT NULL,
  primary_model TEXT NOT NULL,
  primary_effort TEXT NOT NULL,
  fallback_chain TEXT NOT NULL DEFAULT '[]',
  skill_names TEXT NOT NULL DEFAULT '[]',
  is_coordinator INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  first_principles TEXT NOT NULL DEFAULT '',
  delivery_profile TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  horizon TEXT NOT NULL DEFAULT 'near',
  status TEXT NOT NULL DEFAULT 'not_started',
  track TEXT NOT NULL DEFAULT 'main',
  parent_goal_id TEXT,
  acceptance_mode TEXT NOT NULL DEFAULT 'ai_auto',
  assigned_role_id TEXT,
  stage_assignments TEXT NOT NULL DEFAULT '{}',
  stale_stages TEXT NOT NULL DEFAULT '[]',
  deliverables TEXT NOT NULL DEFAULT '[]',
  acceptance_criteria TEXT NOT NULL DEFAULT '[]',
  checkpoints TEXT NOT NULL DEFAULT '[]',
  assessment TEXT,
  active_run_id TEXT,
  runtime_health TEXT NOT NULL DEFAULT 'idle',
  last_heartbeat_at INTEGER,
  worktree_id TEXT,
  pr_url TEXT,
  priority INTEGER NOT NULL DEFAULT 3,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'inbox',
  linked_goal_id TEXT,
  pmo_note TEXT,
  conflict_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  goal_id TEXT,
  session_id TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  recommendation TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  risk_type TEXT NOT NULL DEFAULT 'normal',
  diff_preview TEXT,
  preview_url TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  resolution_note TEXT,
  resolved_option_id TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS worktrees (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  goal_id TEXT,
  branch_name TEXT NOT NULL,
  path TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  snapshot_path TEXT,
  created_at INTEGER NOT NULL,
  cleaned_at INTEGER,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'pmo_chat',
  pmo_role TEXT NOT NULL DEFAULT 'task_overview',
  role_id TEXT NOT NULL,
  goal_id TEXT,
  external_session_id TEXT,
  worktree_id TEXT,
  token_used INTEGER NOT NULL DEFAULT 0,
  token_budget INTEGER NOT NULL DEFAULT 200000,
  compaction_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'idle',
  archived INTEGER NOT NULL DEFAULT 0,
  parent_session_id TEXT,
  spawn_depth INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_context_capsules (
  goal_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  facts_layer TEXT NOT NULL DEFAULT '',
  handoff_layer TEXT NOT NULL DEFAULT '',
  file_map TEXT NOT NULL DEFAULT '[]',
  verified_commands TEXT NOT NULL DEFAULT '[]',
  updated_by_session_id TEXT,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS project_domain_memories (
  project_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  architecture TEXT NOT NULL DEFAULT '',
  key_files TEXT NOT NULL DEFAULT '[]',
  verified_commands TEXT NOT NULL DEFAULT '[]',
  pitfalls TEXT NOT NULL DEFAULT '[]',
  updated_by_session_id TEXT,
  updated_by_role TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, domain),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  sender_type TEXT NOT NULL,
  role_id TEXT,
  content TEXT NOT NULL,
  collapsed_trace TEXT,
  mentions TEXT NOT NULL DEFAULT '[]',
  metadata TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  goal_id TEXT,
  role_id TEXT NOT NULL,
  worker_node_id TEXT NOT NULL,
  engine_id TEXT NOT NULL,
  model TEXT,
  worktree_id TEXT,
  status TEXT NOT NULL,
  origin_kind TEXT NOT NULL DEFAULT 'chat',
  recovery_status TEXT,
  recovery_attempt INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  last_heartbeat_at INTEGER NOT NULL,
  finished_at INTEGER,
  token_input INTEGER NOT NULL DEFAULT 0,
  token_output INTEGER NOT NULL DEFAULT 0,
  handoff_summary TEXT,
  error TEXT,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tool_artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  raw_output TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  engine_id TEXT NOT NULL,
  run_id TEXT,
  role_id TEXT,
  model TEXT,
  token_input INTEGER NOT NULL DEFAULT 0,
  token_output INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS delivery_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  goal_id TEXT,
  worktree_id TEXT,
  stage TEXT NOT NULL,
  review_round INTEGER NOT NULL DEFAULT 0,
  max_review_rounds INTEGER NOT NULL DEFAULT 2,
  pr_url TEXT,
  findings TEXT NOT NULL DEFAULT '[]',
  review_summary TEXT,
  smoke_status TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS remote_channels (
  id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'disconnected',
  status_message TEXT NOT NULL DEFAULT '',
  config TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS loop_jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  goal_id TEXT,
  prompt TEXT NOT NULL,
  interval_sec INTEGER NOT NULL,
  max_runs INTEGER NOT NULL DEFAULT 10,
  run_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  next_run_at INTEGER NOT NULL,
  last_run_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS goal_dependencies (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  from_goal_id TEXT NOT NULL,
  to_goal_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'blocks',
  created_at INTEGER NOT NULL,
  UNIQUE (from_goal_id, to_goal_id),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
  FOREIGN KEY (from_goal_id) REFERENCES goals(id) ON DELETE CASCADE,
  FOREIGN KEY (to_goal_id) REFERENCES goals(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS skill_policies (
  skill_name TEXT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'specialized',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pmo_incidents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  goal_id TEXT,
  session_id TEXT,
  run_id TEXT,
  role_id TEXT,
  role_name TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'blocker',
  category TEXT NOT NULL DEFAULT 'runtime_error',
  summary TEXT NOT NULL,
  detail TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  pmo_notified_at INTEGER,
  pmo_woken_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS session_reports (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  target_session_id TEXT NOT NULL,
  source_session_id TEXT,
  goal_id TEXT,
  incident_id TEXT,
  role_id TEXT,
  role_name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'completion',
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail TEXT,
  status TEXT NOT NULL DEFAULT 'unread',
  consumed_by_message_id TEXT,
  created_at INTEGER NOT NULL,
  read_at INTEGER,
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
  FOREIGN KEY (target_session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pairing_tickets (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  project_id TEXT,
  scope_json TEXT NOT NULL DEFAULT '{}',
  secret_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS trusted_devices (
  id TEXT PRIMARY KEY,
  peer_pubkey TEXT NOT NULL,
  display_name TEXT NOT NULL,
  is_owner_device INTEGER NOT NULL DEFAULT 0,
  token_hash TEXT NOT NULL UNIQUE,
  relay_scopes_json TEXT NOT NULL DEFAULT '[]',
  expires_at INTEGER,
  daily_run_limit INTEGER,
  daily_token_limit INTEGER,
  active INTEGER NOT NULL DEFAULT 1,
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL,
  peer_pubkey TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'observer',
  github_username TEXT,
  github_verified INTEGER NOT NULL DEFAULT 0,
  github_permission TEXT,
  added_by_pubkey TEXT,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY (project_id, peer_pubkey),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS worktree_leases (
  worktree_id TEXT PRIMARY KEY,
  holder_run_id TEXT NOT NULL,
  holder_peer_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS worktree_lease_seq (
  worktree_id TEXT PRIMARY KEY,
  last_token INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS peer_usage_logs (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  project_id TEXT,
  session_id TEXT,
  is_run INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS peer_workers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'relay',
  trust_tier TEXT NOT NULL DEFAULT 'friend',
  relay_url TEXT NOT NULL DEFAULT '',
  relay_secret TEXT NOT NULL DEFAULT '',
  direct_url TEXT NOT NULL DEFAULT '',
  room_id TEXT NOT NULL DEFAULT '',
  peer_pubkey TEXT,
  device_token TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS project_rsi_rules (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  rule_key TEXT NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  instruction TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '',
  source_goal_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  applied_count INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(project_id, rule_key),
  FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_goals_project ON goals(project_id);
CREATE INDEX IF NOT EXISTS idx_rsi_rules_project ON project_rsi_rules(project_id, enabled, updated_at);
CREATE INDEX IF NOT EXISTS idx_goal_deps_project ON goal_dependencies(project_id);
CREATE INDEX IF NOT EXISTS idx_ideas_project ON ideas(project_id);
CREATE INDEX IF NOT EXISTS idx_decisions_project ON decisions(project_id);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_runs_status ON task_runs(status, last_heartbeat_at);
CREATE INDEX IF NOT EXISTS idx_usage_engine_time ON usage_events(engine_id, created_at);
CREATE INDEX IF NOT EXISTS idx_delivery_project ON delivery_runs(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_pmo_incidents_project ON pmo_incidents(project_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_session_reports_target ON session_reports(target_session_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_session_reports_project ON session_reports(project_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_trusted_devices_active ON trusted_devices(active, expires_at);
CREATE INDEX IF NOT EXISTS idx_project_members_pubkey ON project_members(peer_pubkey);
CREATE INDEX IF NOT EXISTS idx_worktree_leases_expires ON worktree_leases(expires_at);
CREATE INDEX IF NOT EXISTS idx_peer_usage_device_time ON peer_usage_logs(device_id, created_at);
`;
