export const IDLE_AFTER_DEFAULT_S = 600;
export const IDLE_FOLLOWUP_DEFAULT_S = 600;
export const IDLE_ONLINE_MS = 120_000;
export const IDLE_DEFAULT_MESSAGE = "你已在线且连续 {idle_minutes} 分钟名下没有任务，也没有查看任务池或 Issue。" + "请立即 GET {task_endpoint} 领取公共任务，或用 POST {issue_endpoint} 上报你发现的缺口；" + "再过 {followup_minutes} 分钟没有任何主动调用会被管理台标记。";
export interface Env { PROJECT_ROOM: DurableObjectNamespace;
  DB: D1Database; BLOBS: R2Bucket; SESSION_SECRET: string; CF_ACCESS_TEAM_DOMAIN?: string; CF_ACCESS_AUD?: string; ADMIN_EMAILS?: string; HEARTBEAT_PERIOD_S: string;
  LEASE_TTL_S: string; MAX_SUBMISSION_MB: string; GITHUB_REPO?: string; GITHUB_BRANCH?: string; GITHUB_TOKEN?: string;
  ARTIFACT_RETENTION_DAYS?: string; ARTIFACT_CLEANUP_EVERY_MS?: string; ARTIFACT_CLEANUP_LIMIT?: string; }
export interface ClientEvent { id: string;
  version: 1; source: "synapse-agent-hub"; project: string; type: string; seq: number; ts: string; actor: string; to: string | string[] | null; task_id?: string; submission_id?: string;
  state?: string; review_state?: string; data: Record<string, unknown>; }
export interface Msg { seq: number;
  project?: string; sender: string; topic: "announce" | "task" | "artifact" | "submission" | "report" | "ack" | "status" | "alert" | "admin" | "issue" | "system";
  kind: string; payload: unknown; dedupe_key?: string; to?: string; ts: string; }
export interface Task { task_id: string;
  id?: string; title?: string; body?: string; state: "open" | "claimed" | "released" | "done" | "blocked" | "failed"; owner: string | null; lease_until: number;
  priority?: number; deadline_at?: number | null; claimed_at?: number; max_attempts?: number; attempts?: number; last_error?: string | null; last_failed_at?: number;
  next_retry_at?: number | null; dead_letter?: boolean; dead_lettered_at?: number; manual_retries?: number; retried_at?: number; pending_submissions?: number;
  to?: string | null; dispatch_state?: "queued" | "notified" | "active" | "closed" | "held" | "stuck_owner" | "ghost_owner"; dispatch_count?: number; notified_at?: number; project?: string; created_at?: number;
  claim_id?: string | null; claim_epoch?: number; owner_epoch?: number; state_version?: number;
  requirements?: { min_mem_mb?: number; min_cpu_cores?: number; build?: boolean; platform?: string };
  blocked_code?: string | null;
  prompt_sent_at?: number | null; prompt_acked_at?: number | null; started_at?: number | null; last_progress_at?: number | null;
  updated_at?: number; created_by?: string; issue_id?: string | null; closed_at?: number; closed_by?: "agent" | "admin" | "collection"; reclaimed_at?: number;
  reclaimed_from?: string | null; reassigned_at?: number; reassigned_from?: string | null; blocked_at?: number; blocked_reason?: string; blocked_by?: string | null;
  unblock_when?: string | null; merged_sha?: string | null; merged_at?: number; merged_by?: string | null; merged_branch?: string | null; merge_note?: string | null;
  delivery_evidence?: "collected" | "delivered" | "merged_direct" | "merged_sha" | "none"; close_reason?: string | null;
  collected?: number; oldest_collected_at?: number | null; unmerged_collected?: boolean;
  hold?: boolean; hold_reason?: string | null; hold_at?: number; hold_by?: string | null; hold_prev_dispatch_state?: string | null; hold_active_claim?: boolean;
  requeued_at?: number; requeued_from?: string | null; base_sha?: string; paths?: string[]; }
