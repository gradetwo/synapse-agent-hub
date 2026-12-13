// 管理台任务列表的纯逻辑：排序、过滤、分页、裁剪、派单健康度。
// 单独成文件是为了能脱离 Durable Object 直接单测（见 scripts/test/task-list.test.mjs）。
// 目标：`GET /x/admin/p/{project}/tasks` 不再把整库正文一次性塞给客户端。
export const DEFAULT_TASK_PAGE = 200;
export const MAX_TASK_PAGE = 2000;
export const TASK_STATES = ["open", "claimed", "released", "blocked", "done", "failed"] as const;

export interface TaskPageOptions {
  state?: string | null; agent?: string | null; q?: string | null;
  limit?: number | null; offset?: number | null; full?: boolean; now?: number;
}

export interface DispatchHealth {
  claimed: number; claimed_no_prompt: number; not_started: number; working: number;
  oldest_claim_age_ms: number; oldest_prompt_age_ms: number;
}

export interface TaskPage {
  tasks: any[]; total: number; offset: number; limit: number; has_more: boolean; next_offset: number | null;
  counts: Record<string, number>; dispatch_health: DispatchHealth; full: boolean;
}

export function parseTaskLimit(raw: unknown, def = DEFAULT_TASK_PAGE): number {
  if (raw === null || raw === undefined || String(raw).trim() === "") return def;
  const s = String(raw).trim().toLowerCase();
  if (s === "all" || s === "0" || s === "-1") return 0; // 显式全量：仅给确实需要整库的脚本用
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_TASK_PAGE, Math.floor(n)) : def;
}

export function parseTaskOffset(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.max(0, Math.floor(n)) : 0;
}

export function parseTaskFull(raw: unknown): boolean {
  const s = String(raw ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "full";
}

export function dispatchPhaseOf(t: any): string {
  const state = String(t?.state ?? "open");
  // claimed 只有三种真实状态：没投提示词 / 投了但心跳没在跑 / 心跳确认在跑。
  // 不用 prompt_acked_at 判定：任务提示词没有 ack_required，ack 记录不可靠。
  if (state === "claimed") return !t?.prompt_sent_at ? "claimed_no_prompt" : t?.started === true ? "working" : "not_started";
  if (state === "open") return String(t?.dispatch_state ?? "open");
  return state;
}

export function buildDispatchHealth(tasks: any[], now = Date.now()): DispatchHealth {
  const claimed = (tasks ?? []).filter((t: any) => String(t?.state ?? "") === "claimed");
  let claimedNoPrompt = 0, notStarted = 0, working = 0, oldestClaim = 0, oldestPrompt = 0;
  for (const t of claimed) {
    if (!t.prompt_sent_at) claimedNoPrompt++;
    else if (t.started === true) working++;
    else notStarted++;
    const claimedAt = Number(t.claimed_at ?? 0);
    if (claimedAt > 0) oldestClaim = Math.max(oldestClaim, Math.max(0, now - claimedAt));
    const promptAt = Number(t.prompt_sent_at ?? 0);
    if (promptAt > 0) oldestPrompt = Math.max(oldestPrompt, Math.max(0, now - promptAt));
  }
  return { claimed: claimed.length, claimed_no_prompt: claimedNoPrompt, not_started: notStarted, working,
    oldest_claim_age_ms: oldestClaim, oldest_prompt_age_ms: oldestPrompt };
}

export function trimTaskForList(t: any, full: boolean, now = Date.now()): any {
  const body = String(t?.body ?? "");
  const out: any = { ...t };
  out.priority = Number.isFinite(Number(t?.priority)) ? Math.max(0, Math.min(3, Math.floor(Number(t.priority)))) : 2;
  out.dispatch_phase = dispatchPhaseOf(t);
  out.claim_age_ms = t?.claimed_at ? Math.max(0, now - Number(t.claimed_at)) : null;
  out.prompt_age_ms = t?.prompt_sent_at ? Math.max(0, now - Number(t.prompt_sent_at)) : null;
  out.body_len = body.length;
  if (Array.isArray(out.blocked_history)) {
    out.blocked_history_count = out.blocked_history.length;
    if (!full && out.blocked_history.length > 3) out.blocked_history = out.blocked_history.slice(-3);
  }
  if (full) return out;
  delete out.body;
  out.body_preview = body.replace(/\s+/g, " ").trim().slice(0, 200);
  return out;
}

const STATE_RANK: Record<string, number> = { claimed: 0, open: 1, released: 2, blocked: 3, failed: 4, done: 5 };

export function pageTaskList(args: { tasks: any[]; healthTasks?: any[]; q?: string | null; limit?: number | null;
  offset?: number | null; full?: boolean; now?: number }): TaskPage {
  const now = args.now ?? Date.now();
  const q = String(args.q ?? "").trim().toLowerCase();
  const limit = parseTaskLimit(args.limit, DEFAULT_TASK_PAGE);
  const offset = parseTaskOffset(args.offset);
  let list = (args.tasks ?? []).slice();
  if (q) list = list.filter((t: any) => [t.task_id, t.id, t.title, t.issue_id, t.owner, t.to].some((v) => String(v ?? "").toLowerCase().includes(q)));
  list.sort((a: any, b: any) => (STATE_RANK[String(a.state)] ?? 9) - (STATE_RANK[String(b.state)] ?? 9)
    || Number(b.updated_at ?? b.created_at ?? 0) - Number(a.updated_at ?? a.created_at ?? 0)
    || String(a.task_id ?? a.id ?? "").localeCompare(String(b.task_id ?? b.id ?? "")));
  const total = list.length;
  const counts: Record<string, number> = { total };
  for (const s of TASK_STATES) counts[s] = 0;
  for (const t of list) { const s = String(t.state ?? ""); if (s in counts) counts[s]++; }
  const page = limit === 0 ? list : list.slice(offset, offset + limit);
  const hasMore = limit !== 0 && offset + page.length < total;
  const nextOffset = hasMore ? offset + page.length : null;
  return { tasks: page.map((t: any) => trimTaskForList(t, !!args.full, now)), total, offset, limit, has_more: hasMore,
    next_offset: nextOffset, counts, dispatch_health: buildDispatchHealth(args.healthTasks ?? list, now), full: !!args.full };
}
