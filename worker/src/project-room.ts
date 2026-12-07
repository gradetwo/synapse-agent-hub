// ProjectRoom：每项目一个 Durable Object。
// 单线程 ⇒ seq 单调递增、任务认领免锁 CAS、心跳覆盖写。
import { taskDirective, continueDirective, withTaskExecutionRule } from "./directive";
import { Env, Msg, Task, ClientEvent, IDLE_AFTER_DEFAULT_S, IDLE_DEFAULT_MESSAGE, IDLE_FOLLOWUP_DEFAULT_S, IDLE_ONLINE_MS } from "./types";

const LATEST_KEEP = 2000; // 热窗口：最近 2000 条；更早的查 D1（归档任务）
// dedupe 行此前永久保留；DO storage 有 128MB 上限，必须给 TTL / 旧格式上限。
const DEDUPE_TTL_MS = 7 * 86400_000;
const DEDUPE_LEGACY_MAX = 5000;
const DEFAULT_TASK_LEASE_MS = 12 * 60 * 60_000; // 任务 claim 默认租约 12h；tick 按心跳新鲜度续，LEASE_TTL_S 可调
export const ACTIVE_TASK_LIMIT = 5;              // 普通 agent 自领公共任务/Issue 时，名下已 claim 未完成任务上限
const MAX_ACTIVE_TASKS = 20;                     // 单 agent 公共 claim 配额的可配置上限（管理端按节点放宽）
const DEFAULT_SURFACE_PARALLEL = 1;              // window/tmux 一次只能跑一个任务
const DEFAULT_HEADLESS_PARALLEL = 2;             // 无窗口/无 tmux 的循环默认允许两件在途任务
const MAX_PARALLEL_TASKS = 8;
const DEFAULT_TASK_PRIORITY = 2;                // P0..P3，P2 为默认
const MAX_TASK_PRIORITY = 3;
const PRIORITY_AGING_MS = 30 * 60_000;          // 排队 30 分钟提升一级，防止低优先级饿死
const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_ATTEMPTS = 10;
const RETRY_BASE_MS = 15_000;                    // 15s 起指数退避，封顶 5 分钟
const RETRY_MAX_MS = 5 * 60_000;
const QUEUE_STALE_MS = 2 * 60 * 60_000;          // 排队超过 2h 进入管理告警
const QUEUE_OFFLINE_STALE_MS = 60 * 60_000;      // 目标离线超过 1h 也进入告警
// 已下发但一直不 claim 的定向单：通知本身不能永久占并发槽。
// 节点在线、空闲且没有 active_task_id 时，超过该窗口先退回 queued 重发；
// 超过 public 窗口或重发次数用尽后释放回公共池，避免一条旧通知堵死整条队列。
const NOTIFIED_STALE_MS = 10 * 60_000;
const NOTIFIED_PUBLIC_MS = 30 * 60_000;
const NOTIFIED_MAX_ATTEMPTS = 3;
// 认领瓶颈兜底：节点无心跳超过 10 分钟即视为离线，其派发队列里的任务可被在线节点接管；
// 任务本身至少闲置 3 分钟再动，避免抢走刚刚下发、正在启动的任务。
const RECLAIM_OFFLINE_MS = 10 * 60_000;
// 已 claim 的任务不能只凭 10 分钟心跳缺口就收回：长审计/编译时 agent 可能
// 暂时不发心跳，但租约仍有效；过早收回会让它做完后 submit 撞 task_done。
// 10 分钟继续用于队列/幽灵判定，任务 owner 的回收给 30 分钟宽限。
const RECLAIM_OWNER_OFFLINE_MS = 30 * 60_000;
const RECLAIM_MIN_IDLE_MS = 3 * 60_000;
// 轮询式节点的 API 调用也算存活：last_hb_ms 是“最后存活水位”，last_api_ms 单独留痕。
// 每 30s 最多写一次，避免 4s 轮询把 DO storage 写放大。
const API_ALIVE_THROTTLE_MS = 30_000;
/** 幽灵忙碌的观测期：正常交卷后 active 还会指向 done 任务几秒，过了这个窗口才告警。 */
const GHOST_NOTICE_MS = 60_000;
/** 阻塞老化：超过 72 小时仍无进展就要提醒管理侧裁决；同一任务每 7 天只提醒一次。 */
const BLOCKED_STALE_MS = 72 * 3600_000;
const BLOCKED_ALERT_EVERY_MS = 7 * 86400_000;
const RECLAIM_SCAN_MAX = 60;
// 长占单：前 3 次只 ping；超过 8 小时仍无进展时，二次 claim（节点正在跑别的单）
// 直接退回公共池，active claim 则升级为管理侧最终告警。避免“ping 满 3 次后永远沉默”。
const STALLED_FINAL_MS = 8 * 3600_000;
// 卡死节点告警升级：首次 client_stuck 后每 30 分钟最多再提醒 3 次，避免一次性告警被刷走。
const STUCK_ESCALATE_MS = 30 * 60_000;
const STUCK_ESCALATE_MAX = 3;
// 建单去重：同一 title/body/issue 的活跃任务只保留一条；
// 管理员确实要重复建单时显式传 allow_duplicate=true（或 dedupe=false）。
const TASK_DEDUPE_ACTIVE_STATES = ["open", "claimed", "blocked"];
// 历史重复清理只合并同一批建单（30 分钟桶），避免把不同日期、同正文的周期性任务误关。
const TASK_DEDUPE_BATCH_MS = 30 * 60_000;
// 阻塞原因兜底：不能让 blocked 任务只有状态没有原因，否则节点/管理台都不知道卡在哪。
const BLOCKED_REASON_FALLBACK = "未填写阻塞原因：release 时没有带 reason；可再次 release(state=blocked, reason=...) 补录，或由管理台补录后 reopen";
// “最近异常”徽章只认近 30 分钟的客户端上报；更早的记录保留给诊断包，不再冒充当前异常。
const CLIENT_ERROR_RECENT_MS = 30 * 60_000;
// 管理动作的兜底校验：Worker 已按 need() 白名单拦截，但 DO 不能假设只有
// Worker 会调进来。外部数据面请求会带真实 role；内部 Worker 调用不带 role。
const DO_ADMIN_ONLY = new Set([
  "tasks/list", "tasks/get", "tasks/active-load", "tasks/create", "tasks/allocate-id", "tasks/timeline",
  "tasks/update-body", "tasks/submission-settled", "tasks/revive-for-submit", "tasks/blocked-aging",
  "tasks/annotate-block", "tasks/admin-retry", "tasks/admin-merge", "tasks/admin-requeue",
  "observability", "ci/status", "broadcast", "agent/list", "agent/get", "agent/control",
  "agent/activity", "agents/config", "agents/idle-list", "agents/idle-remind", "agent/remove",
  "webhook/get", "webhook/set", "webhook/test", "snapshot", "cron/tick",
]);

function clampPriority(v: unknown): number {
  if (v === undefined || v === null || String(v).trim() === "") return DEFAULT_TASK_PRIORITY;
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_TASK_PRIORITY;
  return Math.max(0, Math.min(MAX_TASK_PRIORITY, Math.floor(n)));
}

/** 建单去重指纹：正文中的空白归一化，忽略 to（同一份工作派给多个节点也是重复），
 *  避免同一批模板因为换行/缩进不同而漏判。 */
function taskFingerprint(t: any): string {
  const norm = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
  return [norm(t?.title), norm(t?.body), norm(t?.issue_id)].join("\u0001");
}

function parseDeadlineAt(v: unknown): number | null {
  if (v === undefined || v === null || String(v).trim() === "") return null;
  if (typeof v === "number" && Number.isFinite(v)) return v > 0 ? v : null;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n > 0 ? n : null;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

/** 外部管理端 webhook。配置只存在 DO，secret 不回传管理端。 */
type WebhookConfig = {
  enabled?: boolean;
  url?: string;
  secret?: string;
  topics?: string[];
  updated_at?: number;
};
const WEBHOOK_TOPICS = new Set(["submission", "task", "issue", "ci", "alert", "announce", "admin", "system", "all"]);

function hexBytes(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}


function safeJson(x: any) { try { return typeof x === "string" ? JSON.parse(x) : x; } catch { return {}; } }

/** 启动参数快照：客户端自报，管理端只读；服务端再做一次白名单/长度/密钥清洗。 */
const LAUNCH_ARG_LIMIT = 64;
const LAUNCH_ARG_CHARS = 512;
const LAUNCH_VALUE_CHARS = 1200;
const LAUNCH_EFFECTIVE_KEYS = [
  "cmd", "role", "agent_id", "project", "heartbeat_s", "config_dir",
  "exec", "event_cmd", "notify_cmd", "proxy",
  "window_forward", "window_app", "window_conversation",
  "tmux_forward", "tmux_target", "tmux_verify",
  "auto_forward", "debug",
];
const LAUNCH_SOURCE_KEYS = [...LAUNCH_EFFECTIVE_KEYS, "auto_forward", "debug"];
const LAUNCH_SECRET_FLAGS = new Set([
  "--token", "--admin-token", "--api-key", "--secret", "--password", "--proxy",
]);

function launchText(v: any, max = LAUNCH_VALUE_CHARS): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function launchEnum(v: any, allowed: string[]): string | null {
  const s = launchText(v, 24);
  return s && allowed.includes(s) ? s : null;
}

function launchStringList(v: any, limit: number, max = 400): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v.slice(0, limit)) {
    const s = launchText(item, max);
    if (s) out.push(s);
  }
  return out;
}

function normalizeSources(raw: any): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const k of LAUNCH_SOURCE_KEYS) {
    if (!(k in raw)) continue;
    const v = launchEnum(raw[k], ["cli", "env", "config", "default", "remote", "opts", "sdk"]);
    if (v) out[k] = v;
  }
  return out;
}

function normalizeControl(raw: any): any | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return {
    rev: launchNumber(raw.rev) ?? 0,
    auto_forward: launchEnum(raw.auto_forward, ["inherit", "on", "off"]) ?? "inherit",
    debug: launchBool(raw.debug) === true,
    heartbeat_s: launchNumber(raw.heartbeat_s),
    applied_at: launchNumber(raw.applied_at),
  };
}

/** 一次性磁盘清理指令：只允许 clean（清缓存/临时文件）与 recycle（清空回收站）两种模式。 */
function normalizeDiskClean(raw: any): any | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const mode = String(raw.mode ?? "clean").trim();
  if (!["clean", "recycle", "clean+recycle"].includes(mode)) return null;
  const minFree = launchNumber(raw.min_free_gb);
  const issued = launchNumber(raw.issued_at) ?? Date.now();
  const ttl = Math.min(60 * 60_000, Math.max(60_000, launchNumber(raw.ttl_ms) ?? 10 * 60_000));
  return {
    cmd_id: String(raw.cmd_id ?? "").trim().slice(0, 80) || `disk-${issued.toString(36)}`,
    mode,
    min_free_gb: minFree == null ? 0 : Math.max(0, Math.min(1024, minFree)),
    dry_run: raw.dry_run === true,
    issued_at: issued,
    expires_at: launchNumber(raw.expires_at) ?? issued + ttl,
    issued_by: String(raw.issued_by ?? "admin").slice(0, 80),
  };
}

/** 常驻策略：低于阈值自动清理（客户端本地执行，不另发指令）。 */
function normalizeDiskPolicy(raw: any): any | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const minFree = launchNumber(raw.min_free_gb);
  return {
    enabled: raw.enabled === true,
    min_free_gb: minFree == null ? 10 : Math.max(1, Math.min(1024, minFree)),
    recycle: raw.recycle === true,
    updated_at: launchNumber(raw.updated_at) ?? Date.now(),
  };
}

/** 远程控制只允许安全、可回滚的参数；执行命令/代理/凭据永不下发。 */
function normalizeRemoteControl(raw: any): any | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return {
    rev: launchNumber(raw.rev) ?? 0,
    auto_forward: launchEnum(raw.auto_forward, ["inherit", "on", "off"]) ?? "inherit",
    debug: launchBool(raw.debug) === true,
    heartbeat_s: launchNumber(raw.heartbeat_s),
    // 一次性磁盘清理指令 + 常驻清理策略；结构在这里收敛，客户端只做白名单动作。
    disk_clean: normalizeDiskClean(raw.disk_clean),
    disk_policy: normalizeDiskPolicy(raw.disk_policy),
    updated_at: launchNumber(raw.updated_at) ?? 0,
    updated_by: launchText(raw.updated_by, 80) ?? "admin",
  };
}

function normalizeDeliveryHealth(raw: any, now: number): any | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const failures = launchNumber(raw.consecutive_failures) ?? 0;
  const lastOk = launchNumber(raw.last_ok_ms);
  const lastAttempt = launchNumber(raw.last_attempt_ms);
  return {
    last_attempt_ms: lastAttempt,
    last_ok_ms: lastOk,
    last_error: launchText(raw.last_error, 500),
    consecutive_failures: Math.min(9999, failures),
    received_at: now,
    status: failures > 0 ? "failing" : (lastOk ? "ok" : "unknown"),
  };
}

function normalizeDebug(raw: any, now: number): any | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const logs: any[] = [];
  if (Array.isArray(raw.logs)) {
    for (const item of raw.logs.slice(-80)) {
      if (typeof item === "string") {
        const msg = launchText(item, 600);
        if (msg) logs.push({ ts: now, level: "debug", msg });
      } else if (item && typeof item === "object") {
        const msg = launchText(item.msg, 600);
        if (msg) logs.push({
          ts: launchNumber(item.ts) ?? now,
          level: launchEnum(item.level, ["debug", "info", "warn", "error"]) ?? "debug",
          msg,
        });
      }
    }
  }
  return { enabled: launchBool(raw.enabled) === true, logs, received_at: now };
}

function normalizeErrors(raw: any, now: number): any[] {
  if (!Array.isArray(raw)) return [];
  const out: any[] = [];
  for (const item of raw.slice(-30)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const message = launchText(item.message, 500);
    if (!message) continue;
    out.push({
      id: launchText(item.id, 120) ?? `srv-${now}-${out.length}`,
      ts: launchNumber(item.ts) ?? now,
      kind: launchEnum(item.kind, ["exception", "heartbeat", "delivery", "ws", "control", "panic", "other"]) ?? "other",
      message,
      detail: launchText(item.detail, 1200),
      count: Math.max(1, Math.min(9999, launchNumber(item.count) ?? 1)),
    });
  }
  return out;
}

function mergeClientErrors(prev: any, incoming: any[], now: number): any[] {
  const rows: any[] = Array.isArray(prev) ? prev.slice(-30) : [];
  for (const e of incoming) {
    const i = rows.findIndex((x) => String(x.id) === String(e.id));
    if (i >= 0) {
      rows[i] = { ...rows[i], ...e, count: Math.max(Number(rows[i].count ?? 1), Number(e.count ?? 1)),
                  ts: Math.min(Number(rows[i].ts ?? now), Number(e.ts ?? now)) };
    } else {
      rows.push(e);
    }
  }
  return rows.sort((a, b) => Number(b.ts ?? 0) - Number(a.ts ?? 0)).slice(0, 30);
}

function launchBool(v: any): boolean | null {
  if (typeof v === "boolean") return v;
  if (v === 1 || v === "1" || v === "true" || v === "on") return true;
  if (v === 0 || v === "0" || v === "false" || v === "off") return false;
  return null;
}

function launchNumber(v: any): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function launchArgv(raw: any): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  let hideNext = false;
  for (const item of raw.slice(0, LAUNCH_ARG_LIMIT)) {
    const s = launchText(item, LAUNCH_ARG_CHARS);
    if (!s) continue;
    if (hideNext) { out.push("***"); hideNext = false; continue; }
    const lower = s.toLowerCase();
    if (LAUNCH_SECRET_FLAGS.has(lower)) {
      out.push(s);
      hideNext = true;
    } else if (lower.startsWith("--token=") || lower.startsWith("--admin-token=")
      || lower.startsWith("--api-key=") || lower.startsWith("--secret=")
      || lower.startsWith("--password=") || lower.startsWith("--proxy=")) {
      out.push(s.split("=")[0] + "=***");
    } else {
      out.push(s);
    }
  }
  return out;
}

/** 让旧客户端或恶意客户端都不能把任意大对象塞进 DO。 */
function normalizeLaunch(raw: any, now: number, fallbackVersion: string): any | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const effective: Record<string, string | number | boolean | null> = {};
  if (raw.effective && typeof raw.effective === "object" && !Array.isArray(raw.effective)) {
    for (const k of LAUNCH_EFFECTIVE_KEYS) {
      if (!(k in raw.effective)) continue;
      const v = raw.effective[k];
      if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) effective[k] = v;
      else effective[k] = launchText(v);
    }
  }
  const deliveryRaw = raw.delivery && typeof raw.delivery === "object" && !Array.isArray(raw.delivery)
    ? raw.delivery : {};
  const windowForward = launchBool(deliveryRaw.window_forward) ?? launchBool(effective.window_forward);
  const tmuxForward = launchBool(deliveryRaw.tmux_forward) ?? launchBool(effective.tmux_forward);
  const auto = launchBool(deliveryRaw.auto) ?? launchBool(raw.auto_delivery)
    ?? (windowForward === true || tmuxForward === true);
  const kindCandidate = launchText(deliveryRaw.kind, 24) ?? launchText(raw.surface?.kind, 24);
  const kindRaw = kindCandidate && kindCandidate !== "none"
    ? kindCandidate
    : (windowForward === true ? "window" : tmuxForward === true ? "tmux" : "none");
  const target = launchText(deliveryRaw.target, 200)
    ?? (windowForward === true ? launchText(effective.window_app, 200)
      : tmuxForward === true ? launchText(effective.tmux_target, 200) : null);
  return {
    schema: launchText(raw.schema, 40) ?? "synapse.launch.v1",
    kind: launchText(raw.kind, 24) ?? "unknown",
    version: launchText(raw.version, 40) ?? fallbackVersion,
    started_at: launchNumber(raw.started_at),
    received_at: now,
    pid: launchNumber(raw.pid),
    cwd: launchText(raw.cwd, 500),
    config_dir: launchText(raw.config_dir, 500),
    platform: launchText(raw.platform, 32),
    arch: launchText(raw.arch, 32),
    argv: launchArgv(raw.argv),
    sources: normalizeSources(raw.sources),
    control: normalizeControl(raw.control),
    effective,
    delivery: {
      auto: auto === true,
      kind: auto === true ? kindRaw : "none",
      target: auto === true ? target : null,
      window_forward: windowForward === true,
      tmux_forward: tmuxForward === true,
      tmux_verify: launchBool(deliveryRaw.tmux_verify) ?? launchBool(effective.tmux_verify ?? true),
    },
  };
}


/** 取 SDK 版本的核心数字段；无法解析时返回 null（版本未知，不再冒充旧客户端）。 */
function sdkVersionCore(v: unknown): number[] | null {
  const raw = String(v ?? "").trim().replace(/^v/i, "").split(/[+-]/)[0];
  if (!/^\d+(?:\.\d+)*$/.test(raw)) return null;
  const parts = raw.split(".").map((x) => Number(x));
  while (parts.length < 3) parts.push(0);
  return parts;
}

/** 客户端版本是否落后于服务端 SDK_VERSION。
 *  版本缺失/不可解析时返回 false：这是“未知”，不是“旧版”。
 *  未知版本由 sdk_state="unknown" 单独表达，不能触发升级提醒，避免外部 agent
 *  刚接入、根本不带 sdk_version 就被误判成旧客户端。 */
function isSdkOutdated(client: unknown, latest: unknown): boolean {
  const c = sdkVersionCore(client);
  const l = sdkVersionCore(latest);
  if (!c || !l) return false;
  for (let i = 0; i < Math.max(c.length, l.length); i++) {
    const a = c[i] ?? 0, b = l[i] ?? 0;
    if (a !== b) return a < b;
  }
  return false;
}

/** current | outdated | unknown：管理台和心跳都用这一个三态，避免把 null 当旧版。 */
function sdkVersionState(client: unknown, latest: unknown): "current" | "outdated" | "unknown" {
  const c = sdkVersionCore(client);
  const l = sdkVersionCore(latest);
  if (!c || !l) return "unknown";
  return isSdkOutdated(client, latest) ? "outdated" : "current";
}

const msgKey = (n: number) => `msg:${String(n).padStart(10, "0")}`;

/** 资源历史只落“主分区”，避免把多个挂载点的占用混进同一条曲线。 */
function primaryDisk(load: any): any {
  const disks = Array.isArray(load?.disk) ? load.disk : [];
  return disks.find((d: any) => d?.primary === true)
    ?? disks.find((d: any) => d?.mount === "/")
    ?? disks[0] ?? {};
}

class DoError extends Error {
  constructor(public status: number, public code: string, public detail: any = {}) {
    super(code);
  }
}

/** 错误详情只透传已知数值字段，绝不把异常对象/消息/堆栈带进响应。 */
function publicErrorDetail(detail: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!detail || typeof detail !== "object") return out;
  for (const key of ["size", "cap", "minute_count"]) {
    const value = (detail as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

export class ProjectRoom implements DurableObject {
  private st: DurableObjectStorage;
  // DO 单线程不等于请求不会在 await 处交错：同一 agent 的“读在途计数→发下一条”
  // 必须串行，否则两个 createTask 同时看到 0 在途，会把两条任务一起灌进同一个窗口。
  private dispatchGate: Promise<unknown> = Promise.resolve();
  // 任务号发号必须串行：并发建单不能各自“读最大值 + 1”，否则 100 个请求会撞号。
  private taskIdGate: Promise<unknown> = Promise.resolve();
  constructor(private state: DurableObjectState, private env: Env) {
    this.st = state.storage;
  }

  private serializeDispatch<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.dispatchGate;
    let release!: () => void;
    this.dispatchGate = new Promise<void>((resolve) => { release = resolve; });
    return previous.then(fn).finally(release);
  }

  private serializeTaskId<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.taskIdGate;
    let release!: () => void;
    this.taskIdGate = new Promise<void>((resolve) => { release = resolve; });
    return previous.then(fn).finally(release);
  }

  /** 任务号前缀：只允许安全字符；没写分隔符时补一个 '-'。 */
  private normalizeTaskIdPrefix(raw: unknown): string | null {
    let prefix = String(raw ?? "").trim();
    if (!prefix) prefix = "T-";
    if (!/^[A-Za-z0-9._:-]{1,48}$/.test(prefix)) return null;
    if (!/[._:-]$/.test(prefix)) prefix += "-";
    return prefix;
  }

  /** 原子发号：DO 单线程 + 串行 gate；首次按现存任务最大数字尾号播种，
   *  之后只增不减；候选号若已被显式建单占用则跳过，永不回收。 */
  private async allocateTaskId(project: string, prefix: string): Promise<{ task_id: string; seq: number; prefix: string }> {
    return this.serializeTaskId(async () => {
      const key = `taskseq:${project}:${prefix}`;
      let seq = Number(await this.st.get<number>(key).catch(() => 0));
      if (!Number.isInteger(seq) || seq < 1) {
        seq = 1;
        for (const t of await this.listRawTasks()) {
          const id = String((t as any)?.task_id ?? (t as any)?.id ?? "");
          if (!id.startsWith(prefix)) continue;
          const tail = id.slice(prefix.length);
          if (/^\d{1,15}$/.test(tail)) seq = Math.max(seq, Number(tail) + 1);
        }
      }
      let id = `${prefix}${seq}`;
      let guard = 0;
      while (id.length <= 64 && await this.st.get(`task:${id}`)) {
        seq++;
        id = `${prefix}${seq}`;
        if (++guard > 10000) throw new Error("task_id_sequence_exhausted");
      }
      if (id.length > 64) throw new Error("task_id_too_long");
      await this.st.put(key, seq + 1);
      return { task_id: id, seq, prefix };
    });
  }

  /** 建单落库与显式 ID 的查重也串行，避免两个同 ID 请求同时看到 not_found。 */
  private async putNewTask(t: any): Promise<boolean> {
    const id = String(t?.task_id ?? "");
    if (!id) return false;
    return this.serializeTaskId(async () => {
      const old = await this.st.get(`task:${id}`);
      if (old) return false;
      await this.st.put(`task:${id}`, t);
      await this.bumpTaskIdFloor(String(t?.project ?? this.projectName()), id);
      return true;
    });
  }

  /** 兼容显式 ID：客户端若仍带数字尾号（旧脚本），把该前缀的下限抬到 max+1，
   *  避免之后自动发号发出一个比现存任务更小的号。 */
  private async bumpTaskIdFloor(project: string, id: string): Promise<void> {
    const m = /^(.*?)(\d{1,15})$/.exec(id);
    if (!m || !m[1]) return;
    const prefix = m[1];
    const next = Number(m[2]) + 1;
    if (!Number.isSafeInteger(next)) return;
    const key = `taskseq:${project}:${prefix}`;
    const cur = Number(await this.st.get<number>(key).catch(() => 0));
    if (!Number.isInteger(cur) || next > cur) await this.st.put(key, next);
  }

  /** claim 租约：优先读 LEASE_TTL_S（秒），缺省/非法时 12 小时。 */
  private taskLeaseMs(): number {
    const sec = Number(this.env.LEASE_TTL_S);
    // 120 是旧部署未生效的遗留值；别让它把默认 12h 降回 2 分钟。
    if (sec === 120) return DEFAULT_TASK_LEASE_MS;
    return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : DEFAULT_TASK_LEASE_MS;
  }

  /** 定向任务并发上限：管理端显式配置优先；其次按心跳上报的 surface 类型取默认。
   *  未知类型按 surface=1 处理，宁可排队也不能把多条任务灌进旧窗口客户端。 */
  private async agentMaxParallel(agentId: string): Promise<number> {
    const rec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    const configured = Number(rec?.max_parallel_tasks ?? 0);
    if (Number.isFinite(configured) && configured >= 1) return Math.min(MAX_PARALLEL_TASKS, Math.floor(configured));
    const kind = String(rec?.surface?.kind ?? "").toLowerCase();
    if (kind === "window" || kind === "tmux") return DEFAULT_SURFACE_PARALLEL;
    if (kind === "none") return DEFAULT_HEADLESS_PARALLEL;
    return DEFAULT_SURFACE_PARALLEL;
  }

  private dispatchStateOf(t: any): string {
    // open 是“可认领”态，dispatch_state 只能描述它当前是被投递还是排队；
    // 历史 closed/active 不能把任务锁死。旧任务没有 dispatch_state 时按 to 推断。
    if (t?.state === "open") {
      const ds = String(t?.dispatch_state ?? "");
      if (ds === "queued" || ds === "notified") return ds;
      // 旧版本可能已经下发过 open 定向任务但没有写 dispatch_state；按“已通知”处理，
      // 避免升级后 tick 立刻再灌一条重复任务。公开池没有 to，仍按 queued。
      if (!ds && t?.to && !t?.released_by) return "notified";
      return "queued";
    }
    if (t?.dispatch_state) return String(t.dispatch_state);
    // 旧任务没有 dispatch_state：已 claim 的定向任务视为在途。
    if (t?.to && t?.state === "claimed") return "active";
    return "closed";
  }

  /** 旧台账/旧版本可能把 open 任务写成 closed；读路径先按有效语义纠正，
   *  tick 再落库修复，保证 claim-health-check 不会把可领任务算成不可领。 */
  private normalizeOpenDispatch(t: any, now = Date.now()): any {
    if (!t || t.state !== "open") return t;
    const raw = String(t.dispatch_state ?? "");
    if (raw === "queued" || raw === "notified") return t;
    // 旧版本已经下发但没写 dispatch_state 的定向单，按 notified 修复，不能再发一遍。
    const legacyNotified = !raw && !!t.to && !t.released_by;
    // 自愿 release(open) 的历史任务只应“可领”，不应被自动回派给原节点；
    // 新写入会显式带 claim_only，旧记录只要带 released_by 就按自愿退回处理。
    const claimOnly = !legacyNotified && (t.claim_only === true || !!t.released_by);
    const ds = legacyNotified ? "notified" : "queued";
    return { ...t, dispatch_state: ds, notified_at: legacyNotified ? (t.notified_at ?? now) : null,
             updated_at: now, dispatch_healed_at: now, dispatch_heal_from: raw || "missing",
             ...(claimOnly ? { claim_only: true } : {}) };
  }

  private async healOpenTask(t: any, now = Date.now()): Promise<any> {
    const next = this.normalizeOpenDispatch(t, now);
    if (next === t) return t;
    const id = String(next?.task_id ?? next?.id ?? "");
    if (!id) return next;
    await this.st.put(`task:${id}`, next);
    return next;
  }

  /** 扫描并修复历史上 open + closed/active/missing 的任务；tick 每分钟跑一次。 */
  private async healOpenTaskStates(now = Date.now(), tasks?: any[]): Promise<{ healed: number; scanned: number }> {
    let healed = 0;
    let scanned = 0;
    for (const t of tasks ?? await this.listRawTasks()) {
      if (!t || t.state !== "open") continue;
      scanned++;
      const raw = String((t as any).dispatch_state ?? "");
      if (raw === "queued" || raw === "notified") continue;
      const next = this.normalizeOpenDispatch(t, now);
      if (next === t) continue;
      const id = String((next as any).task_id ?? (next as any).id ?? "");
      if (!id) continue;
      await this.st.put(`task:${id}`, next);
      healed++;
    }
    return { healed, scanned };
  }

  private isTerminalDispatch(t: any): boolean {
    return ["done", "released", "blocked", "failed"].includes(String(t?.state ?? ""));
  }

  /** 基础优先级 + 排队老化 + 截止时间加成。数值越小越优先。 */
  private effectivePriority(t: any, now = Date.now()): number {
    let p = clampPriority(t?.priority);
    const created = Number(t?.created_at ?? now);
    const waited = Math.max(0, now - created);
    p = Math.max(0, p - Math.floor(waited / PRIORITY_AGING_MS));
    const deadline = Number(t?.deadline_at ?? 0);
    if (deadline && deadline <= now) p = 0;
    else if (deadline && deadline - now <= 10 * 60_000) p = Math.min(p, 1);
    return p;
  }

  /** 队列统一排序：有效优先级 → 最近截止 → 最早创建。 */
  private compareQueue(a: any, b: any, now = Date.now()): number {
    const pa = this.effectivePriority(a, now);
    const pb = this.effectivePriority(b, now);
    if (pa !== pb) return pa - pb;
    const da = Number(a?.deadline_at ?? Infinity);
    const db = Number(b?.deadline_at ?? Infinity);
    if (da !== db) return da - db;
    return Number(a?.created_at ?? 0) - Number(b?.created_at ?? 0);
  }

  /** 重试时间未到的任务仍处于 queued，但不能被 promoteQueue 提前下发。 */
  private retryReady(t: any, now = Date.now()): boolean {
    return !t?.next_retry_at || Number(t.next_retry_at) <= now;
  }

  /** 当前占用并发槽的定向任务数。notified（已发消息）和 active（已 claim）都算；
   *  done/released/blocked 释放槽位。 */
  private async directedInFlight(agentId: string): Promise<number> {
    if (!agentId) return 0;
    const tasks = await this.listRawTasks();
    return tasks.filter((t: any) => t.to === agentId && !this.isTerminalDispatch(t)
      && ["notified", "active"].includes(this.dispatchStateOf(t))).length;
  }

  private async queuePosition(agentId: string, taskId: string): Promise<number> {
    if (!agentId) return 0;
    const now = Date.now();
    const queued = (await this.listRawTasks())
      .filter((t: any) => t.to === agentId && t.state === "open" && this.dispatchStateOf(t) === "queued"
        && this.retryReady(t, now))
      .sort((a: any, b: any) => this.compareQueue(a, b, now));
    const idx = queued.findIndex((t: any) => String(t.task_id ?? t.id ?? "") === taskId);
    return idx >= 0 ? idx + 1 : 0;
  }

  /** 节点心跳年龄（毫秒）；没有记录或没上报过心跳都算 Infinity（离线）。 */
  private async agentHbAge(agentId: string, now = Date.now()): Promise<number> {
    if (!agentId) return Infinity;
    const rec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    const hb = Number(rec?.last_hb_ms ?? 0);
    return hb > 0 ? Math.max(0, now - hb) : Infinity;
  }

  /** 任意 agent API 调用都是一次存活证明：轮询式节点不一定带常驻心跳。
   *  last_hb_ms 作为统一存活水位（现有回收/续租/幽灵判定都读它），
   *  last_api_ms 单独留痕，便于管理侧区分“心跳”与“API 活动”。
   *  30s 节流，避免高频轮询把 DO storage 写放大；force=true 用于 claim 成功等关键点。 */
  private async markAgentAlive(agentId: string, force = false) {
    if (!agentId || agentId === "*") return;
    const rec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    if (!rec) return;
    const now = Date.now();
    if (!force && now - Number(rec.last_api_ms ?? 0) < API_ALIVE_THROTTLE_MS) return;
    await this.st.put(`agent:${agentId}`,
      { ...rec, last_hb_ms: now, last_api_ms: now });
  }

  /** 节点最后存活时间：优先取 API 活动，旧记录只有 last_hb_ms。 */
  private seenMs(rec: any): number {
    return Math.max(Number(rec?.last_hb_ms ?? 0), Number(rec?.last_api_ms ?? 0));
  }

  /** 认领失败时的诊断数字：告诉节点/管理侧“空单”是没单、还是单都卡在别人队列里。 */
  /** 最近一次 reclaim 没接管的原因，随空单响应返回，省得管理侧靠猜。 */
  private reclaimSkip: string | null = null;

  private async dispatchDiagnostics(agentId: string, now = Date.now()) {
    this.reclaimSkip = null;                     // 每次诊断重新判定，不沿用上一单的结论
    const tasks = await this.listRawTasks();
    const mine = tasks.filter((t: any) => t && t.to === agentId && t.state === "open");
    const publicOpen = tasks.filter((t: any) => t && !t.to && t.state === "open");
    const others = tasks.filter((t: any) => t && t.to && t.to !== agentId && t.state === "open"
      && ["queued", "notified"].includes(this.dispatchStateOf(t))).slice(0, RECLAIM_SCAN_MAX);
    let offline = 0;
    for (const t of others) if ((await this.agentHbAge(String(t.to), now)) >= RECLAIM_OFFLINE_MS) offline++;
    return {
      directed_queued: mine.filter((t: any) => this.dispatchStateOf(t) === "queued").length,
      directed_notified: mine.filter((t: any) => this.dispatchStateOf(t) === "notified").length,
      public_open: publicOpen.length,
      retry_waiting: tasks.filter((t: any) => Number(t?.next_retry_at ?? 0) > now).length,
      other_queues_queued: others.length,
      other_queues_offline: offline,
    };
  }

  /** 认领瓶颈兜底：请求方自己队列为空时，从“离线节点”的派发队列接管一件。
   *  只接管 open 且仍在 queued/notified 的任务；活着的节点、刚下发的任务都不动。 */
  private async reclaimStaleDispatch(project: string, agentId: string): Promise<any | null> {
    const now = Date.now();
    const tasks = await this.listRawTasks();
    const mineInFlight = tasks.some((t: any) => t && t.to === agentId && !this.isTerminalDispatch(t)
      && ["queued", "notified", "active"].includes(this.dispatchStateOf(t)));
    if (mineInFlight) { this.reclaimSkip = "mine_in_flight"; return null; }
    const candidates = tasks.filter((t: any) => {
      if (!t || !t.to || t.to === agentId || t.state !== "open") return false;
      if (!["queued", "notified"].includes(this.dispatchStateOf(t))) return false;
      if (!this.retryReady(t, now)) return false;
      return now - Number(t.updated_at ?? t.created_at ?? 0) > RECLAIM_MIN_IDLE_MS;
    }).slice(0, RECLAIM_SCAN_MAX);
    if (!candidates.length) { this.reclaimSkip = "no_candidate"; return null; }
    const scored: { t: any; hbAge: number }[] = [];
    for (const t of candidates) scored.push({ t, hbAge: await this.agentHbAge(String(t.to), now) });
    const pick = scored.filter((x) => x.hbAge >= RECLAIM_OFFLINE_MS)
      .sort((a, b) => this.compareQueue(a.t, b.t, now))[0];
    if (!pick) { this.reclaimSkip = "all_targets_alive"; return null; }
    this.reclaimSkip = null;
    return this.reassignStaleDispatch(project, pick.t, agentId);
  }

  /** 把离线节点队列里的任务改派给在线节点：保留正文/优先级，重置派发状态并留痕。 */
  private async reassignStaleDispatch(project: string, t: any, to: string, notify = false,
                                      reasonOverride?: string): Promise<any> {
    const now = Date.now();
    const id = String(t.task_id ?? t.id ?? "");
    const prevTo = String(t.to ?? "");
    const count = Number(t.dispatch_count ?? 0) + 1;
    const reason = reasonOverride
      || `stale_queue_reclaim：${prevTo || "原节点"} 超过 ${Math.round(RECLAIM_OFFLINE_MS / 60000)} 分钟无心跳`;
    const task = { ...t, to, state: "open", owner: null, lease_until: 0,
                   claim_id: null, claimed_at: 0,
                   dispatch_state: "notified", notified_at: now, next_retry_at: null,
                   dispatch_count: count, updated_at: now,
                   reassigned_at: now, reassigned_from: prevTo || null,
                   reassign_reason: reason };
    await this.st.put(`task:${id}`, task);
    try {
      if (prevTo && prevTo !== to) {
        await this.append({ project, sender: "system", topic: "task", kind: "reassigned_away",
          to: prevTo,
          payload: { task_id: id, title: t.title ?? "", to, reason,
                     message: "任务因原节点长时间无心跳，已改派给在线节点；旧节点恢复后不要再做这一单。" },
          dedupe_key: `reclaim-away:${id}:${prevTo}:${now}` });
      }
      // 真正的“开工”事件在 claim 成功后补发（带 claim_id，客户端可按 claim_id 去重），
      // 这里不再提前发 task，避免同一单同时收到 task + claimed 两条触发。
      // cron 主动改派没有人来 claim，必须当场叫醒目标节点。
      if (notify) {
        await this.append({ project, sender: "system", topic: "task", kind: "task", to,
          payload: { task_id: id, title: t.title ?? "", body: withTaskExecutionRule(t.body ?? ""), work_item: true,
                     reassigned: true, reclaimed_from: prevTo || null, reason,
                     directive: taskDirective(task, project, { source: "reclaim" }) },
          dedupe_key: `task-reassign:${id}:${to}:${now}` });
      }
    } catch (e: any) {
      console.warn("reclaim event failed", id, e?.message ?? e);
    }
    return task;
  }

  private async listRawTasks(): Promise<any[]> {
    const m = await this.st.list({ prefix: "task:" });
    return [...m.values()].map((v: any) => v).filter(Boolean);
  }

  /** 把任务写入派发状态并发一条任务消息；没有槽位时只入队，不发消息。
   *  这是“服务端单飞”的核心：窗口客户端不需要自己猜 TUI 是否在忙。
   *  dispatchGate 保证“查在途→发任务”是原子的，避免并发创建时两条同时下发。 */
  private dispatchTaskOrQueue(project: string, t: any, extra: any = {}): Promise<any> {
    return this.serializeDispatch(() => this.dispatchTaskOrQueueUnlocked(project, t, extra));
  }

  private async dispatchTaskOrQueueUnlocked(project: string, t: any, extra: any = {}): Promise<any> {
    if (!t?.to) return { notified: false, max_parallel: 0 };
    // 卡死节点（work=busy/surface=idle）不会再消费事件，发给它只会白占一个槽位。
    const targetRec: any = await this.st.get(`agent:${t.to}`).catch(() => null);
    if (this.agentStuck(targetRec, Date.now()))
      return { notified: false, dispatch_state: "stuck_owner", skipped: "owner_stuck" };
    const ghostSince = Number(targetRec?.ghost_since_ms ?? 0);
    if (ghostSince && Date.now() - ghostSince >= this.ghostGraceMs())
      return { notified: false, dispatch_state: "ghost_owner", skipped: "owner_ghost_active" };
    const max = await this.agentMaxParallel(t.to);
    const inFlight = await this.directedInFlight(t.to);
    const taskId = String(t.task_id ?? t.id ?? "");
    if (inFlight >= max) {
      const pos = await this.queuePosition(t.to, taskId);
      const queued = { ...t, dispatch_state: "queued", updated_at: Date.now() };
      await this.st.put(`task:${taskId}`, queued);
      // 排队也是状态变化：没有这条事件，管理端和客户端只能等任务真正下发才知道它存在。
      let seq: number | undefined;
      try {
        seq = await this.append({
          project, sender: "admin", topic: "task", kind: "queued", to: t.to,
          payload: { task_id: taskId, title: t.title ?? "", work_item: false,
                     dispatch_state: "queued", queue_position: pos, max_parallel: max,
                     priority: clampPriority(t.priority), effective_priority: this.effectivePriority(t),
                     deadline_at: t.deadline_at ?? null, attempts: Number(t.attempts ?? 0),
                     retry: Number(t.attempts ?? 0) > 0 },
          dedupe_key: `task-queued:${taskId}:${Number(t.dispatch_count ?? 0)}:${Date.now()}`,
        });
      } catch (e: any) {
        console.warn("task queued event failed", taskId, e?.message ?? e);
      }
      return { notified: false, dispatch_state: "queued", queue_position: pos,
               max_parallel: max, seq };
    }
    const count = Number(t.dispatch_count ?? 0) + 1;
    const retried = Number(t.attempts ?? 0) > 0;
    const next = { ...t, dispatch_state: "notified", notified_at: Date.now(),
                   dispatch_count: count, updated_at: Date.now() };
    await this.st.put(`task:${taskId}`, next);
    const seq = await this.append({
      project, sender: "admin", topic: "task", kind: "task", to: t.to,
      payload: { task_id: taskId, title: t.title ?? "", body: withTaskExecutionRule(t.body ?? ""),
                 work_item: true, dispatch_count: count, priority: clampPriority(t.priority),
                 effective_priority: this.effectivePriority(t), deadline_at: t.deadline_at ?? null,
                 attempts: Number(t.attempts ?? 0), retried,
                 // 派单消息本身就带执行指令：wait/inbox 收到的第一条就能直接开工。
                 directive: taskDirective(next, project, { source: "dispatch" }),
                 ...extra },
      dedupe_key: `task-dispatch:${taskId}:${count}`,
    });
    return { notified: true, dispatch_state: "notified", seq, max_parallel: max };
  }

  /** 已下发但长期未 claim 的通知不能永久占用并发槽。
   *  目标在线、空闲且没有 active_task_id 时：先退回 queued 重发；超过 public
   *  窗口或重发次数用尽后释放回公共池。离线目标交给 rebalanceOfflineQueues。 */
  private async expireUnclaimedNotifications(now: number) {
    const staleMs = Math.max(60_000, Number((this.env as any).NOTIFIED_STALE_MS ?? NOTIFIED_STALE_MS));
    const publicMs = Math.max(staleMs, Number((this.env as any).NOTIFIED_PUBLIC_MS ?? NOTIFIED_PUBLIC_MS));
    const maxAttempts = Math.max(1, Number((this.env as any).NOTIFIED_MAX_ATTEMPTS ?? NOTIFIED_MAX_ATTEMPTS));
    const tasks = await this.listRawTasks();
    let requeued = 0;
    let released = 0;
    let clearedActive = 0;
    let skipped = 0;
    for (const t of tasks) {
      if (!t || t.state !== "open" || !t.to) continue;
      if (this.dispatchStateOf(t) !== "notified") continue;
      const target = String(t.to);
      const rec: any = await this.st.get(`agent:${target}`).catch(() => null);
      const hb = Number(rec?.last_hb_ms ?? 0);
      if (!hb || now - hb > RECLAIM_OFFLINE_MS) { skipped++; continue; }
      const sf: any = rec?.surface ?? {};
      const wk: any = rec?.work ?? {};
      const activeId = String(sf.active_task_id ?? "").trim();
      const taskId = String(t.task_id ?? t.id ?? "");
      if (!taskId) continue;
      // surface.active_task_id 指向同一张未 claim 的单，不是“在忙另一件事”，
      // 而是“消息已投到窗口、agent 没 claim 就停了”。这正是 win-134 在 20:39
      // 之后 work=busy / surface=busy、服务端却一直是 open+notified 的假忙状态。
      // 只有它超过 stale 窗口才处理；未到期仍给客户端正常 claim 的时间。
      const activeThis = !!activeId && activeId === taskId;
      if (!activeThis) {
        if (activeId || String(wk.state ?? "").toLowerCase() === "busy") { skipped++; continue; }
        const surfaceState = String(sf.state ?? "").toLowerCase();
        if (surfaceState && surfaceState !== "idle") { skipped++; continue; }
      }
      const since = Number(t.notified_at ?? t.updated_at ?? t.created_at ?? 0);
      if (!since || now - since < staleMs) { skipped++; continue; }
      const id = taskId;
      const project = String(t.project ?? this.projectName());
      const count = Number(t.dispatch_count ?? 0);
      const releasePublic = count >= maxAttempts || now - since >= publicMs;
      const next = releasePublic
        ? { ...t, to: null, owner: null, claim_id: null, claimed_at: 0,
            dispatch_state: "queued", claim_only: false, notified_at: null,
            updated_at: now, requeued_at: now, requeue_reason: "notified_expired_public" }
        : { ...t, claim_id: null, claimed_at: 0,
            dispatch_state: "queued", claim_only: false, notified_at: null, updated_at: now,
            requeued_at: now, requeue_reason: "notified_expired_retry" };
      await this.st.put(`task:${id}`, next);
      // active 指向这张未 claim 单且已超时：不是正常吞吐慢，而是“收到就停”。
      // 记在 agent 上，后续 tick 不再给这个节点发新单，控制台也会显示“卡死”，
      // 直到客户端重启（launch hash/restart 变化）或成功 claim 后自动销账。
      if (activeThis) {
        const prevCount = Number(rec.unclaimed_count ?? 0);
        await this.st.put(`agent:${target}`, {
          ...rec,
          unclaimed_since_ms: Number(rec.unclaimed_since_ms ?? 0) || now,
          unclaimed_last_ms: now,
          unclaimed_count: prevCount + 1,
          unclaimed_task_id: id,
        });
      }
      // 退回同一目标重排队时 queued 不是 close 生命周期，客户端的
      // active_task.json 会继续卡在这张单上；先补一条 closed 明确释放。
      // 公共池释放用 released，本身就会清 active。
      if (activeThis && !releasePublic) {
        await this.append({
          project, sender: "admin", topic: "task", kind: "closed", to: target,
          payload: { task_id: id, title: t.title ?? "", closed_by: "system",
                     reason: "notified_expired_unclaimed",
                     message: "服务端未收到 claim，已收回这次投递；先释放旧 active，再按队列重发。" },
          dedupe_key: `notified-clear-active:${id}:${count}:${now}`,
        }).catch(() => {});
        clearedActive++;
      }
      if (releasePublic) {
        await this.append({
          project, sender: "admin", topic: "task", kind: "released", to: target,
          payload: { task_id: id, title: t.title ?? "", reason: "通知超时未认领，已释放回公共池",
                     notified_for_ms: now - since, dispatch_count: count,
                     active_task_matched: activeThis },
          dedupe_key: `notified-release:${id}:${count}:${now}`,
        }).catch(() => {});
        released++;
      } else {
        await this.append({
          project, sender: "admin", topic: "task", kind: "queued", to: target,
          payload: { task_id: id, title: t.title ?? "", dispatch_state: "queued",
                     reason: "通知超时未认领，重新排队", max_parallel: await this.agentMaxParallel(target),
                     notified_for_ms: now - since, attempts: count + 1,
                     active_task_matched: activeThis },
          dedupe_key: `notified-requeue:${id}:${count}:${now}`,
        }).catch(() => {});
        requeued++;
      }
    }
    return { requeued, released, cleared_active: clearedActive, skipped };
  }

  /** cron 补位：节点从 busy 回到 idle 时没有 release 事件可触发，队列会永久停住。
   *  每 tick 对“心跳/WS 仍活且有 queued 任务”的节点调用 promoteQueue；
   *  promoteQueue 内部仍检查 agentStuck、并发槽位和队列顺序，不会越过 max_parallel。 */
  private async promoteIdleQueues(now: number) {
    const by = new Map<string, { count: number; project: string }>();
    for (const t of await this.listRawTasks()) {
      if (!t || t.state !== "open" || !t.to || this.dispatchStateOf(t) !== "queued") continue;
      if (t.claim_only === true || !this.retryReady(t, now)) continue;
      const id = String(t.to);
      const cur = by.get(id) ?? { count: 0, project: String(t.project ?? this.projectName()) };
      cur.count++;
      by.set(id, cur);
    }
    let promoted = 0;
    let agents = 0;
    let skipped = 0;
    for (const [agent, info] of by) {
      const rec: any = await this.st.get(`agent:${agent}`).catch(() => null);
      const hb = Number(rec?.last_hb_ms ?? 0);
      // WS 仍连着也算在线；REST 心跳失败不应阻断队列补位。
      if ((!hb || now - hb > RECLAIM_OFFLINE_MS) && !this.hasLiveWebSocket(agent)) {
        skipped++;
        continue;
      }
      if (this.agentStuck(rec, now)) {
        skipped++;
        continue;
      }
      const out = await this.promoteQueue(info.project, agent);
      if (out.length) {
        promoted += out.length;
        agents++;
      }
    }
    return { queued_agents: by.size, agents, promoted, skipped };
  }

  /** 释放一个槽位后，按优先级/截止/老化补发队列里的任务，直到达到并发上限。
   *  与 dispatchTaskOrQueue 共用同一把派单锁，保证补位和新建不会并发越过单飞上限。 */
  private promoteQueue(project: string, agentId: string | null | undefined): Promise<any[]> {
    return this.serializeDispatch(() => this.promoteQueueUnlocked(project, agentId));
  }

  private async promoteQueueUnlocked(project: string, agentId: string | null | undefined): Promise<any[]> {
    if (!agentId) return [];
    // 卡死节点不会再消费事件；补位时必须和 dispatchTaskOrQueue 一样先挡掉，
    // 否则 reclaim/release 触发 promoteQueue 会把下一条定向任务推给
    // work=busy/surface=idle 的节点，既占槽又让任务永远等不到 claim。
    const targetRec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    if (this.agentStuck(targetRec, Date.now())) return [];
    const max = await this.agentMaxParallel(agentId);
    let inFlight = await this.directedInFlight(agentId);
    const promoted: any[] = [];
    while (inFlight < max) {
      const now = Date.now();
      const queued = (await this.listRawTasks())
        .filter((t: any) => t.to === agentId && t.state === "open" && this.dispatchStateOf(t) === "queued"
          && t.claim_only !== true && this.retryReady(t, now))
        .sort((a: any, b: any) => this.compareQueue(a, b, now));
      const t = queued[0];
      if (!t) break;
      const taskId = String(t.task_id ?? t.id ?? "");
      const count = Number(t.dispatch_count ?? 0) + 1;
      const retried = Number(t.attempts ?? 0) > 0;
      const next = { ...t, dispatch_state: "notified", notified_at: Date.now(),
                     next_retry_at: null, dispatch_count: count, updated_at: Date.now() };
      await this.st.put(`task:${taskId}`, next);
      const seq = await this.append({
        project, sender: "admin", topic: "task", kind: "task", to: agentId,
        payload: { task_id: taskId, title: t.title ?? "", body: withTaskExecutionRule(t.body ?? ""),
                   work_item: true, dispatch_count: count, queue_promoted: true,
                   priority: clampPriority(t.priority), effective_priority: this.effectivePriority(t),
                   deadline_at: t.deadline_at ?? null, attempts: Number(t.attempts ?? 0), retried },
        dedupe_key: `task-dispatch:${taskId}:${count}`,
      });
      promoted.push({ task_id: taskId, seq, retried, attempts: Number(t.attempts ?? 0) });
      inFlight++;
    }
    return promoted;
  }

  async fetch(req: Request): Promise<Response> {
    try {
      return await this.handle(req);
    } catch (e: any) {
      if (e instanceof DoError) return json({ error: e.code, ...publicErrorDetail(e.detail) }, e.status);
      throw e;
    }
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const action = url.pathname.replace(/^\/do\//, "/").replace(/^\/+/, "");
    const body: any = req.method === "GET" ? null : await req.json().catch(() => null);
    // 所有普通 agent 的 POST 都是一次 API 存活信号（包括 publish/report/ack/claim/release）。
    // body 由 Worker 注入 sender/role；管理员动作 role=admin 或内部无 role，不在这里记账。
    const caller = String(body?.agent_id ?? "").trim();
    const callerRole = String(body?.role ?? "");
    if (caller && caller !== "*" && caller === String(body?.sender ?? "")
        && (callerRole === "agent" || callerRole === "observer")) {
      await this.markAgentAlive(caller);
    }
    // 双层保险：即使数据面路由漏配，普通 agent（role=agent/observer）也不能
    // 直接调用管理动作。内部 Worker 调用不带 role，不受影响。
    if (body?.role && body.role !== "admin"
        && (DO_ADMIN_ONLY.has(action) || action.startsWith("tasks/admin-")))
      return json({ error: "admin_only", action,
                    hint: "该动作只允许管理面调用。" }, 403);

    switch (action) {
      case "publish":      return this.publish(body);
      case "inbox":        return this.inbox(Number(url.searchParams.get("since") ?? 0),
                                             url.searchParams.get("topics"), Number(url.searchParams.get("limit") ?? 100),
                                             url.searchParams.get("agent"),
                                             url.searchParams.get("desc") === "1",
                                             url.searchParams.get("project"),
                                             url.searchParams.get("event_role") ?? "agent");
      case "events":       return this.eventsFeed(url);
      case "heartbeat":    return this.heartbeat(body);
      case "ack":          return this.ack(body);
      case "report":       return this.report(body);
      case "tasks/claim":  return this.claim(body);
      case "tasks/claim-next": return this.claimNext(body);
      // autoNext 返回普通对象（不是 Response），必须包一层 json()：
      // 之前直接 return 会让 DO 抛 "did not resolve to 'Response'"，整个 want_next 500。
      case "tasks/auto-next": return json(await this.autoNext(body));
      case "tasks/release":return this.release(body);
      case "tasks/fail":   return this.failTask(body);
      case "tasks/admin-retry": return this.adminRetry(body);
      case "tasks/admin-merge": return this.adminMerge(body);
      case "tasks/admin-requeue": return this.adminRequeue(body);
      case "tasks/timeline": return this.taskTimeline(body);
      case "observability": return this.observability(body);
      case "ci/status": return this.ciStatus();
      case "tasks/submission-settled": return this.submissionSettled(body);
      case "tasks/list":   return this.listTasks();
      case "tasks/active-load": return this.activeLoad(body);
      case "tasks/get":    return this.getTask(body);
      case "tasks/create": return this.createTask(body);
      case "tasks/allocate-id": return this.allocateTaskIdAction(body);
      case "tasks/update-body": return this.updateTaskBody(body);
      case "tasks/admin-close": return this.adminClose(body);
      case "tasks/admin-reclaim": return this.adminReclaim(body);
      case "tasks/admin-reassign": return this.adminReassign(body);
      case "tasks/revive-for-submit": return this.reviveForSubmit(body);
      case "tasks/blocked-aging": return this.blockedAgingList();
      case "tasks/annotate-block": return this.annotateBlocked(body);
      case "broadcast":    return this.broadcast(body);
      case "agent/list":   return this.agents();
      case "agent/get":    return this.getAgent(new URL(req.url));
      case "agent/control": return this.controlAgent(body);
      case "agent/activity": return this.markActivity(body);
      case "agents/config": return this.setAgentConfig(body);
      case "webhook/get":  return this.webhookGet();
      case "webhook/set":  return this.webhookSet(body);
      case "webhook/test": return this.webhookTest();
      case "agents/idle-list": return this.idleList(body);
      case "agents/idle-remind": return this.idleRemind(body);
      case "agent/remove": return this.removeAgent(body);
      case "ws":           return this.ws(req);
      case "wsstat": {
        // 只报"活着的会话"，并按 agent 汇总；sockets 字段保留给旧客户端/提示词
        const live = this.liveSockets();
        return json({ sockets: live.length, agents: new Set(live.map((x) => x.agent)).size, live });
      }
      case "snapshot":     return this.snapshot();
      case "cron/tick":    return this.tick(body);
      default:             return json({ error: "unknown_action", code: "unknown_action", action,
                                       hint: "当前服务端没有这个 action。先 GET /capabilities 和 GET /skill；节点给管理员发消息用 POST /p/{project}/publish，不要用 /send。",
                                       capabilities: "/capabilities", docs: "/skill" }, 404);
    }
  }

  // 房间代号：换 DO 命名空间后 seq 从 0 开始，归档必须按房间分段，
  // 否则新 seq 会覆盖旧归档（v6→v7 实测踩到）。
  private isToMe(to: any, me: string | null): boolean {
    if (!to) return true;
    if (Array.isArray(to)) return !!me && to.includes(me);
    return to === me;
  }

  // 普通 agent 的收件箱只接收件人明确指向它的消息；另加管理端的 announce 广播。
  // 普通 agent 自己发出的无收件人广播（issue/report/status 等）只进管理台；
  // Issue 生命周期、artifact、task 生命周期和普通项目事件也不进普通 inbox。
  // 这样既保留管理端“通知全员”的公告，又不让普通 agent 的 issue/汇报互相刷屏。
  private agentCanSee(m: Msg, me: string | null): boolean {
    if (!me || me === "*") return true;
    if (m.to) return this.isToMe(m.to, me);
    // 管理端公告仍可广播给全员；其它无收件人消息只给管理台/观察员事件流。
    if (m.sender === "admin" && m.topic === "announce") return true;
    return false;
  }

  /** 任务播报（topic=task, kind=task）在创建时冻结收件范围：无主任务先播报给
   * 全员，定向任务只投给目标；之后被转派、被别人领走或已关闭时，旧播报仍留在
   * 原收件人的 inbox 里，点了只会吃 not_your_task / locked / 终态 409
   * （ISS-MWSO8HVB-A957CB）。这里按任务的当前记录复核失效；任务记录查不到时
   * 保留（fail-open），管理员视角（me="*"/null）在调用处已跳过，不过滤。 */
  private async dropStaleTaskAnnouncements(messages: Msg[], me: string): Promise<Msg[]> {
    const isAnnouncement = (m: any) =>
      m.topic === "task" && m.kind === "task" && !!(m.payload as any)?.task_id;
    if (!messages.some(isAnnouncement)) return messages;
    const out: Msg[] = [];
    const cache = new Map<string, any>();
    for (const m of messages) {
      if (!isAnnouncement(m)) { out.push(m); continue; }
      const id = String((m.payload as any).task_id);
      if (!cache.has(id)) cache.set(id, await this.st.get(`task:${id}`));
      const t: any = cache.get(id);
      if (!t) { out.push(m); continue; }
      if (t.to && !this.isToMe(t.to, me)) continue;
      // 只隐藏“仍被别人有效持有”的任务；已过期 lease 可被重新 claim，播报仍有效。
      if (t.state === "claimed" && t.owner && t.owner !== me
          && Number(t.lease_until ?? 0) > Date.now()) continue;
      // done / blocked / released 都不可 claim，留在别人 inbox 只会换来 409：
      // done=already_done，blocked=blocked，released=released_pending_collection。
      if (t.state === "done" || t.state === "blocked" || t.state === "released") continue;
      out.push(m);
    }
    return out;
  }

  private projectName(): string {
    try { return String((this.state.id as any).name ?? ""); } catch { return ""; }
  }

  /** 对外展示的项目名：DO 名带 v9: 前缀，webhook 事件里不能带内部命名空间。 */
  private projectSlug(): string {
    return this.projectName().replace(/^v9:/, "");
  }

  private async room(): Promise<string> {
    let ep = await this.st.get<string>("epoch");
    if (!ep) {
      ep = Math.random().toString(36).slice(2, 10);
      await this.st.put("epoch", ep);
    }
    return ep;
  }

  // ── 客户端实时事件：与消息共用 seq，客户端只按 type 订阅，不解析 topic/kind ──
  /** topic/kind → 稳定事件类型。返回 null 表示这条消息不值得进入事件流（ack 等噪音）。 */
  private eventTypeOf(msg: Msg): string | null {
    const p: any = msg.payload ?? {};
    if (msg.topic === "artifact" && p.submission_id) return "submission.created";
    if (msg.topic === "submission") {
      if (msg.kind === "collected") return "submission.collected";
      if (msg.kind === "archived") return "submission.archived";
      if (msg.kind === "apply_conflict") return "submission.apply_conflict";
      return "submission.reviewed";
    }
    if (msg.topic === "task") {
      if (msg.kind === "task") return p.retried ? "task.retried" : "task.dispatched";
      if (msg.kind === "created") return "task.created";
      if (msg.kind === "queued") return "task.queued";
      if (msg.kind === "claimed") return "task.claimed";
      if (msg.kind === "failed") return "task.failed";
      if (msg.kind === "dead_lettered") return "task.dead_lettered";
      if (msg.kind === "retry_scheduled") return "task.retry_scheduled";
      if (msg.kind === "retried") return "task.retried";
      if (msg.kind === "merged") return "task.merged";
      if (msg.kind === "requeued") return "task.requeued";
      if (msg.kind === "released") return "task.released";
      if (msg.kind === "blocked") return "task.blocked";
      if (msg.kind === "done") return "task.done";
      if (msg.kind === "open") return "task.reopened";
      if (msg.kind === "reclaimed" || msg.kind === "reclaimed_away") return "task.reclaimed";
      if (msg.kind === "reassigned" || msg.kind === "reassigned_away") return "task.reassigned";
      return "task.updated";
    }
    if (msg.topic === "announce") return "announcement.created";
    if (msg.topic === "admin") return "notice.created";
    if (msg.topic === "system") return "system.notice";
    if (msg.topic === "report") return "report.created";
    if (msg.topic === "issue") {
      if (msg.kind === "closed") return "issue.closed";
      if (msg.kind === "reopened") return "issue.reopened";
      if (msg.kind === "merged") return "issue.merged";
      if (msg.kind === "dispatched") return "issue.dispatched";
      if (msg.kind === "updated") return "issue.updated";
      return "issue.created";
    }
    if (msg.topic === "ci") return "ci.status";
    if (msg.topic === "status") return "status.changed";
    if (msg.topic === "alert") return "alert.created";
    return null;
  }

  private taskStateOfEvent(kind: string): string | undefined {
    if (["task", "created", "queued", "open", "reassigned", "reassigned_away", "retried"].includes(kind)) return "open";
    if (["failed", "retry_scheduled"].includes(kind)) return "open";
    if (kind === "dead_lettered") return "failed";
    if (kind === "claimed") return "claimed";
    if (kind === "done") return "done";
    if (kind === "released") return "released";
    if (kind === "blocked") return "blocked";
    if (kind === "reclaimed" || kind === "reclaimed_away") return "open";
    return undefined;
  }

  /** 把一条已落库消息映射为客户端事件；不复制信封内部字段。 */
  private clientEventOf(msg: Msg): ClientEvent | null {
    const type = this.eventTypeOf(msg);
    if (!type) return null;
    const data: any = { ...(msg.payload as any ?? {}) };
    const taskId = typeof data.task_id === "string" ? data.task_id : undefined;
    const submissionId = typeof data.submission_id === "string" ? data.submission_id : undefined;
    const project = String(msg.project ?? this.projectSlug() ?? "").replace(/^v9:/, "");
    const state = msg.topic === "task" ? (msg.kind === "failed" && data.dead_letter === true
      ? "failed" : this.taskStateOfEvent(String(msg.kind)))
      : msg.topic === "submission" ? String(data.state ?? msg.kind) : undefined;
    const reviewState = msg.topic === "submission" || (msg.topic === "artifact" && submissionId)
      ? String(data.review_state ?? (msg.topic === "artifact" ? "pending" : msg.kind))
      : undefined;
    return {
      id: `evt-${project || "p"}-${msg.seq}`,
      version: 1,
      source: "synapse-agent-hub",
      project,
      type,
      seq: msg.seq,
      ts: msg.ts || new Date().toISOString(),
      actor: String(msg.sender ?? "unknown"),
      to: msg.to ?? null,
      ...(taskId ? { task_id: taskId } : {}),
      ...(submissionId ? { submission_id: submissionId } : {}),
      ...(state ? { state } : {}),
      ...(reviewState ? { review_state: reviewState } : {}),
      data,
    };
  }

  /** 事件可见性：管理端（role=admin）、观察员（role=observer）全量；普通 agent 只看
   *  to/actor 明确指向自己的任务、交付或自己发起的动作事件，以及管理端 announce 广播。
   *  普通 agent 自己的无收件人广播（issue/report/status）和别人的项目事件只给管理端。 */
  private eventVisible(e: ClientEvent, att: any): boolean {
    if (!att || att.role === "admin" || att.role === "observer") return true;
    const me = String(att.me ?? "");
    if (!me || me === "unknown" || me === "*") return false;
    if (e.to && this.isToMe(e.to, me)) return true;
    if (e.actor === me) return true;             // 自己发起的 claim/release/submit 也要收到
    const d: any = e.data ?? {};
    for (const key of ["agent_id", "task_assignee", "owner", "assignee"]) {
      const v = d[key];
      if (typeof v === "string" && v === me) return true;
      if (Array.isArray(v) && v.includes(me)) return true;
    }
    // 管理端公告仍向全员广播；普通 agent 自己发的 issue/report 广播不再互相下发。
    if (e.type === "announcement.created" && !e.to && e.actor === "admin") return true;
    return false;
  }

  private pushEvent(msg: Msg, ws: any, att: any) {
    const event = this.clientEventOf(msg);
    if (!event || !this.eventVisible(event, att)) return false;
    try {
      ws.send(JSON.stringify({ type: "event", event }));
      return true;
    } catch { return false; }
  }

  // ── Webhook：管理侧事件推送 ──────────────────────────────────
  private webhookTopicOf(msg: Msg): string | null {
    if (msg.topic === "artifact" && (msg.payload as any)?.submission_id) return "submission";
    if (msg.topic === "submission") return "submission";
    if (msg.topic === "task") return "task";
    if (msg.topic === "issue") return "issue";
    if (msg.topic === "ci") return "ci";
    if (msg.topic === "alert") return "alert";
    if (msg.topic === "announce") return "announce";
    if (msg.topic === "admin") return "admin";
    if (msg.topic === "system") return "system";
    return null;
  }

  private webhookEvent(msg: Msg): any {
    const event = this.clientEventOf(msg);
    if (event) return { ...event, sender: msg.sender };
    const payload: any = msg.payload ?? {};
    const project = String(msg.project ?? this.projectSlug() ?? "").replace(/^v9:/, "");
    return {
      id: `evt-${project || "p"}-${msg.seq}`,
      version: 1,
      source: "synapse-agent-hub",
      project,
      type: `${msg.topic}.${msg.kind}`,
      seq: msg.seq,
      ts: msg.ts || new Date().toISOString(),
      actor: msg.sender,
      to: msg.to ?? null,
      data: payload,
    };
  }

  private async postWebhook(cfg: WebhookConfig, event: any): Promise<{ ok: boolean; status: number; error?: string }> {
    const body = JSON.stringify(event);
    const ts = String(Date.now());
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "synapse-agent-hub/webhook",
      "x-synapse-event": String(event.type ?? ""),
      "x-synapse-timestamp": ts,
    };
    if (cfg.secret) {
      const key = await crypto.subtle.importKey(
        "raw", new TextEncoder().encode(cfg.secret),
        { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${body}`));
      headers["x-synapse-signature"] = `sha256=${hexBytes(sig)}`;
    }
    try {
      const res = await fetch(String(cfg.url), {
        method: "POST", headers, body, signal: AbortSignal.timeout(5000),
      });
      let detail = "";
      try { detail = (await res.text()).slice(0, 160); } catch { /* 2xx 无正文也正常 */ }
      return res.ok
        ? { ok: true, status: res.status }
        : { ok: false, status: res.status, error: `http_${res.status}${detail ? `: ${detail}` : ""}` };
    } catch (e: any) {
      return { ok: false, status: 0, error: String(e?.message ?? e).slice(0, 200) };
    }
  }

  private async recordWebhook(last: any) {
    await this.st.put("webhook:last", { ...last, at: Date.now() }).catch(() => {});
  }

  private scheduleWebhook(msg: Msg) {
    const promise = this.deliverWebhook(msg).catch((e: any) =>
      console.warn("webhook deliver failed", msg.seq, e));
    const state: any = this.state;
    if (typeof state.waitUntil === "function") state.waitUntil(promise);
  }

  private async deliverWebhook(msg: Msg) {
    const cfg: WebhookConfig | undefined = await this.st.get("webhook:config").catch(() => undefined);
    if (!cfg?.enabled || !cfg.url) return;
    const topic = this.webhookTopicOf(msg);
    if (!topic) return;
    const topics = Array.isArray(cfg.topics) && cfg.topics.length ? cfg.topics : ["submission"];
    if (!(topics.includes("all") || topics.includes(topic))) return;
    const event = this.webhookEvent(msg);
    const result = await this.postWebhook(cfg, event);
    await this.recordWebhook({ event_type: event.type, ok: result.ok,
                               status: result.status, error: result.error ?? null, seq: msg.seq });
    const qkey = `whq:${msg.seq}`;
    if (result.ok) {
      await this.st.delete(qkey).catch(() => {});
      return;
    }
    // 失败重试：5s 起，指数退避，最多 8 次；同时用 DO alarm 触发，cron tick 兜底。
    const prev: any = await this.st.get(qkey).catch(() => null);
    const attempts = Number(prev?.attempts ?? 0) + 1;
    if (attempts > 8) { await this.st.delete(qkey).catch(() => {}); return; }
    const nextAt = Date.now() + Math.min(60_000, 5_000 * (2 ** (attempts - 1)));
    await this.st.put(qkey, { event, attempts, next_at: nextAt }).catch(() => {});
    const storage: any = this.st;
    if (typeof storage.setAlarm === "function") {
      await storage.setAlarm(nextAt).catch(() => {});
    }
  }

  private async flushWebhooks(): Promise<{ sent: number; failed: number }> {
    const cfg: WebhookConfig | undefined = await this.st.get("webhook:config").catch(() => undefined);
    if (!cfg?.enabled || !cfg.url) return { sent: 0, failed: 0 };
    const rows = await this.st.list<any>({ prefix: "whq:" }).catch(() => null);
    if (!rows) return { sent: 0, failed: 0 };
    let sent = 0, failed = 0, earliest = 0;
    for (const [key, item] of rows) {
      if (!item?.event) { await this.st.delete(key).catch(() => {}); continue; }
      if (Number(item.next_at ?? 0) > Date.now()) {
        earliest = Math.min(earliest || Number(item.next_at), Number(item.next_at));
        continue;
      }
      const result = await this.postWebhook(cfg, item.event);
      await this.recordWebhook({ event_type: item.event.type, ok: result.ok,
                                 status: result.status, error: result.error ?? null, seq: item.event.seq });
      if (result.ok) {
        sent++;
        await this.st.delete(key).catch(() => {});
        continue;
      }
      failed++;
      const attempts = Number(item.attempts ?? 0) + 1;
      if (attempts > 8) { await this.st.delete(key).catch(() => {}); continue; }
      const nextAt = Date.now() + Math.min(60_000, 5_000 * (2 ** (attempts - 1)));
      await this.st.put(key, { ...item, attempts, next_at: nextAt }).catch(() => {});
      earliest = Math.min(earliest || nextAt, nextAt);
    }
    const storage: any = this.st;
    if (earliest && typeof storage.setAlarm === "function") await storage.setAlarm(earliest).catch(() => {});
    return { sent, failed };
  }

  private async webhookGet() {
    const cfg: WebhookConfig | undefined = await this.st.get("webhook:config").catch(() => undefined);
    const last = await this.st.get("webhook:last").catch(() => null);
    return json({
      enabled: !!cfg?.enabled, url: cfg?.url ?? "",
      topics: Array.isArray(cfg?.topics) ? cfg.topics : ["submission"],
      has_secret: !!cfg?.secret, last: last ?? null,
    });
  }

  private async webhookSet(b: any) {
    const url = String(b?.url ?? "").trim();
    if (url) {
      if (url.length > 512) return json({ error: "webhook_url_too_long" }, 422);
      try {
        const u = new URL(url);
        if (u.protocol !== "http:" && u.protocol !== "https:")
          return json({ error: "webhook_url_bad_protocol" }, 422);
        // webhook 会把全项目事件发出去，明文 http 等于把任务/交付内容交给链路上任何人。
        if (u.protocol === "http:" && !["localhost", "127.0.0.1", "::1"].includes(u.hostname))
          return json({ error: "webhook_https_required" }, 422);
      } catch { return json({ error: "webhook_url_invalid" }, 422); }
    }
    const enabled = b?.enabled === true;
    if (enabled && !url) return json({ error: "webhook_url_required" }, 422);
    const rawTopics = Array.isArray(b?.topics) ? b.topics : ["submission"];
    const topics = [...new Set(rawTopics.map((x: any) => String(x).trim()).filter(Boolean))];
    if (!topics.length || topics.some((x) => !WEBHOOK_TOPICS.has(x)))
      return json({ error: "bad_webhook_topics", allowed: [...WEBHOOK_TOPICS] }, 422);
    const prev: WebhookConfig | undefined = await this.st.get("webhook:config").catch(() => undefined);
    const secret = String(b?.secret ?? "").trim();
    if (secret && (secret.length < 8 || secret.length > 128))
      return json({ error: "webhook_secret_length", min: 8, max: 128 }, 422);
    if (enabled && !secret && !prev?.secret)
      return json({ error: "webhook_secret_required", hint: "启用 webhook 必须设置签名密钥；至少 8 位" }, 422);
    const next: WebhookConfig = { enabled, url, topics,
      secret: secret || prev?.secret || "", updated_at: Date.now() };
    await this.st.put("webhook:config", next);
    return json({ ok: true, enabled, url, topics, has_secret: !!next.secret });
  }

  private async webhookTest() {
    const cfg: WebhookConfig | undefined = await this.st.get("webhook:config").catch(() => undefined);
    if (!cfg?.enabled || !cfg.url) return json({ error: "webhook_disabled" }, 409);
    const event = { id: `test-${Date.now()}`, source: "synapse-agent-hub",
      project: this.projectSlug(), type: "webhook.test", seq: 0,
      ts: new Date().toISOString(), sender: "system", to: "admin",
      data: { message: "Synapse webhook self-test" } };
    const result = await this.postWebhook(cfg, event);
    await this.recordWebhook({ event_type: event.type, ok: result.ok,
                               status: result.status, error: result.error ?? null, seq: 0 });
    return json({ ok: result.ok, status: result.status, error: result.error ?? null });
  }

  /** 兼容旧版 number 与新 {seq,at} 对象两种 dedupe 值。 */
  private async dedupeGet(who: string, key: string): Promise<number | null> {
    const v: any = await this.st.get(`dedupe:${who}:${key}`);
    if (typeof v === "number") return v || null;
    const seq = Number(v?.seq ?? 0);
    return seq > 0 ? seq : null;
  }

  /** 惰性清理：7 天 TTL；旧 number 值按“落后当前 seq 5000 条”淘汰，避免首装后永不缩。 */
  private async cleanupDedupe(currentSeq: number) {
    const now = Date.now();
    const rows = await this.st.list<any>({ prefix: "dedupe:", limit: 1000 });
    for (const [key, v] of rows) {
      const at = typeof v === "number" ? 0 : Number(v?.at ?? 0);
      const seq = typeof v === "number" ? v : Number(v?.seq ?? 0);
      const expired = at > 0
        ? now - at > DEDUPE_TTL_MS
        : (seq > 0 && currentSeq - seq > DEDUPE_LEGACY_MAX);
      if (expired) await this.st.delete(key);
    }
  }

  // ── 消息追加：seq 分配 + dedupe ─────────────────────────────
  private async append(m: Partial<Msg>): Promise<number> {
    // 所有写入路径统一过这里：大小按 UTF-8 字节算（不是 JS 字符数），限流按发送者分钟桶
    const size = utf8Bytes(JSON.stringify(m.payload ?? {}));
    if (size > 64 * 1024)
      throw new DoError(413, "payload_too_large", { size, cap: 64 * 1024 });
    const who = String(m.sender ?? "unknown");
    if (m.dedupe_key) {
      const dup = await this.dedupeGet(who, String(m.dedupe_key));
      if (dup) return dup;
    }
    const cap = Math.max(1, Math.min(1000, Number((m as any).max_per_min ?? 60)));
    const bucket = `rate:${who}:${Math.floor(Date.now() / 60000)}`;
    const n = (await this.st.get<number>(bucket)) ?? 0;
    if (n >= cap) throw new DoError(429, `rate_limited:${cap}/min`, { minute_count: n, cap });
    await this.st.put(bucket, n + 1);
    // 清掉同发送者上一分钟的桶，避免 rate:* 永久累积
    for (const k of (await this.st.list({ prefix: `rate:${who}:`, limit: 20 })).keys()) {
      if (k.name !== bucket) await this.st.delete(k.name);
    }
    const seq = ((await this.st.get<number>("seq")) ?? 0) + 1;
    await this.st.put("seq", seq);
    // max_per_min / project / sender 等只是 Worker 注入的信封字段，不该同时复制进 payload；
    // 广播和旧任务消息曾把内部字段带进 payload，这里做统一脱敏（只删与信封同值的副本）。
    const { max_per_min: _internalCap, ...publicMsg } = m as any;
    const payload: any = { ...(publicMsg.payload ?? {}) };
    delete payload.max_per_min;
    if (payload.project === (m as any).project) delete payload.project;
    if (payload.sender === who) delete payload.sender;
    if (payload.agent_id === who) delete payload.agent_id;
    if (payload.role && (m as any).role && payload.role === (m as any).role) delete payload.role;
    publicMsg.payload = payload;
    const msg: Msg = { ...(publicMsg as Msg), seq, ts: new Date().toISOString() };
    await this.st.put(msgKey(seq), msg);
    // CI 状态单独留一份最新快照：agent 不应为了读一次 main 的 CI 去翻整条事件流。
    if (msg.topic === "ci" && msg.kind === "status")
      await this.st.put("ci:latest", { ...(msg.payload as any), seq, at: msg.ts });
    if (m.dedupe_key) await this.st.put(`dedupe:${who}:${m.dedupe_key}`, { seq, at: Date.now() });
    // 每 128 条消息清一次，均摊成本；清理失败不影响消息落库。
    if (seq % 128 === 0) await this.cleanupDedupe(seq).catch(() => {});
    if (seq > LATEST_KEEP) await this.st.delete(msgKey(seq - LATEST_KEEP));
    // F2：同步落 D1，热窗口之外仍可回读 / 回执；失败不阻断实时链路
    try {
      const room = await this.room();
      await this.env.DB.prepare(
        `INSERT OR REPLACE INTO archive (project, room, seq, sender, topic, kind, to_agent, payload_json, ts)
         VALUES (?,?,?,?,?,?,?,?,?)`
      ).bind(msg.project ?? "", room, seq, msg.sender ?? "", msg.topic ?? "", msg.kind ?? "",
             (msg as any).to ?? null, JSON.stringify(msg.payload ?? {}), msg.ts).run();
    } catch { /* D1 抖动时保留 DO 热副本 */ }
    this.push(msg);
    // 事件推送：先立即 POST webhook；失败进 whq 重试队列，不阻塞 append/主流程。
    // artifact(submission) 是管理侧最关心的“交付到达”事件；task 等按订阅开关。
    this.scheduleWebhook(msg);
    return seq;
  }

  // ── WebSocket：连接挂在 DO 上，空闲可休眠 ───────────────────
  private liveSockets(): any[] {
    const live: any[] = [];
    for (const ws of this.state.getWebSockets()) {
      let att: any = null;
      try { att = ws.deserializeAttachment?.(); } catch { att = null; }
      live.push({ agent: att?.me ?? "unknown", role: att?.role ?? "agent", connected_at: att?.at ?? null });
    }
    return live;
  }

  /** 该 agent 是否还有活着的 WS 会话。REST 心跳失败但 WS 正常时，不能按
   *  “无心跳”回收它的 claim；WS 连接本身就是比心跳更强的在线证据。 */
  private hasLiveWebSocket(agentId: string): boolean {
    if (!agentId) return false;
    try { return this.state.getWebSockets(agentId).length > 0; } catch { return false; }
  }

  private ws(req: Request): Response {
    if ((req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket")
      return json({ error: "upgrade_required" }, 426);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // 客户端身份随连接保存，断线重连时管理端能看到"谁连着"
    const me = req.headers.get("x-agent-id") ?? "unknown";
    const role = req.headers.get("x-role") ?? "agent";
    // 同一 agent 只保留最新一条会话：旧连接先踢掉，避免两个 run 实例同时消费、重复回执。
    // 管理台例外：多个标签页/设备可以并存，否则会互相踢成“连接中”循环。
    for (const old of this.state.getWebSockets()) {
      try {
        const att: any = old.deserializeAttachment?.();
        if (role !== "admin" && att?.me === me) old.close(4001, "superseded by new connection");
      } catch { /* 旧运行时没有 attachment */ }
    }
    this.state.acceptWebSocket(server, [me]);
    try { server.serializeAttachment({ me, role, at: Date.now() }); } catch { /* 兼容旧运行时 */ }
    server.send(JSON.stringify({
      type: "hello", at: Date.now(), role, agent_id: me,
      events: true, event_version: 1,
      event_types: ["submission.created", "submission.reviewed", "submission.collected",
                    "submission.archived", "submission.apply_conflict", "task.created", "task.queued", "task.dispatched",
                    "task.claimed", "task.released", "task.blocked", "task.done",
                    "task.reopened", "task.reclaimed", "task.reassigned", "task.updated",
                    "task.failed", "task.retry_scheduled", "task.retried", "task.dead_lettered",
                    "task.merged", "task.requeued",
                    "issue.created", "issue.closed", "issue.reopened", "issue.merged",
                    "issue.dispatched", "issue.updated", "ci.status",
                    "announcement.created", "notice.created", "system.notice"],
    }));
    return new Response(null, { status: 101, webSocket: client });
  }

  // 客户端 ping / pong；异常关闭不影响其它连接
  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    if (typeof data === "string" && data.includes("ping"))
      ws.send(JSON.stringify({ type: "pong", at: Date.now() }));
  }

  webSocketClose(ws: WebSocket, code: number, reason: string) {
    try { ws.close(code === 1000 ? 1000 : 1011, reason); } catch { /* 已断 */ }
  }

  private push(msg: Msg) {
    const payload = JSON.stringify({ type: "msg", ...msg });
    for (const ws of this.state.getWebSockets()) {
      let att: any = null;
      try { att = ws.deserializeAttachment?.(); } catch { att = null; }
      const me = att?.me ?? "unknown";
      const isAdmin = att?.role === "admin";
      // 与 HTTP inbox 使用同一套可见性：管理端看全量；普通 agent 只看定向消息和管理端 announce。
      if (isAdmin || this.agentCanSee(msg, me)) {
        try { ws.send(payload); } catch { /* 单条连接坏了就跳过 */ }
      }
      // 事件帧独立于原始消息：普通 agent 看不到别人的 artifact 原文，但能收到
      // 与自己相关的 submission.created 事件。订阅方只解析 type，不解析 topic/kind。
      this.pushEvent(msg, ws, att);
    }
  }

  private async publish(b: any) {
    if (!b?.dedupe_key) return json({ error: "dedupe_key_required" }, 422);
    const who = String(b.sender ?? b.agent_id ?? "unknown");
    const dup = await this.dedupeGet(who, String(b.dedupe_key));
    if (dup) return json({ seq: dup, deduped: true });
    const seq = await this.append(b);
    return json({ seq });
  }

  private async inbox(since: number, topics: string | null, limit: number,
                      me: string | null = null, desc = false, project: string | null = null,
                      eventRole: string = "agent") {
    // 普通 agent 的 inbox/events 轮询就是存活信号；管理员视角（me="*"）不算。
    if (eventRole === "agent" && me && me !== "*") await this.markAgentAlive(me);
    since = Math.max(0, Number.isFinite(since) ? since : 0);
    limit = Math.max(1, Math.min(500, Number.isFinite(limit) ? limit : 100));
    // 历史键 `msg:87` 是字符串，字典序里 msg:100 < msg:99，since 游标会失效。
    // 新键统一零填充；读取时两段都扫，按 seq 去重合并，老数据不丢。
    // desc 是「只要最新 N 条」：必须从键尾反向取，否则 limit 300 会先取到最老的 300 条，
    // seq 超过 300 后管理台永远看不到新消息（定向消息看起来像没发出去）。
    const padded = await this.st.list<Msg>({
      start: msgKey(since + 1), end: "msg:9999999999", limit: 300, reverse: desc,
    });
    const legacy = await this.st.list<Msg>({
      start: `msg:${since + 1}`, end: "msg:\uffff", limit: 300, reverse: desc,
    });
    const seen = new Set<number>();
    const total = (await this.st.get<number>("seq")) ?? 0;
    // F2：游标落在热窗口之前时，把 D1 归档里的段补进来（否则永久丢失）
    let archived: Msg[] = [];
    if (project && since < Math.max(0, total - LATEST_KEEP)) {
      const lim = Math.min(300, Math.max(limit, 100));
      const q = await this.env.DB.prepare(
        `SELECT seq, sender, topic, kind, to_agent, payload_json, ts FROM archive
          WHERE project = ? AND room = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?`
      ).bind(project, await this.room(), since, Math.max(0, total - LATEST_KEEP), lim).all<any>();
      archived = (q.results ?? []).map((r: any) => ({
        seq: Number(r.seq), sender: r.sender, topic: r.topic, kind: r.kind,
        to: r.to_agent ?? undefined, payload: safeJson(r.payload_json), ts: r.ts,
      })) as Msg[];
    }
    let messages = [...archived, ...padded.values(), ...legacy.values()]
      .filter((m: any) => (m?.seq ? !seen.has(m.seq) && (seen.add(m.seq), true) : false))
      .sort((a: any, b: any) => a.seq - b.seq);
    if (topics) {
      const t = topics.split(",").map((x) => x.trim()).filter(Boolean);
      messages = messages.filter((m) => t.includes(m.topic));
    }
    // 普通 agent 只看定向消息和管理端 announce；普通 agent 自己发的项目广播/Issue/artifact/task 生命周期只进管理台。
    // me="*" 是管理员视角：不做过滤，看全量。
    const rawMessages = messages;
    let visible = messages.filter((m: any) => this.agentCanSee(m, me));
    // 任务播报冻结的是创建时的 to：无主播报之后被指派/领走/关闭，对其他人已失效，
    // 返回前按任务当前记录复核（ISS-MWSO8HVB-A957CB）。
    if (me && me !== "*") visible = await this.dropStaleTaskAnnouncements(visible, me);
    const page = desc ? visible.slice(-limit) : visible.slice(0, limit);
    // 游标必须推进到“已扫描的原始消息”末条：如果这一页全被过滤掉，
    // 还停在 since 会让客户端每次轮询都重复拉同一段噪音。
    const lastRawSeq = rawMessages.length ? rawMessages[rawMessages.length - 1].seq : since;
    const next = desc
      ? (page.length ? page[page.length - 1].seq : lastRawSeq)
      : (page.length < limit ? lastRawSeq : page[page.length - 1].seq);
    // 房间被重建（换命名空间）时 seq 会从头开始，客户端靠 epoch 判断要重置游标
    const epoch = await this.room();
    // 事件视图与消息视图共用游标，但可见范围独立：普通 agent 收不到别人的 artifact 原文，
    // 仍应收到自己的 submission.created；管理端（me="*"）看全量。
    const eventAtt = { me: me === "*" ? "*" : me,
      role: (me === "*" || me === null) ? "admin" : (eventRole === "observer" ? "observer" : "agent") };
    const eventRows = rawMessages
      .map((m: any) => ({ m, e: this.clientEventOf(m) }))
      .filter((x: any) => x.e && this.eventVisible(x.e, eventAtt))
      .map((x: any) => x.e);
    const eventPage = desc ? eventRows.slice(-limit) : eventRows.slice(0, limit);
    const events = eventPage;
    // 事件游标不能复用消息页的 next：observer 的消息页通常为空/很小，
    // 但事件可见性是全量；复用会把游标直接跳到 lastRawSeq，跳过中间事件。
    const nextEvent = desc
      ? (eventPage.length ? eventPage[eventPage.length - 1].seq : lastRawSeq)
      : (eventPage.length < limit ? lastRawSeq : eventPage[eventPage.length - 1].seq);
    return json({ messages: page, events, next_cursor: next, next_event_cursor: nextEvent,
                  epoch, has_more: rawMessages.length > page.length });
  }

  /** 事件专用拉取：给没有 WebSocket 的客户端/降级通道用；游标与消息 seq 同源。 */
  private async eventsFeed(url: URL) {
    const since = Number(url.searchParams.get("since") ?? 0);
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 100)));
    const me = url.searchParams.get("agent");
    const topics = url.searchParams.get("topics");
    const project = url.searchParams.get("project");
    const eventRole = url.searchParams.get("event_role") ?? "agent";
    // 不能把 topics 交给 inbox：submission.created 的原始消息 topic 是 artifact，
    // 用 submission 过滤会把它整条排掉。这里取全量事件，再按事件类别过滤。
    const r = await this.inbox(since, null, limit, me, false, project, eventRole);
    const d: any = await r.json().catch(() => ({}));
    let events: any[] = d.events ?? [];
    if (topics) {
      const wanted = new Set(topics.split(",").map((s) => s.trim()).filter(Boolean));
      if (!wanted.has("all")) {
        events = events.filter((e: any) => {
          const type = String(e.type ?? "");
          const category = type.startsWith("task.") ? "task"
            : type.startsWith("submission.") ? "submission"
            : type.startsWith("announcement.") ? "announce"
            : type.startsWith("notice.") ? "admin"
            : type.startsWith("system.") ? "system"
            : type.split(".")[0] || "";
          return wanted.has(category) || (category === "submission" && wanted.has("artifact"));
        });
      }
    }
    const nextEvent = d.next_event_cursor ?? d.next_cursor ?? since;
    return json({ events, next_cursor: nextEvent, next_event_cursor: nextEvent,
                  epoch: d.epoch ?? null });
  }

  // ── 心跳：覆盖写 + 记录 last_hb_ms + 每 5 分钟落一行历史 ──────────
  private async heartbeat(b: any) {
    if (!b?.agent_id) return json({ error: "agent_id_required" }, 422);
    const key = `agent:${b.agent_id}`;
    const prev: any = (await this.st.get(key)) ?? {};
    const now = Date.now();
    const clientVersion = String(b.sdk_version ?? "").trim().slice(0, 40);
    const latestVersion = String(b.latest_sdk_version ?? "").trim().slice(0, 40);
    const incomingHash = launchText(b.launch_hash, 100);
    const incomingLaunch = normalizeLaunch(b.launch, now, clientVersion);
    const hashMatched = !!(incomingHash && prev.launch_hash === incomingHash);
    const launchRequired = !incomingLaunch && (!prev.launch || (!!incomingHash && !hashMatched));
    const prevLaunch = prev.launch;
    const nextLaunch = incomingLaunch ?? prevLaunch ?? null;
    const nextAuto = nextLaunch?.delivery?.auto;
    const prevAuto = prevLaunch?.delivery?.auto;
    const restartCount = (() => {
      const a = Number(prevLaunch?.started_at ?? 0);
      const b2 = Number(nextLaunch?.started_at ?? 0);
      if (!a || !b2 || a === b2) return Number(prev.restart_count ?? 0);
      return Number(prev.restart_count ?? 0) + 1;
    })();
    const launchHash = incomingLaunch
      ? (incomingHash ?? prev.launch_hash ?? null)
      : (hashMatched ? prev.launch_hash : prev.launch_hash ?? null);
    const launchReceivedMs = incomingLaunch || hashMatched
      ? now : (prev.launch_received_ms ?? null);
    const autoSinceMs = (() => {
      if (nextAuto === undefined) return prev.auto_since_ms ?? null;
      if (prevAuto === undefined || prevAuto !== nextAuto) return now;
      return prev.auto_since_ms ?? now;
    })();
    const autoOffSinceMs = nextAuto === false
      ? (prevAuto === false ? (prev.auto_off_since_ms ?? now) : now)
      : null;
    const launchChangeCount = incomingHash && prev.launch_hash && incomingHash !== prev.launch_hash
      ? Number(prev.launch_change_count ?? 0) + 1
      : Number(prev.launch_change_count ?? 0);
    // 新一次启动（launch hash 变化或 started_at 推进）说明窗口/run 已重启，
    // 之前“收到任务没 claim”的停摆标记应自动销账，给节点一次重新开工的机会。
    const launchReset = (!!incomingHash && !!prev.launch_hash && incomingHash !== prev.launch_hash)
      || restartCount > Number(prev.restart_count ?? 0);
    const deliveryHealth = normalizeDeliveryHealth(b.delivery_health, now) ?? prev.delivery_health ?? null;
    const incomingDebug = normalizeDebug(b.debug, now);
    // debug 关闭时客户端不再上传日志；保留上次日志供事后查看，只把 enabled 置为 false。
    const debug = incomingDebug
      ? { ...incomingDebug,
          logs: incomingDebug.enabled === true
            ? incomingDebug.logs
            : (Array.isArray(prev.debug?.logs) ? prev.debug.logs : []) }
      : (prev.debug ?? null);
    const incomingErrors = normalizeErrors(b.errors, now);
    const clientErrors = incomingErrors.length
      ? mergeClientErrors(prev.client_errors, incomingErrors, now)
      : (Array.isArray(prev.client_errors) ? prev.client_errors : []);
    // 管理员身份不催升级；版本缺失是三态里的 unknown，不冒充旧版，也不催升级。
    const sdkState = sdkVersionState(clientVersion, latestVersion);
    const outdated = b.role !== "admin" && sdkState === "outdated";
    const rec = {
      agent_id: b.agent_id,
      role: b.role ?? "agent",
      work: b.work ?? { state: "idle" },
      load: b.load ?? {},
      env: b.env ?? {},
      // 外观/运行形态由客户端上报，用于计算默认并发；管理端覆盖值不能被心跳冲掉。
      surface: b.surface ?? prev.surface ?? null,
      // 最后一次启动现场：新客户端只有第一次或变更后才发全量；其余心跳只带 hash。
      launch: incomingLaunch ?? prev.launch ?? null,
      launch_hash: launchHash,
      launch_received_ms: launchReceivedMs,
      launch_change_count: launchChangeCount,
      restart_count: restartCount,
      auto_since_ms: autoSinceMs,
      auto_off_since_ms: autoOffSinceMs,
      control_applied_rev: incomingLaunch?.control?.rev ?? prev.control_applied_rev ?? null,
      remote_control: normalizeRemoteControl(prev.remote_control) ?? null,
      delivery_health: deliveryHealth,
      debug: debug,
      client_errors: clientErrors,
      client_max_parallel_tasks: Number.isFinite(Number(b.max_parallel_tasks))
        ? Math.max(0, Math.min(MAX_PARALLEL_TASKS, Math.floor(Number(b.max_parallel_tasks)))) : null,
      max_parallel_tasks: prev.max_parallel_tasks ?? null,
      max_active_tasks: prev.max_active_tasks ?? null,
      sdk_version: clientVersion || null,
      sdk_latest: latestVersion || null,
      sdk_state: sdkState,
      sdk_outdated: outdated,
      last_hb_ms: now,
      last_api_ms: prev.last_api_ms ?? null,
      // 幽灵/卡死记账由 tick 写入；心跳整条覆盖 agent 记录时必须原样保留，
      // 否则两个定时器错峰一次就把“已持续多久”清零。
      ghost_since_ms: prev.ghost_since_ms ?? null,
      ghost_task_id: prev.ghost_task_id ?? null,
      ghost_notified_ms: prev.ghost_notified_ms ?? null,
      stuck_since_ms: prev.stuck_since_ms ?? null,
      unclaimed_since_ms: launchReset ? null : (prev.unclaimed_since_ms ?? null),
      unclaimed_last_ms: launchReset ? 0 : (prev.unclaimed_last_ms ?? 0),
      unclaimed_count: launchReset ? 0 : (prev.unclaimed_count ?? 0),
      unclaimed_task_id: launchReset ? null : (prev.unclaimed_task_id ?? null),
      first_seen_ms: prev.first_seen_ms ?? now,
      hb_count: (prev.hb_count ?? 0) + 1,
      last_bucket: prev.last_bucket ?? 0,
    };
    await this.st.put(key, rec);

    // 旧客户端提醒：同一天同一版本只发一次，避免每个心跳刷屏。
    if (outdated) {
      const shown = clientVersion || "未上报版本";
      const day = new Date(now).toISOString().slice(0, 10);
      try {
        await this.append({
          project: b.project ?? this.projectName(),
          sender: "system", topic: "system", kind: "sdk_upgrade", to: b.agent_id,
          payload: {
            title: "客户端版本过旧：请升级 SDK",
            body: `检测到当前 agent SDK 为 ${shown}，服务端最新为 ${latestVersion}。` +
                  "请执行 /dl/install.sh 升级并重启；升级后心跳会自动上报新版本。",
            notice: true,
            agent_id: b.agent_id,
            current_version: clientVersion || null,
            latest_version: latestVersion,
            install_url: "/dl/install.sh",
          },
          max_per_min: 1000,
          dedupe_key: `sdk-upgrade:${b.agent_id}:${clientVersion || "unknown"}:${latestVersion}:${day}`,
        } as any);
      } catch (e) {
        console.warn("sdk upgrade reminder failed", b.project, b.agent_id, e);
      }
    }

    // 租约续期已移到 tick 的统一扫描：心跳不再 list 全表（100 节点 × 500 任务
    // 的 O(agents×tasks) 读放大）。tick 每分钟只扫一次，见 tick()。

    const bucket = Math.floor(now / 300_000);
    if (rec.last_bucket !== bucket) {
      rec.last_bucket = bucket;
      await this.st.put(key, rec);
      const primary = primaryDisk(b.load);
      await this.env.DB.prepare(
        `INSERT OR REPLACE INTO hb_hist
         (project, agent_id, bucket, cpu_pct, mem_used_mb, mem_total_mb, disk_used_pct, work_state)
         VALUES (?,?,?,?,?,?,?,?)`
      ).bind(
        b.project ?? "unknown", b.agent_id, bucket,
        b.load?.cpu_pct ?? null, b.load?.mem_used_mb ?? null, b.load?.mem_total_mb ?? null,
        primary?.used_pct ?? null, b.work?.state ?? null
      ).run().catch(() => {});   // 心跳不能因 D1 配额/抖动失败；租约由 tick 按心跳新鲜度续
    }
    return json({
      ok: true,
      next_in_s: Math.max(15, Math.min(300, Number(rec.remote_control?.heartbeat_s ?? 60))),
      server_ms: now,
      launch_hash: rec.launch_hash ?? null,
      launch_required: launchRequired,
      control: rec.remote_control ? {
        rev: rec.remote_control.rev,
        auto_forward: rec.remote_control.auto_forward,
        debug: rec.remote_control.debug,
        heartbeat_s: rec.remote_control.heartbeat_s,
        updated_at: rec.remote_control.updated_at,
        updated_by: rec.remote_control.updated_by,
      } : null,
      ...(outdated ? {
        upgrade: {
          required: true,
          current: clientVersion || null,
          latest: latestVersion,
          install_url: "/dl/install.sh",
        },
      } : {}),
    });
  }

  // F1：任务创建入口（否则租约台账永远是死代码）
  /** 管理侧补正文/标题：复核单把包地址、sha256、ROAD→task 对照表内联进来。
   *  只改内容，不重置 state/owner/dispatch，不重发任务。 */
  private async updateTaskBody(b: any) {
    const id = String(b?.task_id ?? "").trim();
    if (!id) return json({ error: "task_id_required" }, 422);
    const t: any = await this.st.get(`task:${id}`);
    if (!t) return json({ error: "task_not_found", task_id: id }, 404);
    const body = b.body === undefined ? String(t.body ?? "") : String(b.body ?? "");
    const title = b.title === undefined ? String(t.title ?? "") : String(b.title ?? "").trim();
    if (!title) return json({ error: "title_required" }, 422);
    if (body.length > 64_000) return json({ error: "body_too_long", max: 64_000 }, 422);
    const now = Date.now();
    const next = { ...t, title, body, updated_at: now, updated_by: "admin" };
    await this.st.put(`task:${id}`, next);
    try {
      await this.append({
        project: String(t.project ?? this.projectName()), sender: "admin",
        topic: "task", kind: "updated", to: "admin",
        payload: { task_id: id, title, body, state: t.state ?? "open", updated_by: "admin" },
        dedupe_key: `task-updated:${id}:${now}`,
      });
    } catch (e: any) {
      console.warn("task updated event failed", id, e?.message ?? e);
    }
    return json({ ok: true, task: next });
  }

  /** 管理面预取任务号。只发号不建单；调用方随后带 task_id 建单即可。
   *  预取不回收，宁可跳号也不允许复用；高频调用建议直接用 create 的 id_prefix 自动发号。 */
  private async allocateTaskIdAction(b: any) {
    const project = String(b?.project ?? this.projectName());
    const prefix = this.normalizeTaskIdPrefix(b?.id_prefix ?? b?.task_prefix ?? "T-");
    if (!prefix) return json({ error: "bad_id_prefix", hint: "id_prefix 只允许 [A-Za-z0-9._:-]，最长 48 字符" }, 422);
    try {
      const r = await this.allocateTaskId(project, prefix);
      return json({ ok: true, ...r, claimable: true });
    } catch (e: any) {
      return json({ error: String(e?.message ?? "task_id_allocation_failed") }, 500);
    }
  }

  private async createTask(b: any) {
    const providedId = String(b?.task_id ?? "").trim();
    const title = String(b?.title ?? "").trim();
    if (!title) return json({ error: "title_required" }, 422);
    if (providedId && !/^[a-zA-Z0-9._:-]{1,64}$/.test(providedId))
      return json({ error: "bad_task_id" }, 422);
    const prefixRaw = b?.id_prefix ?? b?.task_prefix ?? "T-";
    const idPrefix = providedId ? null : this.normalizeTaskIdPrefix(prefixRaw);
    if (!providedId && !idPrefix)
      return json({ error: "bad_id_prefix", hint: "id_prefix 只允许 [A-Za-z0-9._:-]，最长 48 字符" }, 422);
    const now = Date.now();
    const to = b.to === undefined || b.to === null || String(b.to).trim() === "" ? null : String(b.to).trim();
    const issueId = b.issue_id === undefined || b.issue_id === null || String(b.issue_id).trim() === ""
      ? null : String(b.issue_id).trim();
    if (issueId && !/^[A-Za-z0-9._:-]{1,128}$/.test(issueId)) return json({ error: "bad_issue_id" }, 422);
    const priority = clampPriority(b.priority);
    const deadlineAt = parseDeadlineAt(b.deadline_at);
    if (b.deadline_at !== undefined && b.deadline_at !== null && String(b.deadline_at).trim() !== ""
        && deadlineAt === null) return json({ error: "bad_deadline_at" }, 422);
    const maxRaw = b.max_attempts;
    const maxAttempts = maxRaw === undefined || maxRaw === null || String(maxRaw).trim() === ""
      ? DEFAULT_MAX_ATTEMPTS
      : Number.isFinite(Number(maxRaw))
        ? Math.max(1, Math.min(MAX_ATTEMPTS, Math.floor(Number(maxRaw))))
        : DEFAULT_MAX_ATTEMPTS;
    const body = String(b.body ?? "");
    const dedupeKey = String(b.dedupe_key ?? "").trim().slice(0, 200);
    const allowDuplicate = b.allow_duplicate === true || b.dedupe === false;
    if (!allowDuplicate) {
      const candidate = { to, title, body, issue_id: issueId };
      const fingerprint = taskFingerprint(candidate);
      const duplicate = (await this.listRawTasks()).find((t: any) => {
        if (!t || !TASK_DEDUPE_ACTIVE_STATES.includes(String(t.state ?? ""))) return false;
        if (dedupeKey && String(t.dedupe_key ?? "") === dedupeKey) return true;
        return taskFingerprint(t) === fingerprint;
      });
      if (duplicate) {
        const duplicateTask = await this.healOpenTask(duplicate);
        return json({
          ok: true, deduped: true, duplicate_of: String(duplicateTask.task_id ?? duplicateTask.id ?? ""),
          task_id: String(duplicateTask.task_id ?? duplicateTask.id ?? ""),
          state: duplicateTask.state ?? "open", owner: duplicateTask.owner ?? null,
          to: duplicateTask.to ?? null,
          dispatch_state: this.dispatchStateOf(duplicateTask),
          hint: "同 to/title/body/issue 的活跃任务已存在；确需重复建单请显式传 allow_duplicate=true。",
        });
      }
    }
    if (to) {
      const project = String(b.project ?? this.projectName());
      const active = await this.env.DB.prepare(
        `SELECT 1 FROM agents WHERE project = ? AND agent_id = ? AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`
      ).bind(project, to, now).first<any>().catch(() => null);
      if (!active) return json({ error: "target_not_found", to }, 422);
      // Issue 自助认领（sender=agent，enforce_agent_limit=true）走这里；管理员派单不传该标记，
      // 只由 Worker 在响应里提醒，不阻断管理员。
      if (b.enforce_agent_limit === true) {
        const load = await this.activeTaskLoad(to);
        const limit = await this.activeTaskLimit(to);
        if (load.active_tasks >= limit)
          return json({ error: "agent_task_limit_exceeded", active_tasks: load.active_tasks,
                        limit, task_ids: load.task_ids,
                        hint: "先完成或释放部分任务，再认领新任务；定向任务不受这个上限限制。",
                        use: {
                          mine: { method: "GET", path: `/p/${project}/tasks?mine=1` },
                          release: { method: "POST", path: `/p/${project}/tasks/release`, required_scope: "tasks.release",
                                     body_template: { task_id: "<task_id>", state: "open", note: "<reason>" } },
                        } }, 409);
      }
    }
    const projectName = String(b.project ?? this.projectName());
    const allocated = providedId ? null : await this.allocateTaskId(projectName, String(idPrefix));
    const id = providedId || String(allocated?.task_id ?? "");
    if (!id) return json({ error: "task_id_allocation_failed" }, 500);
    // 新建前先按优先级把已有队列补满空槽；否则新任务会插队到老任务前面。
    if (to) await this.promoteQueue(projectName, to);
    const t: any = { task_id: id, title, body, state: "open",
                     project: projectName,
                     owner: null, lease_until: 0, created_at: now, updated_at: now,
                     created_by: b.sender ?? "admin", to, issue_id: issueId,
                     priority, deadline_at: deadlineAt, max_attempts: maxAttempts, attempts: 0,
                     last_error: null, next_retry_at: null, dead_letter: false,
                     dedupe_key: dedupeKey || null, dedupe_allowed: allowDuplicate || undefined,
                     dispatch_state: "queued", dispatch_count: 0,
                     ...(allocated ? { task_id_allocated: true, id_prefix: allocated.prefix } : {}) };
    if (!(await this.putNewTask(t))) {
      if (allocated) {
        // 极端的显式 ID 并发抢号：已跳过占用号，重取一次即可；不覆盖已有任务。
        const retry = await this.allocateTaskId(projectName, String(idPrefix));
        t.task_id = retry.task_id;
        t.task_id_allocated = true;
        t.id_prefix = retry.prefix;
        if (!(await this.putNewTask(t))) return json({ error: "task_id_allocation_failed" }, 500);
      } else {
        return json({ error: "task_exists", task_id: id }, 409);
      }
    }
    // want_next 自动派单：claim-next 空手时登记过等待意愿的在线节点，优先接新公共任务。
    // 没有等待者就保持公共池；有等待者才转成定向并走单飞队列，避免所有新单都盲广播。
    let dispatchTo = to;
    let dispatchTask: any = t;
    if (!to) {
      const waiter = await this.pickWantNextAgent(projectName);
      if (waiter) {
        dispatchTo = waiter;
        dispatchTask = { ...t, to: waiter, dispatch_state: "queued" };
        await this.st.put(`task:${id}`, dispatchTask);
        await this.setWantNext(waiter, false);
      }
    }
    // 通用建单带 issue_id 时，必须同步把 issue 标成已转任务；否则任务已在队列里，
    // issue 仍因 task_id IS NULL 留在“待认领”池，管理员会反复看到同一问题的多份报告。
    // 绑定只针对 open 且尚未绑定的 issue，重复建单/历史已关闭的 issue 不改状态。
    let issueLinked = false;
    if (issueId) {
      try {
        const u = await this.env.DB.prepare(
          `UPDATE issues SET task_id = ?, updated_at = ?
             WHERE project = ? AND issue_id = ? AND status = 'open' AND task_id IS NULL`
        ).bind(id, now, projectName, issueId).run();
        issueLinked = Number(u.meta?.changes ?? 0) > 0;
      } catch (e: any) {
        console.warn("issue task link failed", issueId, e?.message ?? e);
      }
    }
    // 任务创建事件对所有任务都落库：时间线需要稳定起点；它不是工作指令，
    // 不进入任务队列，也不带 work_item。
    let createdSeq: number | undefined;
    try {
      createdSeq = await this.append({
        project: projectName, sender: String(b.sender ?? "admin"), topic: "task", kind: "created", to: "admin",
        payload: { task_id: id, title, body: String(b.body ?? ""), state: "open",
                   issue_id: issueId, work_item: false },
        dedupe_key: `task-created:${id}`,
      });
    } catch (e: any) {
      console.warn("task created event failed", id, e?.message ?? e);
    }
    // 定向任务先经过单飞队列：没有槽位时只登记排队，不往窗口/循环里发消息。
    // 公共池任务不排队，仍然按原逻辑广播，agent 自己 claim。
    const dispatch = dispatchTo
      ? await this.dispatchTaskOrQueue(projectName, dispatchTask)
      : { notified: false, max_parallel: 0 };
    const seq = dispatch.seq ?? createdSeq ?? null;
    // S5：指派事件至少落一条定向消息（节点 wait/run 下一次拉取即被唤醒）。
    // 离线节点仍收不到，管理台账用 to_online 明确标出，避免“已派单”造成在线错觉。
    const hb: any = dispatchTo ? await this.st.get(`agent:${dispatchTo}`).catch(() => null) : null;
    const targetSeen = this.seenMs(hb);
    const targetAge = targetSeen > 0 ? now - targetSeen : Infinity;
    return json({ task_id: id, state: "open", seq, to: dispatchTo,
                  issue_id: issueId, issue_linked: issueLinked,
                  task_id_allocated: !!allocated,
                  id_prefix: allocated?.prefix ?? null,
                  priority, deadline_at: deadlineAt, max_attempts: maxAttempts, attempts: 0,
                  dispatch_state: dispatch.dispatch_state ?? (dispatchTo ? "queued" : "queued"),
                  claimable: true,
                  queue_position: dispatch.queue_position ?? 0,
                  max_parallel_tasks: dispatch.max_parallel ?? 0,
                  wake: dispatchTo ? { channel: "inbox", target: dispatchTo,
                               online: targetAge <= 300_000,
                               alive: targetAge <= 120_000 ? "alive" : targetAge <= 300_000 ? "late" : "offline" } : null });
  }

  private async ack(b: any) {
    // 只能在「发给我的」或「广播」的消息上回执：否则任意 agent 可替别人完成任务
    let target: any = await this.st.get(msgKey(Number(b.seq)));
    if (!target && b.project) {
      // 热窗口外的老消息：从 D1 归档取（F2 之后 ack 不再因为窗口滚动而 404）
      const row = await this.env.DB.prepare(
        "SELECT seq, sender, to_agent FROM archive WHERE project = ? AND room = ? AND seq = ?"
      ).bind(b.project, await this.room(), Number(b.seq)).first<any>().catch(() => null);
      if (row) target = { seq: row.seq, sender: row.sender, to: row.to_agent ?? undefined };
    }
    if (!target) return json({ error: "unknown_seq" }, 404);
    if (target.to && !this.isToMe(target.to, b.agent_id)) return json({ error: "not_your_message" }, 403);
    // 先落回执消息再更新回执表：限流/大小校验失败时不会留下“表已写、消息没发”的脏状态
    const ackSeq = await this.append({ project: b.project, sender: b.agent_id, topic: "ack", kind: b.status,
                                       to: "admin",
                                       payload: { seq: b.seq, detail: b.detail ?? {} },
                                       ...(b.max_per_min ? { max_per_min: b.max_per_min } : {}),
                                       dedupe_key: `ack:${b.seq}:${b.agent_id}` });
    let box: any = await this.st.get(`ack:${b.seq}`);
    // 定向发给单个 agent 的任务没有广播回执表，补建一个空的，
    // 否则 agent 认真回执却收到 404（实测踩到）。
    if (!box) box = { required: false, pending: [], done: {}, deadline: null };
    box.pending = (box.pending as string[]).filter((x) => x !== b.agent_id);
    box.done = { ...box.done, [b.agent_id]: { status: b.status, detail: b.detail ?? {}, at: Date.now() } };
    await this.st.put(`ack:${b.seq}`, box);
    return json({ ok: true, seq: ackSeq });
  }

  private async report(b: any) {
    // payload 只保留 report 本身；不要把 Worker 注入的 project/agent_id/sender/
    // role/max_per_min 一起写进消息，否则会随 inbox/WS 暴露内部字段。
    // ISS-MWX5IB9C：report 正文原先被白名单静默丢弃。这里显式收 text/summary/body，
    // 并把实际落库字段回显给客户端；未带 report_id 时用内容哈希生成，避免同一 agent
    // 的第二条 report 被 dedupe 吃掉（旧行为是两条都变成 kind=report 且 report_id=undefined）。
    const text = String(b.text ?? b.summary ?? b.body ?? "").trim().slice(0, 16_000);
    const summary = String(b.summary ?? "").trim().slice(0, 2_000);
    const explicitId = String(b.report_id ?? "").trim().slice(0, 160);
    let reportId = explicitId;
    if (!reportId) {
      const basis = JSON.stringify({ agent: b.agent_id ?? "", task: b.task ?? null,
                                     text, summary, resources: b.resources ?? {}, env: b.env ?? {} });
      reportId = text || summary
        ? `auto-${hexBytes(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(basis))).slice(0, 24)}`
        : `auto-empty-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    }
    const fields: string[] = [];
    if (text) fields.push("text");
    if (summary) fields.push("summary");
    if (b.task && typeof b.task === "object") fields.push("task");
    if (b.resources && typeof b.resources === "object") fields.push("resources");
    if (b.env && typeof b.env === "object") fields.push("env");
    const payload: any = { report_id: reportId, text, summary, fields,
                           task: b.task, resources: b.resources ?? {}, env: b.env ?? {} };
    const seq = await this.append({ project: b.project, sender: b.agent_id, topic: "report",
                                    kind: "report",
                                    to: "admin",
                                    payload,
                                    ...(b.max_per_min ? { max_per_min: b.max_per_min } : {}),
                                    dedupe_key: `report:${reportId}:${b.agent_id}` });
    // 兼容现有客户端：它们先 report 再 release(blocked)，报告里的 reason 原先只落在
    // report 事件里。把最近一次 blocked report 回填到任务对象，任务详情和时间线之外
    // 也能看到原因；新客户端可直接在 release body 里带 reason。
    const reported = b.task && typeof b.task === "object" ? b.task : {};
    const blockedTaskId = String(reported.task_id ?? "").trim();
    if (blockedTaskId && String(reported.state ?? "").toLowerCase() === "blocked") {
      const t: any = await this.st.get(`task:${blockedTaskId}`);
      // 只能是当前 owner 或刚 release 的发起者，避免被原本定向的其它节点改写原因。
      if (t && ["claimed", "blocked"].includes(String(t.state))
          && (t.owner === b.agent_id || t.released_by === b.agent_id)) {
        const reason = String(reported.reason ?? reported.blocked_reason ?? b.reason ?? "")
          .trim().slice(0, 500);
        const unblockWhen = String(reported.unblock_when ?? reported.unblockWhen ?? "")
          .trim().slice(0, 500);
        if (reason || unblockWhen) {
          await this.st.put(`task:${blockedTaskId}`, {
            ...t,
            blocked_reason: reason || t.blocked_reason || BLOCKED_REASON_FALLBACK,
            blocked_by: t.blocked_by ?? b.agent_id,
            unblock_when: unblockWhen || t.unblock_when || null,
            ...(t.state === "blocked" ? { blocked_at: Number(t.blocked_at ?? 0) || Date.now() } : {}),
            updated_at: Date.now(),
          });
        }
      }
    }
    return json({ ok: true, seq, report_id: reportId, fields,
                  stored: { text: !!text, summary: !!summary } });
  }

  // ── 任务租约：CPU 单线程，CAS 免费 ─────────────────────────
  private async claim(b: any) {
    let t: any = await this.st.get(`task:${b.task_id}`);
    const project = String(b.project ?? this.projectName());
    if (!t) return json({ error: "not_found", task_id: b.task_id,
      hint: "任务不存在或已被清理；先列自己的任务，不要用缓存里的旧 task_id。",
      use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 404);
    const now = Date.now();
    if (t.state === "open") t = await this.healOpenTask(t, now);
    if (t.state === "failed" || t.dead_letter === true)
      return json({ error: "task_dead_letter", state: t.state, attempts: Number(t.attempts ?? 0),
                    max_attempts: Number(t.max_attempts ?? DEFAULT_MAX_ATTEMPTS),
                    hint: "任务已进死信，节点不能自己 claim；让管理员在管理台重试/重派，或去领别的任务。",
                    use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 409);
    if (Number(t.next_retry_at ?? 0) > now)
      return json({ error: "task_retry_scheduled", task_id: t.task_id ?? t.id,
                    retry_in_ms: Number(t.next_retry_at) - now,
                    attempts: Number(t.attempts ?? 0),
                    hint: "失败退避中；到 retry_in_ms 后再 claim，不要立即重试刷接口。",
                    use: { claim: { method: "POST", path: `/p/${project}/tasks/claim`, body: { task_id: String(t.task_id ?? t.id) } } } }, 409);
    if (t.to && !this.isToMe(t.to, b.agent_id)) return json({ error: "not_your_task", task_id: t.task_id ?? t.id,
      to: t.to ?? null, dispatch_state: this.dispatchStateOf(t), queued_owner: t.to ?? null,
      hint: "这是别的节点的定向任务，claim 会被拒；用 tasks?mine=1 只看自己的任务。",
      use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 403);
    if (t.to && this.dispatchStateOf(t) === "queued") {
      // 队列头不再是一堵“等前序释放”的墙：目标节点有真实空闲槽位时允许直接
      // claim 队首（claim-next/want_next 也走这里）。槽位真满时返回可读的
      // agent_busy + active_task_ids + queue_position，管理侧不必靠猜。
      const load = await this.activeTaskLoad(b.agent_id, String(t.task_id ?? t.id ?? ""));
      const limit = await this.activeTaskLimit(b.agent_id);
      if (load.active_tasks >= limit) {
        return json({
          error: "agent_busy",
          reason: "target_at_capacity",
          task_id: t.task_id ?? t.id,
          state: t.state,
          queue_position: await this.queuePosition(String(t.to), String(t.task_id ?? t.id ?? "")),
          active_tasks: load.active_tasks,
          active_task_ids: load.task_ids,
          limit,
          retryable: true,
          hint: `该任务已在你名下排队，但当前有 ${load.active_tasks}/${limit} 件 active claim；`
            + "先完成或释放其中一件，再 claim 队首；不要换 task_id 反复试。",
          use: {
            mine: { method: "GET", path: `/p/${project}/tasks?mine=1` },
            release: { method: "POST", path: `/p/${project}/tasks/release`, required_scope: "tasks.release",
                       body_template: { task_id: "<task_id>", state: "open", note: "<reason>" } },
          },
        }, 409);
      }
      // 槽位未满：继续走下面的状态校验与 claim 落库，不再返回 task_not_dispatched。
    }
    if (t.state === "claimed" && t.owner === b.agent_id && Number(t.lease_until ?? 0) > now) {
      await this.markAgentAlive(b.agent_id, true);
      await this.clearAgentUnclaimed(b.agent_id);
      return json({ ok: true, task_id: String(t.task_id ?? t.id ?? b.task_id), lease_until: t.lease_until,
                    claim_id: t.claim_id ?? null, claimed_at: t.claimed_at ?? null,
                    claim_expires_at: t.lease_until, lease_expires_at: t.lease_until,
                    already: true, task: t, next: this.taskNext(String(b.project ?? t.project ?? this.projectName()),
                                                                 String(t.task_id ?? t.id ?? b.task_id)) });
    }
    // 自领公共任务前检查名下已 claim 未完成任务；定向任务不受此限（管理员派单只提醒不拦截）。
    // 过期后重领自己原来的任务时，把该任务本身从计数里排除。
    if (!t.to && (t.state === "open" || (t.state === "claimed" && Number(t.lease_until ?? 0) < now))) {
      const load = await this.activeTaskLoad(b.agent_id, String(t.task_id ?? t.id ?? ""));
      const limit = await this.activeTaskLimit(b.agent_id);
      if (load.active_tasks >= limit)
        return json({ error: "agent_task_limit_exceeded", active_tasks: load.active_tasks,
                      limit, task_ids: load.task_ids,
                      retryable: false,
                      hint: "先完成或释放部分任务，再领取公共任务；不要换 task_id 反复试。",
                      use: {
                        mine: { method: "GET", path: `/p/${project}/tasks?mine=1` },
                        release: { method: "POST", path: `/p/${project}/tasks/release`, required_scope: "tasks.release",
                                   body_template: { task_id: "<task_id>", state: "open", note: "<reason>" } },
                      } }, 409);
    }
    // 非 open 状态按真实原因报错，不能一律说 locked：done/blocked/released 的
    // owner 与 lease_until 都是空值，旧实现会拼出“被锁定但 owner=null、租约 0”的
    // 假象，让节点以为任务被不存在的人占着（ISS-MWSSGUQ1-88BD71）。
    if (t.state === "done")
      return json({ error: "already_done", state: t.state,
        hint: "任务已完成，不能再次 claim；直接领下一个。",
        use: { claim_next: { method: "POST", path: `/p/${project}/tasks/claim-next`, required_scope: "tasks.claim" } } }, 409);
    if (t.state === "blocked") {
      const rawReason = String(t.blocked_reason ?? "").trim().slice(0, 200);
      const reason = rawReason || BLOCKED_REASON_FALLBACK;
      const unblockWhen = String(t.unblock_when ?? "").trim().slice(0, 200);
      return json({ error: "blocked", state: t.state,
        blocked_at: Number(t.blocked_at ?? 0),
        blocked_reason: reason,
        blocked_reason_missing: !rawReason || rawReason.startsWith("未填写阻塞原因"),
        blocked_by: t.blocked_by ?? t.released_by ?? null,
        unblock_when: unblockWhen || null,
        hint: reason
          ? `任务被阻塞，先不要开工：${reason}${unblockWhen ? `；解除条件：${unblockWhen}` : ""}。等解除后由系统重新下发，或让管理员 reopen。`
          : "任务被依赖/管理侧阻塞，先不要开工；等解除后由系统重新下发，或让管理员 reopen。",
        use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 409);
    }
    if (t.state === "released") {
      // 误绑/错单自救：交付人 release 后仍可重新 claim 自己刚放下的任务，修正交付；
      // 仍待管理侧取件时不能把任务直接判 done，但也不该把 agent 永久锁在门外。
      const pendingNow = await this.pendingDeliveries(b.project ?? t.project ?? this.projectName(),
                                                      String(t.task_id ?? t.id ?? ""));
      if (!(t.released_by === b.agent_id && pendingNow > 0))
        return json({ error: "released_pending_collection", state: t.state,
                      pending_submissions: Number(t.pending_submissions ?? pendingNow),
                      released_by: t.released_by ?? null,
                      hint: "该任务已释放但还有待管理侧取走的交付；先等取件，或让管理员归档旧交付后再 claim。",
                      use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` },
                             submissions: { method: "GET", path: `/p/${project}/submissions?mine=1` } } }, 409);
    }
    if (t.state !== "open" && t.state !== "released"
        && !(t.state === "claimed" && Number(t.lease_until ?? 0) < now))
      return json({ error: "locked", state: t.state, owner: t.owner, lease_until: t.lease_until,
        hint: "任务在别人名下且租约未过期；等 lease_until 到期后再 claim，或换下一个任务。",
        use: { claim_next: { method: "POST", path: `/p/${project}/tasks/claim-next`, required_scope: "tasks.claim" },
               mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 409);
    const lease = now + this.taskLeaseMs();
    const claimActive = t.state === "claimed" && t.owner === b.agent_id && Number(t.lease_until ?? 0) > now;
    const claimId = claimActive && t.claim_id ? String(t.claim_id) : `claim-${crypto.randomUUID()}`;
    const claimedAt = claimActive ? Number(t.claimed_at ?? now) : now;
    const claimedTask = { ...t, state: "claimed", owner: b.agent_id, released_by: null,
                   claim_id: claimId, claimed_at: claimedAt,
                   dispatch_state: "active", claim_only: false,
                   lease_until: lease, updated_at: now };
    await this.markAgentAlive(b.agent_id, true);
    await this.clearAgentUnclaimed(b.agent_id);
    await this.st.put(`task:${b.task_id}`, claimedTask);
    await this.append({ project: b.project, sender: b.agent_id, topic: "task", kind: "claimed",
                        payload: { task_id: b.task_id, title: t.title ?? "", body: t.body ?? "",
                                   lease_until: lease, attempts: Number(t.attempts ?? 0),
                                   priority: clampPriority(t.priority),
                                   deadline_at: t.deadline_at ?? null },
                        dedupe_key: `claim:${b.task_id}:${b.agent_id}:${claimId}` });
    const claimProject = String(b.project ?? t.project ?? this.projectName());
    await this.setWantNext(String(b.agent_id), false);
    return json({ ok: true, task_id: b.task_id, lease_until: lease,
                  claim_id: claimId, claimed_at: claimedAt, claim_expires_at: lease,
                  lease_expires_at: lease, task: claimedTask,
                  // 执行指令：让节点拿到任务就开工，不必再问一句“要不要现在做”。
                  directive: taskDirective(claimedTask, claimProject,
                                           { source: "claim", claimId, leaseUntil: lease }),
                  next: this.taskNext(claimProject, String(b.task_id)) });
  }

  /** claim/claim-next 的响应自带下一步，agent 不需要再背 endpoint。 */
  private taskNext(project: string, taskId: string) {
    return {
      task: { method: "GET", path: `/p/${project}/tasks/${encodeURIComponent(taskId)}` },
      submit: { method: "POST", path: `/p/${project}/submissions`, required_scope: "submissions.create",
                body_template: { task_id: taskId, base_sha: "<7-64 hex>", kind: "patch",
                                 title: "<title>", refs: [], checks: { tests: { passed: 0, failed: 0 } },
                                 want_next: true } },
      release_done: { method: "POST", path: `/p/${project}/tasks/release`, required_scope: "tasks.release",
                      body: { task_id: taskId, state: "done", want_next: true } },
      release_open: { method: "POST", path: `/p/${project}/tasks/release`, required_scope: "tasks.release",
                      body: { task_id: taskId, state: "open" } },
      claim_next: { method: "POST", path: `/p/${project}/tasks/claim-next`, required_scope: "tasks.claim" },
    };
  }

  /** 记录/清除“我现在没单，下一件到了直接派给我”的意愿。
   *  这是 want_next 从“一次性 claim”升级为自动派单的关键：claim-next 空手而归时
   *  留一个短期标记，createTask 新建公共任务时优先定向给仍在线的等待者。 */
  private async setWantNext(agentId: string, on: boolean): Promise<void> {
    if (!agentId) return;
    const rec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    const now = Date.now();
    await this.st.put(`agent:${agentId}`, {
      ...(rec ?? { agent_id: agentId }),
      agent_id: agentId,
      want_next: on,
      want_next_at: on ? now : 0,
      ...(on ? {} : { want_next_cleared_at: now }),
    }).catch(() => {});
  }

  /** 从 recent 的 want_next 等待者里挑一个仍有槽位、未卡死的节点。 */
  private async pickWantNextAgent(project: string): Promise<string | null> {
    const now = Date.now();
    const waiters = [...(await this.st.list<any>({ prefix: "agent:" })).values()]
      .filter((a: any) => a && a.agent_id && a.want_next === true
        && Number(a.want_next_at ?? 0) > now - 15 * 60_000)
      .sort((a: any, b: any) => Number(a.want_next_at ?? 0) - Number(b.want_next_at ?? 0));
    for (const a of waiters) {
      const id = String(a.agent_id);
      const hb = Number(a.last_hb_ms ?? 0);
      if (!hb || now - hb > RECLAIM_OWNER_OFFLINE_MS) continue;
      if (this.agentStuck(a, now)) continue;
      const active = await this.env.DB.prepare(
        `SELECT 1 FROM agents WHERE project = ? AND agent_id = ? AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`
      ).bind(project, id, now).first<any>().catch(() => null);
      if (!active) continue;
      const load = await this.activeTaskLoad(id);
      const limit = await this.activeTaskLimit(id);
      if (load.active_tasks >= limit) continue;
      return id;
    }
    return null;
  }

  /** 只读判断：释放当前任务后，是否还有本节点可领的下一件。
   *  用于 `want_next` 在空队列时避免把已交付任务改成 `released`（被误读成“没交付”）。
   *  这里不落库、不占槽；真正的 claim 仍由 claimNext 原子完成。 */
  private async hasClaimableNext(agentId: string, excludeTaskId: string): Promise<boolean> {
    if (!agentId) return false;
    const now = Date.now();
    const tasks = await this.listRawTasks();
    return tasks.some((t: any) => {
      const id = String(t?.task_id ?? t?.id ?? "");
      if (!id || id === excludeTaskId || t.dead_letter === true) return false;
      if (!this.retryReady(t, now)) return false;
      const state = String(t.state ?? "");
      if (t.to === agentId) {
        if (state === "open") return true;               // 含 queued 队首；释放当前后槽位会空出
        return state === "claimed" && Number(t.lease_until ?? 0) < now;
      }
      if (t.to) return false;
      return state === "open" || (state === "claimed" && Number(t.lease_until ?? 0) < now);
    });
  }

  /** 一次调用领取一个可执行任务：优先定向给本节点的，再取公共池；DO 单线程保证选择+claim 原子。 */
  private async claimNext(b: any) {
    const agentId = String(b?.agent_id ?? "").trim();
    if (!agentId) return json({ error: "agent_id_required",
      hint: "claim-next 必须带真实 agent_id；由 Worker 注入，节点不要自己伪造。" }, 422);
    const project = String(b?.project ?? this.projectName());
    const now = Date.now();
    await this.markAgentAlive(agentId);
    const tasks = await this.listRawTasks();
    const taskIdOf = (t: any) => String(t?.task_id ?? t?.id ?? "");
    const excluded = new Set<string>(
      (Array.isArray(b?.exclude_task_ids) ? b.exclude_task_ids : [])
        .map((x: any) => String(x ?? "").trim()).filter(Boolean));
    // 单飞：节点已有有效 claimed 任务时，claim-next 返回它本身，而不是再领一件。
    // 自动领下一件（delivery/release）也走这里，因此网络重试不会变成“一次交付领两件”。
    if (b?.single_flight !== false) {
      const active = tasks
        .filter((t: any) => t && taskIdOf(t) && !excluded.has(taskIdOf(t))
          && t.state === "claimed" && t.owner === agentId
          && Number(t.lease_until ?? 0) > now)
        .sort((a: any, b2: any) => this.compareQueue(a, b2, now))[0];
      if (active) {
        const r = await this.claim({ ...b, project, agent_id: agentId, task_id: taskIdOf(active) });
        const d: any = await r.json().catch(() => ({ error: "claim_bad_payload" }));
        return json({ ...d, single_flight: true, next_source: "already_active" }, r.status);
      }
    }
    const candidate = tasks.filter((t: any) => {
      if (!t || !taskIdOf(t) || t.dead_letter === true) return false;
      if (excluded.has(taskIdOf(t))) return false;
      if (!this.retryReady(t, now)) return false;
      const state = String(t.state ?? "");
      if (t.to === agentId) {
        if (state === "claimed" && t.owner === agentId) return true;
        if (state !== "open") return false;
        // queued 队首允许 claim-next 直接领取：claim() 会按真实 active 槽位
        // 判断，够槽就落库，不够就返回 agent_busy，而不是让它无限空转。
        return true;
      }
      if (t.to) return false;                       // 别的节点的定向任务
      if (state === "open") return true;            // 公共池
      return state === "claimed" && Number(t.lease_until ?? 0) < now;
    });
    const directed = candidate.filter((t: any) => t.to === agentId)
      .sort((a: any, b: any) => this.compareQueue(a, b, now));
    const publicPool = candidate.filter((t: any) => !t.to)
      .sort((a: any, b: any) => this.compareQueue(a, b, now));
    let last: any = null;
    for (const t of [...directed, ...publicPool]) {
      const id = taskIdOf(t);
      const r = await this.claim({ ...b, project, agent_id: agentId, task_id: id });
      const d: any = await r.json().catch(() => ({ error: "claim_bad_payload" }));
      if (r.ok) return json(d, r.status);
      last = { status: r.status, body: d };
      // 配额已满时后面的公共任务也不会成功；定向任务已经先试过，直接返回。
      if (d?.error === "agent_task_limit_exceeded") return json(d, r.status);
      // 已被别人拿走/状态变化：继续试下一个；权限/死信等错误直接返回。
      if (!["not_your_task", "task_not_dispatched", "locked", "not_found", "already_done", "blocked",
            "released_pending_collection"].includes(String(d?.error ?? "")))
        return json(d, r.status);
    }
    // 自己的队列和公共池都空了：兜底从“离线节点”的队列里接管一件，避免
    // 「16 件被领走 / 100 件 open 全卡在离线节点队列里」这种认领瓶颈。
    const diag = await this.dispatchDiagnostics(agentId, now);
    const reclaimed = diag.other_queues_offline > 0
      ? await this.reclaimStaleDispatch(project, agentId) : null;
    if (reclaimed) {
      const rid = String(reclaimed.task_id ?? reclaimed.id ?? "");
      const rr = await this.claim({ ...b, project, agent_id: agentId, task_id: rid });
      const rd: any = await rr.json().catch(() => ({ error: "claim_bad_payload" }));
      if (rr.ok) {
        // 接管成功再发一次带指令的 task 事件：老客户端靠 kind=task 唤醒，
        // dedupe 带 claim_id，重复请求不会二次开工。
        try {
          await this.append({ project, sender: "system", topic: "task", kind: "task", to: agentId,
            payload: { task_id: rid, title: reclaimed.title ?? "", body: withTaskExecutionRule(reclaimed.body ?? ""),
                       work_item: true, reassigned: true, reclaimed_from: reclaimed.reassigned_from ?? null,
                       reason: reclaimed.reassign_reason ?? null,
                       directive: taskDirective(reclaimed, project,
                                                { source: "reclaim", claimId: rd.claim_id, leaseUntil: rd.lease_until }) },
            dedupe_key: `task-reclaim:${rid}:${agentId}:${rd.claim_id ?? now}` });
        } catch (e: any) {
          console.warn("reclaim task event failed", rid, e?.message ?? e);
        }
        return json({ ...rd, next_source: "reclaimed",
                      reclaimed_from: reclaimed.reassigned_from ?? null }, rr.status);
      }
      last = { status: rr.status, body: rd };
    }
    await this.setWantNext(agentId, true);
    return json({
      error: "no_task_available",
      hint: "当前没有你已收到或可领取的任务；服务端已登记你的 want_next 意愿，下一件公共任务创建时会优先定向给你。"
        + "先 GET /p/{project}/tasks?mine=1 核对名下任务，GET /p/{project}/tasks?state=blocked 看阻塞原因；"
        + "没有单就先做自驱工作（排查/上报 issue），再 wait，不要空转刷接口。",
      diagnostics: diag,
      ...(this.reclaimSkip ? { reclaim_skipped: this.reclaimSkip } : {}),
      use: {
        mine: { method: "GET", path: `/p/${project}/tasks?mine=1` },
        public_pool: { method: "GET", path: `/p/${project}/tasks` },
        blocked: { method: "GET", path: `/p/${project}/tasks?state=blocked` },
        inbox: { method: "GET", path: `/p/${project}/inbox?since=0` },
      },
      ...(last ? { last_error: last.body, last_status: last.status } : {}),
    }, 404);
  }

  /** 该任务还有多少件交付没被管理侧取走（state = delivered）。真源在 D1 submissions。 */
  private async pendingDeliveries(project: string, taskId: string): Promise<number> {
    if (!project) return 0;
    const row = await this.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM submissions WHERE project = ? AND task_id = ? AND state = 'delivered'"
    ).bind(project, taskId).first<any>();
    return Number(row?.n ?? 0);
  }

  /** S4：待裁决 = 已收下但尚未 approved 的交付；rejected 不再等待。 */
  private async pendingReview(project: string, taskId: string): Promise<number> {
    if (!project) return 0;
    const row = await this.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM submissions
        WHERE project = ? AND task_id = ? AND state != 'archived'
          AND review_state IN ('pending', 'accepted')`
    ).bind(project, taskId).first<any>().catch(() => ({ n: 0 }));
    return Number(row?.n ?? 0);
  }

  /** 阻塞关单的只应该是“没取走(pending)”或“明确驳回(rejected)”的报告。
   *  accepted 是取走时自动打的“已受理待裁决”，实测 900+ 份报告停在 accepted：
   *  它若阻塞关单，任务会永远卡在 released（已交付待取），而交付其实早被取走。 */
  private async unapprovedReports(project: string, taskId: string): Promise<number> {
    if (!project) return 0;
    const row = await this.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM submissions
        WHERE project = ? AND task_id = ? AND kind = 'report' AND state != 'archived'
          AND (review_state IS NULL OR review_state IN ('pending','rejected'))`
    ).bind(project, taskId).first<any>().catch(() => ({ n: 0 }));
    return Number(row?.n ?? 0);
  }

  /**
   * issue → task 的反向联动：任务真正 done 时自动关闭源 issue。
   * 只关闭仍为 open 的 issue，不覆盖人工关闭/合并；D1 失败不能影响任务结算。
   */
  private async closeIssueForTask(t: any) {
    const project = String(t?.project ?? this.projectName());
    const taskId = String(t?.task_id ?? t?.id ?? "");
    if (!taskId) return;
    const issueId = t?.issue_id;
    const now = Date.now();
    // 先按任务记录里的 issue_id 关；再按 issues.task_id 兜底补关旧数据。
    // 兜底必须限定“任务创建前就存在的 issue”：审计任务执行期间新建的发现
    // 也会带上同一个 task_id，不能因为任务 done 被连带关闭（ISS-MWX37OYG）。
    const taskCreatedAt = Number(t?.created_at ?? 0);
    let changed = 0;
    if (issueId) {
      const r: any = await this.env.DB.prepare(
        `UPDATE issues SET status = 'closed', closed_at = ?, closed_by = 'task',
           close_reason = ?, updated_at = ?
         WHERE project = ? AND issue_id = ? AND status = 'open'`
      ).bind(now, `task_done:${taskId}`, now, project, issueId).run()
        .catch((e: any) => { console.warn("issue auto-close failed", issueId, e); return { meta: { changes: 0 } }; });
      changed += Number(r?.meta?.changes ?? 0);
    }
    if (taskCreatedAt > 0) {
      const fallback: any = await this.env.DB.prepare(
        `UPDATE issues SET status = 'closed', closed_at = ?, closed_by = 'task',
           close_reason = ?, updated_at = ?
         WHERE project = ? AND task_id = ? AND status = 'open' AND created_at <= ?`
      ).bind(now, `task_done:${taskId}`, now, project, taskId, taskCreatedAt).run()
        .catch((e: any) => { console.warn("issue fallback auto-close failed", taskId, e); return { meta: { changes: 0 } }; });
      changed += Number(fallback?.meta?.changes ?? 0);
    }
    if (!changed) return;
    const rows = await this.env.DB.prepare(
      `SELECT issue_id FROM issues WHERE project = ? AND (task_id = ? OR issue_id = ?)
         AND status = 'closed' AND closed_by = 'task' AND closed_at = ?`
    ).bind(project, taskId, String(issueId ?? ""), now).all<any>().catch(() => ({ results: [] }));
    for (const row of (rows.results ?? [])) {
      await this.append({
        project, sender: "system", topic: "issue", kind: "closed",
        payload: { issue_id: String(row.issue_id), task_id: taskId, status: "closed",
                   closed_by: "task", closed_at: now, message: `任务 ${taskId} 完成，issue 自动关闭` },
        dedupe_key: `issue-close:${row.issue_id}:${taskId}`,
      }).catch(() => {});
    }
  }

  /** 任务因交付被拒而重新打开时，把同一任务自动关闭的 issue 也恢复为 open。 */
  private async reopenIssueForTask(t: any) {
    const project = String(t?.project ?? this.projectName());
    const taskId = String(t?.task_id ?? t?.id ?? "");
    if (!taskId) return;
    const now = Date.now();
    const issueId = String(t?.issue_id ?? "");
    const r: any = await this.env.DB.prepare(
      `UPDATE issues SET status = 'open', closed_at = NULL, closed_by = NULL,
         close_reason = NULL, updated_at = ?
       WHERE project = ? AND (task_id = ? OR issue_id = ?) AND status = 'closed' AND closed_by = 'task'`
    ).bind(now, project, taskId, issueId).run()
      .catch((e: any) => { console.warn("issue auto-reopen failed", taskId, e); return { meta: { changes: 0 } }; });
    if (!Number(r?.meta?.changes ?? 0)) return;
    const rows = await this.env.DB.prepare(
      `SELECT issue_id FROM issues WHERE project = ? AND (task_id = ? OR issue_id = ?)
         AND status = 'open' AND updated_at = ?`
    ).bind(project, taskId, issueId, now).all<any>().catch(() => ({ results: [] }));
    for (const row of (rows.results ?? [])) {
      await this.append({
        project, sender: "system", topic: "issue", kind: "reopened",
        payload: { issue_id: String(row.issue_id), task_id: taskId, status: "open",
                   reopened_by: "review", message: `任务 ${taskId} 重新打开，issue 恢复` },
        dedupe_key: `issue-reopen:${row.issue_id}:${taskId}:${now}`,
      }).catch(() => {});
    }
  }

  /** claim-next 的统一结果：成功给完整 task + claim 租约；失败只给可读原因，不抛 404。 */
  private async claimNextOutcome(project: string, agentId: string, excluded: string[] = [],
                                 singleFlight = true): Promise<any> {
    const r = await this.claimNext({ project, agent_id: agentId,
                                     exclude_task_ids: excluded, single_flight: singleFlight });
    const d: any = await r.json().catch(() => ({ error: "claim_bad_payload" }));
    if (r.ok && d?.task) {
      const source = d.next_source ?? (d.already ? "already_active" : "claimed");
      return { next_task: d.task, claim_id: d.claim_id ?? null,
               claim_expires_at: d.claim_expires_at ?? d.lease_until ?? null,
               next_source: source, next_status: r.status,
               next_directive: d.directive ?? taskDirective(d.task, project,
                 { source: "claim-next", claimId: d.claim_id ?? null,
                   leaseUntil: d.claim_expires_at ?? d.lease_until ?? null }) };
    }
    const nextError = String(d?.error ?? "no_task_available");
    return { next_task: null, next_error: nextError,
             next_hint: d?.hint ?? null, next_status: r.status,
             ...(d?.diagnostics ? { next_diagnostics: d.diagnostics } : {}),
             ...(d?.reclaim_skipped ? { next_reclaim_skipped: d.reclaim_skipped } : {}),
             // 没领到也要给指令：告诉节点该等、该扩配额，还是该检查绑定，避免它自己猜。
             next_directive: continueDirective(null, project, nextError),
             ...(d?.active_tasks != null ? { active_tasks: d.active_tasks } : {}) };
  }

  /** 交付/释放后的一次性收尾：先把当前任务放掉，再原子领取下一件。
   *  只在调用方明确 want_next=true 时执行；旧客户端不传该字段，行为完全不变。 */
  private async autoNext(b: any): Promise<any> {
    if (b?.want_next !== true) {
      return { attempted: false, next_task: null, next_error: "not_requested" };
    }
    const project = String(b?.project ?? this.projectName());
    const agentId = String(b?.agent_id ?? "").trim();
    const taskId = String(b?.task_id ?? "").trim();
    if (!agentId || !taskId) {
      return { attempted: true, auto_release: { state: "not_bound" },
               next_task: null, next_error: "task_unbound" };
    }
    const t: any = await this.st.get(`task:${taskId}`);
    if (!t) return { attempted: true, auto_release: { state: "not_found" },
                     next_task: null, next_error: "task_not_found" };
    // 已由本人收尾（release/blocked/done）后又重试同一请求：不能再走 release，
    // 但也必须继续领下一件，否则「提交重试 → 永远空单」把节点的下一次唤醒吃掉。
    const settledBySelf = !!agentId && t.released_by === agentId;
    if (t.state === "blocked") {
      if (!settledBySelf) {
        return { attempted: true, auto_release: { state: "blocked", already: true },
                 next_task: null, next_error: "task_blocked" };
      }
      const nextBlocked = await this.claimNextOutcome(project, agentId, [taskId], true);
      return { attempted: true, auto_release: { state: "blocked", already: true }, ...nextBlocked };
    }
    if (t.state !== "claimed") {
      if (settledBySelf) {
        const nextSettled = await this.claimNextOutcome(project, agentId, [taskId], true);
        return { attempted: true, auto_release: { state: t.state, already: true }, ...nextSettled };
      }
      // 重复提交/重复 release 命中的是已经收尾的任务：不能再领一件，
      // 否则网络重试会在第一次已 release 之后又领走第二件。
      return { attempted: true, auto_release: { state: t.state, already: true },
               next_task: null, next_error: "already_settled" };
    }
    if (t.owner !== agentId) {
      return { attempted: true, auto_release: { state: "not_owned" },
               next_task: null, next_error: "task_not_owned" };
    }
    let release: any = { state: t.state, already: false };
    if (t.state === "claimed") {
      // 先只读判断有没有下一件：空队列时 release(done) 不能再被降成 released。
      const hasNext = await this.hasClaimableNext(agentId, taskId);
      const rr = await this.release({ ...b, project, agent_id: agentId, task_id: taskId,
                                     state: "done", want_next: false, no_next: !hasNext });
      const rd: any = await rr.json().catch(() => ({ error: "release_bad_payload" }));
      if (!rr.ok) {
        return { attempted: true, auto_release: rd, next_task: null,
                 next_error: String(rd?.error ?? "release_failed") };
      }
      release = rd;
    }
    const next = await this.claimNextOutcome(project, agentId, [taskId], true);
    return { attempted: true, auto_release: release, ...next };
  }

  /** release 也能顺带上报：把 b.report 转成一条 report 事件，失败不影响 release。 */
  private async inlineReleaseReport(b: any, project: string, state: string, t: any): Promise<any> {
    const raw: any = b?.report;
    if (!raw) return null;
    const obj = typeof raw === "string" ? { text: raw } : raw;
    if (!obj || typeof obj !== "object") return null;
    const text = String(obj.text ?? obj.summary ?? obj.body ?? "").trim().slice(0, 16_000);
    const summary = String(obj.summary ?? "").trim().slice(0, 2_000);
    if (!text && !summary) return null;
    try {
      const rr = await this.report({
        project, agent_id: b.agent_id,
        report_id: String(obj.report_id ?? "").trim().slice(0, 160) || `report-${b.task_id}-${state}`,
        text, summary,
        resources: obj.resources ?? {}, env: obj.env ?? {},
        task: obj.task && typeof obj.task === "object"
          ? obj.task : { task_id: b.task_id, title: t.title ?? "", state },
      });
      const rd: any = await rr.json().catch(() => ({}));
      return rd?.report_id ? { report_id: rd.report_id, seq: rd.seq ?? null } : { error: "inline_report_failed" };
    } catch (e: any) {
      return { error: "inline_report_failed", message: String(e?.message ?? e).slice(0, 240) };
    }
  }

  private async release(b: any) {
    let t: any = await this.st.get(`task:${b.task_id}`);
    if (!t) return json({ error: "not_found" }, 404);
    if (t.state === "open") t = await this.healOpenTask(t);
    const want = b.state ?? "done";
    if (!["done", "open", "blocked"].includes(want))
      return json({ error: "bad_release_state", allowed: ["done", "open", "blocked"] }, 422);
    // 已 release 的任务 owner 为空：只允许原释放者做幂等/补元数据；
    // blocked -> open 也允许原释放者自行解除，否则只能等管理员重派（ISS-MWWQO4HI）。
    // 不能借此改动别人刚释放的任务。
    const sameReleased = t.owner === null && t.released_by === b.agent_id;
    const canReopenBlocked = sameReleased && t.state === "blocked" && want === "open";
    if (t.owner !== b.agent_id
        && !(sameReleased && t.state === "blocked" && want === "blocked")
        && !canReopenBlocked)
      return json({ error: "not_owner" }, 403);
    const blockReason = String(b.reason ?? b.blocked_reason ?? "").trim().slice(0, 500)
      || String(b.note ?? b.message ?? "").trim().slice(0, 500);
    const unblockWhen = String(b.unblock_when ?? b.unblockWhen ?? "").trim().slice(0, 500);
    if (t.state === want && !t.owner && t.released_by === b.agent_id) {
      // 首次 release 响应丢失后重试：状态已落库，但 report 可能还没写；这里补写同一条幂等 report。
      const alreadyReport = await this.inlineReleaseReport(
        b, String(b.project ?? t.project ?? this.projectName()), String(t.state), t);
      // 旧任务已经 blocked、但没有原因时，允许 owner 再发一次 release(blocked, reason)
      // 只补元数据；不重新计时，也不改变 pending/状态。
      const metadataChanged = want === "blocked"
        && ((blockReason && blockReason !== String(t.blocked_reason ?? ""))
            || (unblockWhen && unblockWhen !== String(t.unblock_when ?? "")));
      if (metadataChanged) {
        const next = { ...t,
                       blocked_reason: blockReason || t.blocked_reason || BLOCKED_REASON_FALLBACK,
                       blocked_by: t.blocked_by ?? b.agent_id,
                       unblock_when: unblockWhen || t.unblock_when || null,
                       updated_at: Date.now() };
        await this.st.put(`task:${b.task_id}`, next);
        await this.append({ project: b.project, sender: b.agent_id, topic: "task", kind: "blocked",
                            to: b.agent_id,
                            payload: { task_id: b.task_id, title: t.title ?? "", body: t.body ?? "",
                                       pending_submissions: next.pending_submissions ?? 0,
                                       blocked_reason: next.blocked_reason,
                                       blocked_by: next.blocked_by, unblock_when: next.unblock_when,
                                       metadata_only: true },
                            dedupe_key: `release-meta:${b.task_id}:${b.agent_id}:${t.claim_id ?? "noclaim"}:${blockReason.slice(0, 80)}` });
        return json({ ok: true, state: t.state, pending_submissions: next.pending_submissions ?? 0,
                      already: true, metadata_updated: true,
                      blocked_reason: next.blocked_reason, blocked_by: next.blocked_by,
                      unblock_when: next.unblock_when,
                      report: alreadyReport, report_error: alreadyReport?.error ?? null });
      }
      return json({ ok: true, state: t.state, pending_submissions: t.pending_submissions ?? 0,
                    already: true, blocked_reason: t.blocked_reason ?? null,
                    blocked_by: t.blocked_by ?? t.released_by ?? null,
                    unblock_when: t.unblock_when ?? null,
                    report: alreadyReport, report_error: alreadyReport?.error ?? null,
                    next_task: null,
                    next_error: b.want_next === true
                      ? (t.state === "blocked" ? "task_blocked" : "already_settled")
                      : "not_requested" });
    }
    let state = want;
    // 所有出口都重算待取数；state=open/blocked 也要保留真实 pending，
    // 否则 agent 放弃/阻塞后管理台会把“还有交付待取”误显示成 0。
    const project = b.project ?? t.project ?? "";
    const pending = await this.pendingDeliveries(project, b.task_id);
    const pendingReview = await this.pendingReview(project, b.task_id);
    // 联动：目标是 done 时先看交付——还有没取走的，任务通常进 released（已交付待取）。
    // 例外：want_next 已确认队列为空时，交给 no_next 保持 done；否则 `released`
    // 会被执行侧误读成“没交付/被放弃”，与真实结算状态相反（ISS-MX4FZVWG）。
    // autoNext 会显式传 no_next；直接 release(want_next=true) 也要在这里补一次
    // 只读判断，避免绕过 autoNext 的客户端在空队列仍把 done 降成 released。
    if (want === "done" && pending > 0 && b.no_next !== true && b.want_next === true) {
      b.no_next = !(await this.hasClaimableNext(String(b.agent_id), String(b.task_id)));
    }
    if (want === "done" && pending > 0) state = b.no_next === true ? "done" : "released";
    const now = Date.now();
    const patch: any = { state, owner: null, lease_until: 0, pending_submissions: pending,
                         pending_review: pendingReview,
                         updated_at: now, released_by: b.agent_id,
                         empty_queue_done: state === "done" && pending > 0 && b.no_next === true,
                         next_retry_at: null,
                         // open 必须可领；自愿 release(open) 用 claim_only 阻止 tick
                         // 自动回派给原节点，但仍允许直接 claim/管理侧改派。
                         ...(state === "open"
                           ? { dispatch_state: "queued", claim_only: true, notified_at: null }
                           : { dispatch_state: "closed", claim_only: false, notified_at: null }),
                         // 离开 blocked 时必须清掉旧原因，避免管理台/agent 看到过期状态。
                         blocked_at: state === "blocked" ? now : 0,
                         blocked_reason: state === "blocked"
                           ? (blockReason || String(t.blocked_reason ?? "").trim() || BLOCKED_REASON_FALLBACK)
                           : "",
                         blocked_by: state === "blocked" ? (t.blocked_by ?? b.agent_id) : null,
                         unblock_when: state === "blocked"
                           ? (unblockWhen || t.unblock_when || null) : null };
    if (state === "done") { patch.closed_at = now; patch.closed_by = "agent"; }
    // 释放/完成是 read-modify-write：管理侧可能在本请求等待 pending 统计时
    // 已经把任务强制改派走。写回前必须确认 owner/claim 未变，否则旧 owner
    // 会用自己加载的旧快照把新目标的 to 覆盖回旧值（T-FIX-2005234 实测）。
    const current: any = await this.st.get(`task:${b.task_id}`);
    if (!current || current.owner !== b.agent_id
        || (t.claim_id && String(current.claim_id ?? "") !== String(t.claim_id))) {
      return json({ error: "task_context_mismatch", task_id: b.task_id,
                    detail: { reason: "task_changed_during_release",
                              expected_claim_id: t.claim_id ?? null,
                              current_claim_id: current?.claim_id ?? null,
                              current_owner: current?.owner ?? null,
                              current_to: current?.to ?? null } }, 409);
    }
    const next = { ...t, ...patch };
    await this.st.put(`task:${b.task_id}`, next);
    if (state === "done") await this.closeIssueForTask(next);
    await this.append({ project: b.project, sender: b.agent_id, topic: "task", kind: state,
                        to: b.agent_id,
                        payload: { task_id: b.task_id, title: t.title ?? "", body: t.body ?? "",
                                   pending_submissions: pending,
                                   ...(state === "blocked" ? {
                                     blocked_reason: next.blocked_reason,
                                     blocked_by: next.blocked_by,
                                     unblock_when: next.unblock_when,
                                   } : {}),
                                   ...(state === "open" ? { abandoned_by: b.agent_id } : {}) },
                        dedupe_key: `release:${b.task_id}:${b.agent_id}:${t.claim_id ?? "noclaim"}` });
    const promoted = await this.promoteQueue(project, t.to);
    const report = await this.inlineReleaseReport(b, project, state, t);
    return json({ ok: true, state, pending_submissions: pending, promoted,
                  report, report_error: report?.error ?? null,
                  blocked_reason: next.blocked_reason || null,
                  blocked_by: next.blocked_by ?? null,
                  unblock_when: next.unblock_when ?? null,
                  ...(b.want_next === true && state !== "blocked"
                    ? await this.claimNextOutcome(project, b.agent_id, [b.task_id], true)
                    : { next_task: null, next_error: b.want_next === true ? "task_blocked" : "not_requested" }) });
  }

  /**
   * 管理侧取走/归档一件交付后由 Worker 回调：重算待取数。
   * S1：claimed/released 且最后一件取走、无待批报告 → 直接 done；
   * S4：report 必须 approved 才允许关单；accepted 只是“收走待裁决”。
   */
  private async submissionSettled(b: any) {
    const t: any = await this.st.get(`task:${b.task_id}`);
    if (!t) return json({ error: "not_found" }, 404);
    const project = b.project ?? t.project ?? "";
    const pending = await this.pendingDeliveries(project, b.task_id);
    const pendingReview = await this.pendingReview(project, b.task_id);
    const unapproved = await this.unapprovedReports(project, b.task_id);
    let state = t.state;
    // 交付被本人撤回：任务回到 open，让错绑/错单的 agent 能重新 claim 修正；
    // 不能走默认 canClose 分支把 released 直接收成 done，否则撤回反而关单。
    if (b.reopen_on_withdraw === true) {
      const now = Date.now();
      const reopened = { ...t, state: "open", owner: null, lease_until: 0,
        pending_submissions: pending, pending_review: pendingReview, updated_at: now,
        closed_at: null, closed_by: null, reopened_at: now, reopened_by: "submission_withdraw",
        dispatch_state: "queued", claim_only: false, notified_at: null };
      await this.st.put(`task:${b.task_id}`, reopened);
      await this.reopenIssueForTask(reopened);
      await this.append({ project, sender: b.sender ?? "system", topic: "task", kind: "open",
                          to: t.released_by ?? t.to ?? undefined,
                          payload: { task_id: b.task_id, reopened_by: "submission_withdraw",
                                     reason: "delivery_withdrawn" },
                          dedupe_key: `withdraw-reopen:${b.task_id}:${now}` });
      const promoted = await this.promoteQueue(project, t.to);
      return json({ ok: true, task_id: b.task_id, state: "open", pending_submissions: pending,
                    pending_review: pendingReview, unapproved_reports: unapproved, promoted });
    }
    // 已结任务被明确 rejected：重新打开，绝不让拒收留在 done。
    if (b.reopen_on_reject === true && t.state === "done") {
      state = "open";
      const reopened = { ...t, state, owner: null, lease_until: 0,
        pending_submissions: pending, pending_review: pendingReview, updated_at: Date.now(),
        closed_at: null, closed_by: null, reopened_at: Date.now(), reopened_by: "review",
        dispatch_state: "queued", claim_only: false, notified_at: null };
      await this.st.put(`task:${b.task_id}`, reopened);
      await this.reopenIssueForTask(reopened);
      await this.append({ project, sender: b.sender ?? "admin", topic: "task", kind: "open",
                          to: t.to ?? undefined,
                          payload: { task_id: b.task_id, reopened_by: "review", reason: "delivery_rejected" },
                          dedupe_key: `reopen:${b.task_id}:${Date.now()}` });
      const promoted = await this.promoteQueue(project, t.to);
      return json({ ok: true, task_id: b.task_id, state, pending_submissions: pending,
                    pending_review: pendingReview, unapproved_reports: unapproved, promoted });
    }
    const canClose = pending === 0 && unapproved === 0
      && (t.state === "claimed" || t.state === "released");
    if (canClose) {
      state = "done";
      const now = Date.now();
      const closed = { ...t, state, owner: null, lease_until: 0,
                       pending_submissions: 0, pending_review: pendingReview,
                       updated_at: now, closed_at: now,
                       dispatch_state: "closed", claim_only: false, notified_at: null,
                       closed_by: b.closed_by === "approval" ? "approval" : "collection" };
      await this.st.put(`task:${b.task_id}`, closed);
      await this.closeIssueForTask(closed);
      await this.append({ project, sender: b.sender ?? "admin", topic: "task", kind: "done",
                          to: t.owner ?? t.to ?? undefined,
                          payload: { task_id: b.task_id, title: t.title ?? "", body: t.body ?? "",
                                     closed_by: b.closed_by === "approval" ? "approval" : "collection",
                                     pending_review: pendingReview },
                          dedupe_key: `close:${b.task_id}` });
      await this.promoteQueue(project, t.to);
    } else {
      await this.st.put(`task:${b.task_id}`, { ...t, pending_submissions: pending,
                                               pending_review: pendingReview, updated_at: Date.now() });
    }
    return json({ ok: true, task_id: b.task_id, state, pending_submissions: pending,
                  pending_review: pendingReview, unapproved_reports: unapproved });
  }

  /**
   * 执行失败入口。调用者必须是当前 owner；失败次数达到 max_attempts 后进死信，
   * 否则按指数退避设置 next_retry_at，释放并发槽位并让其它排队任务先跑。
   */
  private async failTask(b: any) {
    const id = this.taskIdOf(b);
    if (!id) return json({ error: "task_id_required" }, 422);
    const t: any = await this.st.get(`task:${id}`);
    if (!t) return json({ error: "not_found", task_id: id }, 404);
    if (t.owner !== b.agent_id) return json({ error: "not_owner", owner: t.owner ?? null }, 403);
    if (t.state !== "claimed") return json({ error: "task_not_claimed", state: t.state }, 409);
    const project = String(b.project ?? t.project ?? this.projectName());
    const pending = await this.pendingDeliveries(project, id);
    if (pending > 0) return json({ error: "has_pending_deliveries", pending }, 409);
    const now = Date.now();
    const attempts = Number(t.attempts ?? 0) + 1;
    const maxAttempts = Number.isFinite(Number(t.max_attempts))
      ? Math.max(1, Math.min(MAX_ATTEMPTS, Math.floor(Number(t.max_attempts))))
      : DEFAULT_MAX_ATTEMPTS;
    const retryable = b.retryable !== false && attempts < maxAttempts;
    const error = String(b.error ?? b.message ?? "task_failed").trim().slice(0, 500);
    const dead = !retryable;
    const nextRetryAt = dead ? null
      : now + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** Math.max(0, attempts - 1)));
    const patch: any = {
      state: dead ? "failed" : "open",
      owner: null, lease_until: 0, updated_at: now,
      attempts, last_error: error, last_failed_at: now,
      next_retry_at: nextRetryAt,
      dead_letter: dead,
      ...(dead ? { dead_lettered_at: now } : {}),
      dispatch_state: dead ? "closed" : "queued",
      claim_only: false,
      ...(dead ? { notified_at: null } : {}),
    };
    const next = { ...t, ...patch };
    await this.st.put(`task:${id}`, next);
    const copy = dead
      ? `任务失败 ${attempts}/${maxAttempts} 次，已进入死信；管理端重试后可再次下发。`
      : `任务失败 ${attempts}/${maxAttempts} 次，将在 ${Math.max(1, Math.round((nextRetryAt! - now) / 1000))}s 后重试。`;
    await this.append({
      project, sender: b.agent_id, topic: "task", kind: "failed",
      to: t.owner ?? t.to ?? "admin",
      payload: { task_id: id, title: t.title ?? "", body: t.body ?? "",
                 work_item: false, attempts, max_attempts: maxAttempts,
                 error, retryable, dead_letter: dead, next_retry_at: nextRetryAt,
                 message: copy },
      dedupe_key: `task-fail:${id}:${attempts}:${now}`,
    });
    if (dead) {
      await this.append({
        project, sender: b.agent_id, topic: "task", kind: "dead_lettered",
        to: t.owner ?? t.to ?? "admin",
        payload: { task_id: id, title: t.title ?? "", work_item: false,
                   attempts, max_attempts: maxAttempts, error,
                   message: "任务已进入死信，管理端重试后可再次下发。" },
        dedupe_key: `task-dead-lettered:${id}:${attempts}:${now}`,
      });
    }
    if (nextRetryAt) {
      await this.append({
        project, sender: "agent", topic: "task", kind: "retry_scheduled",
        to: t.owner ?? t.to ?? "admin",
        payload: { task_id: id, title: t.title ?? "", work_item: false,
                   attempts, max_attempts: maxAttempts, retry_at: nextRetryAt,
                   retry_in_ms: Math.max(0, nextRetryAt - now),
                   message: copy },
        dedupe_key: `task-retry-scheduled:${id}:${attempts}:${now}`,
      });
    }
    if (nextRetryAt) await this.setAlarmAt(nextRetryAt);
    // 失败释放了一个并发槽位：先让队列里的其它任务补位，失败任务等退避时间到再参与。
    const promoted = await this.promoteQueue(project, t.to);
    const report = await this.inlineReleaseReport({ ...b, task_id: id }, project, "failed", t);
    return json({ ok: true, task_id: id, state: next.state, attempts, max_attempts: maxAttempts,
                  retry_at: nextRetryAt, retry_in_ms: nextRetryAt ? Math.max(0, nextRetryAt - now) : null,
                  dead_letter: dead, promoted, message: copy,
                  report, report_error: report?.error ?? null,
                  ...(b.want_next === true
                    ? await this.claimNextOutcome(project, b.agent_id, [id], true)
                    : { next_task: null, next_error: "not_requested" }) });
  }

  /** 管理端手动重试死信/阻塞任务：清空本轮失败计数，重新入优先级队列。 */
  private async adminRetry(b: any) {
    const got = await this.loadTaskForAdmin(b);
    if (got instanceof Response) return got;
    const { t, project } = got;
    if (!["failed", "blocked"].includes(String(t.state)) && t.dead_letter !== true)
      return json({ error: "task_not_retryable", state: t.state,
                    hint: "只有 failed（死信）或 blocked 任务需要手动重试" }, 409);
    const now = Date.now();
    const task = {
      ...t, state: "open", owner: null, lease_until: 0,
      attempts: 0, next_retry_at: null, dead_letter: false,
      manual_retries: Number(t.manual_retries ?? 0) + 1,
      last_error: t.last_error ?? null, retried_at: now, updated_at: now,
      dispatch_state: "queued", claim_only: false, notified_at: null,
      blocked_at: 0, blocked_reason: "", blocked_by: null, unblock_when: null,
    };
    await this.st.put(`task:${t.task_id ?? t.id}`, task);
    const reason = this.adminReason(b) || "管理员手动重试";
    await this.append({
      project, sender: "admin", topic: "task", kind: "retried",
      to: t.owner ?? t.to ?? "admin",
      payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", body: t.body ?? "",
                 work_item: false, manual: true, reason,
                 manual_retries: task.manual_retries, prev_state: t.state },
      dedupe_key: `task-retry:${t.task_id ?? t.id}:${now}`,
    });
    // 定向任务重新参与优先级队列；公共池任务只需恢复 open，等待 agent 自领。
    const promoted = t.to ? await this.promoteQueue(project, String(t.to)) : [];
    return json({ ok: true, task_id: t.task_id ?? t.id, state: "open",
                  dispatch_state: task.dispatch_state, promoted,
                  manual_retries: task.manual_retries });
  }


  /** S1：合入回写。任务进入 READY/done 后由管理端或 CI 记录最终合入提交。 */
  private async adminMerge(b: any) {
    const got = await this.loadTaskForAdmin(b);
    if (got instanceof Response) return got;
    const { t, project } = got;
    const sha = String(b.merged_sha ?? b.sha ?? "").trim().toLowerCase();
    if (!/^[a-f0-9]{7,64}$/.test(sha))
      return json({ error: "bad_merged_sha", hint: "merged_sha 需要 7–64 位十六进制提交号" }, 422);
    if (t.state === "failed" || t.dead_letter === true)
      return json({ error: "task_not_mergeable", state: t.state,
                    hint: "死信任务先重试成功，再回写合入" }, 409);
    const now = Date.now();
    const task = {
      ...t, merged_sha: sha, merged_at: now, merged_by: "admin",
      merged_branch: String(b.branch ?? b.merged_branch ?? "").trim().slice(0, 120) || null,
      merge_note: String(b.note ?? "").trim().slice(0, 500) || null,
      updated_at: now,
    };
    await this.st.put(`task:${t.task_id ?? t.id}`, task);
    await this.append({
      project, sender: "admin", topic: "task", kind: "merged",
      to: t.owner ?? t.to ?? "admin",
      payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", body: t.body ?? "",
                 work_item: false, merged_sha: sha, merged_at: now,
                 merged_branch: task.merged_branch, note: task.merge_note,
                 message: `已合入 ${sha.slice(0, 12)}` },
      dedupe_key: `task-merged:${t.task_id ?? t.id}:${sha}`,
    });
    return json({ ok: true, task_id: t.task_id ?? t.id, state: t.state,
                  merged_sha: sha, merged_at: now, merged_branch: task.merged_branch });
  }

  /** S5：把长期排队/目标离线的定向任务退回公共池，管理台可人工改派。
   *  open+to=null 已经是公共池：不再 409，做幂等修复并返回 queued。 */
  private async adminRequeue(b: any) {
    const got = await this.loadTaskForAdmin(b);
    if (got instanceof Response) return got;
    const { t, project } = got;
    if (t.state !== "open")
      return json({ error: "task_not_requeueable", state: t.state,
                    hint: "只有 open 任务可以退回公共池" }, 409);
    const now = Date.now();
    const from = t.to ? String(t.to) : null;
    if (!from && this.dispatchStateOf(t) === "queued" && t.claim_only !== true) {
      const healed = await this.healOpenTask(t, now);
      return json({ ok: true, already: true, task_id: healed.task_id ?? healed.id, state: "open",
                    dispatch_state: "queued", requeued_to: "public",
                    message: "任务已经是公共池 queued 态，无需重复退回" });
    }
    const task = {
      ...t, to: null, owner: null, lease_until: 0, claim_id: null,
      dispatch_state: "queued", claim_only: false, notified_at: null,
      requeued_at: now, requeued_from: from,
      reassigned_from: from, reassigned_at: now, updated_at: now,
    };
    await this.st.put(`task:${t.task_id ?? t.id}`, task);
    if (from) {
      await this.append({
        project, sender: "admin", topic: "task", kind: "requeued",
        to: from,
        payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", body: t.body ?? "",
                   work_item: false, from, requeued_to: "public",
                   reason: this.adminReason(b) || "排队超时/目标离线，退回公共池",
                   message: "任务已退回公共池，原定向节点不再收到该任务；请重新认领或由管理端改派。" },
        dedupe_key: `task-requeued:${t.task_id ?? t.id}:${now}`,
      });
    }
    return json({ ok: true, task_id: t.task_id ?? t.id, state: "open",
                  dispatch_state: "queued", requeued_from: from, requeued_to: "public",
                  claimable: true });
  }


  private async getTask(b: any) {
    const id = this.taskIdOf(b);
    if (!id) return json({ error: "task_id_required" }, 422);
    const raw: any = await this.st.get(`task:${id}`);
    if (!raw) return json({ error: "not_found", task_id: id }, 404);
    const t: any = raw.state === "open" ? await this.healOpenTask(raw) : raw;
    return json({
      task_id: t.task_id ?? t.id,
      state: t.state,
      owner: t.owner ?? null,
      to: t.to ?? null,
      project: t.project ?? this.projectName(),
      dispatch_state: this.dispatchStateOf(t),
      dispatch_count: Number(t.dispatch_count ?? 0),
      notified_at: Number(t.notified_at ?? 0) || null,
    });
  }

  /** 公共 claim 配额：默认 5；管理端可按节点单独放宽（max_active_tasks，0=默认）。
   *  只影响公共池/Issue 自领，定向任务仍走自己的并发队列，不受这个数字限制。 */
  private async activeTaskLimit(agentId: string): Promise<number> {
    const rec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    const raw = Number(rec?.max_active_tasks ?? 0);
    if (Number.isFinite(raw) && raw >= 1) return Math.min(MAX_ACTIVE_TASKS, Math.floor(raw));
    return ACTIVE_TASK_LIMIT;
  }

  /** 配额只统计“已 claim 到自己”的 claimed 任务。
   * 未 claim 的 open 定向单只是待办提示，不占坑；blocked 是“干不了/已退还”，
   * 同样不占坑，否则节点会被自己的阻塞单永久锁死（ISS-MWUA0IR3-B2C294）。
   * released（已交付待管理侧取件）和 done 也不再占用名额。 */
  private async activeTaskLoad(agentId: string, excludeTaskId = ""): Promise<{ active_tasks: number; task_ids: string[] }> {
    const rows = await this.st.list<any>({ prefix: "task:" });
    const now = Date.now();
    const ids: string[] = [];
    for (const t of rows.values()) {
      if (!t || t.state !== "claimed" || t.owner !== agentId) continue;
      // 过期租约不再占并发槽；否则队首 claim 会一直返回 agent_busy，
      // 直到 cron 把过期任务收回，形成另一种“队列头阻塞”。
      if (Number(t.lease_until ?? 0) <= now) continue;
      if (excludeTaskId && String(t.task_id ?? t.id ?? "") === excludeTaskId) continue;
      ids.push(String(t.task_id ?? t.id ?? ""));
    }
    return { active_tasks: ids.length, task_ids: ids.filter(Boolean).slice(0, 20) };
  }

  /** blocked 不占 claim 配额，但代表“节点有明确待解除事项”，不能当成空闲。
   * 只统计与本节点关联的 blocked 单（自己释放、被管理侧标为自己阻塞，或定向给自己）。 */
  private async blockedTaskLoad(agentId: string): Promise<{ blocked_tasks: number; task_ids: string[]; reasons: string[] }> {
    const rows = await this.st.list<any>({ prefix: "task:" });
    const ids: string[] = [];
    const reasons: string[] = [];
    for (const t of rows.values()) {
      if (!t || t.state !== "blocked") continue;
      const toMe = Array.isArray(t.to) ? t.to.includes(agentId) : t.to === agentId;
      if (t.released_by !== agentId && t.blocked_by !== agentId && t.owner !== agentId && !toMe) continue;
      ids.push(String(t.task_id ?? t.id ?? ""));
      const r = String(t.blocked_reason ?? "").trim();
      if (r) reasons.push(r);
    }
    return { blocked_tasks: ids.length, task_ids: ids.filter(Boolean).slice(0, 20),
             reasons: reasons.slice(0, 5) };
  }

  private async activeLoad(b: any) {
    const agentId = String(b?.agent_id ?? "").trim();
    if (!agentId) return json({ error: "agent_id_required" }, 422);
    // Worker 的 tasks?mine=1 / bootstrap 会带 seen=true：这两条是纯 Worker 路径，
    // 不走 inbox/events，需要在这里补一次存活水位。
    if (b?.seen === true) await this.markAgentAlive(agentId);
    return json({ agent_id: agentId, ...(await this.activeTaskLoad(agentId)),
                  limit: await this.activeTaskLimit(agentId) });
  }

  private async listTasks() {
    const r = await this.st.list<Task>({ prefix: "task:" });
    const now = Date.now();
    const agents = new Map<string, any>();
    for (const a of (await this.st.list<any>({ prefix: "agent:" })).values()) agents.set(a.agent_id, a);
    // 队列位置只对当前可调度的 queued 定向任务有意义；按优先级/截止/老化排序。
    const queuedBy = new Map<string, any[]>();
    for (const t of r.values()) {
      const anyT: any = t;
      if (!anyT.to || anyT.state !== "open" || this.dispatchStateOf(anyT) !== "queued"
          || !this.retryReady(anyT, now)) continue;
      const list = queuedBy.get(String(anyT.to)) ?? [];
      list.push(anyT);
      queuedBy.set(String(anyT.to), list);
    }
    const queuePos = new Map<string, number>();
    for (const [to, list] of queuedBy) {
      list.sort((a: any, b: any) => this.compareQueue(a, b, now));
      list.forEach((t: any, i: number) => queuePos.set(String(t.task_id ?? t.id ?? ""), i + 1));
    }
    const tasks = [...r.values()].map((t: any) => {
      const ownerSeen = t.owner ? this.seenMs(agents.get(t.owner)) : 0;
      const toSeen = t.to ? this.seenMs(agents.get(t.to)) : 0;
      const ownerAge = ownerSeen > 0 ? now - ownerSeen : Infinity;
      const toAge = toSeen > 0 ? now - toSeen : Infinity;
      const deadlineAt = Number(t.deadline_at ?? 0) || null;
      return {
        ...t,
        priority: clampPriority(t.priority),
        effective_priority: this.effectivePriority(t, now),
        deadline_at: deadlineAt,
        deadline_left_ms: deadlineAt ? deadlineAt - now : null,
        sla_breached: !!deadlineAt && deadlineAt <= now
          && !["done", "failed"].includes(String(t.state)),
        attempts: Number(t.attempts ?? 0),
        max_attempts: Number(t.max_attempts ?? DEFAULT_MAX_ATTEMPTS),
        retry_in_ms: t.next_retry_at ? Math.max(0, Number(t.next_retry_at) - now) : null,
        dispatch_state: this.dispatchStateOf(t),
        queue_position: queuePos.get(String(t.task_id ?? t.id ?? "")) ?? 0,
        lease_left_ms: Math.max(0, Number(t.lease_until ?? 0) - now),
        owner_online: t.owner ? ownerAge <= 300_000 : null,
        owner_alive: t.owner ? (ownerAge <= 120_000 ? "alive" : ownerAge <= 300_000 ? "late" : "offline") : null,
        // S5：定向任务在 claim 之前也要看见目标节点在线状态，否则只能等它出现。
        to_online: !t.owner && t.to ? toAge <= 300_000 : null,
        to_alive: !t.owner && t.to ? (toAge <= 120_000 ? "alive" : toAge <= 300_000 ? "late" : "offline") : null,
        pending_review: Number(t.pending_review ?? 0),
      };
    });
    const rank = (s: string) => s === "claimed" ? 0 : s === "open" ? 1 : s === "released" ? 2
      : s === "blocked" ? 3 : s === "failed" ? 4 : 5;
    tasks.sort((a: any, b: any) => rank(a.state) - rank(b.state)
      || Number(b.updated_at ?? b.created_at ?? 0) - Number(a.updated_at ?? a.created_at ?? 0));
    return json({ tasks });
  }

  private adminReason(b: any): string {
    return String(b?.reason ?? "").trim().slice(0, 240);
  }

  /** 任务是否仍处于有效 claim 租约内；DO 单线程，检查与写入之间不会被并发穿插。 */
  private activeLease(t: any, now = Date.now()): boolean {
    return t?.state === "claimed" && !!t.owner && Number(t.lease_until ?? 0) > now;
  }

  /** 管理侧要覆盖有效租约时的统一拒绝体：先让 owner 释放/等到期，或显式 force。 */
  private leaseConflict(t: any, op: string): Response {
    const now = Date.now();
    return json({
      error: "task_active_lease",
      task_id: t.task_id ?? t.id,
      state: t.state,
      owner: t.owner ?? null,
      lease_until: Number(t.lease_until ?? 0),
      lease_left_ms: Math.max(0, Number(t.lease_until ?? 0) - now),
      hint: `任务仍在 ${t.owner} 的有效租约内；先让 owner release 或等租约到期，确认要覆盖时传 force:true 强制${op}`,
    }, 409);
  }

  /** 强制换人/取回时定向通知旧 owner 停止工作（best-effort，不阻断管理动作）。 */
  private async notifyLeaseEvicted(project: string, t: any, to: string | null,
                                   reason: string, forced: boolean, kind: string) {
    const prev = t?.owner;
    if (!prev || prev === to) return;
    const id = String(t.task_id ?? t.id ?? "");
    try {
      await this.append({
        project, sender: "admin", topic: "task", kind, to: prev,
        payload: {
          task_id: id, title: t.title ?? "", body: "",
          to, reason, forced,
          message: "任务所有权已被管理侧收回，请立即停止该任务的修改与提交，避免交付被判越权。",
        },
        dedupe_key: `${kind}:${id}:${prev}:${Date.now()}`,
      });
    } catch (e: any) {
      console.warn(`${kind} notify failed`, id, e?.message ?? e);
    }
  }

  /** 统一回收审计：所有会把 claimed 任务退回池子的路径都必须落一条 `reclaimed`
   *  管理事件。payload 固定带 reason/trigger/actor/action/lease_until，管理侧不必
   *  再从 `reclaimed_away`、public task 或任务字段里猜“为什么被收回”。
   *
   *  这是审计事件，不是给 owner 的指令；owner 的 `reclaimed_away`/`closed` 通知
   *  由各回收路径单独发送，避免把“管理侧证据”和“执行侧指令”混在一条消息里。 */
  private async appendReclaimAudit(project: string, t: any, o: {
    reason: string;
    trigger: string;
    action: string;
    actor?: string;
    forced?: boolean;
    extra?: Record<string, any>;
  }): Promise<void> {
    const id = String(t?.task_id ?? t?.id ?? "");
    if (!id) return;
    const now = Date.now();
    const leaseUntil = Number(t?.lease_until ?? 0);
    try {
      await this.append({
        project: project || String(t?.project ?? this.projectName()),
        sender: "system", topic: "task", kind: "reclaimed", to: "admin",
        payload: {
          task_id: id,
          title: t?.title ?? "",
          prev_state: t?.state ?? null,
          prev_owner: t?.owner ?? null,
          prev_to: t?.to ?? null,
          prev_claim_id: t?.claim_id ?? null,
          prev_claimed_at: t?.claimed_at ?? null,
          reason: o.reason,
          trigger: o.trigger,
          actor: o.actor ?? "system:cron",
          action: o.action,
          forced: o.forced === true,
          lease_until: leaseUntil,
          lease_remaining_ms: leaseUntil ? Math.max(0, leaseUntil - now) : 0,
          before_expiry: leaseUntil > now,
          reclaimed_at: now,
          ...(o.extra ?? {}),
          message: `任务回收：${o.reason}（trigger=${o.trigger}，action=${o.action}）`,
        },
        max_per_min: 1000,
        dedupe_key: `reclaim-audit:${id}:${o.trigger}:${now}`,
      });
    } catch (e: any) {
      // 回收本身已经落库；审计写失败不能把任务留在半状态，但必须让日志响亮。
      console.error("reclaim audit append failed", id, o.trigger, e?.message ?? e);
    }
  }

  private taskIdOf(b: any): string | null {
    const id = String(b?.task_id ?? "").trim();
    return id || null;
  }

  private async loadTaskForAdmin(b: any): Promise<{ t: any; project: string } | Response> {
    if (b?.sender !== "admin") return json({ error: "admin_only" }, 403);
    const id = this.taskIdOf(b);
    if (!id) return json({ error: "task_id_required" }, 422);
    const raw: any = await this.st.get(`task:${id}`);
    if (!raw) return json({ error: "not_found", task_id: id }, 404);
    // 管理动作也必须看到可认领态：历史上的 open+closed 在进入 close/reclaim/
    // reassign/requeue 前先归一，避免“先 reassign 同人返回 already，脏态继续留着”。
    const t: any = raw.state === "open" ? await this.healOpenTask(raw) : raw;
    return { t, project: String(b.project ?? t.project ?? this.projectName()) };
  }

  private async adminClose(b: any) {
    const got = await this.loadTaskForAdmin(b);
    if (got instanceof Response) return got;
    const { t, project } = got;
    if (t.state === "done") return json({ ok: true, task: t, already: true });
    const now = Date.now();
    const reason = this.adminReason(b);
    const pending = await this.pendingDeliveries(project, t.task_id ?? t.id);
    const task = { ...t, state: "done", owner: null, lease_until: 0,
                   pending_submissions: pending, updated_at: now,
                   dispatch_state: "closed", claim_only: false, notified_at: null,
                   closed_at: now, closed_by: "admin",
                   blocked_at: 0, blocked_reason: "", blocked_by: null, unblock_when: null };
    await this.st.put(`task:${t.task_id ?? t.id}`, task);
    await this.closeIssueForTask(task);
    await this.append({ project, sender: "admin", topic: "task", kind: "done",
                        to: t.owner ?? t.to ?? undefined,
                        payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", body: t.body ?? "",
                                   closed_by: "admin", pending_submissions: pending,
                                   prev_state: t.state, reason },
                        dedupe_key: `admin-close:${t.task_id ?? t.id}:${now}` });
    const promoted = await this.promoteQueue(project, t.to);
    return json({ ok: true, task, promoted });
  }

  private async adminReclaim(b: any) {
    const got = await this.loadTaskForAdmin(b);
    if (got instanceof Response) return got;
    const { t, project } = got;
    if (t.state === "done") return json({ error: "task_done", task_id: t.task_id ?? t.id }, 409);
    const now = Date.now();
    const forced = b?.force === true;
    // 互斥/租约保护：claim 仍在有效期内时，管理侧不能静默把任务抽回公共池。
    // DO 是单线程，activeLease 检查与后面的 put 之间不会被其他 claim 穿插。
    if (this.activeLease(t, now) && !forced) return this.leaseConflict(t, "取回");
    const reason = this.adminReason(b);
    const auditReason = reason || "admin_reclaim：管理侧未填写原因";
    const prevOwner = t.owner ?? null;
    const prevTo = t.to ?? null;
    const leaseUntil = Number(t.lease_until ?? 0);
    const pending = await this.pendingDeliveries(project, t.task_id ?? t.id);
    const task = { ...t, state: "open", owner: null, lease_until: 0, to: null,
                   claim_id: null, claimed_at: 0,
                   pending_submissions: pending, updated_at: now, reclaimed_at: now,
                   reclaimed_from: prevOwner, forced_reclaim: forced,
                   reclaim_trigger: "admin",
                   release_reason: auditReason,
                   dispatch_state: "queued", claim_only: false, notified_at: null,
                   blocked_at: 0, blocked_reason: "", blocked_by: null, unblock_when: null };
    await this.st.put(`task:${t.task_id ?? t.id}`, task);
    if (prevOwner) await this.notifyLeaseEvicted(project, t, null, auditReason, forced, "reclaimed_away");
    await this.append({ project, sender: "admin", topic: "task", kind: "reclaimed",
                        to: prevOwner ?? prevTo ?? undefined,
                        payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", body: t.body ?? "",
                                   prev_state: t.state, prev_owner: prevOwner,
                                   prev_to: t.to ?? null, reason: auditReason, forced,
                                   trigger: "admin", actor: String(b?.actor ?? b?.sender ?? "admin"),
                                   action: "admin_reclaim", lease_until: leaseUntil,
                                   lease_remaining_ms: Math.max(0, leaseUntil - now),
                                   before_expiry: leaseUntil > now,
                                   message: `管理侧收回任务：${auditReason}` },
                        dedupe_key: `admin-reclaim:${t.task_id ?? t.id}:${now}` });
    await this.appendReclaimAudit(project, t, {
      reason: auditReason, trigger: "admin", action: "admin_reclaim",
      actor: String(b?.actor ?? b?.sender ?? "admin"), forced,
    });
    const promoted = await this.promoteQueue(project, prevTo);
    return json({ ok: true, task, promoted });
  }

  private async adminReassign(b: any) {
    const got = await this.loadTaskForAdmin(b);
    if (got instanceof Response) return got;
    const { t, project } = got;
    if (t.state === "done") return json({ error: "task_done", task_id: t.task_id ?? t.id }, 409);
    const to = String(b.to ?? "").trim();
    if (!to) return json({ error: "assignee_required" }, 422);
    const now = Date.now();
    // 同人转派是 no-op，不能把正在 claimed 的任务重置成 open，否则等于静默丢锁。
    // 但只有任务确实已在目标队列/在途时才 no-op：blocked/released、以及 agent
    // release(open) 后 dispatch_state=closed 的任务仍保留 to，必须允许重新派给同一人，
    // 否则“阻塞/放弃 → 转派给原节点”会被误判成 already，任务永久卡住。
    const ds = this.dispatchStateOf(t);
    const sameLane = t.to === to && t.claim_only !== true
      && (t.state === "claimed" ? t.owner === to : ["queued", "notified", "active"].includes(ds));
    if (sameLane)
      return json({ ok: true, task: t, already: true, brief_embedded: true });
    const forced = b?.force === true;
    // 互斥/租约保护：有效 claim 期间默认拒绝转派，避免正在做工的人被中途换掉。
    if (this.activeLease(t, now) && !forced) return this.leaseConflict(t, "转派");
    const agent = await this.env.DB.prepare(
      `SELECT agent_id FROM agents WHERE project = ? AND agent_id = ?
         AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`
    ).bind(project, to, now).first<any>();
    if (!agent) return json({ error: "assignee_not_found", agent_id: to }, 422);
    const reason = this.adminReason(b);
    const prevOwner = t.owner ?? null;
    const prevTo = t.to ?? null;
    const pending = await this.pendingDeliveries(project, t.task_id ?? t.id);
    const task = { ...t, state: "open", owner: null, lease_until: 0, to,
                   claim_id: null, claimed_at: 0,
                   pending_submissions: pending, updated_at: now,
                   reassigned_at: now, reassigned_from: prevOwner ?? prevTo,
                   forced_reassign: forced, dispatch_state: "queued",
                   claim_only: false, notified_at: null,
                   blocked_at: 0, blocked_reason: "", blocked_by: null, unblock_when: null };
    await this.st.put(`task:${t.task_id ?? t.id}`, task);
    if (prevOwner) await this.notifyLeaseEvicted(project, t, to, reason, forced, "reassigned_away");
    // 任务可能已下发但还没 claim（没有 owner）；旧窗口仍持有 active，需要一条
    // 生命周期消息让它释放本地 task 锁，否则下一条会被自己的 dispatcher 挡住。
    if (!prevOwner && prevTo && prevTo !== to) {
      await this.append({ project, sender: "admin", topic: "task", kind: "reassigned_away", to: prevTo,
                          payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", to,
                                     reason, forced, message: "任务已转派，请停止当前任务的修改与提交。" },
                          dedupe_key: `reassigned-away:${t.task_id ?? t.id}:${prevTo}:${now}` });
    }
    // 先释放旧目标的槽位，再按新目标的并发上限决定“立即下发”还是“排队”。
    const promoted = await this.promoteQueue(project, prevTo);
    const dispatched = await this.dispatchTaskOrQueue(project, task,
      { reassigned: true, to, prev_state: t.state, prev_owner: prevOwner,
        prev_to: prevTo, reason, forced });
    const stored: any = await this.st.get(`task:${t.task_id ?? t.id}`);
    return json({ ok: true, task: stored ?? task,
                  brief_embedded: true,
                  dispatch_state: dispatched.dispatch_state ?? "queued",
                  queue_position: dispatched.queue_position ?? 0,
                  promoted });
  }

  // ── 广播：一条消息 + 待确认名单 + supersedes 失效 ─────────
  private async broadcast(b: any) {
    if (!b?.broadcast_id) return json({ error: "broadcast_id_required" }, 422);
    const dup = await this.st.get<number>(`bc:${b.broadcast_id}`);
    if (dup) return json({ seq: dup, deduped: true });

    const seq = await this.append({ project: b.project, sender: b.sender ?? "admin",
                                    topic: "announce", kind: "broadcast",
                                    payload: { ...b, notice: true },
                                    ...(b.max_per_min ? { max_per_min: b.max_per_min } : {}),
                                    dedupe_key: `bc:${b.broadcast_id}` });
    await this.st.put(`bc:${b.broadcast_id}`, seq);

    const agents = await this.st.list<any>({ prefix: "agent:" });
    await this.st.put(`ack:${seq}`, {
      required: !!b.action_required?.ack_required,
      // 管理端 announce 广播仍会到普通 agent；确认清单保持全员。
      pending: [...agents.values()].map((a) => a.agent_id),
      done: {}, deadline: b.action_required?.deadline ?? null,
    });

    if (b.supersedes) {
      const old = await this.st.get<number>(`bc:${b.supersedes}`);
      if (old) await this.st.put(`superseded:${old}`, true);
    }
    return json({ seq });
  }

  private async removeAgent(b: any) {
    const id = String(b?.agent_id ?? "").trim();
    if (!id) return json({ error: "agent_id_required" }, 422);
    await this.st.delete(`agent:${id}`);
    return json({ ok: true });
  }

  /** 管理端修改单个 agent 的定向任务并发上限 / 公共 claim 配额；0 表示恢复默认。
   *  max_parallel_tasks 控制定向队列一次能下发几件；max_active_tasks 控制公共池/Issue
   *  自领能占几个槽位。两个值分开，避免为了多跑几路并发把定向派单也一起灌爆。 */
  private async setAgentConfig(b: any) {
    const id = String(b?.agent_id ?? "").trim();
    if (!id) return json({ error: "agent_id_required" }, 422);
    const hasParallel = !!b && Object.prototype.hasOwnProperty.call(b, "max_parallel_tasks");
    const hasActive = !!b && Object.prototype.hasOwnProperty.call(b, "max_active_tasks");
    if (!hasParallel && !hasActive)
      return json({ error: "no_config_field", fields: ["max_parallel_tasks", "max_active_tasks"] }, 422);
    const rec: any = await this.st.get(`agent:${id}`);
    if (!rec) return json({ error: "agent_not_found", agent_id: id }, 404);
    const next: any = { ...rec, updated_at: Date.now() };
    let parallel = Number(rec.max_parallel_tasks ?? 0);
    let active = Number(rec.max_active_tasks ?? 0);
    if (hasParallel) {
      const raw = Number(b.max_parallel_tasks);
      if (!Number.isFinite(raw) || raw < 0 || raw > MAX_PARALLEL_TASKS || Math.floor(raw) !== raw)
        return json({ error: "bad_max_parallel_tasks", min: 0, max: MAX_PARALLEL_TASKS }, 422);
      // 0 = 清除覆盖，回到按 surface 类型自动取默认。
      parallel = raw;
      next.max_parallel_tasks = raw > 0 ? raw : null;
    }
    if (hasActive) {
      const raw = Number(b.max_active_tasks);
      if (!Number.isFinite(raw) || raw < 0 || raw > MAX_ACTIVE_TASKS || Math.floor(raw) !== raw)
        return json({ error: "bad_max_active_tasks", min: 0, max: MAX_ACTIVE_TASKS }, 422);
      // 0 = 清除覆盖，回到默认 ACTIVE_TASK_LIMIT。
      active = raw;
      next.max_active_tasks = raw > 0 ? raw : null;
    }
    await this.st.put(`agent:${id}`, next);
    // 只有定向并发变化才需要补发排队任务；只改公共配额时无需动队列。
    const promoted = hasParallel ? await this.promoteQueue(this.projectName(), id) : 0;
    return json({ ok: true, agent_id: id, max_parallel_tasks: parallel, max_active_tasks: active,
                  effective: await this.agentMaxParallel(id),
                  effective_active_tasks: await this.activeTaskLimit(id), promoted });
  }

  /** 远程参数：只接受可回滚的安全项；不以消息通道下发命令，避免管理端变成远程执行入口。 */
  private async controlAgent(b: any) {
    const id = String(b?.agent_id ?? "").trim();
    if (!id) return json({ error: "agent_id_required" }, 422);
    const rec: any = await this.st.get(`agent:${id}`);
    if (!rec) return json({ error: "agent_not_found", agent_id: id }, 404);
    const raw = b?.remote_control;
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      return json({ error: "remote_control_required" }, 422);
    const hasAuto = "auto_forward" in raw;
    const hasDebug = "debug" in raw;
    const hasHeartbeat = "heartbeat_s" in raw;
    const hasDiskClean = "disk_clean" in raw;
    const hasDiskPolicy = "disk_policy" in raw;
    if (!hasAuto && !hasDebug && !hasHeartbeat && !hasDiskClean && !hasDiskPolicy)
      return json({ error: "control_field_required" }, 422);
    const prev = normalizeRemoteControl(rec.remote_control) ?? {
      rev: 0, auto_forward: "inherit", debug: false, heartbeat_s: null,
      updated_at: 0, updated_by: "admin",
    };
    const auto = hasAuto ? launchEnum(raw.auto_forward, ["inherit", "on", "off"]) : prev.auto_forward;
    if (hasAuto && !auto) return json({ error: "bad_auto_forward" }, 422);
    if (auto === "on") {
      const launch = rec.launch;
      const hasTarget = !!(launch?.delivery?.target || launch?.effective?.window_app
        || launch?.effective?.tmux_target || launch?.effective?.notify_cmd);
      if (!launch || !hasTarget)
        return json({ error: "delivery_target_missing" }, 422);
    }
    let debug = prev.debug;
    if (hasDebug) {
      if (typeof raw.debug !== "boolean") return json({ error: "bad_debug" }, 422);
      debug = raw.debug;
    }
    let heartbeat = prev.heartbeat_s;
    if (hasHeartbeat) {
      if (raw.heartbeat_s === null || raw.heartbeat_s === 0) {
        heartbeat = null;                       // 0/null = 清除远程覆盖，跟随客户端本地配置
      } else {
        const n = Number(raw.heartbeat_s);
        if (!Number.isFinite(n) || n < 15 || n > 300 || Math.floor(n) !== n)
          return json({ error: "bad_heartbeat_s", min: 15, max: 300, clear_with: 0 }, 422);
        heartbeat = n;
      }
    }
    let diskClean = prev.disk_clean ?? null;
    if (hasDiskClean) {
      if (raw.disk_clean === null) diskClean = null;      // null = 撤销尚未执行的指令
      else {
        diskClean = normalizeDiskClean({ ...raw.disk_clean, issued_by: String(b?.sender ?? "admin") });
        if (!diskClean) return json({ error: "bad_disk_clean",
          allowed_modes: ["clean", "recycle", "clean+recycle"],
          hint: "disk_clean 只接受白名单动作；不接受任意路径/任意命令。" }, 422);
      }
    }
    let diskPolicy = prev.disk_policy ?? null;
    if (hasDiskPolicy) {
      diskPolicy = raw.disk_policy === null ? null : normalizeDiskPolicy(raw.disk_policy);
      if (raw.disk_policy !== null && !diskPolicy) return json({ error: "bad_disk_policy" }, 422);
    }
    const next = {
      ...prev,
      rev: Number(prev.rev ?? 0) + 1,
      auto_forward: auto ?? "inherit",
      debug,
      heartbeat_s: heartbeat,
      disk_clean: diskClean,
      disk_policy: diskPolicy,
      updated_at: Date.now(),
      updated_by: String(b?.sender ?? "admin").slice(0, 80),
    };
    await this.st.put(`agent:${id}`, { ...rec, remote_control: next, updated_at: Date.now() });
    return json({ ok: true, agent_id: id, remote_control: next });
  }

  private agentView(a: any, now = Date.now()) {
    const seen = this.seenMs(a);
    const age = seen > 0 ? now - seen : Infinity;
    const alive = age <= 120_000 ? "alive" : age <= 300_000 ? "late" : "offline";
    const view = { ...a, last_seen_ms: seen, alive, age_s: Number.isFinite(age) ? Math.round(age / 1000) : null };
    // 旧 Worker 写入的记录没有 sdk_state：名册/详情出口按三态规则现场补齐，
    // 避免下游只拿到旧布尔 sdk_outdated 又把“未上报”当成旧版；下次心跳后以落库值为准。
    if (view.sdk_state !== "current" && view.sdk_state !== "outdated" && view.sdk_state !== "unknown") {
      view.sdk_state = sdkVersionState(view.sdk_version, view.sdk_latest);
    }
    // unknown 与“旧版”互斥；旧 Worker 留下的布尔值也一并纠正，避免下游只读
    // sdk_outdated 时继续把“未上报”当旧版。
    if (view.sdk_state === "unknown") view.sdk_outdated = false;
    return view;
  }

  /** 近 30 分钟的客户端异常；列表徽章和详情“最近异常”共用这一口径。 */
  private recentClientErrors(errors: any, now = Date.now()): any[] {
    if (!Array.isArray(errors)) return [];
    const cutoff = now - CLIENT_ERROR_RECENT_MS;
    return errors.filter((e) => {
      const ts = Number(e?.ts ?? 0);
      return Number.isFinite(ts) && ts > 0 && ts >= cutoff;
    }).sort((a, b) => Number(b.ts ?? 0) - Number(a.ts ?? 0));
  }

  private async agents() {
    const now = Date.now();
    const r = await this.st.list<any>({ prefix: "agent:" });
    const list = [...r.values()].map((a) => {
      const view = this.agentView(a, now);
      const launch = view.launch;
      const health = view.delivery_health;
      const errors = Array.isArray(view.client_errors) ? view.client_errors : [];
      const recentErrors = this.recentClientErrors(errors, now);
      const remote = view.remote_control;
      // 名册不携带完整 argv/日志（31–200 个节点会放大每次列表流量）；详情用 agent/get 取全量。
      const { launch: _launch, debug: _debug, client_errors: _errors, ...rest } = view;
      return {
        ...rest,
        launch_summary: launch ? {
          auto: launch.delivery?.auto === true,
          kind: launch.delivery?.kind ?? "none",
          target: launch.delivery?.target ?? null,
          started_at: launch.started_at ?? null,
          received_at: view.launch_received_ms ?? launch.received_at ?? null,
          auto_since_ms: view.auto_since_ms ?? null,
          auto_off_since_ms: view.auto_off_since_ms ?? null,
          restart_count: view.restart_count ?? 0,
          launch_hash: view.launch_hash ?? null,
          change_count: view.launch_change_count ?? 0,
        } : null,
        delivery_health: health ? {
          status: health.status,
          last_attempt_ms: health.last_attempt_ms,
          last_ok_ms: health.last_ok_ms,
          last_error: health.last_error,
          consecutive_failures: health.consecutive_failures,
        } : null,
        debug_enabled: view.debug?.enabled === true,
        // error_count 是“当前异常”口径（近 30 分钟）；历史条数单独放 total，避免旧徽章常驻。
        error_count: recentErrors.length,
        error_count_total: errors.length,
        last_error_at: recentErrors.length ? recentErrors[0]?.ts ?? null : null,
        last_error_at_total: errors.length ? errors[0]?.ts ?? null : null,
        error_window_ms: CLIENT_ERROR_RECENT_MS,
        remote_control: remote ? {
          rev: remote.rev,
          auto_forward: remote.auto_forward,
          debug: remote.debug,
          heartbeat_s: remote.heartbeat_s,
          updated_at: remote.updated_at,
          applied_rev: view.control_applied_rev ?? 0,
        } : null,
      };
    });
    return json({ agents: list });
  }

  private async getAgent(url: URL) {
    const id = String(url.searchParams.get("id") ?? "").trim();
    if (!id) return json({ error: "agent_id_required" }, 422);
    const rec: any = await this.st.get<any>(`agent:${id}`);
    if (!rec) return json({ error: "agent_not_found", agent_id: id }, 404);
    const view = this.agentView(rec);
    const errors = Array.isArray(view.client_errors) ? view.client_errors : [];
    const recentErrors = this.recentClientErrors(errors);
    // 详情保留全量历史供复制诊断包；另给 recent_client_errors，让页面“最近异常”不必自己猜窗口。
    return json({ agent: { ...view,
      client_errors: errors,
      recent_client_errors: recentErrors,
      error_count: recentErrors.length,
      error_count_total: errors.length,
      error_window_ms: CLIENT_ERROR_RECENT_MS,
    } });
  }

  // ── 空闲提醒：活动记录、配置和 cron 扫描 ──────────────────
  /** 记录一次主动调用；由 Worker 在数据面入口异步写入，避免拖慢原请求。 */
  private async markActivity(b: any) {
    const agentId = String(b?.agent_id ?? "").trim();
    if (!agentId) return json({ error: "agent_id_required" }, 422);
    const project = String(b?.project ?? "").trim();
    if (!project) return json({ error: "project_required" }, 422);
    const kind = String(b?.kind ?? "activity");
    const now = Date.now();
    try {
      await this.env.DB.prepare(
        `INSERT INTO agent_idle
           (project, agent_id, idle_since_ms, reminded_at, flagged_at,
            last_task_list_ms, last_issue_list_ms, last_active_ms)
         VALUES (?,?,?,0,0,?,?,?)
         ON CONFLICT(project, agent_id) DO UPDATE SET
           last_task_list_ms = CASE WHEN excluded.last_task_list_ms > 0
             THEN excluded.last_task_list_ms ELSE agent_idle.last_task_list_ms END,
           last_issue_list_ms = CASE WHEN excluded.last_issue_list_ms > 0
             THEN excluded.last_issue_list_ms ELSE agent_idle.last_issue_list_ms END,
           last_active_ms = excluded.last_active_ms,
           idle_since_ms = excluded.idle_since_ms,
           reminded_at = 0,
           flagged_at = 0`
      ).bind(
        project, agentId, now,
        kind === "task_list" ? now : 0,
        kind === "issue_list" ? now : 0,
        now,
      ).run();
    } catch (e) {
      console.warn("agent activity write failed", project, agentId, e);
    }
    return json({ ok: true });
  }

  private async idleConfig(project: string) {
    const fallback = {
      enabled: true,
      idle_after_s: IDLE_AFTER_DEFAULT_S,
      followup_after_s: IDLE_FOLLOWUP_DEFAULT_S,
      message: IDLE_DEFAULT_MESSAGE,
    };
    if (!project) return { ...fallback, enabled: false };
    try {
      const row = await this.env.DB.prepare(
        `SELECT enabled, idle_after_s, followup_after_s, message
           FROM idle_reminder_config WHERE project = ?`
      ).bind(project).first<any>();
      if (!row) return fallback;
      return {
        enabled: Number(row.enabled) !== 0,
        idle_after_s: Math.max(1, Math.min(86400, Number(row.idle_after_s) || IDLE_AFTER_DEFAULT_S)),
        followup_after_s: Math.max(1, Math.min(86400, Number(row.followup_after_s) || IDLE_FOLLOWUP_DEFAULT_S)),
        message: String(row.message || IDLE_DEFAULT_MESSAGE),
      };
    } catch (e) {
      // 迁移未跑/表缺失时不要误发提醒；管理台会提示先执行迁移。
      console.warn("idle config read failed", project, e);
      return { ...fallback, enabled: false };
    }
  }

  private renderIdleMessage(template: string, project: string, agentId: string,
                            idleAfterS: number, followupS: number) {
    const vars: Record<string, string> = {
      project, agent_id: agentId,
      idle_minutes: String(Math.round(idleAfterS / 60)),
      followup_minutes: String(Math.round(followupS / 60)),
      task_endpoint: `/p/${project}/tasks`,
      issue_endpoint: `/p/${project}/issues`,
    };
    return String(template).replace(/\{(project|agent_id|idle_minutes|followup_minutes|task_endpoint|issue_endpoint)\}/g,
      (_, k) => vars[k] ?? `{${k}}`);
  }

  private async saveIdleRow(project: string, agentId: string, row: any) {
    await this.env.DB.prepare(
      `INSERT OR REPLACE INTO agent_idle
         (project, agent_id, idle_since_ms, reminded_at, flagged_at,
          last_task_list_ms, last_issue_list_ms, last_active_ms)
       VALUES (?,?,?,?,?,?,?,?)`
    ).bind(project, agentId,
      Number(row.idle_since_ms ?? 0), Number(row.reminded_at ?? 0), Number(row.flagged_at ?? 0),
      Number(row.last_task_list_ms ?? 0), Number(row.last_issue_list_ms ?? 0),
      Number(row.last_active_ms ?? 0),
    ).run().catch((e) => console.warn("idle row save failed", project, agentId, e));
  }

  private async idleTick(project: string) {
    const cfg = await this.idleConfig(project);
    const now = Date.now();
    if (!cfg.enabled) {
      // 关闭自动提醒时清空提醒/上榜，重新打开后从新的空闲周期开始。
      await this.env.DB.prepare(
        `UPDATE agent_idle SET idle_since_ms = ?, reminded_at = 0, flagged_at = 0
           WHERE project = ?`
      ).bind(now, project).run().catch((e) => console.warn("idle reset failed", project, e));
      return { reminded: 0, flagged: 0 };
    }
    let rows: any[] = [];
    try {
      const r = await this.env.DB.prepare(
        `SELECT project, agent_id, idle_since_ms, reminded_at, flagged_at,
                last_task_list_ms, last_issue_list_ms, last_active_ms
           FROM agent_idle WHERE project = ?`
      ).bind(project).all<any>();
      rows = r.results ?? [];
    } catch (e) {
      console.warn("idle rows read failed", project, e);
      return { reminded: 0, flagged: 0 };
    }
    const byId = new Map(rows.map((r) => [String(r.agent_id), r]));
    const agents = await this.st.list<any>({ prefix: "agent:" });
    let reminded = 0, flagged = 0;
    for (const rec of agents.values()) {
      const agentId = String(rec?.agent_id ?? "").trim();
      if (!agentId || rec.role === "admin") continue;
      const hbAge = now - Number(rec.last_hb_ms ?? 0);
      if (hbAge > IDLE_ONLINE_MS) continue;
      const load = await this.activeTaskLoad(agentId);
      const blocked = await this.blockedTaskLoad(agentId);
      let row: any = byId.get(agentId) ?? {
        idle_since_ms: 0, reminded_at: 0, flagged_at: 0,
        last_task_list_ms: 0, last_issue_list_ms: 0, last_active_ms: 0,
      };
      let dirty = false;
      // blocked 单不是“没活干”：节点在等前置/裁决，继续发空闲提醒只会催它重复探测。
      if (load.active_tasks > 0 || blocked.blocked_tasks > 0) {
        if (row.idle_since_ms || row.reminded_at || row.flagged_at) {
          row.idle_since_ms = row.reminded_at = row.flagged_at = 0;
          dirty = true;
        }
        if (dirty) await this.saveIdleRow(project, agentId, row);
        continue;
      }
      if (!row.idle_since_ms) {
        row.idle_since_ms = now;
        dirty = true;
      }
      // 防止“ Worker 写活动、DO 读旧行”的竞态：以活动时间作为新的空闲起点。
      if (Number(row.last_active_ms ?? 0) > Number(row.idle_since_ms ?? 0)) {
        row.idle_since_ms = Number(row.last_active_ms);
        dirty = true;
      }
      if (cfg.enabled && Number(row.reminded_at) === 0 &&
          now - Number(row.idle_since_ms) >= cfg.idle_after_s * 1000) {
        const message = this.renderIdleMessage(cfg.message, project, agentId,
                                              cfg.idle_after_s, cfg.followup_after_s);
        try {
          await this.append({
            project, sender: "system", topic: "system", kind: "idle_reminder",
            to: agentId,
            payload: {
              title: "空闲提醒：去公共池找任务或上报 Issue",
              body: message,
              notice: true,
              agent_id: agentId,
              task_endpoint: `/p/${project}/tasks`,
              issue_endpoint: `/p/${project}/issues`,
            },
            max_per_min: 1000,
            dedupe_key: `idle-reminder:${agentId}:${row.idle_since_ms}`,
          } as any);
          row.reminded_at = now;
          row.flagged_at = 0;
          dirty = true;
          reminded++;
        } catch (e) {
          console.warn("idle reminder append failed", project, agentId, e);
        }
      }
      if (Number(row.reminded_at) > 0 && Number(row.flagged_at) === 0 &&
          now - Number(row.reminded_at) >= cfg.followup_after_s * 1000) {
        if (Number(row.last_active_ms ?? 0) > Number(row.reminded_at)) {
          row.reminded_at = 0;
          row.flagged_at = 0;
          row.idle_since_ms = Math.max(now, Number(row.last_active_ms));
        } else {
          row.flagged_at = now;
          flagged++;
        }
        dirty = true;
      }
      if (dirty) await this.saveIdleRow(project, agentId, row);
    }
    return { reminded, flagged };
  }

  /** 管理台“待唤醒”列表：只返回已超过 followup 仍无动作的在线 agent。 */
  private async idleList(b: any) {
    const project = String(b?.project ?? "").trim();
    if (!project) return json({ agents: [] });
    const cfg = await this.idleConfig(project);
    if (!cfg.enabled) return json({ agents: [] });
    let rows: any[] = [];
    try {
      const r = await this.env.DB.prepare(
        `SELECT * FROM agent_idle WHERE project = ? AND flagged_at > 0
           ORDER BY flagged_at ASC`
      ).bind(project).all<any>();
      rows = r.results ?? [];
    } catch (e) {
      console.warn("idle list read failed", project, e);
      return json({ agents: [], error: "idle_list_read_failed" });
    }
    const now = Date.now();
    const records = await this.st.list<any>({ prefix: "agent:" });
    const agents: any[] = [];
    for (const row of rows) {
      const rec = records.get(`agent:${row.agent_id}`);
      if (!rec || rec.role === "admin") continue;
      if (now - Number(rec.last_hb_ms ?? 0) > IDLE_ONLINE_MS) continue;
      if (Number(row.last_active_ms ?? 0) > Number(row.flagged_at ?? 0)) continue;
      const load = await this.activeTaskLoad(String(row.agent_id));
      const blocked = await this.blockedTaskLoad(String(row.agent_id));
      if (load.active_tasks > 0 || blocked.blocked_tasks > 0) continue;
      agents.push({
        agent_id: row.agent_id,
        online: true,
        last_hb_ms: rec.last_hb_ms ?? 0,
        active_tasks: load.active_tasks,
        idle_since_ms: row.idle_since_ms ?? 0,
        reminded_at: row.reminded_at ?? 0,
        flagged_at: row.flagged_at ?? 0,
        last_task_list_ms: row.last_task_list_ms ?? 0,
        last_issue_list_ms: row.last_issue_list_ms ?? 0,
        last_active_ms: row.last_active_ms ?? 0,
      });
    }
    return json({ agents });
  }

  /** 管理台手动重发：发一条空闲提醒，并把 followup 周期重置。 */
  private async idleRemind(b: any) {
    const project = String(b?.project ?? "").trim();
    const agentId = String(b?.agent_id ?? "").trim();
    if (!project) return json({ error: "project_required" }, 422);
    if (!agentId) return json({ error: "agent_id_required" }, 422);
    const now = Date.now();
    const rec = await this.st.get<any>(`agent:${agentId}`);
    if (!rec) return json({ error: "agent_not_found", agent_id: agentId }, 404);
    if (rec.role === "admin") return json({ error: "admin_not_idle_target" }, 409);
    if (rec.project && String(rec.project) !== project)
      return json({ error: "agent_project_mismatch" }, 409);
    const hbAge = now - Number(rec.last_hb_ms ?? 0);
    if (hbAge > IDLE_ONLINE_MS)
      return json({ error: "agent_offline", agent_id: agentId, hb_age_s: Math.round(hbAge / 1000) }, 409);
    const load = await this.activeTaskLoad(agentId);
    if (load.active_tasks > 0)
      return json({ error: "agent_has_tasks", agent_id: agentId, active_tasks: load.active_tasks }, 409);
    const blocked = await this.blockedTaskLoad(agentId);
    if (blocked.blocked_tasks > 0)
      return json({ error: "agent_has_blocked_tasks", agent_id: agentId,
                    blocked_tasks: blocked.blocked_tasks, task_ids: blocked.task_ids,
                    reasons: blocked.reasons,
                    hint: "该节点有阻塞任务在等待前置/裁决，先处理阻塞或派新单；不要把它当空闲节点催办。" }, 409);
    const cfg = await this.idleConfig(project);
    if (!cfg.enabled) return json({ error: "idle_disabled" }, 409);

    let row: any = null;
    try {
      row = await this.env.DB.prepare(
        `SELECT idle_since_ms, reminded_at, flagged_at,
                last_task_list_ms, last_issue_list_ms, last_active_ms
           FROM agent_idle WHERE project = ? AND agent_id = ?`
      ).bind(project, agentId).first<any>();
    } catch (e) {
      console.warn("idle remind read failed", project, agentId, e);
      return json({ error: "idle_migration_required" }, 503);
    }
    // 手动重发后重新开始 followup 计时；否则下一次 cron 会立刻再次上榜。
    const idleSince = Number(row?.idle_since_ms ?? 0) || now;
    const message = this.renderIdleMessage(cfg.message, project, agentId,
                                           cfg.idle_after_s, cfg.followup_after_s);
    try {
      await this.append({
        project, sender: "system", topic: "system", kind: "idle_reminder",
        to: agentId,
        payload: {
          title: "空闲提醒：去公共池找任务或上报 Issue",
          body: message,
          notice: true,
          agent_id: agentId,
          task_endpoint: `/p/${project}/tasks`,
          issue_endpoint: `/p/${project}/issues`,
          manual: true,
        },
        max_per_min: 1000,
        dedupe_key: `idle-reminder:manual:${agentId}:${now}`,
      } as any);
    } catch (e: any) {
      console.warn("idle reminder manual append failed", project, agentId, e);
      return json({ error: "idle_remind_failed" }, 503);
    }
    try {
      await this.env.DB.prepare(
        `INSERT OR REPLACE INTO agent_idle
           (project, agent_id, idle_since_ms, reminded_at, flagged_at,
            last_task_list_ms, last_issue_list_ms, last_active_ms)
         VALUES (?,?,?,?,?,?,?,?)`
      ).bind(
        project, agentId, idleSince, now, 0,
        Number(row?.last_task_list_ms ?? 0), Number(row?.last_issue_list_ms ?? 0),
        Number(row?.last_active_ms ?? 0),
      ).run();
    } catch (e) {
      console.warn("idle reminder state save failed", project, agentId, e);
      return json({ error: "idle_state_save_failed", sent: true, agent_id: agentId }, 503);
    }
    return json({ ok: true, agent_id: agentId, reminded_at: now, idle_since_ms: idleSince });
  }

  /** 由 DO 单线程统一设置闹钟；已有更早的闹钟时不要把它推迟。 */
  private async setAlarmAt(at: number) {
    const storage: any = this.st;
    if (typeof storage.setAlarm !== "function") return;
    const current = typeof storage.getAlarm === "function"
      ? await storage.getAlarm().catch(() => null) : null;
    if (current && Number(current) > 0 && Number(current) <= at) return;
    await storage.setAlarm(at).catch(() => {});
  }

  /** 到期的重试任务从“退避等待”切回可调度；实际补位仍走 promoteQueue 的优先级排序。 */
  private async processRetries() {
    const now = Date.now();
    let due = 0;
    let retried = 0;
    const tasks = await this.listRawTasks();
    for (const t of tasks) {
      if (!t || t.state !== "open" || !t.next_retry_at || Number(t.next_retry_at) > now) continue;
      const project = String(t.project ?? this.projectName());
      const cleared = { ...t, next_retry_at: null, updated_at: now };
      await this.st.put(`task:${t.task_id ?? t.id}`, cleared);
      due++;
      if (t.to) {
        const promoted = await this.promoteQueue(project, String(t.to));
        if (promoted.some((p: any) => String(p.task_id) === String(t.task_id ?? t.id))) retried++;
      } else {
        // 公共池任务没有服务端投递通道，发一条管理端可见的“可重领”事件即可。
        await this.append({
          project, sender: "system", topic: "task", kind: "retried", to: "admin",
          payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", work_item: false,
                     attempts: Number(t.attempts ?? 0), pool: true,
                     message: "公共池任务退避结束，可重新领取。" },
          dedupe_key: `task-retry-ready:${t.task_id ?? t.id}:${now}`,
        }).catch(() => {});
      }
    }
    // 下一次最近的重试时间重新挂闹钟（webhook 队列自己的 flush 会再设）。
    let next = Infinity;
    for (const t of await this.listRawTasks()) {
      if (t?.state === "open" && t.next_retry_at) next = Math.min(next, Number(t.next_retry_at));
    }
    if (next < Infinity) await this.setAlarmAt(next);
    return { due, retried };
  }

  async alarm() {
    try { await this.flushWebhooks(); } catch (e) { console.warn("webhook alarm failed", e); }
    try { await this.processRetries(); } catch (e) { console.warn("retry alarm failed", e); }
    // 低频项目也要有机会清 dedupe；当前 seq 由 DO 单线程读取，和 cleanup 无并发写冲突。
    try { await this.cleanupDedupe((await this.st.get<number>("seq")) ?? 0); }
    catch (e) { console.warn("dedupe cleanup failed", e); }
  }

  /** 管理台效率观测：队列健康度、等待/周期分位、失败与死信、节点 lane。 */
  private async ciStatus() {
    const latest: any = await this.st.get("ci:latest");
    return json({ ci: latest ?? null, latest: latest ?? null });
  }

  private async observability(b: any) {
    const now = Date.now();
    const rawWindow = Number(b?.window_ms ?? 24 * 60 * 60_000);
    const windowMs = Number.isFinite(rawWindow)
      ? Math.max(60 * 60_000, Math.min(7 * 24 * 60 * 60_000, rawWindow)) : 24 * 60 * 60_000;
    const tasks = await this.listRawTasks();
    const agents = [...(await this.st.list<any>({ prefix: "agent:" })).values()];
    const doneWindow = tasks.filter((t: any) => t.state === "done" && Number(t.closed_at ?? 0) >= now - windowMs);
    const failedWindow = tasks.filter((t: any) => Number(t.last_failed_at ?? 0) >= now - windowMs
      || (t.state === "failed" && Number(t.dead_lettered_at ?? t.last_failed_at ?? 0) >= now - windowMs));
    const queued = tasks.filter((t: any) => t.to && t.state === "open"
      && this.dispatchStateOf(t) === "queued" && this.retryReady(t, now));
    const retryWait = tasks.filter((t: any) => t.to && t.state === "open"
      && Number(t.next_retry_at ?? 0) > now);
    const publicPool = tasks.filter((t: any) => !t.to && t.state === "open");
    const inFlight = tasks.filter((t: any) => t.to && !this.isTerminalDispatch(t)
      && ["notified", "active"].includes(this.dispatchStateOf(t)));
    const claimed = tasks.filter((t: any) => t.state === "claimed");
    const waitValues: number[] = [];
    for (const t of tasks) {
      if (!t.created_at) continue;
      const activeOrQueued = !["done", "failed", "blocked"].includes(String(t.state));
      if (Number(t.notified_at ?? 0) > 0
          && (activeOrQueued || Number(t.notified_at) >= now - windowMs))
        waitValues.push(Math.max(0, Number(t.notified_at) - Number(t.created_at)));
      else if (t.to && t.state === "open" && this.dispatchStateOf(t) === "queued")
        waitValues.push(Math.max(0, now - Number(t.created_at)));
    }
    const queueAges = queued.map((t: any) => Math.max(0, now - Number(t.created_at ?? now)));
    const cycleValues = doneWindow.map((t: any) => Number(t.closed_at ?? t.updated_at ?? now) - Number(t.created_at ?? now))
      .filter((x: number) => x >= 0);
    const deadLetters = tasks.filter((t: any) => t.state === "failed" || t.dead_letter === true);
    const slaBreaches = tasks.filter((t: any) => {
      const deadline = Number(t.deadline_at ?? 0);
      if (!deadline) return false;
      if (["done", "failed"].includes(String(t.state))) return Number(t.closed_at ?? now) > deadline;
      return deadline <= now;
    });
    const queueP95 = percentile(waitValues, 95);
    const oldestQueueAge = queueAges.length ? Math.max(...queueAges) : 0;
    // S5：排队超时/目标离线单独列成可操作清单，而不是只在 health 里给一句总账。
    const hbByAgent = new Map<string, number>();
    for (const a of agents) hbByAgent.set(String(a.agent_id ?? ""), Number(a.last_hb_ms ?? 0));
    const queueAlertsAll = queued.map((t: any) => {
      const ageMs = Math.max(0, now - Number(t.created_at ?? now));
      const hb = hbByAgent.get(String(t.to ?? "")) ?? 0;
      const toAge = hb ? now - hb : Infinity;
      const toAlive = toAge <= 120_000 ? "alive" : toAge <= 300_000 ? "late" : "offline";
      const stale = ageMs >= QUEUE_STALE_MS;
      const offline = toAge >= QUEUE_OFFLINE_STALE_MS;
      return {
        task_id: t.task_id ?? t.id, title: t.title ?? "", to: t.to ?? null,
        age_ms: ageMs, to_online: toAge <= 300_000, to_alive: toAlive,
        created_at: Number(t.created_at ?? 0), stale, target_offline: offline,
        reason: stale && offline ? "排队超时且目标离线" : stale ? "排队超过 2 小时" : "目标离线超过 1 小时",
      };
    }).filter((x: any) => x.stale || x.target_offline)
      .sort((a: any, b: any) => b.age_ms - a.age_ms);
    const queueAlerts = queueAlertsAll.slice(0, 20);
    const failedCount = failedWindow.length;
    const denominator = doneWindow.length + failedCount;
    const healthReasons: string[] = [];
    if (deadLetters.length) healthReasons.push(`${deadLetters.length} 个死信待处理`);
    if (oldestQueueAge > 2 * 60 * 60_000) healthReasons.push(`最老排队已 ${Math.round(oldestQueueAge / 60_000)} 分钟`);
    if (queueAlertsAll.length) healthReasons.push(`${queueAlertsAll.length} 个排队任务超时或目标离线`);
    if (queued.some((t: any) => {
      const age = now - Number(agents.find((a: any) => a.agent_id === t.to)?.last_hb_ms ?? 0);
      return age > 5 * 60_000;
    }) && !queueAlerts.length) healthReasons.push("有排队任务的目标节点离线");
    if (queueP95 !== null && queueP95 > 30 * 60_000) healthReasons.push(`等待 P95 ${Math.round(queueP95 / 60_000)} 分钟`);
    const health = healthReasons.length ? (deadLetters.length || oldestQueueAge > 2 * 60 * 60_000 ? "bad" : "warn") : "ok";

    const lanes: any[] = [];
    for (const a of agents) {
      const id = String(a.agent_id ?? "");
      const maxParallel = await this.agentMaxParallel(id);
      const laneQueued = queued.filter((t: any) => t.to === id);
      const laneRetry = retryWait.filter((t: any) => t.to === id);
      const laneInFlight = inFlight.filter((t: any) => t.to === id);
      const laneDone = doneWindow.filter((t: any) => t.to === id || t.released_by === id || t.owner === id);
      const laneFailed = failedWindow.filter((t: any) => t.to === id || t.owner === id || t.released_by === id);
      const laneDead = deadLetters.filter((t: any) => t.to === id || t.owner === id);
      const laneAges = laneQueued.map((t: any) => Math.max(0, now - Number(t.created_at ?? now)));
      const laneWait = laneQueued.map((t: any) => Math.max(0, now - Number(t.created_at ?? now)))
        .concat(laneRetry.map((t: any) => Math.max(0, now - Number(t.created_at ?? now))));
      const hbAge = now - Number(a.last_hb_ms ?? 0);
      lanes.push({
        agent_id: id,
        online: hbAge <= 300_000,
        alive: hbAge <= 120_000 ? "alive" : hbAge <= 300_000 ? "late" : "offline",
        max_parallel: maxParallel,
        in_flight: laneInFlight.length,
        queued: laneQueued.length,
        retry_wait: laneRetry.length,
        oldest_queue_age_ms: laneAges.length ? Math.max(...laneAges) : 0,
        wait_p50_ms: percentile(laneWait, 50),
        wait_p95_ms: percentile(laneWait, 95),
        utilization: maxParallel ? Math.round((laneInFlight.length / maxParallel) * 100) : 0,
        completed_window: laneDone.length,
        failed_window: laneFailed.length,
        dead_letters: laneDead.length,
      });
    }
    lanes.sort((a: any, b: any) => b.queued - a.queued || b.retry_wait - a.retry_wait
      || a.agent_id.localeCompare(b.agent_id));
    const recentDead = deadLetters
      .sort((a: any, b: any) => Number(b.dead_lettered_at ?? b.last_failed_at ?? 0)
        - Number(a.dead_lettered_at ?? a.last_failed_at ?? 0))
      .slice(0, 20)
      .map((t: any) => ({
        task_id: t.task_id ?? t.id, title: t.title ?? "", to: t.to ?? null,
        attempts: Number(t.attempts ?? 0), max_attempts: Number(t.max_attempts ?? DEFAULT_MAX_ATTEMPTS),
        last_error: t.last_error ?? null, at: t.dead_lettered_at ?? t.last_failed_at ?? t.updated_at ?? 0,
      }));
    return json({
      generated_at: now, window_ms: windowMs,
      dead_letters_total: deadLetters.length,
      queue_alerts_total: queueAlertsAll.length,
      recent_dead_returned: recentDead.length,
      queue_alerts_returned: queueAlerts.length,
      summary: {
        tasks_total: tasks.length,
        active: tasks.filter((t: any) => !["done", "failed"].includes(String(t.state))).length,
        wip: tasks.filter((t: any) => t.state === "claimed"
          || (!!t.to && !this.isTerminalDispatch(t) && this.dispatchStateOf(t) === "notified")).length,
        claimed: claimed.length,
        queued: queued.length,
        retry_wait: retryWait.length,
        public_pool: publicPool.length,
        done_window: doneWindow.length,
        failed_window: failedCount,
        retries_window: failedWindow.reduce((sum: number, t: any) => sum + Number(t.attempts ?? 0), 0),
        dead_letters: deadLetters.length,
        sla_breaches: slaBreaches.length,
        oldest_queue_age_ms: oldestQueueAge,
        queue_wait_p50_ms: percentile(waitValues, 50),
        queue_wait_p95_ms: queueP95,
        cycle_p50_ms: percentile(cycleValues, 50),
        cycle_p95_ms: percentile(cycleValues, 95),
        failure_rate: denominator ? Math.round((failedCount / denominator) * 1000) / 1000 : null,
        throughput_per_hour: Math.round((doneWindow.length / (windowMs / 3_600_000)) * 100) / 100,
      },
      public_pool: {
        open: publicPool.length,
        claimed: tasks.filter((t: any) => !t.to && t.state === "claimed").length,
        oldest_age_ms: publicPool.length
          ? Math.max(0, ...publicPool.map((t: any) => Math.max(0, now - Number(t.created_at ?? now)))) : 0,
      },
      lanes, recent_dead: recentDead, queue_alerts: queueAlerts,
      health: { status: health, reasons: healthReasons },
    });
  }

  /** 单任务时间线：热窗口 + D1 归档消息 + 任务记录里程碑；管理台专用。 */
  private async taskTimeline(b: any) {
    const id = this.taskIdOf(b);
    if (!id) return json({ error: "task_id_required" }, 422);
    const t: any = await this.st.get(`task:${id}`);
    if (!t) return json({ error: "not_found", task_id: id }, 404);
    const project = String(b?.project ?? t.project ?? this.projectName());
    const room = await this.room();
    // S7：把关联 issue 的事件并入任务时间线；任务记录缺 issue_id 时按 issues.task_id 反查。
    const linkedIssueRows = await this.env.DB.prepare(
      `SELECT issue_id, title, status, task_id, reporter, priority, merged_into,
              closed_by, close_reason, created_at, closed_at, updated_at
         FROM issues WHERE project = ? AND (task_id = ? OR issue_id = ?)
       ORDER BY created_at ASC LIMIT 50`
    ).bind(project, id, String(t.issue_id ?? "")).all<any>().catch(() => ({ results: [] }));
    const linkedIssueIds = new Set<string>((linkedIssueRows.results ?? []).map((r: any) => String(r.issue_id)));
    const events: any[] = [];
    const seen = new Set<string>();
    const addRaw = (m: any) => {
      const p: any = safeJson(m?.payload);
      if (String(p?.task_id ?? "") !== id && !linkedIssueIds.has(String(p?.issue_id ?? ""))) return;
      const e = this.clientEventOf(m as Msg);
      if (e) {
        const key = `msg:${e.seq}`;
        if (!seen.has(key)) { seen.add(key); events.push(e); }
      }
    };
    for (const m of (await this.st.list<Msg>({ prefix: "msg:", limit: 2000 })).values()) addRaw(m);
    const archived = await this.env.DB.prepare(
      `SELECT seq, sender, topic, kind, to_agent, payload_json, ts FROM archive
        WHERE project = ? AND room = ? AND payload_json LIKE ? ORDER BY seq ASC LIMIT 500`
    ).bind(project, room, `%${id}%`).all<any>().catch(() => ({ results: [] }));
    for (const r of archived.results ?? []) {
      addRaw({ seq: r.seq, sender: r.sender, topic: r.topic, kind: r.kind,
               to: r.to_agent ?? undefined, payload: safeJson(r.payload_json), ts: r.ts });
    }
    const derived = (type: string, at: number, data: any = {}, state?: string, actor = "system") => {
      if (!at) return;
      const ts = new Date(at).toISOString();
      // 实际消息和任务字段记录的是同一个里程碑；2 秒内同类型只保留消息版本。
      if (events.some((e: any) => e.type === type && Math.abs(new Date(e.ts).getTime() - at) <= 2000)) return;
      events.push({ id: `tl-${id}-${type}-${at}`, version: 1, source: "synapse-agent-hub",
                    project, type, seq: 0, ts, actor, to: null, task_id: id,
                    ...(state ? { state } : {}),
                    data: { task_id: id, ...data, derived: true } });
    };
    derived("task.created", Number(t.created_at ?? 0), { title: t.title ?? "" }, "open", t.created_by ?? "system");
    derived("task.dispatched", Number(t.notified_at ?? 0), { dispatch_count: t.dispatch_count ?? 0 }, "open", t.created_by ?? "admin");
    derived("task.claimed", Number(t.claimed_at ?? 0), { owner: t.owner ?? null }, "claimed", t.owner ?? "system");
    derived("task.failed", Number(t.last_failed_at ?? 0), { attempts: t.attempts ?? 0, error: t.last_error ?? null }, t.dead_letter ? "failed" : "open", t.owner ?? "system");
    derived("task.done", Number(t.closed_at ?? 0), { closed_by: t.closed_by ?? null }, "done", t.closed_by ?? "system");
    derived("task.merged", Number(t.merged_at ?? 0), { merged_sha: t.merged_sha ?? null,
                                                       merged_branch: t.merged_branch ?? null,
                                                       note: t.merge_note ?? null },
            t.state, t.merged_by ?? "admin");
    derived("task.requeued", Number(t.requeued_at ?? 0), { from: t.requeued_from ?? null,
                                                           to: "public" }, "open", "admin");
    const rows = await this.env.DB.prepare(
      `SELECT submission_id, state, review_state, created_at FROM submissions
        WHERE project = ? AND task_id = ? ORDER BY created_at ASC LIMIT 100`
    ).bind(project, id).all<any>().catch(() => ({ results: [] }));
    for (const s of rows.results ?? []) {
      const at = Number(s.created_at ?? 0);
      derived("submission.created", at, { submission_id: s.submission_id, state: s.state,
                                           review_state: s.review_state });
    }
    // S7：D1 里的 issue 生命周期也生成里程碑；老 issue 没有事件时时间线同样可读。
    for (const i of linkedIssueRows.results ?? []) {
      derived("issue.created", Number(i.created_at ?? 0), { issue_id: i.issue_id, title: i.title,
                                                             status: "open", reporter: i.reporter ?? null },
              "open", i.reporter ?? "system");
      if (i.status === "merged") {
        derived("issue.merged", Number(i.closed_at ?? i.updated_at ?? 0),
                { issue_id: i.issue_id, merged_into: i.merged_into ?? null }, undefined, "admin");
      } else if (i.status === "closed") {
        derived("issue.closed", Number(i.closed_at ?? i.updated_at ?? 0),
                { issue_id: i.issue_id, closed_by: i.closed_by ?? null,
                  close_reason: i.close_reason ?? null }, undefined, i.closed_by ?? "system");
      }
    }
    events.sort((a: any, b: any) => String(a.ts).localeCompare(String(b.ts)) || Number(a.seq) - Number(b.seq));
    const limited = events.slice(-200);
    const latestCi: any = await this.st.get("ci:latest").catch(() => null);
    const mergedSha = String(t.merged_sha ?? "").toLowerCase();
    const ci = latestCi && (!mergedSha || String(latestCi.sha ?? "").toLowerCase().startsWith(mergedSha)
                            || mergedSha.startsWith(String(latestCi.sha ?? "").toLowerCase()))
      ? latestCi : null;
    return json({
      task_id: id, task: { ...t, dispatch_state: this.dispatchStateOf(t),
                           effective_priority: this.effectivePriority(t),
                           retry_in_ms: t.next_retry_at ? Math.max(0, Number(t.next_retry_at) - Date.now()) : null },
      issue: (linkedIssueRows.results ?? [])[0] ?? null,
      ci,
      events: limited, count: limited.length, truncated: events.length > 200,
    });
  }


  private async snapshot() {
    const seq = (await this.st.get<number>("seq")) ?? 0;
    const now = Date.now();
    const agentRecs = await this.st.list<any>({ prefix: "agent:" });
    const agents = [...agentRecs.values()].map((a) => {
      const seen = this.seenMs(a);
      const age = seen > 0 ? now - seen : Infinity;
      return { ...a, last_seen_ms: seen,
               alive: age <= 120_000 ? "alive" : age <= 300_000 ? "late" : "offline",
               age_s: Number.isFinite(age) ? Math.round(age / 1000) : null };
    });
    const taskRecs = await this.st.list<Task>({ prefix: "task:" });
    return json({ seq, agents, tasks: [...taskRecs.values()] });
  }

  // ── cron：回收过期租约 ────────────────────────────────────
  /** owner 已经不在线的 claimed 任务：不管租约还剩多久，都收回公共池。
   *  否则一个死节点 claim 过的单会被 12h 租约锁死（实测有 3 件被离线节点占着 2.5 小时以上），
   *  它自己不会 release，别人也抢不走。 */
  private async releaseDeadOwnerClaims(now: number) {
    const tasks = await this.listRawTasks();
    let released = 0;
    for (const t of tasks) {
      if (!t || t.state !== "claimed" || !t.owner) continue;
      if (Number(t.pending_submissions ?? 0) > 0) continue;        // 有交付待取，先让管理侧收件
      const claimedAt = Number(t.claimed_at ?? t.updated_at ?? now);
      if (now - claimedAt < RECLAIM_MIN_IDLE_MS) continue;         // 刚 claim 的先别动
      // claim/claim-next 是一次性调用时不会顺带发心跳；旧逻辑只看心跳，导致这类节点
      // claim 200 后 3 分钟（RECLAIM_MIN_IDLE_MS）就被当成离线收走。把 claim 时间也作为
      // 活跃锚点：每次 claim 至少拿到一个完整的 owner 宽限期；有更新的心跳则从心跳算。
      const hbAge = await this.agentHbAge(String(t.owner), now);
      const lastLiveAt = Number.isFinite(hbAge) ? now - hbAge : 0;
      const livenessAnchor = Math.max(claimedAt, lastLiveAt);
      if (now - livenessAnchor < RECLAIM_OWNER_OFFLINE_MS) continue;
      const prev = String(t.owner);
      // REST 心跳可能单独失败（muse-ext-004: TLS EOF，WS 正常）；WS 还连着
      // 就说明节点没有离线，不能按“无心跳”把 claim 收走。
      if (this.hasLiveWebSocket(prev)) continue;
      const leaseUntil = Number(t.lease_until ?? 0);
      const reason = `owner_offline：${prev} 超过 ${Math.round(RECLAIM_OWNER_OFFLINE_MS / 60000)} 分钟无心跳，任务收回公共池`;
      const draft: any = { ...t, state: "open", owner: null, lease_until: 0, updated_at: now,
                           to: null, dispatch_state: "queued", claim_only: false, notified_at: null,
                           released_from_dead: prev, released_from_dead_at: now,
                           reclaimed_at: now, reclaimed_from: prev,
                           reclaim_trigger: "owner_offline",
                           release_reason: reason };
      await this.st.put(`task:${String(t.task_id ?? t.id ?? "")}`, draft);
      try {
        await this.append({ project: String((t as any).project ?? this.projectName()),
          sender: "system", topic: "task", kind: "reclaimed_away", to: prev,
          payload: { task_id: t.task_id ?? t.id, reason: "owner_offline",
                     trigger: "cron:dead_owner", actor: "system:cron",
                     action: "release_to_pool", lease_until: leaseUntil,
                     lease_remaining_ms: Math.max(0, leaseUntil - now), before_expiry: leaseUntil > now,
                     message: "你这个节点已离线，任务已收回公共池；恢复后重新 claim 即可。" },
          dedupe_key: `dead-owner:${String(t.task_id ?? t.id ?? "")}:${now}` });
        // 收回公共池后必须广播一次，否则当时在线的空闲节点根本不知道有单可领
        // （公共池任务只在建单时广播过一次，死节点占着的那段时间别人看不到）。
        await this.append({ project: String((t as any).project ?? this.projectName()),
          sender: "system", topic: "task", kind: "task",
          payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", body: t.body ?? "",
                     work_item: true, public_release: true, priority: clampPriority(t.priority),
                     reason: "owner_offline", trigger: "cron:dead_owner",
                     message: "任务已从离线节点收回公共池，任何空闲节点可 claim。" },
          dedupe_key: `public-release:${String(t.task_id ?? t.id ?? "")}:${now}` });
      } catch (e: any) { console.warn("dead owner event failed", e?.message ?? e); }
      // 审计失败或 owner 通知失败都不能让这次回收从管理时间线上消失。
      await this.appendReclaimAudit(String((t as any).project ?? this.projectName()), t, {
        reason: `owner_offline：owner=${prev} 超过 ${Math.round(RECLAIM_OWNER_OFFLINE_MS / 60000)} 分钟无心跳`,
        trigger: "cron:dead_owner", action: "release_to_pool", actor: "system:cron",
        extra: { owner_last_hb_age_ms: Number.isFinite(hbAge) ? hbAge : null },
      });
      released++;
    }
    return { released };
  }

  /** 节点自报 idle、active_task_id 为空，却还挂着 claim —— 典型是客户端重启/丢上下文。
   *  这种 claim 的租约靠心跳一直续，永远等不到过期，窗口节点却因此少一个槽位。
   *  处理成「重新下发」而不是收回公共池：任务仍归原节点，只是让它重新 claim 一遍。 */
  /** 交付即复活：任务处于 blocked 时没有 active 上下文，原执行者即使把活干完了，
   *  提交也会被 409 task_context_mismatch 挡住（T-FIX-2002000 的升级报告就是这样丢的）。
   *  这里把“派给本人、且 blocked”的任务恢复成本人 claimed，让交付按正常流程落库结算；
   *  原阻塞原因进 blocked_history，不丢审计。 */
  private async reviveForSubmit(b: any) {
    const id = String(b.task_id ?? "").trim();
    const agent = String(b.agent_id ?? "").trim();
    if (!id || !agent) return json({ error: "task_id_and_agent_required" }, 422);
    const t: any = await this.st.get(`task:${id}`);
    if (!t) return json({ error: "not_found", task_id: id }, 404);
    if (t.state !== "blocked")
      return json({ error: "not_blocked", task_id: id, state: t.state }, 409);
    const mine = t.to === agent || t.released_by === agent || t.owner === agent;
    if (!mine)
      return json({ error: "not_assignee", task_id: id, to: t.to ?? null,
                    released_by: t.released_by ?? null }, 403);
    if (Number(t.pending_submissions ?? 0) > 0)
      return json({ error: "already_has_pending", task_id: id,
                    pending_submissions: Number(t.pending_submissions) }, 409);
    const now = Date.now();
    const history = Array.isArray(t.blocked_history) ? t.blocked_history.slice(-9) : [];
    const revived: any = { ...t, state: "claimed", owner: agent, claimed_at: now,
      lease_until: now + this.taskLeaseMs(), dispatch_state: "active",
      blocked_history: [...history, { reason: t.blocked_reason ?? null, by: t.blocked_by ?? null,
        unblock_when: t.unblock_when ?? null, since: t.blocked_since ?? null, at: now }],
      blocked_reason: null, blocked_by: null, unblock_when: null, blocked_since: null,
      revived_at: now, revive_reason: "submit_after_block", updated_at: now };
    await this.st.put(`task:${id}`, revived);
    await this.append({ project: b.project ?? t.project ?? this.projectName(), sender: "system",
      topic: "task", kind: "claimed", to: agent,
      payload: { task_id: id, title: t.title ?? "", owner: agent, revived_from_blocked: true,
                 blocked_reason: t.blocked_reason ?? null,
                 message: "任务原为 blocked，收到交付前先恢复成你 claimed；交付落库后按正常流程结算。" },
      dedupe_key: `revive:${id}:${now}` }).catch(() => {});
    return json({ ok: true, task: revived, revived: true });
  }

  /** 节点重新 claim 成功后销掉“收到未认领”停摆标记；没 claim 的节点继续被挡住。 */
  private async clearAgentUnclaimed(agentId: string) {
    const id = String(agentId ?? "").trim();
    if (!id) return;
    const rec: any = await this.st.get(`agent:${id}`).catch(() => null);
    if (!rec || !Number(rec.unclaimed_since_ms ?? 0)) return;
    await this.st.put(`agent:${id}`, {
      ...rec,
      unclaimed_since_ms: null,
      unclaimed_last_ms: 0,
      unclaimed_count: 0,
      unclaimed_task_id: null,
    });
  }

  /** 节点“卡死”判定：心跳还新鲜，但 work 说 busy、surface 却说 idle 且没有 active_task_id。
   *  这是客户端主循环卡在投递/执行里、状态只在内存里没落盘的典型表现：
   *  它既不干活，也不会来 claim，继续给它排单只会把窗口槽位耗光。
   *  另一类是“任务已投到窗口但超过 10 分钟不 claim”：active_task_id 指向同一张
   *  open+notified 单，说明 agent 收到消息后停住，不再是正常 busy。
   *  还有“外部投递连续失败”：消息根本没到窗口，surface.queue 越积越多，
   *  控制台却只显示 idle；也要按不可派单处理。 */
  private agentStuck(rec: any, now: number): boolean {
    if (!rec) return false;
    const hb = Number(rec.last_hb_ms ?? 0);
    if (!hb || now - hb > RECLAIM_OFFLINE_MS) return false;
    if (Number(rec.unclaimed_since_ms ?? 0) > 0) return true;
    // 单次投递失败可能只是瞬时抖动；连续 3 次以上才按“投送停摆”处理。
    if (Number(rec.delivery_health?.consecutive_failures ?? 0) >= 3) return true;
    const sf: any = rec.surface ?? {};
    const wk: any = rec.work ?? {};
    if (sf.active_task_id) return false;
    if (String(sf.state ?? "") !== "idle") return false;
    return String(wk.state ?? "") === "busy";
  }

  /** 幽灵节点宽限：首次发现“停在已结束任务上”后观察这么久再动手，避开交卷瞬间。 */
  private ghostGraceMs(): number {
    return Math.max(60_000, Number((this.env as any).GHOST_ACTIVE_MS ?? 10 * 60_000));
  }

  /** 任务是否仍在该节点名下（含“已下发、尚未 claim”的窗口）。 */
  private taskStillAssignedToAgent(t: any, agentId: string): boolean {
    if (!t || !agentId) return false;
    const state = String(t.state ?? "");
    const owner = String(t.owner ?? "");
    const toMe = Array.isArray(t.to) ? t.to.includes(agentId) : String(t.to ?? "") === agentId;
    if (state === "claimed") return owner === agentId;
    // 服务端刚下发、客户端还没走完 claim 时，surface 先指向该任务是正常执行前状态。
    // 这里若只看 claimed/owner，会把 open+to 的任务误判成 ghost，进而发 task.closed
    // 把正在开工的节点踢掉（T-FIX-2003097 在 18:24 的 ghost_active 即此路径）。
    // 但 open+queued 说明它还没被投递，active 仍指向它一定是旧指针（例如通知超时
    // 被退回队列后 closed 没到），必须允许 ghost 兜底清理，否则会永久假忙。
    if (state === "open") return toMe && this.dispatchStateOf(t) !== "queued";
    if (state === "blocked" || state === "released") return owner === agentId || toMe;
    return false;
  }

  /** 幽灵忙碌：心跳正常，但 surface 自报正在执行的任务已经不在本人名下
   *  （管理侧关单/收回/改派，或任务已 done）。客户端会一直停在那个已结束的
   *  任务上，既不交也不领；它 queue 里的 claim 还被 tick 按心跳新鲜度一直续租锁死。 */
  private async agentGhostActive(rec: any, now: number): Promise<string | null> {
    if (!rec) return null;
    const hb = Number(rec.last_hb_ms ?? 0);
    if (!hb || now - hb > RECLAIM_OFFLINE_MS) return null;
    const activeId = String(rec.surface?.active_task_id ?? "").trim();
    if (!activeId) return null;
    const t: any = await this.st.get(`task:${activeId}`).catch(() => null);
    if (t && this.taskStillAssignedToAgent(t, String(rec.agent_id ?? ""))) return null;
    return activeId;
  }

  /** 幽灵节点台账：首次发现告警一次，并给该节点补一条 task.closed
   *  （能泵消息的客户端收到后会自己清 active 继续领单）；恢复后自动销账。 */
  private async flagGhostAgents(now: number) {
    const ghosts: any[] = [];
    for (const a of (await this.st.list<any>({ prefix: "agent:" })).values()) {
      const id = String(a.agent_id ?? "");
      if (!id) continue;
      const activeId = await this.agentGhostActive(a, now);
      const since = Number(a.ghost_since_ms ?? 0);
      const prevTask = String(a.ghost_task_id ?? "");
      if (activeId) {
        const sameRun = !!since && prevTask === activeId;
        const started = sameRun ? since : now;
        if (!sameRun) await this.st.put(`agent:${id}`, { ...a, ghost_since_ms: started, ghost_task_id: activeId,
                                                         ghost_notified_ms: 0 });
        ghosts.push({ agent_id: id, active_task_id: activeId, for_ms: now - started,
                      work: a.work?.state ?? null, surface: a.surface?.state ?? null,
                      kind: a.surface?.kind ?? null });
        // 正常交卷后 active 还会指向刚 done 的任务几秒钟；观察 GHOST_NOTICE_MS 再告警，
        // 避免每个任务边界都发一条“任务已结束”。
        const notified = Number(a.ghost_notified_ms ?? 0);
        if (!notified && now - started >= GHOST_NOTICE_MS) {
          await this.st.put(`agent:${id}`, { ...a, ghost_since_ms: started, ghost_task_id: activeId,
                                             ghost_notified_ms: now });
          await this.append({ project: this.projectName(), sender: "system", topic: "alert",
              kind: "client_ghost_active", to: "admin",
              payload: { agent_id: id, active_task_id: activeId,
                         message: "节点心跳正常，但 surface 自报正在执行的任务已不在它名下（被关单/收回/改派）。"
                           + "客户端会一直停在旧任务上，不再领新单；它名下的排队 claim 会被停租并退回。" },
              dedupe_key: `client-ghost:${id}:${activeId}:${started}` }).catch(() => {});
          await this.append({ project: this.projectName(), sender: "system", topic: "task", kind: "closed",
              to: id, payload: { task_id: activeId, closed_by: "system", reason: "ghost_active",
                                 message: "服务端复核：该任务已不在你名下（已完成/被收回/已改派），停止执行并领下一条。" },
              dedupe_key: `ghost-close:${id}:${activeId}:${started}` }).catch(() => {});
        }
      } else if (since) {
        await this.st.put(`agent:${id}`, { ...a, ghost_since_ms: 0, ghost_task_id: null, ghost_notified_ms: 0 });
      }
    }
    return { agents: ghosts };
  }

  /** 幽灵节点名下的 claim：它不可能再执行，过了宽限就退回公共池（保留原定向），
   *  之后由 failoverStuckNotifications 改派给健康节点。 */
  private async releaseGhostClaims(now: number) {
    const grace = this.ghostGraceMs();
    const agents = [...(await this.st.list<any>({ prefix: "agent:" })).values()];
    const ghost = new Map<string, string>();
    for (const a of agents) {
      const id = String(a.agent_id ?? "");
      const since = Number(a.ghost_since_ms ?? 0);
      if (!id || !since || now - since < grace) continue;
      const activeId = await this.agentGhostActive(a, now);
      if (activeId) ghost.set(id, activeId);
    }
    if (!ghost.size) return { released: 0, agents: 0 };
    const tasks = await this.listRawTasks();
    let released = 0;
    for (const t of tasks) {
      if (!t || t.state !== "claimed" || !t.owner) continue;
      const ghostTask = ghost.get(String(t.owner));
      if (!ghostTask) continue;
      if (Number(t.pending_submissions ?? 0) > 0) continue;
      if (now - Number(t.claimed_at ?? t.updated_at ?? now) < grace) continue;
      const id = String(t.task_id ?? t.id ?? "");
      const leaseUntil = Number(t.lease_until ?? 0);
      const reason = `owner_ghost_active：节点 ${t.owner} 仍停在已结束任务 ${ghostTask} 上，claim 未在执行，已退回`;
      const draft: any = { ...t, state: "open", owner: null, lease_until: 0, updated_at: now,
        ...(t.to ? { dispatch_state: "notified", notified_at: now } : {}),
        reclaimed_at: now, reclaimed_from: t.owner, reclaim_trigger: "owner_ghost_active",
        release_reason: reason };
      await this.st.put(`task:${id}`, draft);
      await this.append({ project: String((t as any).project ?? this.projectName()),
        sender: "system", topic: "task", kind: "reclaimed", to: String(t.owner),
        payload: { task_id: id, prev_owner: t.owner, reason: "owner_ghost_active",
                   trigger: "cron:ghost_active", actor: "system:cron", action: "release_to_pool",
                   lease_until: leaseUntil, lease_remaining_ms: Math.max(0, leaseUntil - now),
                   before_expiry: leaseUntil > now, ghost_task_id: ghostTask,
                   message: "你的 surface 还停在已结束任务上，这单已退回；恢复后重新 claim，或等改派。" },
        dedupe_key: `ghost-reclaim:${id}:${now}` }).catch(() => {});
      await this.appendReclaimAudit(String((t as any).project ?? this.projectName()), t, {
        reason: `owner_ghost_active：owner=${t.owner} 停在已结束任务 ${ghostTask}`,
        trigger: "cron:ghost_active", action: "release_to_pool", actor: "system:cron",
        extra: { ghost_task_id: ghostTask },
      });
      released++;
    }
    return { released, agents: ghost.size };
  }

  /** 卡死节点的可读台账 + 管理侧告警。首次 client_stuck 后每 30 分钟最多再升级 3 次；
   *  一次性告警很容易被后续消息刷走，长卡死必须持续可见。 */
  private async flagStuckAgents(now: number) {
    const stuck: any[] = [];
    for (const a of (await this.st.list<any>({ prefix: "agent:" })).values()) {
      const id = String(a.agent_id ?? "");
      if (!id) continue;
      const isStuck = this.agentStuck(a, now);
      const since = Number(a.stuck_since_ms ?? 0);
      if (isStuck) {
        const started = since || now;
        const alertCount = Number(a.stuck_alert_count ?? (since ? 1 : 0));
        const lastAlert = Number(a.stuck_last_alert_ms ?? since ?? 0);
        let nextCount = alertCount;
        let nextLast = lastAlert;
        const unclaimed = Number(a.unclaimed_since_ms ?? 0) > 0;
        const deliveryFailures = Number(a.delivery_health?.consecutive_failures ?? 0);
        const deliveryBlocked = deliveryFailures >= 3;
        const deliveryError = String(a.delivery_health?.last_error ?? "").slice(0, 160);
        const deliveryQueue = Number(a.surface?.queue ?? 0);
        if (!since) {
          nextCount = 1;
          nextLast = now;
          await this.st.put(`agent:${id}`, { ...a, stuck_since_ms: started,
            stuck_alert_count: nextCount, stuck_last_alert_ms: nextLast });
          await this.append({ project: this.projectName(), sender: "system", topic: "alert",
              kind: "client_stuck", to: "admin",
              payload: { agent_id: id, unclaimed: unclaimed,
                unclaimed_task_id: a.unclaimed_task_id ?? null,
                delivery_failures: deliveryFailures, delivery_error: deliveryError,
                surface_queue: deliveryQueue,
                message: unclaimed
                  ? `节点收到任务 ${a.unclaimed_task_id ?? "?"} 后超过 10 分钟没有 claim（active_task_id 仍指向该未认领单）：`
                    + "已停止给它派新单，避免控制台继续显示假忙。请重启该节点；名下排队单可改派。"
                  : deliveryBlocked
                    ? `节点连续 ${deliveryFailures} 次外部投递失败（${deliveryError || "无错误详情"}），`
                      + `surface.queue=${deliveryQueue}：消息没有进入窗口，控制台却显示 idle。`
                      + "已停止给它派新单；请检查窗口/转发进程并重启该节点。"
                    : "节点心跳正常但 work=busy/surface=idle 且无 active_task_id："
                      + "客户端卡在投递或执行里，不会再 claim。需要重启该节点；它名下的定向单可改派。",
                work: a.work ?? null, surface: a.surface ?? null },
              dedupe_key: `client-stuck:${id}:${started}` }).catch(() => {});
        } else if (nextCount < STUCK_ESCALATE_MAX && now - nextLast >= STUCK_ESCALATE_MS) {
          nextCount++;
          nextLast = now;
          await this.st.put(`agent:${id}`, { ...a, stuck_since_ms: started,
            stuck_alert_count: nextCount, stuck_last_alert_ms: nextLast });
          await this.append({ project: this.projectName(), sender: "system", topic: "alert",
              kind: "client_stuck_escalated", to: "admin",
              payload: { agent_id: id, stuck_for_ms: now - started, alert_count: nextCount,
                unclaimed: unclaimed, unclaimed_task_id: a.unclaimed_task_id ?? null,
                delivery_failures: deliveryFailures, delivery_error: deliveryError,
                surface_queue: deliveryQueue,
                work: a.work ?? null, surface: a.surface ?? null,
                message: unclaimed
                  ? `节点仍未恢复（收到 ${a.unclaimed_task_id ?? "?"} 后未 claim）已 ${Math.round((now - started) / 60000)} 分钟；`
                    + "请重启节点，或把它名下的排队单改派给健康节点。"
                  : deliveryBlocked
                    ? `节点投递仍失败（连续 ${deliveryFailures} 次，${deliveryError || "无详情"}），`
                      + `surface.queue=${deliveryQueue}，已 ${Math.round((now - started) / 60000)} 分钟；`
                      + "请检查窗口/转发进程并重启节点。"
                    : `节点仍卡死（work=busy/surface=idle，无 active_task_id）已 ${Math.round((now - started) / 60000)} 分钟；`
                      + "请重启节点，或把它名下的排队单改派给健康节点。" },
              dedupe_key: `client-stuck-esc:${id}:${started}:${nextCount}` }).catch(() => {});
        }
        stuck.push({ agent_id: id, for_ms: now - started,
                     work: a.work?.state ?? null, surface: a.surface?.state ?? null,
                     kind: a.surface?.kind ?? null, alert_count: nextCount,
                     delivery_failures: deliveryFailures, delivery_error: deliveryError,
                     surface_queue: deliveryQueue });
      } else if (since) {
        await this.st.put(`agent:${id}`, { ...a, stuck_since_ms: 0,
          stuck_alert_count: 0, stuck_last_alert_ms: 0 });
      }
    }
    return { stuck };
  }

  /** 卡死节点名下“已通知但一直不 claim”的定向单，改派给同类空闲在线节点。
   *  没有空闲节点就不动，避免把单从卡死节点倒腾到另一个忙节点继续排队。 */
  private async failoverStuckNotifications(now: number, maxMoves = 3) {
    const agents = [...(await this.st.list<any>({ prefix: "agent:" })).values()];
    const byId = new Map<string, any>(agents.map((a: any) => [String(a.agent_id ?? ""), a]));
    const tasks = await this.listRawTasks();
    const stuckOwners = new Set<string>();
    const ghostGrace = this.ghostGraceMs();
    for (const a of agents) if (this.agentStuck(a, now)) stuckOwners.add(String(a.agent_id ?? ""));
    for (const a of agents) {
      const since = Number(a.ghost_since_ms ?? 0);
      if (since && now - since >= ghostGrace) stuckOwners.add(String(a.agent_id ?? ""));
    }
    if (!stuckOwners.size) return { moved: 0, skipped: "no_stuck_owner" };

    const busy = new Set<string>();
    for (const t of tasks) {
      if (!t?.to || this.isTerminalDispatch(t)) continue;
      if (["queued", "notified", "active"].includes(this.dispatchStateOf(t))) busy.add(String(t.to));
    }
    const healthy = agents.filter((a: any) => {
      const id = String(a.agent_id ?? "");
      if (!id || stuckOwners.has(id)) return false;
      const hb = Number(a.last_hb_ms ?? 0);
      if (!hb || now - hb >= RECLAIM_OFFLINE_MS) return false;
      if (busy.has(id)) return false;
      return true;
    });

    const candidates = tasks.filter((t: any) => {
      if (!t || !t.to || t.state !== "open") return false;
      if (!stuckOwners.has(String(t.to))) return false;
      const ds = this.dispatchStateOf(t);
      if (ds !== "notified" && ds !== "queued") return false;
      // queued 的单没有 notified_at；它已经排了至少 3 分钟才有必要搬。
      // notified 的单给 10 分钟，避免和客户端正常 claim 的窗口抢跑。
      const since = Number(ds === "notified" ? (t.notified_at ?? t.updated_at ?? t.created_at ?? now)
                                              : (t.updated_at ?? t.created_at ?? now));
      return now - since >= (ds === "notified" ? 10 * 60_000 : RECLAIM_MIN_IDLE_MS);
    }).sort((a: any, b: any) => this.compareQueue(a, b, now));
    if (!candidates.length) return { moved: 0, skipped: "no_stuck_queue" };

    const project = String((candidates[0] as any).project ?? this.projectName());
    let moved = 0;
    for (const t of candidates) {
      if (moved >= maxMoves) break;
      const fromKind = String((byId.get(String(t.to))?.surface?.kind) ?? "");
      const idx = healthy.findIndex((a: any) => String(a.surface?.kind ?? "") === fromKind);
      const target = idx >= 0 ? healthy.splice(idx, 1)[0] : null;
      if (!target) break;
      await this.reassignStaleDispatch(project, t, String(target.agent_id), true,
        `stuck_owner_failover：${String(t.to)} work=busy/surface=idle，${this.dispatchStateOf(t)} 单已改派`);
      moved++;
    }
    return { moved, skipped: moved ? undefined : "no_idle_same_kind" };
  }

  private async releaseOrphanClaims(now: number) {
    const minMs = Math.max(60_000, Number((this.env as any).ORPHAN_IDLE_MS ?? 30 * 60_000));
    const tasks = await this.listRawTasks();
    let released = 0;
    let headless = 0;
    let headlessSkipped = 0;
    let interactiveSkipped = 0;
    for (const t of tasks) {
      if (!t || t.state !== "claimed" || !t.owner) continue;
      if (Number(t.pending_submissions ?? 0) > 0) continue;
      if (now - Number(t.claimed_at ?? t.updated_at ?? now) < minMs) continue;
      const rec: any = await this.st.get(`agent:${t.owner}`).catch(() => null);
      const hb = Number(rec?.last_hb_ms ?? 0);
      if (!hb || now - hb > RECLAIM_OFFLINE_MS) continue;      // 离线归 releaseDeadOwnerClaims 管
      const s: any = rec?.surface ?? {};
      const kind = String(s.kind ?? "").toLowerCase();
      const interactive = kind === "window" || kind === "tmux";
      const workState = String(rec?.work?.state ?? "").toLowerCase();
      // headless 节点没有 surface 可“重发到同一个窗口”。但 headless 客户端
      // 的 work.state 不可靠：实测 muse-ext-004 在执行 claimed 任务时仍上报
      // work.state=idle（ISS-MX5JMMT0-E5B6CA），仅凭 surface idle 无法区分
      // “节点正在跑长任务”与“claim 上下文已丢失”。默认不自动回收，交由
      // 租约到期、心跳离线或管理员 reclaim 处理；需要旧行为时显式设置
      // ORPHAN_HEADLESS_RECLAIM=1。
      const isHeadless = kind === "none" || kind === "";
      const idleSurface = String(s.state ?? "") === "idle" || (isHeadless && !String(s.state ?? ""));
      if (!idleSurface || s.active_task_id) continue;
      if (!interactive && !isHeadless) continue;                // 未知后端不自作主张
      // 工作态 busy 说明节点在干活，surface idle 只是没有窗口投递；
      // interactive 分支此前会在这里误回收，headless 也不应例外。
      if (workState === "busy") continue;
      const id = String(t.task_id ?? t.id ?? "");
      const claimKey = String(t.claim_id ?? "") || String(t.claimed_at ?? "noclaim");
      // interactive 的 surface 只代表“窗口投递面”，不能证明任务没在执行：
      // 长任务、窗口重开、客户端的 active 指针更新窗口都会产生 idle+空 active。
      // 一旦误回收，原节点即使做完也会遇到 claim 被重派/提交 409（T-FIX-2004882）。
      // 因此默认只对管理侧告警，不自动改任务；需要旧行为时显式设置
      // ORPHAN_INTERACTIVE_RECLAIM=1。
      const allowOrphanReclaim = isHeadless
        ? String((this.env as any).ORPHAN_HEADLESS_RECLAIM ?? "0") === "1"
        : String((this.env as any).ORPHAN_INTERACTIVE_RECLAIM ?? "0") === "1";
      if (!allowOrphanReclaim) {
        if (isHeadless) {
          headlessSkipped++;
        } else {
          interactiveSkipped++;
          // 只告警、不抢单：让管理侧看到疑似孤儿 claim，同时给节点保留
          // 完成/提交的机会。dedupe 以 claim 为粒度，避免每分钟刷屏。
          await this.append({
            project: String((t as any).project ?? this.projectName()),
            sender: "system", topic: "alert", kind: "orphan_claim_suspect", to: "admin",
            payload: {
              task_id: id, title: t.title ?? "", owner: t.owner,
              surface_kind: kind || null, surface_state: String(s.state ?? ""),
              claim_id: String(t.claim_id ?? "") || null,
              claimed_for_ms: Math.max(0, now - Number(t.claimed_at ?? t.updated_at ?? now)),
              message: "交互节点自报 idle 且 active_task_id 为空；默认不自动重派，"
                + "避免误回收。请节点确认，或由管理侧 reclaim/reassign。",
            },
            dedupe_key: `orphan-suspect:${id}:${claimKey}`,
          }).catch(() => {});
        }
        continue;
      }
      if (claimKey && String(t.orphan_released_claim ?? "") === claimKey) continue;  // 同一 claim 只处理一次
      const leaseUntil = Number(t.lease_until ?? 0);
      const orphanReason = interactive
        ? "owner_idle_no_active：节点自报 idle 且 active_task_id 为空，claim 未在执行，已重新下发"
        : "owner_idle_headless：headless 节点自报 idle 且无 active_task_id，claim 已退回公共池";
      const base: any = { ...t, state: "open", owner: null, lease_until: 0, updated_at: now,
        orphan_released_at: now, orphan_released_claim: claimKey,
        reclaimed_at: now, reclaimed_from: t.owner,
        reclaim_trigger: "owner_idle_no_active" };
      const draft: any = interactive
        ? { ...base, dispatch_state: "notified", claim_only: false, notified_at: now,
            release_reason: orphanReason }
        : { ...base, to: null, dispatch_state: "queued", claim_only: false, notified_at: null,
            reclaim_trigger: "owner_idle_headless", release_reason: orphanReason };
      await this.st.put(`task:${id}`, draft);
      try {
        if (interactive) {
          // 先发 reclaimed 让客户端的 active 锁释放，再发 task；否则旧 active_task.json
          // 会把重派任务当“已有任务在跑”一直压在 SurfacePump 里（无声停摆）。
          await this.append({ project: String((t as any).project ?? this.projectName()),
            sender: "system", topic: "task", kind: "reclaimed", to: String(t.owner),
            payload: { task_id: id, prev_owner: t.owner, reason: "owner_idle_no_active",
                       trigger: "cron:orphan_idle", action: "redispatch", lease_until: leaseUntil,
                       lease_remaining_ms: Math.max(0, leaseUntil - now),
                       before_expiry: leaseUntil > now,
                       message: "服务端判定 claim 未在执行，已重新下发；先释放旧 active 锁再 claim。" },
            dedupe_key: `orphan-reclaim:${id}:${claimKey}:${now}` }).catch(() => {});
          await this.append({ project: String((t as any).project ?? this.projectName()),
            sender: "system", topic: "task", kind: "task", to: String(t.owner),
            payload: { task_id: id, title: t.title ?? "", body: withTaskExecutionRule(t.body ?? ""), work_item: true,
                       redispatch: true, reason: "orphan_claim",
                       trigger: "cron:orphan_idle", action: "redispatch",
                       lease_until: leaseUntil, lease_remaining_ms: Math.max(0, leaseUntil - now),
                       message: "你名下这单在服务端是 claimed，但你的 surface 自报 idle、没有 active_task_id，"
                         + "已重新下发；请重新 claim 后继续，或 release(state=open)。",
                       directive: taskDirective(t, String((t as any).project ?? this.projectName()),
                                                { source: "redispatch" }) },
            dedupe_key: `orphan:${id}:${claimKey}:${now}` });
        } else {
          await this.append({ project: String((t as any).project ?? this.projectName()),
            sender: "system", topic: "task", kind: "task",
            payload: { task_id: id, title: t.title ?? "", body: t.body ?? "", work_item: true,
                       public_release: true, reason: "orphan_headless",
                       trigger: "cron:orphan_idle", action: "release_to_pool",
                       lease_until: leaseUntil, lease_remaining_ms: Math.max(0, leaseUntil - now),
                       message: "headless 节点长期 idle 但仍持有 claim，任务已退回公共池，任何在线节点可 claim。" },
            dedupe_key: `orphan-public:${id}:${claimKey}:${now}` });
          headless++;
        }
      } catch (e: any) { console.warn("orphan redispatch failed", e?.message ?? e); }
      // 审计不能在 try 内：owner 通知失败时，管理侧仍必须能看到这次回收及原因。
      await this.appendReclaimAudit(String((t as any).project ?? this.projectName()), t, {
        reason: orphanReason,
        trigger: "cron:orphan_idle",
        action: interactive ? "redispatch" : "release_to_pool",
        actor: "system:cron",
        extra: { owner_surface_state: String(s.state ?? ""), claim_id: claimKey || null,
                 redispatch_to_owner: interactive },
      });
      released++;
    }
    return { released, headless, headless_skipped: headlessSkipped,
             interactive_skipped: interactiveSkipped };
  }

  /** 阻塞台账：把 blocked 任务按阻塞时长排序，标出缺原因/缺解除条件的条目。
   *  不改状态——是否解阻是管理侧裁决；这里只负责老化统计、告警与补录入口。 */
  private async blockedAgingRows(now: number) {
    const tasks = (await this.listRawTasks()).filter((t: any) => t && t.state === "blocked");
    return tasks.map((t: any) => {
      const since = Number(t.blocked_at ?? 0) || Number(t.updated_at ?? t.created_at ?? now);
      const reason = String(t.blocked_reason ?? "").trim();
      const unblock = String(t.unblock_when ?? "").trim();
      return {
        task_id: String(t.task_id ?? t.id ?? ""),
        title: String(t.title ?? ""),
        blocked_for_ms: Math.max(0, now - since),
        blocked_at: since || null,
        blocked_by: t.blocked_by ?? t.released_by ?? null,
        blocked_reason: reason || BLOCKED_REASON_FALLBACK,
        blocked_reason_missing: !reason || reason === "unspecified" || reason.startsWith("未填写阻塞原因"),
        unblock_when: unblock || null,
        // release 不带 reason 时服务端会写一条固定的占位文案，它等于“没写”，不能算已补录。
        reason_missing: !reason || reason === "unspecified" || reason.startsWith("未填写阻塞原因"),
        unblock_missing: !unblock,
      };
    }).sort((a: any, b: any) => b.blocked_for_ms - a.blocked_for_ms);
  }

  /** cron/tick：阻塞老化汇总 + 对「超 72 小时且缺原因/解除条件」的任务周期告警。 */
  private async blockedAging(now: number) {
    const rows = await this.blockedAgingRows(now);
    const stale = rows.filter((r: any) => r.blocked_for_ms >= BLOCKED_STALE_MS);
    const missingReason = rows.filter((r: any) => r.reason_missing);
    const missingUnblock = rows.filter((r: any) => r.unblock_missing);
    const bucket = Math.floor(now / BLOCKED_ALERT_EVERY_MS);
    let alerted = 0;
    for (const r of stale.filter((x: any) => x.reason_missing || x.unblock_missing)) {
      const dedupe = `blocked-aging:${r.task_id}:${bucket}`;
      if (await this.st.get(`dedupe:system:${dedupe}`).catch(() => null)) continue;
      await this.append({ project: this.projectName(), sender: "system", topic: "alert",
        kind: "blocked_aging", to: "admin",
        payload: { task_id: r.task_id, title: r.title, blocked_for_ms: r.blocked_for_ms,
                   blocked_by: r.blocked_by, blocked_reason: r.blocked_reason,
                   unblock_when: r.unblock_when, reason_missing: r.reason_missing,
                   unblock_missing: r.unblock_missing,
                   message: "阻塞超过 72 小时且缺少原因/解除条件：请裁决解阻、关闭重复单，或补录原因与解除条件。" },
        dedupe_key: dedupe }).catch(() => {});
      alerted++;
    }
    return { total: rows.length, stale: stale.length,
             missing_reason: missingReason.length, missing_unblock: missingUnblock.length,
             oldest_ms: rows.length ? rows[0].blocked_for_ms : 0,
             alerted, top: rows.slice(0, 5) };
  }

  /** 管理端：完整阻塞老化清单（含 topN 之外的所有条目）。 */
  private async blockedAgingList() {
    const now = Date.now();
    const rows = await this.blockedAgingRows(now);
    return json({ ok: true, total: rows.length,
                  stale: rows.filter((r: any) => r.blocked_for_ms >= BLOCKED_STALE_MS).length,
                  missing_reason: rows.filter((r: any) => r.reason_missing).length,
                  missing_unblock: rows.filter((r: any) => r.unblock_missing).length,
                  oldest_ms: rows.length ? rows[0].blocked_for_ms : 0, tasks: rows });
  }

  /** 管理端：补录阻塞原因/解除条件（只改元数据，不动状态与 owner）。 */
  private async annotateBlocked(b: any) {
    if (b?.sender !== "admin") return json({ error: "admin_only" }, 403);
    const id = this.taskIdOf(b);
    if (!id) return json({ error: "task_id_required" }, 422);
    const t: any = await this.st.get(`task:${id}`);
    if (!t) return json({ error: "not_found", task_id: id }, 404);
    if (t.state !== "blocked")
      return json({ error: "not_blocked", state: t.state,
                    hint: "只有 blocked 任务需要补录阻塞原因；其它状态请用 release/reassign。" }, 409);
    const hasReason = b?.reason !== undefined;
    const hasUnblock = b?.unblock_when !== undefined;
    if (!hasReason && !hasUnblock)
      return json({ error: "nothing_to_update", hint: "至少提供 reason 或 unblock_when 之一。" }, 422);
    const reason = hasReason ? String(b.reason ?? "").trim().slice(0, 500) : null;
    const unblock = hasUnblock ? String(b.unblock_when ?? "").trim().slice(0, 300) : null;
    if (hasReason && reason === "" && hasUnblock && unblock === "")
      return json({ error: "nothing_to_update", hint: "reason 与 unblock_when 不能同时清空。" }, 422);
    const now = Date.now();
    const task: any = { ...t, updated_at: now,
                        blocked_by: t.blocked_by ?? "admin",
                        blocked_at: Number(t.blocked_at ?? 0) || now };
    if (hasReason) task.blocked_reason = reason;
    if (hasUnblock) task.unblock_when = unblock;
    await this.st.put(`task:${id}`, task);
    await this.append({ project: String(b.project ?? t.project ?? this.projectName()),
      sender: "admin", topic: "task", kind: "blocked_annotated",
      payload: { task_id: id, blocked_reason: task.blocked_reason ?? null,
                 unblock_when: task.unblock_when ?? null, blocked_by: task.blocked_by },
      dedupe_key: `blocked-annotate:${id}:${now}` }).catch(() => {});
    return json({ ok: true, task });
  }

  /** 交付全部取走、也没有 pending/rejected 报告，却停在 released 的历史卡单：
   *  取走即受理，直接结单。每 tick 小批处理，避免 700+ 一次性写爆 DO。 */
  private async settleReleasedBacklog(now: number, maxClose = 40) {
    const tasks = (await this.listRawTasks()).filter((t: any) =>
      t && t.state === "released" && Number(t.pending_submissions ?? 0) === 0);
    if (!tasks.length) return { closed: 0, remaining: 0 };
    const project = String((tasks[0] as any).project ?? this.projectName());
    const ids = tasks.map((t: any) => String(t.task_id ?? t.id ?? ""));
    const blocking = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 80) {
      const chunk = ids.slice(i, i + 80);
      const ph = chunk.map(() => "?").join(",");
      const r = await this.env.DB.prepare(
        `SELECT task_id, COUNT(*) AS n FROM submissions
          WHERE project = ? AND task_id IN (${ph}) AND state != 'archived'
            AND (review_state IS NULL OR review_state IN ('pending','rejected'))
          GROUP BY task_id`).bind(project, ...chunk).all<any>().catch(() => ({ results: [] }));
      for (const row of r.results ?? []) blocking.set(String(row.task_id), Number(row.n ?? 0));
    }
    const closable = tasks.filter((t: any) => !(blocking.get(String(t.task_id ?? t.id)) ?? 0));
    let closed = 0;
    for (const t of closable.slice(0, maxClose)) {
      const id = String(t.task_id ?? t.id ?? "");
      const task: any = { ...t, state: "done", owner: null, lease_until: 0,
        pending_submissions: 0, updated_at: now, closed_at: now, closed_by: "collection",
        dispatch_state: "closed", claim_only: false, notified_at: null };
      await this.st.put(`task:${id}`, task);
      await this.closeIssueForTask(task);
      await this.append({ project: String((t as any).project ?? project),
        sender: "system", topic: "task", kind: "done", to: t.owner ?? t.to ?? undefined,
        payload: { task_id: id, title: t.title ?? "", closed_by: "collection", backlog: true,
                   message: "交付均已取走，自动结单。" },
        dedupe_key: `close:${id}` }).catch(() => {});
      closed++;
    }
    return { closed, remaining: Math.max(0, closable.length - closed) };
  }

  /** 活着但长时间不动的 claimed 任务：前 3 次只提醒；8 小时后升级。
   *  - 二次 claim（节点正在跑另一单）：直接退回公共池，避免两个槽位被一个节点占死；
   *  - active claim（可能真在跑长任务）：给管理侧一条最终告警，不自动杀。
   */
  private async pingStalledClaims(now: number) {
    const tasks = await this.listRawTasks();
    const agents = new Map<string, any>();
    for (const a of (await this.st.list<any>({ prefix: "agent:" })).values())
      agents.set(String(a.agent_id ?? ""), a);
    let pinged = 0;
    let finalized = 0;
    let released = 0;
    for (const t of tasks) {
      if (!t || t.state !== "claimed" || !t.owner) continue;
      if (Number(t.pending_submissions ?? 0) > 0) continue;
      const age = now - Number(t.claimed_at ?? t.updated_at ?? now);
      if (age < 4 * 3600_000) continue;
      const id = String(t.task_id ?? t.id ?? "");
      const n = Number(t.stall_pings ?? 0);
      if (n >= 3) {
        if (age < STALLED_FINAL_MS || Number(t.stall_final_alerted_at ?? 0) > 0) continue;
        const rec: any = agents.get(String(t.owner)) ?? null;
        const activeId = String(rec?.surface?.active_task_id ?? rec?.work?.task_id ?? "").trim();
        const secondary = !!activeId && activeId !== id;
        if (secondary) {
          const leaseUntil = Number(t.lease_until ?? 0);
          const reason = `stalled_secondary：${t.owner} 正在跑 ${activeId}，这单 ${Math.round(age / 3600_000)} 小时无进展，已退回公共池`;
          const draft: any = { ...t, state: "open", owner: null, lease_until: 0, updated_at: now,
            to: null, dispatch_state: "queued", claim_only: false, notified_at: null,
            stall_released_at: now,
            reclaimed_at: now, reclaimed_from: t.owner, reclaim_trigger: "stalled_secondary",
            release_reason: reason };
          await this.st.put(`task:${id}`, draft);
          await this.append({ project: String((t as any).project ?? this.projectName()),
            sender: "system", topic: "task", kind: "reclaimed_away", to: String(t.owner),
            payload: { task_id: id, reason: "stalled_secondary", active_task_id: activeId,
                       trigger: "cron:stalled_secondary", actor: "system:cron",
                       action: "release_to_pool", lease_until: leaseUntil,
                       lease_remaining_ms: Math.max(0, leaseUntil - now),
                       before_expiry: leaseUntil > now,
                       message: "这单已在你名下超过 8 小时且你不是当前 active 任务，已退回公共池以免占槽。" },
            dedupe_key: `stalled-secondary:${id}:${now}` }).catch(() => {});
          await this.appendReclaimAudit(String((t as any).project ?? this.projectName()), t, {
            reason: `stalled_secondary：owner=${t.owner} 正在跑 ${activeId}，本单 ${Math.round(age / 3600_000)} 小时无进展`,
            trigger: "cron:stalled_secondary", action: "release_to_pool", actor: "system:cron",
            extra: { active_task_id: activeId, claimed_for_ms: age },
          });
          await this.append({ project: String((t as any).project ?? this.projectName()),
            sender: "system", topic: "task", kind: "task",
            payload: { task_id: id, title: t.title ?? "", body: t.body ?? "", work_item: true,
                       public_release: true, reason: "stalled_secondary",
                       trigger: "cron:stalled_secondary", action: "release_to_pool",
                       message: "节点长占的二次 claim 已退回公共池，任何空闲节点可 claim。" },
            dedupe_key: `stalled-public:${id}:${now}` }).catch(() => {});
          released++;
        } else {
          await this.st.put(`task:${id}`, { ...t, stall_final_alerted_at: now });
          await this.append({ project: String((t as any).project ?? this.projectName()),
            sender: "system", topic: "alert", kind: "claim_stalled_final", to: "admin",
            payload: { task_id: id, title: t.title ?? "", owner: t.owner, claimed_for_ms: age,
                       active_task_id: activeId || null,
                       message: "任务 claim 超过 8 小时仍无进展，且看起来是节点当前 active 任务；"
                         + "请让节点交进度，或由管理侧强制收回/改派。" },
            dedupe_key: `stall-final:${id}` }).catch(() => {});
          finalized++;
        }
        continue;
      }
      const last = Number(t.stall_ping_at ?? 0);
      if (last && now - last < 2 * 3600_000) continue;
      await this.st.put(`task:${id}`, { ...t, stall_pings: n + 1, stall_ping_at: now });
      await this.append({ project: String((t as any).project ?? this.projectName()),
        sender: "system", topic: "task", kind: "task_ping", to: String(t.owner),
        payload: { task_id: id, title: t.title ?? "", claimed_for_ms: age, ping: n + 1,
                   message: `这单已在你名下 ${Math.round(age / 3600_000)} 小时没有任何状态变化：`
                     + "要么交一版（哪怕先 report 进度），要么 release(state=open) 让别的节点接。"
                     + "连续不响应会被管理侧强制收回。" },
        dedupe_key: `stall-ping:${id}:${n + 1}` }).catch(() => {});
      if (n === 0) {
        await this.append({ project: String((t as any).project ?? this.projectName()),
          sender: "system", topic: "alert", kind: "claim_stalled", to: "admin",
          payload: { task_id: id, title: t.title ?? "", owner: t.owner, claimed_for_ms: age,
                     message: "任务 claim 超过 4 小时无进展；可让节点交进度，或在任务页强制收回。" },
          dedupe_key: `stall-alert:${id}` }).catch(() => {});
      }
      pinged++;
    }
    return { pinged, finalized, released };
  }

  /** cron 每分钟的主动再平衡：把离线节点队列里的任务挪给「手上完全没单」的在线节点。
   *  claim-next 兜底只在节点主动来领时才生效；很多节点是收推送的，不会自己来领，
   *  所以这里补一个服务端主动搬运，否则 18 件单会一直烂在离线节点队列里。 */
  private async rebalanceOfflineQueues(now: number, maxMoves = 6) {
    const tasks = await this.listRawTasks();
    const hb = new Map<string, number>();
    for (const a of (await this.st.list<any>({ prefix: "agent:" })).values())
      hb.set(String(a.agent_id ?? ""), Number(a.last_hb_ms ?? 0));
    const age = (id: string) => { const v = hb.get(id) ?? 0; return v ? now - v : Infinity; };

    const idle: { id: string }[] = [];
    for (const id of hb.keys()) {
      if (!id || age(id) >= RECLAIM_OFFLINE_MS) continue;          // 离线节点不能接单
      const busy = tasks.some((t: any) => t && t.to === id && !this.isTerminalDispatch(t)
        && ["queued", "notified", "active"].includes(this.dispatchStateOf(t)));
      if (!busy) idle.push({ id });
    }
    if (!idle.length) return { moved: 0, skipped: "no_idle_online_node" };

    const stale = tasks.filter((t: any) => {
      if (!t || !t.to || t.to === "" || t.state !== "open") return false;
      if (!["queued", "notified"].includes(this.dispatchStateOf(t))) return false;
      if (!this.retryReady(t, now)) return false;
      if (now - Number(t.updated_at ?? t.created_at ?? 0) <= RECLAIM_MIN_IDLE_MS) return false;
      return age(String(t.to)) >= RECLAIM_OFFLINE_MS;
    }).sort((a: any, b: any) => this.compareQueue(a, b, now));
    if (!stale.length) return { moved: 0, skipped: "no_stale_queue" };

    const project = String((stale[0] as any).project ?? this.projectName());
    let moved = 0;
    for (const t of stale) {
      if (moved >= maxMoves) break;
      const target = idle.shift();
      if (!target) break;
      await this.reassignStaleDispatch(project, t, target.id, true);
      moved++;
    }
    return { moved };
  }

  /** 清理历史重复建单：同 title/body/issue 的活跃任务只留一个代表。
   *  只关 open 且无 owner 的重复项；claimed 不动（避免从正在跑的节点手里抢单）。
   *  有 done 代表时，open 的重复项直接结单；只有多条 open 时保留最早的一条。 */
  private async dedupeDuplicateTasks(now: number, maxClose = 20) {
    const tasks = await this.listRawTasks();
    const groups = new Map<string, any[]>();
    for (const t of tasks) {
      if (!t || t.dedupe_allowed) continue;
      const title = String(t.title ?? "").trim();
      const body = String(t.body ?? "").trim();
      if (!title && !body) continue;
      const created = Number(t.created_at ?? t.updated_at ?? 0);
      const fp = `${taskFingerprint(t)}\u0002${Math.floor(created / TASK_DEDUPE_BATCH_MS)}`;
      const arr = groups.get(fp) ?? [];
      arr.push(t);
      groups.set(fp, arr);
    }
    let closed = 0;
    let grouped = 0;
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const open = group.filter((t: any) => t.state === "open" && !t.owner
        && Number(t.pending_submissions ?? 0) === 0);
      if (!open.length) continue;
      const done = group.filter((t: any) => t.state === "done")
        .sort((a: any, b: any) => Number(b.closed_at ?? b.updated_at ?? 0) - Number(a.closed_at ?? a.updated_at ?? 0))[0];
      const claimed = group.filter((t: any) => t.state === "claimed")
        .sort((a: any, b: any) => Number(a.claimed_at ?? a.updated_at ?? 0) - Number(b.claimed_at ?? b.updated_at ?? 0))[0];
      const oldestOpen = [...open].sort((a: any, b: any) =>
        Number(a.created_at ?? a.updated_at ?? 0) - Number(b.created_at ?? b.updated_at ?? 0))[0];
      const keep = done ?? claimed ?? oldestOpen;
      if (!done && !claimed && open.length < 2) continue;
      grouped++;
      for (const t of open) {
        if (closed >= maxClose) break;
        if (String(t.task_id ?? t.id ?? "") === String(keep?.task_id ?? keep?.id ?? "")) continue;
        const id = String(t.task_id ?? t.id ?? "");
        const draft: any = { ...t, state: "done", owner: null, lease_until: 0, updated_at: now,
          closed_at: now, closed_by: "dedupe", pending_submissions: 0,
          duplicate_of: String(keep?.task_id ?? keep?.id ?? ""),
          dispatch_state: "closed",
          release_reason: "duplicate_guard：同 title/body/issue 已有代表任务，重复项自动结单" };
        await this.st.put(`task:${id}`, draft);
        await this.append({ project: String((t as any).project ?? this.projectName()),
          sender: "system", topic: "task", kind: "done", to: t.owner ?? t.to ?? "admin",
          payload: { task_id: id, title: t.title ?? "", closed_by: "dedupe",
                     duplicate_of: draft.duplicate_of,
                     message: "检测到同标题/正文/Issue 的重复任务，已自动结单；保留代表任务继续执行。" },
          dedupe_key: `dedupe-close:${id}` }).catch(() => {});
        closed++;
      }
    }
    return { closed, groups: grouped };
  }

  private async tick(b: any = {}) {
    const now = Date.now();
    let reclaimed = 0;
    const r = await this.st.list<Task>({ prefix: "task:" });
    // S5：cron 主动扫长期排队/离线目标；同一任务 6 小时内只提醒一次，管理侧不必一直开着观测页。
    const hbBy = new Map<string, number>();
    for (const a of (await this.st.list<any>({ prefix: "agent:" })).values())
      hbBy.set(String(a.agent_id ?? ""), Number(a.last_hb_ms ?? 0));
    // 历史 open+closed/active 自愈：先修台账，再跑队列补位和告警，避免把可领单算成不可领。
    const claimableHeal = await this.healOpenTaskStates(now, [...r.values()]).catch((e: any) => {
      console.warn("claimable task heal failed", e?.message ?? e);
      return { healed: 0, scanned: 0 };
    });
    // blocked 旧数据补录：历史上有些 release(blocked) 没带 reason，管理侧只能逐单猜。
    // 这里给空原因补一条可读兜底；blockedAgingRows 的 reason_missing 继续为 true，
    // 页面可以筛出来要求 owner/管理台补录真实原因。
    for (const [k, t] of r) {
      if (t.state !== "blocked") continue;
      const reason = String((t as any).blocked_reason ?? "").trim();
      if (reason && reason !== BLOCKED_REASON_FALLBACK && !reason.startsWith("未填写阻塞原因")) continue;
      const next = {
        ...t,
        blocked_at: Number((t as any).blocked_at ?? 0) || now,
        blocked_reason: reason || BLOCKED_REASON_FALLBACK,
        blocked_reason_missing: true,
        blocked_by: (t as any).blocked_by ?? (t as any).released_by ?? null,
        updated_at: now,
      };
      await this.st.put(k, next);
      await this.append({
        project: String((t as any).project ?? this.projectName()),
        sender: "system", topic: "alert", kind: "blocked_reason_backfilled", to: "admin",
        payload: { task_id: (t as any).task_id ?? (t as any).id,
                   blocked_reason: next.blocked_reason, blocked_by: next.blocked_by,
                   message: "blocked 任务缺少可读原因，已补兜底文案；请 owner/管理台补录真实原因。" },
        dedupe_key: `blocked-reason-backfill:${(t as any).task_id ?? (t as any).id}:${now}`,
      }).catch(() => {});
    }
    // 租约续期改到 tick：只对“剩余租期不足一半 + owner 心跳仍新鲜”的 claimed 任务续。
    // 离线 owner 绝不能续租，否则 releaseDeadOwnerClaims 永远等不到过期。
    const renewBefore = now + Math.floor(this.taskLeaseMs() / 2);
    for (const [k, t] of r) {
      if (t.state !== "claimed" || !t.owner) continue;
      const ownerId = String(t.owner);
      const ownerHb = hbBy.get(ownerId) ?? 0;
      const wsAlive = this.hasLiveWebSocket(ownerId);
      // WS 连着也是存活：REST 心跳 TLS 失败时不能停止续租，否则租约到期
      // 仍会把正在执行的 claim 收走。
      if ((!ownerHb || now - ownerHb > RECLAIM_OFFLINE_MS) && !wsAlive) continue;
      if (Number(t.lease_until ?? 0) < renewBefore && Number(t.lease_until ?? 0) > now) {
        await this.st.put(k, { ...t, lease_until: now + this.taskLeaseMs() });
      }
    }
    for (const t of r.values()) {
      if (!t.to || t.state !== "open" || this.dispatchStateOf(t) !== "queued") continue;
      if (t.claim_only === true) continue;
      const age = Math.max(0, now - Number(t.created_at ?? now));
      const hb = hbBy.get(String(t.to)) ?? 0;
      const offlineAge = hb ? now - hb : Infinity;
      if (age < QUEUE_STALE_MS && offlineAge < QUEUE_OFFLINE_STALE_MS) continue;
      const key = `queue-alert:${String(t.task_id ?? t.id ?? "")}`;
      const last = await this.st.get<number>(key).catch(() => 0);
      if (last && now - Number(last) < 6 * 3600_000) continue;
      await this.st.put(key, now).catch(() => {});
      await this.append({
        project: String((t as any).project ?? this.projectName()),
        sender: "system", topic: "alert", kind: "queue_stale", to: "admin",
        payload: {
          task_id: t.task_id ?? t.id, title: t.title ?? "", to: t.to,
          age_ms: age, target_offline: offlineAge >= QUEUE_OFFLINE_STALE_MS,
          reason: age >= QUEUE_STALE_MS && offlineAge >= QUEUE_OFFLINE_STALE_MS
            ? "排队超时且目标离线" : age >= QUEUE_STALE_MS
            ? "排队超过 2 小时" : "目标离线超过 1 小时",
          message: "排队任务长期未消化；可在观测页退回公共池或改派在线节点。",
        },
        dedupe_key: `queue-stale:${String(t.task_id ?? t.id ?? "")}:${now}`,
      }).catch(() => {});
    }
    for (const [k, t] of r) {
      if (t.state === "claimed" && t.lease_until < now) {
        const prevOwner = t.owner;
        const leaseUntil = Number(t.lease_until ?? 0);
        const draft: any = { ...t, state: "open", owner: null, lease_until: 0,
                             updated_at: now, reclaimed_at: now, reclaimed_from: prevOwner,
                             reclaim_trigger: "lease_expired",
                             release_reason: `lease_expired：${prevOwner ?? "unknown"} 的租约已于 `
                               + `${new Date(leaseUntil).toISOString()} 到期，任务退回公共池`,
                             // 定向任务过期后仍占着原目标的槽位，避免自动把下一条灌给
                             // 可能已经失联的同一个窗口；公共池则必须回到 queued 可领态。
                             ...(t.to ? { dispatch_state: "notified" } : { dispatch_state: "queued" }),
                             claim_only: false, notified_at: t.to ? t.notified_at ?? now : null };
        await this.st.put(k, draft);
        await this.append({ project: (t as any).project ?? this.projectName(),
                            sender: "system", topic: "task", kind: "reclaimed",
                            to: prevOwner ?? (t as any).to ?? undefined,
                            payload: { task_id: (t as any).task_id ?? (t as any).id, prev_owner: prevOwner,
                                       reason: "lease_expired", trigger: "cron:tick", actor: "system:cron",
                                       action: "release_to_pool", lease_until: leaseUntil,
                                       lease_remaining_ms: 0, before_expiry: false,
                                       reclaimed_at: now },
                            max_per_min: 1000,
                            dedupe_key: `reclaim:${(t as any).task_id ?? (t as any).id}:${now}` });
        await this.appendReclaimAudit(String((t as any).project ?? this.projectName()), t, {
          reason: `lease_expired：租约到期（原至 ${new Date(leaseUntil).toISOString()}）`,
          trigger: "cron:tick", action: "release_to_pool", actor: "system:cron",
          extra: { expired_at: leaseUntil },
        });
        reclaimed++;
      }
    }
    const deadOwner = await this.releaseDeadOwnerClaims(now).catch((e: any) => {
      console.warn("dead owner release failed", e?.message ?? e);
      return { released: 0 };
    });
    const orphan = await this.releaseOrphanClaims(now).catch((e: any) => {
      console.warn("orphan claim release failed", e?.message ?? e);
      return { released: 0 };
    });
    // 节点从 busy 回到 idle 没有 release 事件可触发；只在 tick 里补位，
    // 否则定向 queued 任务会一直等到下一次人工操作/离线改派。
    // 先清理长期未认领的 notified 单，否则它们会继续占着 max_parallel 槽位，
    // promoteQueue 看到 inFlight 已满就直接返回。
    const notifiedRetry = await this.expireUnclaimedNotifications(now).catch((e: any) => {
      console.warn("notified expiry failed", e?.message ?? e);
      return { requeued: 0, released: 0, cleared_active: 0, skipped: 0 };
    });
    const queuePromotion = await this.promoteIdleQueues(now).catch((e: any) => {
      console.warn("idle queue promotion failed", e?.message ?? e);
      return { queued_agents: 0, agents: 0, promoted: 0, skipped: 0 };
    });
    const ghostFlag = await this.flagGhostAgents(now).catch((e: any) => {
      console.warn("ghost flag failed", e?.message ?? e);
      return { agents: [] as any[] };
    });
    const ghost = await this.releaseGhostClaims(now).catch((e: any) => {
      console.warn("ghost claim release failed", e?.message ?? e);
      return { released: 0, agents: 0 };
    });
    const stuckFlag = await this.flagStuckAgents(now).catch((e: any) => {
      console.warn("stuck flag failed", e?.message ?? e);
      return { stuck: [] as any[] };
    });
    const failover = await this.failoverStuckNotifications(now).catch((e: any) => {
      console.warn("stuck failover failed", e?.message ?? e);
      return { moved: 0, skipped: "error" };
    });
    const settled = await this.settleReleasedBacklog(now).catch((e: any) => {
      console.warn("released backlog settle failed", e?.message ?? e);
      return { closed: 0, remaining: 0 };
    });
    const dedupe = await this.dedupeDuplicateTasks(now).catch((e: any) => {
      console.warn("duplicate dedupe failed", e?.message ?? e);
      return { closed: 0, groups: 0 };
    });
    const blocked = await this.blockedAging(now).catch((e: any) => {
      console.warn("blocked aging failed", e?.message ?? e);
      return { total: 0, stale: 0, missing_reason: 0, missing_unblock: 0, oldest_ms: 0, alerted: 0, top: [] };
    });
    const stalled = await this.pingStalledClaims(now).catch(() => ({ pinged: 0 }));
    const balance = await this.rebalanceOfflineQueues(now).catch((e: any) => {
      console.warn("rebalance failed", e?.message ?? e);
      return { moved: 0, skipped: "error" };
    });
    const project = String(b?.project ?? "").trim();
    const idle = project ? await this.idleTick(project) : { reminded: 0, flagged: 0 };
    // 兜底：alarm 没触发时，每分钟 cron 也把 webhook 重试队列推一遍。
    const webhook = await this.flushWebhooks();
    const retry = await this.processRetries();
    return json({ ok: true, reclaimed, claimable_heal: claimableHeal,
                  dead_owner: deadOwner, orphan,
                  notified_retry: notifiedRetry,
                  queue_promotion: queuePromotion,
                  ghost: { agents: ghostFlag.agents, released: ghost.released },
                  stuck: { agents: stuckFlag.stuck, failover },
                  settled, dedupe,
                  blocked: { total: blocked.total, stale: blocked.stale,
                             missing_reason: blocked.missing_reason,
                             missing_unblock: blocked.missing_unblock,
                             oldest_ms: blocked.oldest_ms, alerted: blocked.alerted },
                  stalled,
                  rebalanced: balance, webhook, retry, ...idle });
  }
}

/** 统一响应序列化：不输出异常堆栈字段（错误响应只留稳定的 error code）。 */
function jsonBody(value: unknown): string {
  return JSON.stringify(value, (key, val) =>
    key === "stack" || key === "stackTrace" ? undefined : val);
}

function json(o: unknown, status = 200) {
  return new Response(jsonBody(o), { status, headers: { "content-type": "application/json" } });
}
