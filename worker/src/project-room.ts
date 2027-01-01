import { taskDirective, continueDirective, withTaskExecutionRule } from "./directive";
import { buildDispatchHealth, parseTaskFull, parseTaskLimit, parseTaskOffset, selectTaskPage, trimTaskForList } from "./task-list";
import { Env, Msg, Task, ClientEvent, IDLE_AFTER_DEFAULT_S, IDLE_DEFAULT_MESSAGE, IDLE_FOLLOWUP_DEFAULT_S, IDLE_ONLINE_MS } from "./types";
const LATEST_KEEP = 2000;
const DEDUPE_TTL_MS = 7 * 86400_000;
const DEDUPE_LEGACY_MAX = 5000;
const DEFAULT_TASK_LEASE_MS = 12 * 60 * 60_000;
export const ACTIVE_TASK_LIMIT = 5;
const MAX_ACTIVE_TASKS = 20;
const DEFAULT_SURFACE_PARALLEL = 1;
const DEFAULT_HEADLESS_PARALLEL = 2;
const MAX_PARALLEL_TASKS = 8;
const DEFAULT_TASK_PRIORITY = 2;
const MAX_TASK_PRIORITY = 3;
const PRIORITY_AGING_MS = 30 * 60_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_ATTEMPTS = 10;
const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = 5 * 60_000;
const QUEUE_STALE_MS = 2 * 60 * 60_000;
const QUEUE_OFFLINE_STALE_MS = 60 * 60_000;
const NOTIFIED_STALE_MS = 10 * 60_000;
const NOTIFIED_PUBLIC_MS = 30 * 60_000;
const NOTIFIED_MAX_ATTEMPTS = 3;
// 心跳是最贵的 DO 请求来源：31 个节点 30s 心跳一个月约 270 万次，已超过 DO 免费 100 万。
// 服务端默认把心跳拉到 120s；管理员显式设置 remote_control.heartbeat_s 时以显式值为准。
const DEFAULT_HEARTBEAT_S = 120;
const RECLAIM_OFFLINE_MS = 10 * 60_000;
const RECLAIM_OWNER_OFFLINE_MS = 30 * 60_000;
const RECLAIM_MIN_IDLE_MS = 3 * 60_000;
const API_ALIVE_THROTTLE_MS = 30_000;
const GHOST_NOTICE_MS = 60_000;
const BLOCKED_STALE_MS = 72 * 3600_000;
const BLOCKED_ALERT_EVERY_MS = 7 * 86400_000;
const RECLAIM_SCAN_MAX = 60;
const STALLED_FINAL_MS = 8 * 3600_000;
const STUCK_ESCALATE_MS = 30 * 60_000;
const STUCK_ESCALATE_MAX = 3;
const TASK_DEDUPE_ACTIVE_STATES = ["open", "claimed", "blocked"];
const TASK_DEDUPE_BATCH_MS = 30 * 60_000;
const BLOCKED_REASON_FALLBACK = "未填写阻塞原因：release 时没有带 reason；可再次 release(state=blocked, reason=...) 补录，或由管理台补录后 reopen";
const CLIENT_ERROR_RECENT_MS = 30 * 60_000;
const DO_ADMIN_ONLY = new Set(["tasks/list", "tasks/get", "tasks/active-load", "tasks/create", "tasks/allocate-id", "tasks/timeline", "tasks/update-body", "tasks/submission-settled", "tasks/revive-for-submit", "tasks/blocked-aging",
  "tasks/annotate-block", "tasks/admin-retry", "tasks/admin-merge", "tasks/admin-requeue", "tasks/admin-hold", "observability", "ci/status", "broadcast", "agent/list", "agent/get", "agent/control", "agent/activity", "agents/config", "agents/idle-list", "agents/idle-remind", "agent/remove",
  "webhook/get", "webhook/set", "webhook/test", "snapshot", "cron/tick",]);
function clampPriority(v: unknown): number { if (v === undefined || v === null || String(v).trim() === "") return DEFAULT_TASK_PRIORITY;
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_TASK_PRIORITY; return Math.max(0, Math.min(MAX_TASK_PRIORITY, Math.floor(n))); }
function taskFingerprint(t: any): string { const norm = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();
  return [norm(t?.title), norm(t?.body), norm(t?.issue_id)].join("\u0001"); }
function parseDeadlineAt(v: unknown): number | null { if (v === undefined || v === null || String(v).trim() === "") return null;
  if (typeof v === "number" && Number.isFinite(v)) return v > 0 ? v : null; const s = String(v).trim();
  if (/^\d+$/.test(s)) { const n = Number(s); return n > 0 ? n : null; }
  const t = Date.parse(s); return Number.isFinite(t) ? t : null; }
const BLOCKED_CODES = ["premise", "resource", "context", "missing_artifact", "permission", "dependency", "other"] as const;
function normalizeBlockedCode(v: unknown): string | null { const s = String(v ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  return (BLOCKED_CODES as readonly string[]).includes(s) ? s : null; }
function normalizeTaskRequirements(raw: any): { min_mem_mb?: number; min_cpu_cores?: number; build?: boolean; platform?: string } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null; const out: any = {};
  const mem = Number(raw.min_mem_mb ?? raw.min_ram_mb); if (Number.isFinite(mem) && mem > 0) out.min_mem_mb = Math.min(1_048_576, Math.floor(mem));
  const cpu = Number(raw.min_cpu_cores ?? raw.min_cores); if (Number.isFinite(cpu) && cpu > 0) out.min_cpu_cores = Math.min(1024, Math.floor(cpu));
  if (raw.build === true) out.build = true; const platform = String(raw.platform ?? "").trim().toLowerCase();
  if (/^(windows|linux|darwin|macos)(-(x64|arm64|aarch64))?$/.test(platform)) out.platform = platform;
  return Object.keys(out).length ? out : null; }
// 旧任务很多没显式带 requirements，但标题已明确是 Windows 实机/黑盒测试；保守从标题补 platform，避免公共池被 Linux 节点误领。
function inferTaskRequirements(title: any, _body?: any): { platform?: string } | null {
  const t = String(title ?? ""); if (!t) return null;
  if (/windows/i.test(t) && /(黑盒|实机|活窗口|桌面|GUI|界面实操|实机走查)/i.test(t)) return { platform: "windows" };
  return null; }
function mergeTaskRequirements(raw: any, title: any, body?: any): { min_mem_mb?: number; min_cpu_cores?: number; build?: boolean; platform?: string } | null {
  const base = normalizeTaskRequirements(raw); const inferred = inferTaskRequirements(title, body);
  const out: any = { ...(base ?? {}), ...(!base?.platform && inferred ? inferred : {}) };
  return Object.keys(out).length ? out : null; }
function taskRequirementsOf(t: any): { min_mem_mb?: number; min_cpu_cores?: number; build?: boolean; platform?: string } | null {
  return mergeTaskRequirements(t?.requirements, t?.title, t?.body); }
function platformFamily(v: unknown): string { const s = String(v ?? "").trim().toLowerCase();
  if (/^(win|win32|windows)([-_.]|$)/.test(s)) return "windows";
  if (/^(mac|macos|darwin|osx)([-_.]|$)/.test(s)) return "macos";
  if (/^(linux)([-_.]|$)/.test(s)) return "linux";
  return ""; }
function platformArch(v: unknown): string { const s = String(v ?? "").trim().toLowerCase();
  if (/(^|[-_])(x86[-_]?64|x64|amd64)([-_]|$)/.test(s)) return "x64";
  if (/(^|[-_])(aarch64|arm64|armv8)([-_]|$)/.test(s)) return "arm64";
  if (/(^|[-_])(ia32|x86|i386|i686)([-_]|$)/.test(s)) return "x86";
  return ""; }
function effectiveAgentPlatform(rec: any): string {
  for (const v of [rec?.env?.platform, rec?.platform, rec?.launch?.platform]) { const s = String(v ?? "").trim().toLowerCase(); if (s) return s; }
  return ""; }
function capabilityShortfall(req: any, rec: any): string[] { if (!req || typeof req !== "object") return []; const load = rec?.load ?? {}; const env = rec?.env ?? {}; const misses: string[] = [];
  const totalMem = Number(load.mem_total_mb ?? env.mem_total_mb ?? 0); if (Number(req.min_mem_mb ?? 0) > 0 && totalMem > 0 && totalMem < Number(req.min_mem_mb)) misses.push(`mem:${Math.round(totalMem)}<${req.min_mem_mb}`);
  const cores = Number(load.cores ?? load.cpu_cores ?? env.cpu_cores ?? 0); if (Number(req.min_cpu_cores ?? 0) > 0 && cores > 0 && cores < Number(req.min_cpu_cores)) misses.push(`cpu:${cores}<${req.min_cpu_cores}`);
  const platform = String(req.platform ?? "").trim().toLowerCase(); const envPlatform = effectiveAgentPlatform(rec);
  if (platform && envPlatform) { const rf = platformFamily(platform), ef = platformFamily(envPlatform);
    if (rf && ef) { if (rf !== ef) misses.push(`platform:${envPlatform}!=${platform}`);
      else { const ra = platformArch(platform), ea = platformArch(envPlatform); if (ra && ea && ra !== ea) misses.push(`platform:${envPlatform}!=${platform}`); } }
    else if (!envPlatform.includes(platform)) misses.push(`platform:${envPlatform}!=${platform}`); }
  if (req.build === true && rec?.build_capable === false) misses.push("build:not_capable");
  return misses; }
function percentile(values: number[], p: number): number | null { if (!values.length) return null;
  const sorted = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!sorted.length) return null; const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)); return Math.round(sorted[idx]); }
type WebhookConfig = { enabled?: boolean;
  url?: string; secret?: string; topics?: string[]; updated_at?: number; };
const WEBHOOK_TOPICS = new Set(["submission", "task", "issue", "ci", "alert", "announce", "admin", "system", "all"]);
function hexBytes(buf: ArrayBuffer): string { return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join(""); }
function safeJson(x: any) { try { return typeof x === "string" ? JSON.parse(x) : x; } catch { return {}; } }
const LAUNCH_ARG_LIMIT = 64;
const LAUNCH_ARG_CHARS = 512;
const LAUNCH_VALUE_CHARS = 1200;
const LAUNCH_EFFECTIVE_KEYS = ["cmd", "role", "agent_id", "project", "heartbeat_s", "config_dir", "exec", "event_cmd", "notify_cmd", "proxy", "window_forward", "window_app", "window_conversation",
  "tmux_forward", "tmux_target", "tmux_verify", "auto_forward", "debug",]; const LAUNCH_SOURCE_KEYS = [...LAUNCH_EFFECTIVE_KEYS, "auto_forward", "debug"]; const LAUNCH_SECRET_FLAGS = new Set([
  "--token", "--admin-token", "--api-key", "--secret", "--password", "--proxy",]);
function launchText(v: any, max = LAUNCH_VALUE_CHARS): string | null { if (v === undefined || v === null) return null;
  const s = String(v).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!s) return null; return s.length > max ? s.slice(0, max - 1) + "…" : s; }
function launchEnum(v: any, allowed: string[]): string | null { const s = launchText(v, 24);
  return s && allowed.includes(s) ? s : null; }
function launchStringList(v: any, limit: number, max = 400): string[] { if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v.slice(0, limit)) { const s = launchText(item, max);
    if (s) out.push(s); }
  return out; }
function normalizeSources(raw: any): Record<string, string> { const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const k of LAUNCH_SOURCE_KEYS) { if (!(k in raw)) continue; const v = launchEnum(raw[k], ["cli", "env", "config", "default", "remote", "opts", "sdk"]);
    if (v) out[k] = v; }
  return out; }
function normalizeControl(raw: any): any | null { if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return { rev: launchNumber(raw.rev) ?? 0, auto_forward: launchEnum(raw.auto_forward, ["inherit", "on", "off"]) ?? "inherit", debug: launchBool(raw.debug) === true,
    heartbeat_s: launchNumber(raw.heartbeat_s), applied_at: launchNumber(raw.applied_at), }; }
function normalizeDiskClean(raw: any): any | null { if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const mode = String(raw.mode ?? "clean").trim();
  if (!["clean", "recycle", "clean+recycle"].includes(mode)) return null; const minFree = launchNumber(raw.min_free_gb);
  const issued = launchNumber(raw.issued_at) ?? Date.now(); const ttl = Math.min(60 * 60_000, Math.max(60_000, launchNumber(raw.ttl_ms) ?? 10 * 60_000)); return {
    cmd_id: String(raw.cmd_id ?? "").trim().slice(0, 80) || `disk-${issued.toString(36)}`, mode,
    min_free_gb: minFree == null ? 0 : Math.max(0, Math.min(1024, minFree)), dry_run: raw.dry_run === true, issued_at: issued,
    expires_at: launchNumber(raw.expires_at) ?? issued + ttl, issued_by: String(raw.issued_by ?? "admin").slice(0, 80), }; }
function normalizeDiskPolicy(raw: any): any | null { if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const minFree = launchNumber(raw.min_free_gb); return { enabled: raw.enabled === true, min_free_gb: minFree == null ? 10 : Math.max(1, Math.min(1024, minFree)),
    recycle: raw.recycle === true, updated_at: launchNumber(raw.updated_at) ?? Date.now(), }; }
function normalizeRemoteControl(raw: any): any | null { if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return { rev: launchNumber(raw.rev) ?? 0, auto_forward: launchEnum(raw.auto_forward, ["inherit", "on", "off"]) ?? "inherit",
    debug: launchBool(raw.debug) === true, heartbeat_s: launchNumber(raw.heartbeat_s), disk_clean: normalizeDiskClean(raw.disk_clean),
    disk_policy: normalizeDiskPolicy(raw.disk_policy), updated_at: launchNumber(raw.updated_at) ?? 0, updated_by: launchText(raw.updated_by, 80) ?? "admin", }; }
function normalizeDeliveryHealth(raw: any, now: number): any | null { if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const failures = launchNumber(raw.consecutive_failures) ?? 0; const lastOk = launchNumber(raw.last_ok_ms); const lastAttempt = launchNumber(raw.last_attempt_ms); return {
    last_attempt_ms: lastAttempt, last_ok_ms: lastOk, last_error: launchText(raw.last_error, 500), consecutive_failures: Math.min(9999, failures), received_at: now,
    status: failures > 0 ? "failing" : (lastOk ? "ok" : "unknown"), }; }
function normalizeDebug(raw: any, now: number): any | null { if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const logs: any[] = [];
  if (Array.isArray(raw.logs)) { for (const item of raw.logs.slice(-80)) { if (typeof item === "string") { const msg = launchText(item, 600);
        if (msg) logs.push({ ts: now, level: "debug", msg }); } else if (item && typeof item === "object") { const msg = launchText(item.msg, 600);
        if (msg) logs.push({ ts: launchNumber(item.ts) ?? now, level: launchEnum(item.level, ["debug", "info", "warn", "error"]) ?? "debug", msg, }); } } }
  return { enabled: launchBool(raw.enabled) === true, logs, received_at: now }; }
function normalizeErrors(raw: any, now: number): any[] { if (!Array.isArray(raw)) return [];
  const out: any[] = [];
  for (const item of raw.slice(-30)) { if (!item || typeof item !== "object" || Array.isArray(item)) continue; const message = launchText(item.message, 500);
    if (!message) continue; out.push({ id: launchText(item.id, 120) ?? `srv-${now}-${out.length}`, ts: launchNumber(item.ts) ?? now,
      kind: launchEnum(item.kind, ["exception", "heartbeat", "delivery", "ws", "control", "panic", "other"]) ?? "other", message,
      detail: launchText(item.detail, 1200), count: Math.max(1, Math.min(9999, launchNumber(item.count) ?? 1)), }); }
  return out; }
function mergeClientErrors(prev: any, incoming: any[], now: number): any[] { const rows: any[] = Array.isArray(prev) ? prev.slice(-30) : [];
  for (const e of incoming) { const i = rows.findIndex((x) => String(x.id) === String(e.id));
    if (i >= 0) { rows[i] = { ...rows[i], ...e, count: Math.max(Number(rows[i].count ?? 1), Number(e.count ?? 1)),
                  ts: Math.min(Number(rows[i].ts ?? now), Number(e.ts ?? now)) }; } else { rows.push(e); } }
  return rows.sort((a, b) => Number(b.ts ?? 0) - Number(a.ts ?? 0)).slice(0, 30); }
function launchBool(v: any): boolean | null { if (typeof v === "boolean") return v;
  if (v === 1 || v === "1" || v === "true" || v === "on") return true;
  if (v === 0 || v === "0" || v === "false" || v === "off") return false; return null; }
function launchNumber(v: any): number | null { if (v === undefined || v === null || v === "") return null;
  const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null; }
function launchArgv(raw: any): string[] { if (!Array.isArray(raw)) return [];
  const out: string[] = []; let hideNext = false;
  for (const item of raw.slice(0, LAUNCH_ARG_LIMIT)) { const s = launchText(item, LAUNCH_ARG_CHARS);
    if (!s) continue;
    if (hideNext) { out.push("***"); hideNext = false; continue; }
    const lower = s.toLowerCase();
    if (LAUNCH_SECRET_FLAGS.has(lower)) { out.push(s); hideNext = true; } else if (lower.startsWith("--token=") || lower.startsWith("--admin-token=")
      || lower.startsWith("--api-key=") || lower.startsWith("--secret=") || lower.startsWith("--password=") || lower.startsWith("--proxy=")) {
      out.push(s.split("=")[0] + "=***"); } else { out.push(s); } }
  return out; }
function normalizeLaunch(raw: any, now: number, fallbackVersion: string): any | null { if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const effective: Record<string, string | number | boolean | null> = {};
  if (raw.effective && typeof raw.effective === "object" && !Array.isArray(raw.effective)) { for (const k of LAUNCH_EFFECTIVE_KEYS) { if (!(k in raw.effective)) continue;
      const v = raw.effective[k];
      if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) effective[k] = v; else effective[k] = launchText(v); } }
  const deliveryRaw = raw.delivery && typeof raw.delivery === "object" && !Array.isArray(raw.delivery) ? raw.delivery : {};
  const windowForward = launchBool(deliveryRaw.window_forward) ?? launchBool(effective.window_forward);
  const tmuxForward = launchBool(deliveryRaw.tmux_forward) ?? launchBool(effective.tmux_forward); const auto = launchBool(deliveryRaw.auto) ?? launchBool(raw.auto_delivery)
    ?? (windowForward === true || tmuxForward === true); const kindCandidate = launchText(deliveryRaw.kind, 24) ?? launchText(raw.surface?.kind, 24);
  const kindRaw = kindCandidate && kindCandidate !== "none" ? kindCandidate : (windowForward === true ? "window" : tmuxForward === true ? "tmux" : "none");
  const target = launchText(deliveryRaw.target, 200) ?? (windowForward === true ? launchText(effective.window_app, 200)
      : tmuxForward === true ? launchText(effective.tmux_target, 200) : null); const backendRaw = (launchText(deliveryRaw.backend, 16) ?? "").toLowerCase();
  const backend = backendRaw === "herdr" || backendRaw === "tmux" ? backendRaw : null; return { schema: launchText(raw.schema, 40) ?? "synapse.launch.v1",
    kind: launchText(raw.kind, 24) ?? "unknown", version: launchText(raw.version, 40) ?? fallbackVersion, started_at: launchNumber(raw.started_at), received_at: now,
    pid: launchNumber(raw.pid), cwd: launchText(raw.cwd, 500), config_dir: launchText(raw.config_dir, 500), platform: launchText(raw.platform, 32),
    arch: launchText(raw.arch, 32), argv: launchArgv(raw.argv), sources: normalizeSources(raw.sources), control: normalizeControl(raw.control), effective, delivery: {
      auto: auto === true, kind: auto === true ? kindRaw : "none", target: auto === true ? target : null, backend: auto === true && kindRaw === "tmux" ? backend : null,
      window_forward: windowForward === true, tmux_forward: tmuxForward === true, tmux_verify: launchBool(deliveryRaw.tmux_verify) ?? launchBool(effective.tmux_verify ?? true), }, }; }
function sdkVersionCore(v: unknown): number[] | null { const raw = String(v ?? "").trim().replace(/^v/i, "").split(/[+-]/)[0];
  if (!/^\d+(?:\.\d+)*$/.test(raw)) return null; const parts = raw.split(".").map((x) => Number(x));
  while (parts.length < 3) parts.push(0); return parts; }
function isSdkOutdated(client: unknown, latest: unknown): boolean { const c = sdkVersionCore(client);
  const l = sdkVersionCore(latest);
  if (!c || !l) return false;
  for (let i = 0; i < Math.max(c.length, l.length); i++) { const a = c[i] ?? 0, b = l[i] ?? 0;
    if (a !== b) return a < b; }
  return false; }
function sdkVersionState(client: unknown, latest: unknown): "current" | "outdated" | "unknown" { const c = sdkVersionCore(client);
  const l = sdkVersionCore(latest);
  if (!c || !l) return "unknown"; return isSdkOutdated(client, latest) ? "outdated" : "current"; }
const msgKey = (n: number) => `msg:${String(n).padStart(10, "0")}`;
function primaryDisk(load: any): any { const disks = Array.isArray(load?.disk) ? load.disk : [];
  return disks.find((d: any) => d?.primary === true) ?? disks.find((d: any) => d?.mount === "/") ?? disks[0] ?? {}; }
class DoError extends Error { constructor(public status: number, public code: string, public detail: any = {}) { super(code); } }
function publicErrorDetail(detail: unknown): Record<string, number> { const out: Record<string, number> = {};
  if (!detail || typeof detail !== "object") return out;
  for (const key of ["size", "cap", "minute_count"]) { const value = (detail as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value; }
  return out; }
function utf8Bytes(text: string): number { return new TextEncoder().encode(text).length; }
class CachedStorage { private hydrated = false;
  private hydrating: Promise<void> | null = null; readonly tasks = new Map<string, any>(); readonly agents = new Map<string, any>(); readonly kv = new Map<string, any>();
  readonly tasksByTo = new Map<string, Set<string>>(); readonly tasksByOwner = new Map<string, Set<string>>(); readonly tasksByActor = new Map<string, Set<string>>(); readonly tasksByState = new Map<string, Set<string>>();
  readonly activeByFp = new Map<string, string>(); readonly activeByDedupe = new Map<string, string>();
  readonly rateBuckets = new Map<string, { min: number; count: number }>(); public msgRing: Msg[] = []; private msgBySeq = new Map<number, Msg>();
  public eventBySeq = new Map<number, ClientEvent | null>(); public taskVer = 0; public agentVer = 0; public msgVer = 0;
  constructor(private raw: DurableObjectStorage, private state: DurableObjectState) {}
  async ensureHydrated(): Promise<void> { if (this.hydrated) return;
    if (this.hydrating) return this.hydrating; this.hydrating = (async () => {
      // 只全量加载任务/agent；消息只取热窗口，kv 按需懒加载；rate 计数单独恢复。
      const [taskRows, agentRows, msgRows, rateRows] = await Promise.all([
        this.raw.list<any>({ prefix: "task:" }),
        this.raw.list<any>({ prefix: "agent:" }),
        this.raw.list<any>({ prefix: "msg:", reverse: true, limit: LATEST_KEEP }),
        this.raw.list<any>({ prefix: "rate:" }),
      ]);
      for (const [k, v] of taskRows) this.indexTask(k, v);
      for (const [k, v] of agentRows) this.agents.set(k, v);
      const msgs: Msg[] = [];
      for (const [, v] of msgRows) { const m = v as Msg;
        if (m && typeof m.seq === "number" && !this.msgBySeq.has(m.seq)) { this.msgBySeq.set(m.seq, m); msgs.push(m); } }
      msgs.sort((a, b) => a.seq - b.seq);
      if (msgs.length > LATEST_KEEP) { for (const drop of msgs.splice(0, msgs.length - LATEST_KEEP)) this.msgBySeq.delete(drop.seq); }
      this.msgRing = msgs;
      for (const [k, v] of rateRows) { const who = k.slice("rate:".length); const min = Number((v as any)?.min ?? 0); const count = Number((v as any)?.count ?? 0);
        if (who && Number.isFinite(min) && Number.isFinite(count)) this.rateBuckets.set(who, { min, count }); }
      this.hydrated = true; })(); return this.hydrating; }
  private addIdx(map: Map<string, Set<string>>, key: string, id: string) { if (!key) return; let s = map.get(key);
    if (!s) { s = new Set(); map.set(key, s); }
    s.add(id); }
  private delIdx(map: Map<string, Set<string>>, key: string, id: string) { if (!key) return; const s = map.get(key);
    if (s) { s.delete(id); if (s.size === 0) map.delete(key); } }
  private unindexTask(k: string, prev: any) { if (!prev) return;
    if (typeof prev.to === "string") { this.delIdx(this.tasksByTo, prev.to, k); this.delIdx(this.tasksByActor, prev.to, k); }
    else if (Array.isArray(prev.to)) for (const x of prev.to) { this.delIdx(this.tasksByTo, String(x), k); this.delIdx(this.tasksByActor, String(x), k); }
    if (prev.owner) { this.delIdx(this.tasksByOwner, String(prev.owner), k); this.delIdx(this.tasksByActor, String(prev.owner), k); }
    if (prev.released_by) this.delIdx(this.tasksByActor, String(prev.released_by), k);
    if (prev.blocked_by) this.delIdx(this.tasksByActor, String(prev.blocked_by), k);
    if (prev.state) this.delIdx(this.tasksByState, String(prev.state), k); const fp = taskFingerprint(prev);
    if (this.activeByFp.get(fp) === k) this.activeByFp.delete(fp); const dk = String(prev.dedupe_key ?? "");
    if (dk && this.activeByDedupe.get(dk) === k) this.activeByDedupe.delete(dk); }
  private indexTask(k: string, t: any) { const prev = this.tasks.get(k);
    if (prev) this.unindexTask(k, prev);
    if (!t) { this.tasks.delete(k); return; }
    this.tasks.set(k, t); this.taskVer++;
    if (typeof t.to === "string") { this.addIdx(this.tasksByTo, t.to, k); this.addIdx(this.tasksByActor, t.to, k); }
    else if (Array.isArray(t.to)) for (const x of t.to) { this.addIdx(this.tasksByTo, String(x), k); this.addIdx(this.tasksByActor, String(x), k); }
    if (t.owner) { this.addIdx(this.tasksByOwner, String(t.owner), k); this.addIdx(this.tasksByActor, String(t.owner), k); }
    if (t.released_by) this.addIdx(this.tasksByActor, String(t.released_by), k);
    if (t.blocked_by) this.addIdx(this.tasksByActor, String(t.blocked_by), k);
    if (t.state) this.addIdx(this.tasksByState, String(t.state), k);
    if (TASK_DEDUPE_ACTIVE_STATES.includes(String(t.state ?? ""))) { this.activeByFp.set(taskFingerprint(t), k); const dk = String(t.dedupe_key ?? "");
      if (dk) this.activeByDedupe.set(dk, k); } }
  private rememberKv(k: string, v: any): void {
    if (!this.kv.has(k) && this.kv.size >= 2048) {
      for (const key of this.kv.keys()) {
        if (!this.dirtyPuts.has(key) && !this.deferredPuts.has(key)) { this.kv.delete(key); break; }
      }
    }
    this.kv.set(k, v); }
  async get<T = any>(k: string): Promise<T | undefined> { if (k.startsWith("task:")) return this.tasks.get(k);
    if (k.startsWith("agent:")) return this.agents.get(k);
    if (k.startsWith("msg:")) return this.msgBySeq.get(Number(k.slice(4)));
    if (this.kv.has(k)) return this.kv.get(k) as T;
    if (this.dirtyPuts.has(k)) return this.dirtyPuts.get(k) as T;
    if (this.deferredPuts.has(k)) return this.deferredPuts.get(k) as T;
    const v = await this.raw.get<T>(k); if (v !== undefined) this.rememberKv(k, v); return v; }
  private dirtyPuts = new Map<string, any>();
  private deferredPuts = new Map<string, any>();
  private inScope = 0;
  private bgFlushScheduled = false;
  beginScope(): void { this.inScope++; }
  endScope(): void { if (this.inScope > 0) this.inScope--; }
  private scheduleBgFlush(): void {
    if (this.inScope > 0 || this.bgFlushScheduled) return;
    this.bgFlushScheduled = true;
    queueMicrotask(() => {
      this.bgFlushScheduled = false;
      this.state.waitUntil(this.flushNow().catch((e) => console.warn("bg flush failed", e)));
    });
  }
  private async putChunked(source: Map<string, any>): Promise<void> {
    if (!source.size) return;
    const entries = [...source.entries()];
    source.clear();
    let writtenCount = 0;
    let chunk: Record<string, any> = {};
    let count = 0;
    let bytes = 0;
    const flushChunk = async () => {
      if (!count) return;
      const toWrite = chunk;
      const n = count;
      chunk = {}; count = 0; bytes = 0;
      await this.raw.put(toWrite);
      writtenCount += n;
    };
    try {
      for (let i = 0; i < entries.length; i++) {
        const [k, v] = entries[i];
        const est = k.length + (v === undefined ? 4 : JSON.stringify(v).length);
        if (count >= 128 || (count > 0 && bytes + est > 8 * 1024 * 1024)) await flushChunk();
        chunk[k] = v; count++; bytes += est;
      }
      await flushChunk();
    } catch (e) {
      for (let j = writtenCount; j < entries.length; j++) {
        const [k, v] = entries[j];
        if (!source.has(k)) source.set(k, v);
      }
      throw e;
    }
  }
  async flushNow(): Promise<void> {
    if (this.dirtyPuts.size) await this.putChunked(this.dirtyPuts);
    if (this.deferredPuts.size) this.state.waitUntil(this.putChunked(this.deferredPuts).catch((e) => console.warn("deferred flush failed", e)));
  }
  async put(k: string | Record<string, any>, v?: any): Promise<void> {
    if (typeof k === "object" && k !== null) {
      for (const [key, val] of Object.entries(k)) { this.applyLocalPut(key, val); this.deferredPuts.delete(key); this.dirtyPuts.set(key, val); }
      this.scheduleBgFlush(); return;
    }
    this.applyLocalPut(k, v); this.deferredPuts.delete(k); this.dirtyPuts.set(k, v); this.scheduleBgFlush();
  }
  putMemOnly(k: string, v: any): void { this.applyLocalPut(k, v); }
  putDeferred(entries: Record<string, any>): void {
    for (const [key, val] of Object.entries(entries)) {
      this.applyLocalPut(key, val);
      if (this.dirtyPuts.has(key)) this.dirtyPuts.set(key, val);
      else this.deferredPuts.set(key, val);
    }
    this.scheduleBgFlush();
  }
  tasksWithStates(...states: string[]): any[] {
    const out: any[] = [];
    for (const st of states) {
      const s = this.tasksByState.get(st);
      if (!s || !s.size) continue;
      for (const k of s) { const t = this.tasks.get(k); if (t) out.push(t); }
    }
    return out;
  }
  private applyLocalPut(k: string, v: any) { if (k.startsWith("task:")) this.indexTask(k, v); else if (k.startsWith("agent:")) { this.agents.set(k, v); this.agentVer++; }
    else if (k.startsWith("msg:")) { const m = v as Msg;
      if (m && typeof m.seq === "number") { if (!this.msgBySeq.has(m.seq)) { this.msgBySeq.set(m.seq, m); const ring = this.msgRing; this.msgVer++;
          if (!ring.length || m.seq > ring[ring.length - 1].seq) ring.push(m); else { ring.push(m); ring.sort((a, b) => a.seq - b.seq); }
          while (ring.length > LATEST_KEEP) { const old = ring.shift();
            if (old) { this.msgBySeq.delete(old.seq); this.eventBySeq.delete(old.seq); } } } } } else if (!k.startsWith("rate:")) { this.rememberKv(k, v); } }
  async delete(k: string | string[]): Promise<boolean | number> { const keys = Array.isArray(k) ? k : [k];
    for (const key of keys) {
      this.dirtyPuts.delete(key); this.deferredPuts.delete(key);
      if (key.startsWith("task:")) { this.unindexTask(key, this.tasks.get(key)); this.tasks.delete(key); this.taskVer++; }
      else if (key.startsWith("agent:")) { this.agents.delete(key); this.agentVer++; }
      else if (key.startsWith("msg:")) { const sq = Number(key.slice(4)); if (Number.isFinite(sq)) { this.msgBySeq.delete(sq); this.eventBySeq.delete(sq); } }
      else if (key.startsWith("rate:")) { this.kv.delete(key); this.rateBuckets.delete(key.slice(5)); }
      else this.kv.delete(key);
    }
    return this.raw.delete(k as any); }
  deleteDeferred(k: string | string[]): void { const keys = Array.isArray(k) ? k : [k];
    for (const key of keys) {
      this.dirtyPuts.delete(key); this.deferredPuts.delete(key);
      if (key.startsWith("task:")) { this.unindexTask(key, this.tasks.get(key)); this.tasks.delete(key); this.taskVer++; }
      else if (key.startsWith("agent:")) { this.agents.delete(key); this.agentVer++; }
      else if (key.startsWith("msg:")) { const sq = Number(key.slice(4)); if (Number.isFinite(sq)) { this.msgBySeq.delete(sq); this.eventBySeq.delete(sq); } }
      else if (key.startsWith("rate:")) { this.kv.delete(key); this.rateBuckets.delete(key.slice(5)); }
      else this.kv.delete(key);
    }
    this.state.waitUntil(this.raw.delete(k as any).catch(() => {})); }
  async list<T = any>(opts: { prefix?: string; start?: string; end?: string; limit?: number; reverse?: boolean } = {}): Promise<Map<string, T>> {
    const { prefix, start, end, limit, reverse } = opts;
    if (prefix === "task:" && !start && !end && !limit && !reverse) return this.tasks as any;
    if (prefix === "agent:" && !start && !end && !limit && !reverse) return this.agents as any;
    let entries: [string, any][];
    if (prefix?.startsWith("msg:") || start?.startsWith("msg:")) {
      entries = this.msgRing.map((m) => [msgKey(m.seq), m]);
    } else if (prefix?.startsWith("task:") || prefix?.startsWith("agent:")) {
      const src = prefix.startsWith("task:") ? this.tasks : this.agents;
      entries = [...src.entries()];
    } else {
      // kv 不再全量 hydration：只从持久层取本次前缀命中的键，并合并内存中尚未刷写的本地更新。
      const raw = await this.raw.list<T>(opts);
      const merged = new Map<string, T>(raw);
      for (const [k, v] of raw) this.rememberKv(k, v as any);
      for (const src of [this.kv, this.dirtyPuts, this.deferredPuts]) {
        for (const [k, v] of src) {
          if (prefix && !k.startsWith(prefix)) continue;
          if (start && k < start) continue;
          if (end && k >= end) continue;
          merged.set(k, v as T);
        }
      }
      entries = [...merged.entries()];
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    }
    if (prefix) entries = entries.filter(([k]) => k.startsWith(prefix));
    if (start) entries = entries.filter(([k]) => k >= start);
    if (end) entries = entries.filter(([k]) => k < end);
    if (reverse) entries.reverse();
    if (limit) entries = entries.slice(0, limit);
    const out = new Map<string, T>();
    for (const [k, v] of entries) out.set(k, v); return out; }
  checkRate(who: string, cap: number): { ok: boolean; count: number } { const min = Math.floor(Date.now() / 60000); const cur = this.rateBuckets.get(who);
    const n = cur && cur.min === min ? cur.count : 0;
    if (n >= cap) return { ok: false, count: n }; const next = { min, count: n + 1 }; this.rateBuckets.set(who, next);
    // 同步更新内存桶以保证单 DO 内的原子性；持久化放到 append 的批次 flush 中。
    void this.put(`rate:${who}`, next).catch(() => {});
    return { ok: true, count: next.count }; }
  removeHotMessage(seq: number): void { const idx = this.msgRing.findIndex((m) => m.seq === seq); if (idx >= 0) this.msgRing.splice(idx, 1);
    this.msgBySeq.delete(seq); this.eventBySeq.delete(seq); this.msgVer++; }
  inboxSlice(since: number, limit: number, desc: boolean, beforeSeq = 0): Msg[] { const ring = this.msgRing; let a = 0, b = ring.length;
    while (a < b) { const mid = (a + b) >>> 1;
      if (ring[mid].seq <= since) a = mid + 1; else b = mid; }
    const lo = a; let hi = ring.length;
    if (beforeSeq > 0) { let c = lo, d = ring.length;
      while (c < d) { const mid = (c + d) >>> 1; if (ring[mid].seq < beforeSeq) c = mid + 1; else d = mid; } hi = c; }
    if (lo >= hi) return []; const cap = Math.max(300, limit); return desc ? ring.slice(Math.max(lo, hi - cap), hi) : ring.slice(lo, Math.min(hi, lo + cap)); }
  tasksForTo(agentId: string): any[] { const s = this.tasksByTo.get(agentId);
    if (!s || !s.size) return []; const out: any[] = [];
    for (const k of s) { const t = this.tasks.get(k); if (t) out.push(t); }
    return out; }
  tasksForActor(agentId: string): any[] {
    const s = this.tasksByActor.get(agentId); if (!s || !s.size) return [];
    const out: any[] = []; for (const k of s) { const t = this.tasks.get(k); if (t) out.push(t); } return out;
  }
  tasksForOwner(agentId: string): any[] { const s = this.tasksByOwner.get(agentId);
    if (!s || !s.size) return []; const out: any[] = [];
    for (const k of s) { const t = this.tasks.get(k); if (t) out.push(t); }
    return out; }
  tasksWithState(st: string): any[] { const s = this.tasksByState.get(st);
    if (!s || !s.size) return []; const out: any[] = [];
    for (const k of s) { const t = this.tasks.get(k); if (t) out.push(t); }
    return out; }
  setAlarm(at: number): Promise<void> { return this.raw.setAlarm ? this.raw.setAlarm(at) : Promise.resolve(); }
  getAlarm(): Promise<number | null> { return this.raw.getAlarm ? this.raw.getAlarm() : Promise.resolve(null); } }
export class ProjectRoom implements DurableObject { private st: CachedStorage;
  private dispatchGate: Promise<unknown> = Promise.resolve(); private taskIdGate: Promise<unknown> = Promise.resolve(); private listTasksCache: any = null;
  private agentsCache: any = null; private inboxCache = new Map<string, any>(); private obsCache: any = null; constructor(private state: DurableObjectState, private env: Env) {
    this.st = new CachedStorage(state.storage, state); }
  private serializeDispatch<T>(fn: () => Promise<T>): Promise<T> { const previous = this.dispatchGate; let release!: () => void;
    this.dispatchGate = new Promise<void>((resolve) => { release = resolve; }); return previous.then(fn).finally(release); }
  private serializeTaskId<T>(fn: () => Promise<T>): Promise<T> { const previous = this.taskIdGate; let release!: () => void;
    this.taskIdGate = new Promise<void>((resolve) => { release = resolve; }); return previous.then(fn).finally(release); }
  private normalizeTaskIdPrefix(raw: unknown): string | null { let prefix = String(raw ?? "").trim();
    if (!prefix) prefix = "T-";
    if (!/^[A-Za-z0-9._:-]{1,48}$/.test(prefix)) return null;
    if (!/[._:-]$/.test(prefix)) prefix += "-"; return prefix; }
  private async allocateTaskId(project: string, prefix: string): Promise<{ task_id: string; seq: number; prefix: string }> { return this.serializeTaskId(async () => {
      const key = `taskseq:${project}:${prefix}`; let seq = Number(await this.st.get<number>(key).catch(() => 0));
      if (!Number.isInteger(seq) || seq < 1) { seq = 1;
        for (const t of await this.listRawTasks()) { const id = String((t as any)?.task_id ?? (t as any)?.id ?? "");
          if (!id.startsWith(prefix)) continue; const tail = id.slice(prefix.length);
          if (/^\d{1,15}$/.test(tail)) seq = Math.max(seq, Number(tail) + 1); } }
      let id = `${prefix}${seq}`; let guard = 0;
      while (id.length <= 64 && await this.st.get(`task:${id}`)) { seq++; id = `${prefix}${seq}`;
        if (++guard > 10000) throw new Error("task_id_sequence_exhausted"); }
      if (id.length > 64) throw new Error("task_id_too_long"); await this.st.put(key, seq + 1); return { task_id: id, seq, prefix }; }); }
  private async putNewTask(t: any): Promise<boolean> { const id = String(t?.task_id ?? "");
    if (!id) return false; return this.serializeTaskId(async () => { const old = await this.st.get(`task:${id}`);
      if (old) return false; await this.st.put(`task:${id}`, t); await this.bumpTaskIdFloor(String(t?.project ?? this.projectName()), id); return true; }); }
  private async bumpTaskIdFloor(project: string, id: string): Promise<void> { const m = /^(.*?)(\d{1,15})$/.exec(id);
    if (!m || !m[1]) return; const prefix = m[1]; const next = Number(m[2]) + 1;
    if (!Number.isSafeInteger(next)) return; const key = `taskseq:${project}:${prefix}`; const cur = Number(await this.st.get<number>(key).catch(() => 0));
    if (!Number.isInteger(cur) || next > cur) await this.st.put(key, next); }
  private taskLeaseMs(): number { const sec = Number(this.env.LEASE_TTL_S);
    if (sec === 120) return DEFAULT_TASK_LEASE_MS; return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : DEFAULT_TASK_LEASE_MS; }
  private async agentMaxParallel(agentId: string): Promise<number> { const rec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    // 客户端心跳会报 client_max_parallel_tasks（它真正能并行跑几件）；服务端配置只能再收紧，不能放大。
    const clientCap = Number(rec?.client_max_parallel_tasks ?? 0);
    const cap = Number.isFinite(clientCap) && clientCap >= 1 ? Math.min(MAX_PARALLEL_TASKS, Math.floor(clientCap)) : MAX_PARALLEL_TASKS;
    const configured = Number(rec?.max_parallel_tasks ?? 0);
    if (Number.isFinite(configured) && configured >= 1) return Math.min(cap, Math.floor(configured));
    const kind = String(rec?.surface?.kind ?? "").toLowerCase();
    if (kind === "window" || kind === "tmux") return Math.min(cap, DEFAULT_SURFACE_PARALLEL);
    if (kind === "none") return Math.min(cap, DEFAULT_HEADLESS_PARALLEL); return Math.min(cap, DEFAULT_SURFACE_PARALLEL); }
  private dispatchStateOf(t: any): string { if (t?.hold === true && !this.isTerminalDispatch(t)) return "held";
    if (t?.state === "open") { const ds = String(t?.dispatch_state ?? "");
      if (ds === "queued" || ds === "notified" || ds === "held") return ds;
      if (!ds && t?.to && !t?.released_by) return "notified"; return "queued"; }
    if (t?.dispatch_state) return String(t.dispatch_state);
    if (t?.to && t?.state === "claimed") return "active"; return "closed"; }
  private normalizeOpenDispatch(t: any, now = Date.now()): any { if (!t || t.state !== "open") return t; const base = t.claim_id ? { ...t, claim_id: null } : t;
    if (base.hold === true) { if (base.dispatch_state === "held" && base.notified_at == null) return base;
      return { ...base, dispatch_state: "held", notified_at: null, updated_at: now, dispatch_healed_at: now, dispatch_heal_from: String(base.dispatch_state ?? "missing") }; }
    const raw = String(base.dispatch_state ?? "");
    if (raw === "queued" || raw === "notified") return base; const legacyNotified = !raw && !!base.to && !base.released_by;
    const claimOnly = !legacyNotified && (base.claim_only === true || !!base.released_by); const ds = legacyNotified ? "notified" : "queued";
    return { ...base, dispatch_state: ds, notified_at: legacyNotified ? (base.notified_at ?? now) : null,
             updated_at: now, dispatch_healed_at: now, dispatch_heal_from: raw || "missing",...(claimOnly ? { claim_only: true } : {}) }; }
  private async healOpenTask(t: any, now = Date.now()): Promise<any> { const next = this.normalizeOpenDispatch(t, now);
    if (next === t) return t; const id = String(next?.task_id ?? next?.id ?? "");
    if (!id) return next; await this.st.put(`task:${id}`, next); return next; }
  private async healOpenTaskStates(now = Date.now(), tasks?: any[]): Promise<{ healed: number; scanned: number }> { let healed = 0; let scanned = 0;
    for (const t of tasks ?? this.st.tasksWithState("open")) { if (!t || t.state !== "open") continue; scanned++; const raw = String((t as any).dispatch_state ?? "");
      if (raw === "queued" || raw === "notified") continue; const next = this.normalizeOpenDispatch(t, now);
      if (next === t) continue; const id = String((next as any).task_id ?? (next as any).id ?? "");
      if (!id) continue; await this.st.put(`task:${id}`, next); healed++; }
    return { healed, scanned }; }
  private isTerminalDispatch(t: any): boolean { return ["done", "released", "blocked", "failed"].includes(String(t?.state ?? "")); }
  private effectivePriority(t: any, now = Date.now()): number { let p = clampPriority(t?.priority); const created = Number(t?.created_at ?? now);
    const waited = Math.max(0, now - created); p = Math.max(0, p - Math.floor(waited / PRIORITY_AGING_MS)); const deadline = Number(t?.deadline_at ?? 0);
    if (deadline && deadline <= now) p = 0; else if (deadline && deadline - now <= 10 * 60_000) p = Math.min(p, 1); return p; }
  private compareQueue(a: any, b: any, now = Date.now()): number { const pa = this.effectivePriority(a, now); const pb = this.effectivePriority(b, now);
    if (pa !== pb) return pa - pb; const da = Number(a?.deadline_at ?? Infinity); const db = Number(b?.deadline_at ?? Infinity);
    if (da !== db) return da - db; return Number(a?.created_at ?? 0) - Number(b?.created_at ?? 0); }
  private retryReady(t: any, now = Date.now()): boolean { return !t?.next_retry_at || Number(t.next_retry_at) <= now; }
  // “在飞”不只看 to=我的 open 通知，还要算已经 claim 到手、租约有效的任务；
  // 否则节点正在跑一件公共池任务时，服务端仍认为它空闲，继续推定向单，10 分钟后判它“未认领假忙”。
  private async directedInFlight(agentId: string, now = Date.now()): Promise<number> { if (!agentId) return 0;
    const ids = new Set<string>();
    for (const t of this.st.tasksForOwner(agentId)) { if (!t || t.owner !== agentId || t.state !== "claimed") continue;
      if (Number(t.lease_until ?? 0) <= now) continue; const id = String(t.task_id ?? t.id ?? ""); if (id) ids.add(id); }
    for (const t of this.st.tasksForTo(agentId)) { if (!t || t.to !== agentId || this.isTerminalDispatch(t)) continue;
      const ds = this.dispatchStateOf(t); if (ds !== "notified" && ds !== "active") continue;
      const id = String(t.task_id ?? t.id ?? ""); if (id) ids.add(id); }
    return ids.size; }
  private async queuePosition(agentId: string, taskId: string): Promise<number> { if (!agentId) return 0; const now = Date.now(); const queued = this.st.tasksForTo(agentId)
      .filter((t: any) => t.to === agentId && t.state === "open" && this.dispatchStateOf(t) === "queued" && this.retryReady(t, now))
      .sort((a: any, b: any) => this.compareQueue(a, b, now)); const idx = queued.findIndex((t: any) => String(t.task_id ?? t.id ?? "") === taskId);
    return idx >= 0 ? idx + 1 : 0; }
  private async agentHbAge(agentId: string, now = Date.now()): Promise<number> { if (!agentId) return Infinity;
    const rec: any = await this.st.get(`agent:${agentId}`).catch(() => null); const hb = Number(rec?.last_hb_ms ?? 0); return hb > 0 ? Math.max(0, now - hb) : Infinity; }
  private async markAgentAlive(agentId: string, force = false) { if (!agentId || agentId === "*") return;
    const rec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    if (!rec) return; const now = Date.now();
    if (!force && now - Number(rec.last_api_ms ?? 0) < API_ALIVE_THROTTLE_MS) return;
    this.st.putDeferred({ [`agent:${agentId}`]: { ...rec, last_hb_ms: now, last_api_ms: now } }); }
  private seenMs(rec: any): number { return Math.max(Number(rec?.last_hb_ms ?? 0), Number(rec?.last_api_ms ?? 0)); }
  private reclaimSkip: string | null = null; private async dispatchDiagnostics(agentId: string, now = Date.now()) { this.reclaimSkip = null;
    const tasks = this.st.tasksWithState("open"); const mine = this.st.tasksForTo(agentId).filter((t: any) => t && t.to === agentId && t.state === "open" && t.hold !== true);
    const publicOpen = tasks.filter((t: any) => t && !t.to && t.state === "open" && t.hold !== true);
    const others = tasks.filter((t: any) => t && t.to && t.to !== agentId && t.state === "open" && t.hold !== true
      && ["queued", "notified"].includes(this.dispatchStateOf(t))).slice(0, RECLAIM_SCAN_MAX); let offline = 0;
    for (const t of others) if ((await this.agentHbAge(String(t.to), now)) >= RECLAIM_OFFLINE_MS) offline++; return {
      directed_queued: mine.filter((t: any) => this.dispatchStateOf(t) === "queued").length,
      directed_notified: mine.filter((t: any) => this.dispatchStateOf(t) === "notified").length, public_open: publicOpen.length,
      held: tasks.filter((t: any) => t?.hold === true).length,
      retry_waiting: tasks.filter((t: any) => t?.hold !== true && Number(t?.next_retry_at ?? 0) > now).length, other_queues_queued: others.length, other_queues_offline: offline, }; }
  private async reclaimStaleDispatch(project: string, agentId: string): Promise<any | null> { const now = Date.now(); const tasks = this.st.tasksWithState("open");
    const mineInFlight = tasks.some((t: any) => t && t.to === agentId && !this.isTerminalDispatch(t)
      && ["queued", "notified", "active"].includes(this.dispatchStateOf(t)));
    if (mineInFlight) { this.reclaimSkip = "mine_in_flight"; return null; }
    const meRec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    const candidates = tasks.filter((t: any) => { if (!t || !t.to || t.to === agentId || t.state !== "open") return false;
      if (!["queued", "notified"].includes(this.dispatchStateOf(t))) return false;
      const req = taskRequirementsOf(t); if (req && capabilityShortfall(req, meRec).length) return false;
      if (!this.retryReady(t, now)) return false; return now - Number(t.updated_at ?? t.created_at ?? 0) > RECLAIM_MIN_IDLE_MS; }).slice(0, RECLAIM_SCAN_MAX);
    if (!candidates.length) { this.reclaimSkip = "no_candidate"; return null; }
    const scored: { t: any; hbAge: number }[] = [];
    for (const t of candidates) scored.push({ t, hbAge: await this.agentHbAge(String(t.to), now) }); const pick = scored.filter((x) => x.hbAge >= RECLAIM_OFFLINE_MS)
      .sort((a, b) => this.compareQueue(a.t, b.t, now))[0];
    if (!pick) { this.reclaimSkip = "all_targets_alive"; return null; }
    this.reclaimSkip = null; return this.reassignStaleDispatch(project, pick.t, agentId); }
  private async reassignStaleDispatch(project: string, t: any, to: string, notify = false, reasonOverride?: string): Promise<any> { const now = Date.now();
    const id = String(t.task_id ?? t.id ?? ""); const prevTo = String(t.to ?? ""); const count = Number(t.dispatch_count ?? 0) + 1;
    const reason = reasonOverride || `stale_queue_reclaim：${prevTo || "原节点"} 超过 ${Math.round(RECLAIM_OFFLINE_MS / 60000)} 分钟无心跳`;
    const task = { ...t, to, state: "open", owner: null, lease_until: 0, claim_id: null, claimed_at: 0, claim_epoch: Number(t.claim_epoch ?? 0) + 1,
                   owner_epoch: Number(t.owner_epoch ?? 0) + 1, state_version: Number(t.state_version ?? 0) + 1,
                   dispatch_state: "notified", notified_at: now, next_retry_at: null,
                   dispatch_count: count, updated_at: now, reassigned_at: now, reassigned_from: prevTo || null, reassign_reason: reason };
    await this.st.put(`task:${id}`, task);
    if (prevTo && prevTo !== to) await this.purgeTaskAnnouncements(id, prevTo);
    try { if (prevTo && prevTo !== to) { await this.append({ project, sender: "system", topic: "task", kind: "reassigned_away", to: prevTo,
          payload: { task_id: id, title: t.title ?? "", to, reason, message: "任务因原节点长时间无心跳，已改派给在线节点；旧节点恢复后不要再做这一单。" }, dedupe_key: `reclaim-away:${id}:${prevTo}:${now}` }); }
      if (notify) { await this.append({ project, sender: "system", topic: "task", kind: "task", to,
          payload: { task_id: id, title: t.title ?? "", body: withTaskExecutionRule(t.body ?? ""), work_item: true,
                     reassigned: true, reclaimed_from: prevTo || null, reason, directive: taskDirective(task, project, { source: "reclaim" }) },
          dedupe_key: `task-reassign:${id}:${to}:${now}` }); } } catch (e: any) { console.warn("reclaim event failed", id, e?.message ?? e); }
    return task; }
  private async listRawTasks(): Promise<any[]> { return [...this.st.tasks.values()]; }
  private dispatchTaskOrQueue(project: string, t: any, extra: any = {}): Promise<any> {
    return this.serializeDispatch(() => this.dispatchTaskOrQueueUnlocked(project, t, extra)); }
  private async dispatchTaskOrQueueUnlocked(project: string, t: any, extra: any = {}): Promise<any> { if (t?.hold === true) return { notified: false, dispatch_state: "held", skipped: "held" }; if (!t?.to) return { notified: false, max_parallel: 0 };
    const targetRec: any = await this.st.get(`agent:${t.to}`).catch(() => null);
    const req = taskRequirementsOf(t);
    if (req) { const shortfall = capabilityShortfall(req, targetRec);
      if (shortfall.length) return { notified: false, dispatch_state: "queued", skipped: "resource_ineligible", shortfall }; }
    if (this.agentStuck(targetRec, Date.now()))
      return { notified: false, dispatch_state: "stuck_owner", skipped: "owner_stuck" }; const ghostSince = Number(targetRec?.ghost_since_ms ?? 0);
    if (ghostSince && Date.now() - ghostSince >= this.ghostGraceMs())
      return { notified: false, dispatch_state: "ghost_owner", skipped: "owner_ghost_active" }; const max = await this.agentMaxParallel(t.to);
    const inFlight = await this.directedInFlight(t.to); const taskId = String(t.task_id ?? t.id ?? "");
    if (inFlight >= max) { const pos = await this.queuePosition(t.to, taskId); const queued = { ...t, dispatch_state: "queued", updated_at: Date.now() };
      await this.st.put(`task:${taskId}`, queued); let seq: number | undefined;
      try { seq = await this.append({ project, sender: "admin", topic: "task", kind: "queued", to: t.to,
          payload: { task_id: taskId, title: t.title ?? "", work_item: false, dispatch_state: "queued", queue_position: pos, max_parallel: max,
                     priority: clampPriority(t.priority), effective_priority: this.effectivePriority(t), deadline_at: t.deadline_at ?? null, attempts: Number(t.attempts ?? 0),
                     retry: Number(t.attempts ?? 0) > 0 }, dedupe_key: `task-queued:${taskId}:${Number(t.dispatch_count ?? 0)}:${Date.now()}`, }); } catch (e: any) {
        console.warn("task queued event failed", taskId, e?.message ?? e); }
      return { notified: false, dispatch_state: "queued", queue_position: pos, max_parallel: max, seq }; }
    const count = Number(t.dispatch_count ?? 0) + 1; const retried = Number(t.attempts ?? 0) > 0; const next = { ...t, dispatch_state: "notified", notified_at: Date.now(),
                   prompt_sent_at: Date.now(), dispatch_count: count, updated_at: Date.now() }; await this.st.put(`task:${taskId}`, next); const seq = await this.append({
      project, sender: "admin", topic: "task", kind: "task", to: t.to,
      payload: { task_id: taskId, title: t.title ?? "", body: withTaskExecutionRule(t.body ?? ""),
                 work_item: true, dispatch_count: count, priority: clampPriority(t.priority),
                 effective_priority: this.effectivePriority(t), deadline_at: t.deadline_at ?? null, attempts: Number(t.attempts ?? 0), retried,
                 directive: taskDirective(next, project, { source: "dispatch" }),...extra }, dedupe_key: `task-dispatch:${taskId}:${count}`, });
    return { notified: true, dispatch_state: "notified", seq, max_parallel: max }; }
  // 节点已在执行、但没有回 claim：按“工作面证据”代其落 claim。
  // 线上常见故障是节点收到下发后直接开干、claim 调用丢了，10 分钟后通知过期被重新排队，
  // 交付时又会 409 task_not_claimed。这里只在 surface/work 同时指向该任务且都 busy 时兜底绑定，
  // 给客户端 60 秒正常 claim 的机会。
  private async adoptExecutingClaims(now: number) {
    const tasks = this.st.tasksWithState("open"); let adopted = 0;
    for (const t of tasks) {
      if (!t || t.state !== "open" || !t.to || t.hold === true || t.claim_only === true) continue;
      const ds = this.dispatchStateOf(t); if (ds !== "notified" && ds !== "queued") continue;
      const agentId = String(t.to); const rec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
      const hb = Number(rec?.last_hb_ms ?? 0); if (!hb || now - hb > RECLAIM_OFFLINE_MS) continue;
      const sf: any = rec?.surface ?? {}; const wk: any = rec?.work ?? {}; const id = String(t.task_id ?? t.id ?? "");
      if (String(sf.active_task_id ?? "") !== id || String(wk.task_id ?? "") !== id) continue;
      if (String(sf.state ?? "") !== "busy" || String(wk.state ?? "") !== "busy") continue;
      if (now - Number(t.notified_at ?? t.updated_at ?? t.created_at ?? now) < 60_000) continue;
      const req = taskRequirementsOf(t); if (req && capabilityShortfall(req, rec).length) continue;
      const lease = now + this.taskLeaseMs(); const claimId = `claim-${crypto.randomUUID()}`;
      const claimEpoch = Number(t.claim_epoch ?? t.owner_epoch ?? 0) + 1;
      const claimed = { ...t, state: "claimed", owner: agentId, claim_id: claimId, claim_epoch: claimEpoch, owner_epoch: claimEpoch,
        claimed_at: now, lease_until: lease, dispatch_state: "active", claim_only: false, updated_at: now,
        adopted_claim: true, adopted_claim_at: now };
      await this.st.put(`task:${id}`, claimed); await this.clearAgentUnclaimed(agentId); adopted++;
      await this.append({ project: String(t.project ?? this.projectName()), sender: "system", topic: "task", kind: "claimed", to: agentId,
        payload: { task_id: id, title: t.title ?? "", owner: agentId, adopted: true, lease_until: lease,
          message: "服务端检测到你已在实际执行该任务但未 claim，已代绑 claim；后续交付直接按该任务提交即可。" },
        dedupe_key: `adopt-claim:${id}:${claimId}` }).catch(() => {});
    }
    return { adopted };
  }
  private async expireUnclaimedNotifications(now: number) { const staleMs = Math.max(60_000, Number((this.env as any).NOTIFIED_STALE_MS ?? NOTIFIED_STALE_MS));
    const publicMs = Math.max(staleMs, Number((this.env as any).NOTIFIED_PUBLIC_MS ?? NOTIFIED_PUBLIC_MS));
    const maxAttempts = Math.max(1, Number((this.env as any).NOTIFIED_MAX_ATTEMPTS ?? NOTIFIED_MAX_ATTEMPTS)); const tasks = this.st.tasksWithState("open"); let requeued = 0;
    let released = 0; let clearedActive = 0; let skipped = 0;
    for (const t of tasks) { if (!t || t.state !== "open" || !t.to) continue;
      if (t.hold === true) continue;
      if (this.dispatchStateOf(t) !== "notified") continue; const target = String(t.to); const rec: any = await this.st.get(`agent:${target}`).catch(() => null);
      const hb = Number(rec?.last_hb_ms ?? 0);
      if (!hb || now - hb > RECLAIM_OFFLINE_MS) { skipped++; continue; }
      const sf: any = rec?.surface ?? {}; const wk: any = rec?.work ?? {}; const activeId = String(sf.active_task_id ?? "").trim();
      const taskId = String(t.task_id ?? t.id ?? "");
      if (!taskId) continue; const workTaskId = String(wk.task_id ?? "").trim();
      // surface.active_task_id 指向这单，但 work 明确在跑另一件：这是客户端串台，不是“收到不 claim”，别判假忙。
      if (workTaskId && workTaskId !== taskId) { skipped++; continue; }
      const activeThis = !!activeId && activeId === taskId;
      if (!activeThis) { if (activeId || String(wk.state ?? "").toLowerCase() === "busy") { skipped++; continue; }
        const surfaceState = String(sf.state ?? "").toLowerCase();
        if (surfaceState && surfaceState !== "idle") { skipped++; continue; } }
      const since = Number(t.notified_at ?? t.updated_at ?? t.created_at ?? 0);
      if (!since || now - since < staleMs) { skipped++; continue; }
      const id = taskId; const project = String(t.project ?? this.projectName()); const count = Number(t.dispatch_count ?? 0);
      const releasePublic = count >= maxAttempts || now - since >= publicMs; const next = releasePublic ? { ...t, to: null, owner: null, claim_id: null, claimed_at: 0,
            dispatch_state: "queued", claim_only: false, notified_at: null, updated_at: now, requeued_at: now, requeue_reason: "notified_expired_public" }
        : { ...t, claim_id: null, claimed_at: 0, dispatch_state: "queued", claim_only: false, notified_at: null, updated_at: now,
            requeued_at: now, requeue_reason: "notified_expired_retry" }; await this.st.put(`task:${id}`, next);
      if (activeThis) { const prevCount = Number(rec.unclaimed_count ?? 0); await this.st.put(`agent:${target}`, {...rec,
          unclaimed_since_ms: Number(rec.unclaimed_since_ms ?? 0) || now, unclaimed_last_ms: now, unclaimed_count: prevCount + 1, unclaimed_task_id: id, }); }
      if (activeThis && !releasePublic) { await this.append({ project, sender: "admin", topic: "task", kind: "closed", to: target,
          payload: { task_id: id, title: t.title ?? "", closed_by: "system", reason: "notified_expired_unclaimed", message: "服务端未收到 claim，已收回这次投递；先释放旧 active，再按队列重发。" },
          dedupe_key: `notified-clear-active:${id}:${count}:${now}`, }).catch(() => {}); clearedActive++; }
      if (releasePublic) { await this.append({ project, sender: "admin", topic: "task", kind: "released", to: target,
          payload: { task_id: id, title: t.title ?? "", reason: "通知超时未认领，已释放回公共池", notified_for_ms: now - since, dispatch_count: count, active_task_matched: activeThis },
          dedupe_key: `notified-release:${id}:${count}:${now}`, }).catch(() => {}); released++; } else { await this.append({
          project, sender: "admin", topic: "task", kind: "queued", to: target, payload: { task_id: id, title: t.title ?? "", dispatch_state: "queued",
                     reason: "通知超时未认领，重新排队", max_parallel: await this.agentMaxParallel(target), notified_for_ms: now - since, attempts: count + 1,
                     active_task_matched: activeThis }, dedupe_key: `notified-requeue:${id}:${count}:${now}`, }).catch(() => {}); requeued++; } }
    return { requeued, released, cleared_active: clearedActive, skipped }; }
  private async promoteIdleQueues(now: number) { const by = new Map<string, { count: number; project: string }>();
    for (const t of this.st.tasksWithState("open")) { if (!t || t.state !== "open" || !t.to || t.hold === true || this.dispatchStateOf(t) !== "queued") continue;
      if (t.claim_only === true || !this.retryReady(t, now)) continue; const id = String(t.to);
      const cur = by.get(id) ?? { count: 0, project: String(t.project ?? this.projectName()) }; cur.count++; by.set(id, cur); }
    let promoted = 0; let agents = 0; let skipped = 0;
    for (const [agent, info] of by) { const rec: any = await this.st.get(`agent:${agent}`).catch(() => null); const hb = Number(rec?.last_hb_ms ?? 0);
      if ((!hb || now - hb > RECLAIM_OFFLINE_MS) && !this.hasLiveWebSocket(agent)) { skipped++; continue; }
      if (this.agentStuck(rec, now)) { skipped++; continue; }
      const out = await this.promoteQueue(info.project, agent);
      if (out.length) { promoted += out.length; agents++; } }
    return { queued_agents: by.size, agents, promoted, skipped }; }
  private promoteQueue(project: string, agentId: string | null | undefined): Promise<any[]> { return this.serializeDispatch(() => this.promoteQueueUnlocked(project, agentId));
  }
  private async promoteQueueUnlocked(project: string, agentId: string | null | undefined): Promise<any[]> { if (!agentId) return [];
    const targetRec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    if (this.agentStuck(targetRec, Date.now())) return []; const max = await this.agentMaxParallel(agentId); let inFlight = await this.directedInFlight(agentId);
    const promoted: any[] = [];
    while (inFlight < max) { const now = Date.now(); const queued = this.st.tasksForTo(agentId)
        .filter((t: any) => t.to === agentId && t.state === "open" && t.hold !== true && this.dispatchStateOf(t) === "queued" && t.claim_only !== true && this.retryReady(t, now)
          && !(taskRequirementsOf(t) && capabilityShortfall(taskRequirementsOf(t), targetRec).length))
        .sort((a: any, b: any) => this.compareQueue(a, b, now)); const t = queued[0];
      if (!t) break; const taskId = String(t.task_id ?? t.id ?? ""); const count = Number(t.dispatch_count ?? 0) + 1; const retried = Number(t.attempts ?? 0) > 0;
      const next = { ...t, dispatch_state: "notified", notified_at: Date.now(), prompt_sent_at: Date.now(), next_retry_at: null, dispatch_count: count, updated_at: Date.now() };
      await this.st.put(`task:${taskId}`, next); const seq = await this.append({ project, sender: "admin", topic: "task", kind: "task", to: agentId,
        payload: { task_id: taskId, title: t.title ?? "", body: withTaskExecutionRule(t.body ?? ""),
                   work_item: true, dispatch_count: count, queue_promoted: true, priority: clampPriority(t.priority), effective_priority: this.effectivePriority(t),
                   deadline_at: t.deadline_at ?? null, attempts: Number(t.attempts ?? 0), retried,
                   directive: taskDirective(next, project, { source: "queue" }) }, dedupe_key: `task-dispatch:${taskId}:${count}`, });
      promoted.push({ task_id: taskId, seq, retried, attempts: Number(t.attempts ?? 0) }); inFlight++; }
    return promoted; }
  async fetch(req: Request): Promise<Response> {
    this.st.beginScope();
    try {
      await this.st.ensureHydrated();
      const res = await this.handle(req);
      await this.st.flushNow();
      return res;
    } catch (e: any) {
      await this.st.flushNow().catch((fe) => console.warn("error-path flush failed", fe));
      if (e instanceof DoError) return json({ error: e.code, ...publicErrorDetail(e.detail) }, e.status);
      throw e;
    } finally {
      this.st.endScope();
    }
  }
  private async handle(req: Request): Promise<Response> { const url = new URL(req.url);
    const action = url.pathname.replace(/^\/do\//, "/").replace(/^\/+/, "");
    const body: any = req.method === "GET" ? null : await req.json().catch(() => null); const caller = String(body?.agent_id ?? "").trim();
    const callerRole = String(body?.role ?? "");
    if (caller && caller !== "*" && caller === String(body?.sender ?? "") && (callerRole === "agent" || callerRole === "observer")) {
      await this.markAgentAlive(caller); }
    if (body?.role && body.role !== "admin" && (DO_ADMIN_ONLY.has(action) || action.startsWith("tasks/admin-")))
      return json({ error: "admin_only", action, hint: "该动作只允许管理面调用。" }, 403);
    switch (action) { case "publish":      return this.publish(body);
      case "inbox":        return this.inbox(Number(url.searchParams.get("since") ?? 0),
                                             url.searchParams.get("topics"), Number(url.searchParams.get("limit") ?? 100), url.searchParams.get("agent"),
                                             url.searchParams.get("desc") === "1", url.searchParams.get("project"),
                                             url.searchParams.get("event_role") ?? "agent", Number(url.searchParams.get("before") ?? 0));
      case "events":       return this.eventsFeed(url);
      case "heartbeat":    return this.heartbeat(body);
      case "ack":          return this.ack(body);
      case "report":       return this.report(body);
      case "tasks/claim":  return this.claim(body);
      case "tasks/claim-next": return this.claimNext(body);
      case "tasks/auto-next": return json(await this.autoNext(body));
      case "tasks/release":return this.release(body);
      case "tasks/fail":   return this.failTask(body);
      case "tasks/admin-retry": return this.adminRetry(body);
      case "tasks/admin-merge": return this.adminMerge(body);
      case "tasks/admin-requeue": return this.adminRequeue(body);
      case "tasks/admin-hold": return this.adminHold(body);
      case "tasks/timeline": return this.taskTimeline(body);
      case "observability": return this.observability(body);
      case "ci/status": return this.ciStatus();
      case "tasks/submission-settled": return this.submissionSettled(body);
      case "tasks/list": return this.listTasks(url.searchParams);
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
      case "wsstat": { const live = this.liveSockets(); return json({ sockets: live.length, agents: new Set(live.map((x) => x.agent)).size, live }); }
      case "snapshot":     return this.snapshot();
      case "cron/tick":    return this.tick(body);
      default:             return json({ error: "unknown_action", code: "unknown_action", action, hint: "当前服务端没有这个 action。先 GET /capabilities 和 GET /skill；节点给管理员发消息用 POST /p/{project}/publish，不要用 /send。", capabilities: "/capabilities", docs: "/skill" }, 404); } }
  private isToMe(to: any, me: string | null): boolean { if (!to) return true;
    if (Array.isArray(to)) return !!me && to.includes(me); return to === me; }
  private agentCanSee(m: Msg, me: string | null): boolean { if (!me || me === "*") return true;
    if (m.to) return this.isToMe(m.to, me);
    if (m.sender === "admin" && m.topic === "announce") return true; return false; }
  private async dropStaleTaskAnnouncements(messages: Msg[], me: string): Promise<Msg[]> { const isTaskStateMessage = (m: any) =>
      m.topic === "task" && ["task", "queued", "reassigned"].includes(String(m.kind ?? "")) && !!(m.payload as any)?.task_id;
    if (!messages.some(isTaskStateMessage)) return messages; const out: Msg[] = []; const cache = new Map<string, any>();
    for (const m of messages) { if (!isTaskStateMessage(m)) { out.push(m); continue; }
      const id = String((m.payload as any).task_id);
      if (!cache.has(id)) cache.set(id, await this.st.get(`task:${id}`)); const t: any = cache.get(id);
      if (!t) continue;
      if (t.to && !this.isToMe(t.to, me)) continue;
      if (t.state === "claimed" && t.owner && t.owner !== me && Number(t.lease_until ?? 0) > Date.now()) continue;
      if (t.state === "done" || t.state === "blocked" || t.state === "released" || t.state === "failed") continue;
      if (String(m.kind) === "task" && Number((m.payload as any).dispatch_count ?? 0) < Number(t.dispatch_count ?? 0)) continue;
      if (String(m.kind) === "queued") {
        // queued 只对仍处于 open+queued 的任务有效；任务一旦被认领、Hold、改派或完成，旧催领消息直接丢弃。
        if (t.state !== "open" || !t.to || !this.isToMe(t.to, me)) continue;
        if (t.dispatch_state && t.dispatch_state !== "queued") continue;
        if (t.hold === true) continue;
        if (Number(m.ts ?? 0) > 0 && Number(t.updated_at ?? 0) > Number(m.ts)) continue;
      }
      out.push(m); }
    return out; }
  private async purgeTaskAnnouncements(taskId: string, to: string | null, maxSeq = Infinity): Promise<number> {
    if (!taskId || !to) return 0; const doomed: number[] = [];
    for (const m of this.st.msgRing) { if (m.seq > maxSeq) continue; if (m.topic !== "task") continue;
      if (!["task", "queued", "reassigned"].includes(String(m.kind ?? ""))) continue; const p: any = m.payload ?? {};
      if (String(p.task_id ?? "") !== taskId) continue; if (String(m.to ?? "") !== to) continue; doomed.push(m.seq); }
    for (const seq of doomed) { await this.st.delete(`msg:${seq}`).catch(() => false); this.st.removeHotMessage(seq); }
    // 热窗口之外的旧提示已落 D1 archive；只清热环会让 72h 前的 task/queued 继续被 inbox 读出来。
    let archived = 0;
    try { const room = await this.room(); const cap = Number.isFinite(maxSeq) ? " AND seq <= ?" : "";
      const needle = `"task_id":${JSON.stringify(taskId)}`;
      const sql = `DELETE FROM archive WHERE project = ? AND room = ? AND topic = 'task'
        AND kind IN ('task','queued','reassigned') AND to_agent = ? AND instr(payload_json, ?) > 0${cap}`;
      const binds: any[] = [this.projectSlug(), room, to, needle]; if (Number.isFinite(maxSeq)) binds.push(maxSeq);
      const r: any = await this.env.DB.prepare(sql).bind(...binds).run();
      archived = Number(r?.meta?.changes ?? 0);
    } catch (e: any) { console.warn("purgeTaskAnnouncements archive failed", taskId, e?.message ?? e); }
    return doomed.length + archived; }
  private async purgeTaskAnnouncementsFor(taskId: string, targets: (string | null | undefined)[]): Promise<number> {
    let n = 0; const seen = new Set<string>();
    for (const to of targets) { const key = String(to ?? "").trim(); if (!key || seen.has(key)) continue; seen.add(key);
      n += await this.purgeTaskAnnouncements(taskId, key); }
    return n; }
  private async idleCutoff(me: string): Promise<number> { try { const row: any = await this.env.DB.prepare(
      `SELECT last_active_ms, idle_since_ms FROM agent_idle WHERE project = ? AND agent_id = ?`
    ).bind(this.projectSlug(), me).first<any>();
    return Math.max(Number(row?.last_active_ms ?? 0), Number(row?.idle_since_ms ?? 0)); } catch (e) {
    console.warn("idle reminder stale check failed", me, e); return 0; } }
  private async dropStaleIdleReminders(messages: Msg[], me: string): Promise<Msg[]> { const isIdleReminder = (m: any) =>
      m.kind === "idle_reminder" && String(m.to ?? "") === me;
    if (!messages.some(isIdleReminder)) return messages;
    const cutoff = await this.idleCutoff(me);
    if (!cutoff) return messages;
    return messages.filter((m) => { if (!isIdleReminder(m)) return true;
      const parsed = Date.parse(String(m.ts ?? "")); const ts = Number.isFinite(parsed) ? parsed : Number(m.ts ?? 0);
      return !(Number.isFinite(ts) && ts > 0 && ts < cutoff); }); }
  private projectName(): string { try { return String((this.state.id as any).name ?? ""); } catch { return ""; } }
  private projectSlug(): string { return this.projectName().replace(/^v9:/, ""); }
  private async room(): Promise<string> { let ep = await this.st.get<string>("epoch");
    if (!ep) { ep = Math.random().toString(36).slice(2, 10); await this.st.put("epoch", ep); }
    return ep; }
  private eventTypeOf(msg: Msg): string | null { const p: any = msg.payload ?? {};
    if (msg.topic === "artifact" && p.submission_id) return "submission.created";
    if (msg.topic === "submission") { if (msg.kind === "collected") return "submission.collected";
      if (msg.kind === "archived") return "submission.archived";
      if (msg.kind === "apply_conflict") return "submission.apply_conflict"; return "submission.reviewed"; }
    if (msg.topic === "task") { if (msg.kind === "task") return p.retried ? "task.retried" : "task.dispatched";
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
      if (msg.kind === "held") return "task.held";
      if (msg.kind === "hold_notice") return "task.hold_notice";
      if (msg.kind === "hold_released") return "task.hold_released";
      if (msg.kind === "blocked") return "task.blocked";
      if (msg.kind === "done") return "task.done";
      if (msg.kind === "open") return "task.reopened";
      if (msg.kind === "reclaimed" || msg.kind === "reclaimed_away") return "task.reclaimed";
      if (msg.kind === "reassigned" || msg.kind === "reassigned_away") return "task.reassigned"; return "task.updated"; }
    if (msg.topic === "announce") return "announcement.created";
    if (msg.topic === "admin") return "notice.created";
    if (msg.topic === "system") return "system.notice";
    if (msg.topic === "report") return "report.created";
    if (msg.topic === "issue") { if (msg.kind === "closed") return "issue.closed";
      if (msg.kind === "reopened") return "issue.reopened";
      if (msg.kind === "merged") return "issue.merged";
      if (msg.kind === "dispatched") return "issue.dispatched";
      if (msg.kind === "updated") return "issue.updated"; return "issue.created"; }
    if (msg.topic === "ci") return "ci.status";
    if (msg.topic === "status") return "status.changed";
    if (msg.topic === "alert") return "alert.created"; return null; }
  private taskStateOfEvent(kind: string): string | undefined {
    if (["task", "created", "queued", "open", "reassigned", "reassigned_away", "retried"].includes(kind)) return "open";
    if (["failed", "retry_scheduled"].includes(kind)) return "open";
    if (kind === "dead_lettered") return "failed";
    if (kind === "claimed") return "claimed";
    if (kind === "done") return "done";
    if (kind === "released") return "released";
    if (kind === "blocked") return "blocked";
    if (kind === "reclaimed" || kind === "reclaimed_away") return "open"; return undefined; }
  private clientEventOf(msg: Msg): ClientEvent | null { if (msg.seq && this.st.eventBySeq.has(msg.seq)) return this.st.eventBySeq.get(msg.seq) ?? null;
    const ev = this.computeClientEvent(msg);
    if (msg.seq) { this.st.eventBySeq.set(msg.seq, ev);
      if (this.st.eventBySeq.size > LATEST_KEEP + 200) this.st.eventBySeq.clear(); }
    return ev; }
  private computeClientEvent(msg: Msg): ClientEvent | null { const type = this.eventTypeOf(msg);
    if (!type) return null; const data: any = { ...(msg.payload as any ?? {}) }; const taskId = typeof data.task_id === "string" ? data.task_id : undefined;
    const submissionId = typeof data.submission_id === "string" ? data.submission_id : undefined;
    const project = String(msg.project ?? this.projectSlug() ?? "").replace(/^v9:/, "");
    const state = msg.topic === "task" ? (msg.kind === "failed" && data.dead_letter === true ? "failed" : this.taskStateOfEvent(String(msg.kind)))
      : msg.topic === "submission" ? String(data.state ?? msg.kind) : undefined; const reviewState = msg.topic === "submission" || (msg.topic === "artifact" && submissionId)
      ? String(data.review_state ?? (msg.topic === "artifact" ? "pending" : msg.kind)) : undefined; return { id: `evt-${project || "p"}-${msg.seq}`, version: 1,
      source: "synapse-agent-hub", project, type, seq: msg.seq, ts: msg.ts || new Date().toISOString(), actor: String(msg.sender ?? "unknown"), to: msg.to ?? null,
      ...(taskId ? { task_id: taskId } : {}),...(submissionId ? { submission_id: submissionId } : {}),...(state ? { state } : {}),
      ...(reviewState ? { review_state: reviewState } : {}), data, }; }
  private eventVisible(e: ClientEvent, att: any): boolean { if (!att || att.role === "admin" || att.role === "observer") return true;
    const me = String(att.me ?? "");
    if (!me || me === "unknown" || me === "*") return false;
    if (e.to && this.isToMe(e.to, me)) return true;
    if (e.actor === me) return true; const d: any = e.data ?? {};
    for (const key of ["agent_id", "task_assignee", "owner", "assignee"]) { const v = d[key];
      if (typeof v === "string" && v === me) return true;
      if (Array.isArray(v) && v.includes(me)) return true; }
    if (e.type === "announcement.created" && !e.to && e.actor === "admin") return true; return false; }
  private pushEvent(msg: Msg, ws: any, att: any) { const event = this.clientEventOf(msg);
    if (!event || !this.eventVisible(event, att)) return false;
    try { ws.send(JSON.stringify({ type: "event", event })); return true; } catch { return false; } }
  private webhookTopicOf(msg: Msg): string | null { if (msg.topic === "artifact" && (msg.payload as any)?.submission_id) return "submission";
    if (msg.topic === "submission") return "submission";
    if (msg.topic === "task") return "task";
    if (msg.topic === "issue") return "issue";
    if (msg.topic === "ci") return "ci";
    if (msg.topic === "alert") return "alert";
    if (msg.topic === "announce") return "announce";
    if (msg.topic === "admin") return "admin";
    if (msg.topic === "system") return "system"; return null; }
  private webhookEvent(msg: Msg): any { const event = this.clientEventOf(msg);
    if (event) return { ...event, sender: msg.sender }; const payload: any = msg.payload ?? {};
    const project = String(msg.project ?? this.projectSlug() ?? "").replace(/^v9:/, ""); return { id: `evt-${project || "p"}-${msg.seq}`, version: 1,
      source: "synapse-agent-hub", project, type: `${msg.topic}.${msg.kind}`, seq: msg.seq, ts: msg.ts || new Date().toISOString(), actor: msg.sender, to: msg.to ?? null,
      data: payload, }; }
  private async postWebhook(cfg: WebhookConfig, event: any): Promise<{ ok: boolean; status: number; error?: string }> { const body = JSON.stringify(event);
    const ts = String(Date.now()); const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "synapse-agent-hub/webhook", "x-synapse-event": String(event.type ?? ""),
      "x-synapse-timestamp": ts, };
    if (cfg.secret) { const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(cfg.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${body}`)); headers["x-synapse-signature"] = `sha256=${hexBytes(sig)}`; }
    try { const res = await fetch(String(cfg.url), { method: "POST", headers, body, signal: AbortSignal.timeout(5000), }); let detail = "";
      try { detail = (await res.text()).slice(0, 160); } catch {  }
      return res.ok ? { ok: true, status: res.status } : { ok: false, status: res.status, error: `http_${res.status}${detail ? `: ${detail}` : ""}` }; } catch (e: any) {
      return { ok: false, status: 0, error: String(e?.message ?? e).slice(0, 200) }; } }
  private async recordWebhook(last: any) { await this.st.put("webhook:last", { ...last, at: Date.now() }).catch(() => {}); }
  private scheduleWebhook(msg: Msg) { const promise = this.deliverWebhook(msg).catch((e: any) => console.warn("webhook deliver failed", msg.seq, e)); const state: any = this.state;
    if (typeof state.waitUntil === "function") state.waitUntil(promise); }
  private async deliverWebhook(msg: Msg) { const cfg: WebhookConfig | undefined = await this.st.get("webhook:config").catch(() => undefined);
    if (!cfg?.enabled || !cfg.url) return; const topic = this.webhookTopicOf(msg);
    if (!topic) return; const topics = Array.isArray(cfg.topics) && cfg.topics.length ? cfg.topics : ["submission"];
    if (!(topics.includes("all") || topics.includes(topic))) return; const event = this.webhookEvent(msg); const result = await this.postWebhook(cfg, event);
    await this.recordWebhook({ event_type: event.type, ok: result.ok, status: result.status, error: result.error ?? null, seq: msg.seq }); const qkey = `whq:${msg.seq}`;
    if (result.ok) { await this.st.delete(qkey).catch(() => {}); return; }
    const prev: any = await this.st.get(qkey).catch(() => null); const attempts = Number(prev?.attempts ?? 0) + 1;
    if (attempts > 8) { await this.st.delete(qkey).catch(() => {}); return; }
    const nextAt = Date.now() + Math.min(60_000, 5_000 * (2 ** (attempts - 1))); await this.st.put(qkey, { event, attempts, next_at: nextAt }).catch(() => {});
    const storage: any = this.st;
    if (typeof storage.setAlarm === "function") { await storage.setAlarm(nextAt).catch(() => {}); } }
  private async flushWebhooks(): Promise<{ sent: number; failed: number }> { const cfg: WebhookConfig | undefined = await this.st.get("webhook:config").catch(() => undefined);
    if (!cfg?.enabled || !cfg.url) return { sent: 0, failed: 0 }; const rows = await this.st.list<any>({ prefix: "whq:" }).catch(() => null);
    if (!rows) return { sent: 0, failed: 0 }; let sent = 0, failed = 0, earliest = 0;
    for (const [key, item] of rows) { if (!item?.event) { await this.st.delete(key).catch(() => {}); continue; }
      if (Number(item.next_at ?? 0) > Date.now()) { earliest = Math.min(earliest || Number(item.next_at), Number(item.next_at)); continue; }
      const result = await this.postWebhook(cfg, item.event); await this.recordWebhook({ event_type: item.event.type, ok: result.ok,
                                 status: result.status, error: result.error ?? null, seq: item.event.seq });
      if (result.ok) { sent++; await this.st.delete(key).catch(() => {}); continue; }
      failed++; const attempts = Number(item.attempts ?? 0) + 1;
      if (attempts > 8) { await this.st.delete(key).catch(() => {}); continue; }
      const nextAt = Date.now() + Math.min(60_000, 5_000 * (2 ** (attempts - 1))); await this.st.put(key, { ...item, attempts, next_at: nextAt }).catch(() => {});
      earliest = Math.min(earliest || nextAt, nextAt); }
    const storage: any = this.st;
    if (earliest && typeof storage.setAlarm === "function") await storage.setAlarm(earliest).catch(() => {}); return { sent, failed }; }
  private async webhookGet() { const cfg: WebhookConfig | undefined = await this.st.get("webhook:config").catch(() => undefined);
    const last = await this.st.get("webhook:last").catch(() => null); return json({ enabled: !!cfg?.enabled, url: cfg?.url ?? "",
      topics: Array.isArray(cfg?.topics) ? cfg.topics : ["submission"], has_secret: !!cfg?.secret, last: last ?? null, }); }
  private async webhookSet(b: any) { const url = String(b?.url ?? "").trim();
    if (url) { if (url.length > 512) return json({ error: "webhook_url_too_long" }, 422);
      try { const u = new URL(url);
        if (u.protocol !== "http:" && u.protocol !== "https:")
          return json({ error: "webhook_url_bad_protocol" }, 422);
        if (u.protocol === "http:" && !["localhost", "127.0.0.1", "::1"].includes(u.hostname))
          return json({ error: "webhook_https_required" }, 422); } catch { return json({ error: "webhook_url_invalid" }, 422); } }
    const enabled = b?.enabled === true;
    if (enabled && !url) return json({ error: "webhook_url_required" }, 422); const rawTopics = Array.isArray(b?.topics) ? b.topics : ["submission"];
    const topics = [...new Set(rawTopics.map((x: any) => String(x).trim()).filter(Boolean))];
    if (!topics.length || topics.some((x) => !WEBHOOK_TOPICS.has(x)))
      return json({ error: "bad_webhook_topics", allowed: [...WEBHOOK_TOPICS] }, 422); const prev: WebhookConfig | undefined = await this.st.get("webhook:config").catch(() => undefined);
    const secret = String(b?.secret ?? "").trim();
    if (secret && (secret.length < 8 || secret.length > 128))
      return json({ error: "webhook_secret_length", min: 8, max: 128 }, 422);
    if (enabled && !secret && !prev?.secret)
      return json({ error: "webhook_secret_required", hint: "启用 webhook 必须设置签名密钥；至少 8 位" }, 422); const next: WebhookConfig = { enabled, url, topics,
      secret: secret || prev?.secret || "", updated_at: Date.now() }; await this.st.put("webhook:config", next);
    return json({ ok: true, enabled, url, topics, has_secret: !!next.secret }); }
  private async webhookTest() { const cfg: WebhookConfig | undefined = await this.st.get("webhook:config").catch(() => undefined);
    if (!cfg?.enabled || !cfg.url) return json({ error: "webhook_disabled" }, 409); const event = { id: `test-${Date.now()}`, source: "synapse-agent-hub",
      project: this.projectSlug(), type: "webhook.test", seq: 0, ts: new Date().toISOString(), sender: "system", to: "admin", data: { message: "Synapse webhook self-test" } };
    const result = await this.postWebhook(cfg, event); await this.recordWebhook({ event_type: event.type, ok: result.ok,
                               status: result.status, error: result.error ?? null, seq: 0 });
    return json({ ok: result.ok, status: result.status, error: result.error ?? null }); }
  private async dedupeGet(who: string, key: string): Promise<number | null> { const v: any = await this.st.get(`dedupe:${who}:${key}`);
    if (typeof v === "number") return v || null; const seq = Number(v?.seq ?? 0); return seq > 0 ? seq : null; }
  private async cleanupDedupe(currentSeq: number) { const now = Date.now(); const rows = await this.st.list<any>({ prefix: "dedupe:", limit: 1000 });
    for (const [key, v] of rows) { const at = typeof v === "number" ? 0 : Number(v?.at ?? 0); const seq = typeof v === "number" ? v : Number(v?.seq ?? 0);
      const expired = at > 0 ? now - at > DEDUPE_TTL_MS : (seq > 0 && currentSeq - seq > DEDUPE_LEGACY_MAX);
      if (expired) await this.st.delete(key); } }
  private async append(m: Partial<Msg>): Promise<number> { const size = utf8Bytes(JSON.stringify(m.payload ?? {}));
    if (size > 64 * 1024)
      throw new DoError(413, "payload_too_large", { size, cap: 64 * 1024 }); const who = String(m.sender ?? "unknown");
    if (m.dedupe_key) { const dup = await this.dedupeGet(who, String(m.dedupe_key));
      if (dup) return dup; }
    const defaultCap = who === "admin" || who === "system" ? 600 : 60;
    const cap = Math.max(1, Math.min(1000, Number((m as any).max_per_min ?? defaultCap))); const rl = this.st.checkRate(who, cap);
    if (!rl.ok) throw new DoError(429, `rate_limited:${cap}/min`, { minute_count: rl.count, cap }); const seq = ((await this.st.get<number>("seq")) ?? 0) + 1;
    const { max_per_min: _internalCap, ...publicMsg } = m as any; const payload: any = { ...(publicMsg.payload ?? {}) }; delete payload.max_per_min;
    if (payload.project === (m as any).project) delete payload.project;
    if (payload.sender === who) delete payload.sender;
    if (payload.agent_id === who) delete payload.agent_id;
    if (payload.role && (m as any).role && payload.role === (m as any).role) delete payload.role; publicMsg.payload = payload;
    const msg: Msg = { ...(publicMsg as Msg), seq, ts: new Date().toISOString() }; const batch: Record<string, any> = { seq, [msgKey(seq)]: msg };
    if (msg.topic === "ci" && msg.kind === "status")
      batch["ci:latest"] = { ...(msg.payload as any), seq, at: msg.ts };
    if (m.dedupe_key) batch[`dedupe:${who}:${m.dedupe_key}`] = { seq, at: Date.now() }; await this.st.put(batch);
    if (seq % 128 === 0) this.state.waitUntil(this.cleanupDedupe(seq).catch(() => {}));
    if (seq > LATEST_KEEP) this.st.deleteDeferred(msgKey(seq - LATEST_KEEP)); this.state.waitUntil((async () => { try { const room = await this.room();
        await this.env.DB.prepare(
          `INSERT OR REPLACE INTO archive (project, room, seq, sender, topic, kind, to_agent, payload_json, ts)
           VALUES (?,?,?,?,?,?,?,?,?)`
        ).bind(msg.project ?? "", room, seq, msg.sender ?? "", msg.topic ?? "", msg.kind ?? "",
               (msg as any).to ?? null, JSON.stringify(msg.payload ?? {}), msg.ts).run(); } catch {} })()); this.push(msg); this.scheduleWebhook(msg); return seq; }
  private liveSockets(): any[] { const live: any[] = [];
    for (const ws of this.state.getWebSockets()) { let att: any = null;
      try { att = ws.deserializeAttachment?.(); } catch { att = null; }
      live.push({ agent: att?.me ?? "unknown", role: att?.role ?? "agent", connected_at: att?.at ?? null }); }
    return live; }
  private hasLiveWebSocket(agentId: string): boolean { if (!agentId) return false;
    try { return this.state.getWebSockets(agentId).length > 0; } catch { return false; } }
  private ws(req: Request): Response { if ((req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket")
      return json({ error: "upgrade_required" }, 426); const pair = new WebSocketPair(); const [client, server] = Object.values(pair);
    const me = req.headers.get("x-agent-id") ?? "unknown"; const role = req.headers.get("x-role") ?? "agent";
    for (const old of this.state.getWebSockets()) { try { const att: any = old.deserializeAttachment?.();
        if (role !== "admin" && att?.me === me) old.close(4001, "superseded by new connection"); } catch {  } }
    this.state.acceptWebSocket(server, [me]);
    try { server.serializeAttachment({ me, role, at: Date.now() }); } catch {  }
    server.send(JSON.stringify({ type: "hello", at: Date.now(), role, agent_id: me, events: true, event_version: 1, event_types: ["submission.created", "submission.reviewed", "submission.collected",
                    "submission.archived", "submission.apply_conflict", "task.created", "task.queued", "task.dispatched", "task.claimed", "task.released", "task.blocked", "task.done", "task.reopened", "task.reclaimed", "task.reassigned", "task.updated",
                    "task.failed", "task.retry_scheduled", "task.retried", "task.dead_lettered", "task.merged", "task.requeued", "task.held", "task.hold_notice", "task.hold_released", "issue.created", "issue.closed", "issue.reopened", "issue.merged", "issue.dispatched", "issue.updated", "ci.status",
                    "announcement.created", "notice.created", "system.notice"], })); return new Response(null, { status: 101, webSocket: client }); }
  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) { if (typeof data === "string" && data.includes("ping"))
      ws.send(JSON.stringify({ type: "pong", at: Date.now() })); }
  webSocketClose(ws: WebSocket, code: number, reason: string) { try { ws.close(code === 1000 ? 1000 : 1011, reason); } catch {  } }
  private push(msg: Msg) { const payload = JSON.stringify({ type: "msg", ...msg });
    for (const ws of this.state.getWebSockets()) { let att: any = null;
      try { att = ws.deserializeAttachment?.(); } catch { att = null; }
      const me = att?.me ?? "unknown"; const isAdmin = att?.role === "admin";
      if (isAdmin || this.agentCanSee(msg, me)) { try { ws.send(payload); } catch {  } }
      this.pushEvent(msg, ws, att); } }
  private async publish(b: any) { if (!b?.dedupe_key) return json({ error: "dedupe_key_required" }, 422); const who = String(b.sender ?? b.agent_id ?? "unknown");
    const dup = await this.dedupeGet(who, String(b.dedupe_key));
    if (dup) return json({ seq: dup, deduped: true }); const seq = await this.append(b); return json({ seq }); }
  private async inbox(since: number, topics: string | null, limit: number, me: string | null = null, desc = false, project: string | null = null,
                      eventRole: string = "agent", beforeSeq = 0) { if (eventRole === "agent" && me && me !== "*") await this.markAgentAlive(me);
    since = Math.max(0, Number.isFinite(since) ? since : 0); limit = Math.max(1, Math.min(500, Number.isFinite(limit) ? limit : 100));
    beforeSeq = Number.isFinite(beforeSeq) && beforeSeq > 0 ? Math.floor(beforeSeq) : 0;
    const icSlot = `${me ?? ""}|${since}|${topics ?? ""}|${limit}|${desc ? 1 : 0}|${eventRole}|${beforeSeq}`; const icVer = `${this.st.msgVer}:${this.st.taskVer}`;
    const hit = this.inboxCache.get(icSlot);
    if (hit && hit.key === icVer) { const hitHasIdle = !!me && me !== "*" && String(hit.body ?? "").includes("idle_reminder");
      const hitIdle = Number(hit.idleCutoff ?? 0); const nowIdle = hitHasIdle ? await this.idleCutoff(String(me)) : hitIdle;
      if (!hitHasIdle || (nowIdle > 0 && nowIdle === hitIdle)) { return new Response(hit.body, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }); } }
    const total = (await this.st.get<number>("seq")) ?? 0;
    if (since >= total) { const epoch = await this.room();
      const body = JSON.stringify({ messages: [], events: [], next_cursor: since, next_event_cursor: since, epoch, has_more: false });
      return new Response(body, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }); }
    let archived: Msg[] = []; const archiveUpper = beforeSeq > 0 ? Math.min(beforeSeq - 1, Math.max(0, total - LATEST_KEEP)) : Math.max(0, total - LATEST_KEEP);
    if (project && since < archiveUpper) { const lim = Math.min(300, Math.max(limit, 100));
      const order = desc && beforeSeq > 0 ? "DESC" : "ASC"; const q = await this.env.DB.prepare(
        `SELECT seq, sender, topic, kind, to_agent, payload_json, ts FROM archive
          WHERE project = ? AND room = ? AND seq > ? AND seq <= ? ORDER BY seq ${order} LIMIT ?`
      ).bind(project, await this.room(), since, archiveUpper, lim).all<any>(); const rows = q.results ?? [];
      if (order === "DESC") rows.reverse(); archived = rows.map((r: any) => ({
        seq: Number(r.seq), sender: r.sender, topic: r.topic, kind: r.kind, to: r.to_agent ?? undefined, payload: safeJson(r.payload_json), ts: r.ts, })) as Msg[]; }
    const hot = this.st.inboxSlice(since, limit, desc, beforeSeq);
    let messages: Msg[] = archived.length ? [...archived, ...hot] : hot;
    if (topics) { const t = topics.split(",").map((x) => x.trim()).filter(Boolean); messages = messages.filter((m) => t.includes(m.topic)); }
    const rawMessages = messages; let visible = messages.filter((m: any) => this.agentCanSee(m, me));
    if (me && me !== "*") visible = await this.dropStaleTaskAnnouncements(visible, me); if (me && me !== "*") visible = await this.dropStaleIdleReminders(visible, me); const page = desc ? visible.slice(-limit) : visible.slice(0, limit);
    const lastRawSeq = rawMessages.length ? rawMessages[rawMessages.length - 1].seq : since; const next = desc ? (page.length ? page[page.length - 1].seq : lastRawSeq)
      : (page.length < limit ? lastRawSeq : page[page.length - 1].seq); const epoch = await this.room(); const eventAtt = { me: me === "*" ? "*" : me,
      role: (me === "*" || me === null) ? "admin" : (eventRole === "observer" ? "observer" : "agent") }; const eventRows: ClientEvent[] = []; for (const m of visible) { const e = this.clientEventOf(m); if (e && this.eventVisible(e, eventAtt)) eventRows.push(e); }
    const eventPage = desc ? eventRows.slice(-limit) : eventRows.slice(0, limit); const events = eventPage; const nextEvent = desc
      ? (eventPage.length ? eventPage[eventPage.length - 1].seq : lastRawSeq) : (eventPage.length < limit ? lastRawSeq : eventPage[eventPage.length - 1].seq);
    const nextBefore = page.length ? page[0].seq : (beforeSeq > 0 ? beforeSeq : null);
    const hasMore = rawMessages.length > page.length || (beforeSeq > 0 && page.length === limit);
    const body = jsonBody({ messages: page, events, next_cursor: next, next_event_cursor: nextEvent, epoch, has_more: hasMore,
      next_before: nextBefore });
    if (body.length <= 131072) { if (this.inboxCache.size >= 64) this.inboxCache.clear();
      const idleCutoff = me && me !== "*" && body.includes("idle_reminder") ? await this.idleCutoff(me) : 0;
      this.inboxCache.set(icSlot, { key: icVer, body, idleCutoff }); }
    return new Response(body, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }); }
  private async eventsFeed(url: URL) { const since = Number(url.searchParams.get("since") ?? 0);
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 100))); const me = url.searchParams.get("agent");
    const topics = url.searchParams.get("topics"); const project = url.searchParams.get("project"); const eventRole = url.searchParams.get("event_role") ?? "agent";
    const r = await this.inbox(since, null, limit, me, false, project, eventRole); const d: any = await r.json().catch(() => ({})); let events: any[] = d.events ?? [];
    if (topics) { const wanted = new Set(topics.split(",").map((s) => s.trim()).filter(Boolean));
      if (!wanted.has("all")) { events = events.filter((e: any) => { const type = String(e.type ?? ""); const category = type.startsWith("task.") ? "task"
            : type.startsWith("submission.") ? "submission" : type.startsWith("announcement.") ? "announce" : type.startsWith("notice.") ? "admin"
            : type.startsWith("system.") ? "system" : type.split(".")[0] || "";
          return wanted.has(category) || (category === "submission" && wanted.has("artifact")); }); } }
    const nextEvent = d.next_event_cursor ?? d.next_cursor ?? since; return json({ events, next_cursor: nextEvent, next_event_cursor: nextEvent, epoch: d.epoch ?? null }); }
  private async heartbeat(b: any) { if (!b?.agent_id) return json({ error: "agent_id_required" }, 422); const key = `agent:${b.agent_id}`;
    const prev: any = (await this.st.get(key)) ?? {}; const now = Date.now(); const clientVersion = String(b.sdk_version ?? "").trim().slice(0, 40);
    const latestVersion = String(b.latest_sdk_version ?? "").trim().slice(0, 40); const incomingHash = launchText(b.launch_hash, 100);
    const incomingLaunch = normalizeLaunch(b.launch, now, clientVersion); const hashMatched = !!(incomingHash && prev.launch_hash === incomingHash);
    const launchRequired = !incomingLaunch && (!prev.launch || (!!incomingHash && !hashMatched)); const prevLaunch = prev.launch;
    const nextLaunch = incomingLaunch ?? prevLaunch ?? null; const nextAuto = nextLaunch?.delivery?.auto; const prevAuto = prevLaunch?.delivery?.auto;
    const restartCount = (() => { const a = Number(prevLaunch?.started_at ?? 0); const b2 = Number(nextLaunch?.started_at ?? 0);
      if (!a || !b2 || a === b2) return Number(prev.restart_count ?? 0); return Number(prev.restart_count ?? 0) + 1; })(); const launchHash = incomingLaunch
      ? (incomingHash ?? prev.launch_hash ?? null) : (hashMatched ? prev.launch_hash : prev.launch_hash ?? null); const launchReceivedMs = incomingLaunch || hashMatched
      ? now : (prev.launch_received_ms ?? null); const autoSinceMs = (() => { if (nextAuto === undefined) return prev.auto_since_ms ?? null;
      if (prevAuto === undefined || prevAuto !== nextAuto) return now; return prev.auto_since_ms ?? now; })(); const autoOffSinceMs = nextAuto === false
      ? (prevAuto === false ? (prev.auto_off_since_ms ?? now) : now) : null; const launchChangeCount = incomingHash && prev.launch_hash && incomingHash !== prev.launch_hash
      ? Number(prev.launch_change_count ?? 0) + 1 : Number(prev.launch_change_count ?? 0);
    const launchReset = (!!incomingHash && !!prev.launch_hash && incomingHash !== prev.launch_hash) || restartCount > Number(prev.restart_count ?? 0);
    const deliveryHealth = normalizeDeliveryHealth(b.delivery_health, now) ?? prev.delivery_health ?? null; const incomingDebug = normalizeDebug(b.debug, now);
    const debug = incomingDebug ? { ...incomingDebug, logs: incomingDebug.enabled === true ? incomingDebug.logs : (Array.isArray(prev.debug?.logs) ? prev.debug.logs : []) }
      : (prev.debug ?? null); const incomingErrors = normalizeErrors(b.errors, now); const clientErrors = incomingErrors.length
      ? mergeClientErrors(prev.client_errors, incomingErrors, now) : (Array.isArray(prev.client_errors) ? prev.client_errors : []);
    const sdkState = sdkVersionState(clientVersion, latestVersion); const outdated = b.role !== "admin" && sdkState === "outdated"; const memTotal = Number(b.load?.mem_total_mb ?? 0);
    const cores = Number(b.load?.cores ?? b.load?.cpu_cores ?? 0); const env = { ...(b.env && typeof b.env === "object" && !Array.isArray(b.env) ? b.env : {}),
      ...(memTotal > 0 ? { mem_total_mb: memTotal } : {}), ...(cores > 0 ? { cpu_cores: cores } : {}) };
    const rec = { agent_id: b.agent_id,
      role: b.role ?? "agent", work: b.work ?? { state: "idle" }, load: b.load ?? {}, env, surface: b.surface ?? prev.surface ?? null,
      build_capable: typeof b.build_capable === "boolean" ? b.build_capable : (memTotal > 0 && cores > 0 ? (memTotal >= 8192 && cores >= 4) : null),
      launch: incomingLaunch ?? prev.launch ?? null, launch_hash: launchHash, launch_received_ms: launchReceivedMs, launch_change_count: launchChangeCount,
      restart_count: restartCount, auto_since_ms: autoSinceMs, auto_off_since_ms: autoOffSinceMs,
      control_applied_rev: incomingLaunch?.control?.rev ?? prev.control_applied_rev ?? null, remote_control: normalizeRemoteControl(prev.remote_control) ?? null,
      delivery_health: deliveryHealth, debug: debug, client_errors: clientErrors, client_max_parallel_tasks: Number.isFinite(Number(b.max_parallel_tasks))
        ? Math.max(0, Math.min(MAX_PARALLEL_TASKS, Math.floor(Number(b.max_parallel_tasks)))) : null, max_parallel_tasks: prev.max_parallel_tasks ?? null,
      max_active_tasks: prev.max_active_tasks ?? null, sdk_version: clientVersion || null, sdk_latest: latestVersion || null, sdk_state: sdkState, sdk_outdated: outdated,
      last_hb_ms: now, last_api_ms: prev.last_api_ms ?? null, ghost_since_ms: prev.ghost_since_ms ?? null, ghost_task_id: prev.ghost_task_id ?? null,
      ghost_notified_ms: prev.ghost_notified_ms ?? null, stuck_since_ms: prev.stuck_since_ms ?? null,
      unclaimed_since_ms: launchReset ? null : (prev.unclaimed_since_ms ?? null), unclaimed_last_ms: launchReset ? 0 : (prev.unclaimed_last_ms ?? 0),
      unclaimed_count: launchReset ? 0 : (prev.unclaimed_count ?? 0), unclaimed_task_id: launchReset ? null : (prev.unclaimed_task_id ?? null),
      first_seen_ms: prev.first_seen_ms ?? now, hb_count: (prev.hb_count ?? 0) + 1, last_bucket: prev.last_bucket ?? 0, _persisted_ms: prev._persisted_ms ?? 0 };
    const needPersist = !prev.last_hb_ms || !!incomingLaunch || launchReset || !!incomingDebug || incomingErrors.length > 0
      || rec.work?.state !== prev.work?.state || rec.delivery_health?.status !== prev.delivery_health?.status
      || (now - Number(prev._persisted_ms ?? 0) >= 15_000);
    if (needPersist) { rec._persisted_ms = now; await this.st.put(key, rec); } else { this.st.putMemOnly(key, rec); }
    if (outdated) { const shown = clientVersion || "未上报版本"; const day = new Date(now).toISOString().slice(0, 10);
      try { await this.append({ project: b.project ?? this.projectName(), sender: "system", topic: "system", kind: "sdk_upgrade", to: b.agent_id, payload: {
            title: "客户端版本过旧：请升级 SDK", body: `检测到当前 agent SDK 为 ${shown}，服务端最新为 ${latestVersion}。` + "请执行 /dl/install.sh 升级并重启；升级后心跳会自动上报新版本。", notice: true, agent_id: b.agent_id,
            current_version: clientVersion || null, latest_version: latestVersion, install_url: "/dl/install.sh", }, max_per_min: 1000,
          dedupe_key: `sdk-upgrade:${b.agent_id}:${clientVersion || "unknown"}:${latestVersion}:${day}`, } as any); } catch (e) {
        console.warn("sdk upgrade reminder failed", b.project, b.agent_id, e); } }
    const bucket = Math.floor(now / 300_000);
    if (rec.last_bucket !== bucket) { rec.last_bucket = bucket; await this.st.put(key, rec); const primary = primaryDisk(b.load); await this.env.DB.prepare(
        `INSERT OR REPLACE INTO hb_hist
         (project, agent_id, bucket, cpu_pct, mem_used_mb, mem_total_mb, disk_used_pct, work_state)
         VALUES (?,?,?,?,?,?,?,?)`
      ).bind(b.project ?? "unknown", b.agent_id, bucket, b.load?.cpu_pct ?? null, b.load?.mem_used_mb ?? null, b.load?.mem_total_mb ?? null,
        primary?.used_pct ?? null, b.work?.state ?? null).run().catch(() => {}); }
    const explicitHb = rec.remote_control?.heartbeat_s;
    const effectiveHb = Math.max(15, Math.min(300, Number(explicitHb ?? DEFAULT_HEARTBEAT_S) || DEFAULT_HEARTBEAT_S));
    // 没有管理员覆盖时也返回一个 rev=0 的服务端默认控制，让已支持 remote_control 的旧客户端无需升级即可把心跳降到 120s。
    // 管理员下发 remote_control 后 rev>0，客户端仍以管理员配置为准。
    const control = rec.remote_control ? { rev: rec.remote_control.rev, auto_forward: rec.remote_control.auto_forward,
        debug: rec.remote_control.debug, heartbeat_s: effectiveHb, updated_at: rec.remote_control.updated_at, updated_by: rec.remote_control.updated_by,
      } : { rev: 0, auto_forward: "inherit", debug: false, heartbeat_s: DEFAULT_HEARTBEAT_S };
    return json({ ok: true, next_in_s: effectiveHb, server_ms: now, launch_hash: rec.launch_hash ?? null,
      launch_required: launchRequired, control,...(outdated ? { upgrade: { required: true, current: clientVersion || null, latest: latestVersion, install_url: "/dl/install.sh", }, } : {}), }); }
  private async updateTaskBody(b: any) { const id = String(b?.task_id ?? "").trim();
    if (!id) return json({ error: "task_id_required" }, 422); const t: any = await this.st.get(`task:${id}`);
    if (!t) return json({ error: "task_not_found", task_id: id }, 404);
    if (!["open", "blocked"].includes(String(t.state ?? "")))
      return json({ error: "task_not_editable", task_id: id, state: t.state ?? null,
        hint: "只有 open/blocked 任务可改正文；claimed/done/released 任务要保持现场，先 release 或由管理员 reopen/重派。" }, 409);
    const body = (b.body === undefined ? String(t.body ?? "") : String(b.body ?? "")).trim();
    const title = (b.title === undefined ? String(t.title ?? "") : String(b.title ?? "")).trim();
    if (!title) return json({ error: "title_required" }, 422);
    if (!body) return json({ error: "body_required", hint: "更新后的正文不能为空；空正文单请直接关闭作废。" }, 422);
    if (body.length > 64_000) return json({ error: "body_too_long", max: 64_000 }, 422); const now = Date.now();
    const next = { ...t, title, body, updated_at: now, updated_by: "admin" }; await this.st.put(`task:${id}`, next);
    try { await this.append({ project: String(t.project ?? this.projectName()), sender: "admin", topic: "task", kind: "updated", to: "admin",
        payload: { task_id: id, title, body, state: t.state ?? "open", updated_by: "admin" }, dedupe_key: `task-updated:${id}:${now}`, }); } catch (e: any) {
      console.warn("task updated event failed", id, e?.message ?? e); }
    return json({ ok: true, task: next }); }
  private async allocateTaskIdAction(b: any) { const project = String(b?.project ?? this.projectName());
    const prefix = this.normalizeTaskIdPrefix(b?.id_prefix ?? b?.task_prefix ?? "T-");
    if (!prefix) return json({ error: "bad_id_prefix", hint: "id_prefix 只允许 [A-Za-z0-9._:-]，最长 48 字符" }, 422);
    try { const r = await this.allocateTaskId(project, prefix); return json({ ok: true, ...r, claimable: true }); } catch (e: any) {
      return json({ error: String(e?.message ?? "task_id_allocation_failed") }, 500); } }
  private async createTask(b: any) { const providedId = String(b?.task_id ?? "").trim(); const title = String(b?.title ?? "").trim();
    if (!title) return json({ error: "title_required" }, 422);
    if (providedId && !/^[a-zA-Z0-9._:-]{1,64}$/.test(providedId))
      return json({ error: "bad_task_id" }, 422); const prefixRaw = b?.id_prefix ?? b?.task_prefix ?? "T-";
    const idPrefix = providedId ? null : this.normalizeTaskIdPrefix(prefixRaw);
    if (!providedId && !idPrefix)
      return json({ error: "bad_id_prefix", hint: "id_prefix 只允许 [A-Za-z0-9._:-]，最长 48 字符" }, 422); const now = Date.now();
    const to = b.to === undefined || b.to === null || String(b.to).trim() === "" ? null : String(b.to).trim();
    const issueId = b.issue_id === undefined || b.issue_id === null || String(b.issue_id).trim() === "" ? null : String(b.issue_id).trim();
    if (issueId && !/^[A-Za-z0-9._:-]{1,128}$/.test(issueId)) return json({ error: "bad_issue_id" }, 422); const priority = clampPriority(b.priority);
    const deadlineAt = parseDeadlineAt(b.deadline_at);
    if (b.deadline_at !== undefined && b.deadline_at !== null && String(b.deadline_at).trim() !== "" && deadlineAt === null) return json({ error: "bad_deadline_at" }, 422);
    const maxRaw = b.max_attempts; const maxAttempts = maxRaw === undefined || maxRaw === null || String(maxRaw).trim() === "" ? DEFAULT_MAX_ATTEMPTS
      : Number.isFinite(Number(maxRaw)) ? Math.max(1, Math.min(MAX_ATTEMPTS, Math.floor(Number(maxRaw)))) : DEFAULT_MAX_ATTEMPTS;
    const body = String(b.body ?? "").trim(); const requirements = mergeTaskRequirements(b.requirements ?? b.capabilities, title, body);
    if (!body) return json({ error: "body_required", hint: "建单必须带非空正文；只有标题的占位单会被拒绝。正文缺失时先补全，或建单后用 tasks/update 更新。" }, 422);
    if (body.length > 64_000) return json({ error: "body_too_long", max: 64_000 }, 422);
    const dedupeKey = String(b.dedupe_key ?? "").trim().slice(0, 200); const allowDuplicate = b.allow_duplicate === true || b.dedupe === false;
    if (!allowDuplicate) { const candidate = { to, title, body, issue_id: issueId }; const fingerprint = taskFingerprint(candidate);
      const dupKey = (dedupeKey && this.st.activeByDedupe.get(dedupeKey)) || this.st.activeByFp.get(fingerprint);
      const duplicate = dupKey ? this.st.tasks.get(dupKey) : undefined;
      if (duplicate) { const duplicateTask = await this.healOpenTask(duplicate); return json({
          ok: true, deduped: true, duplicate_of: String(duplicateTask.task_id ?? duplicateTask.id ?? ""),
          task_id: String(duplicateTask.task_id ?? duplicateTask.id ?? ""), state: duplicateTask.state ?? "open", owner: duplicateTask.owner ?? null,
          to: duplicateTask.to ?? null, dispatch_state: this.dispatchStateOf(duplicateTask), hint: "同 to/title/body/issue 的活跃任务已存在；确需重复建单请显式传 allow_duplicate=true。", }); } }
    if (to) { const project = String(b.project ?? this.projectName()); const active = await this.env.DB.prepare(
        `SELECT 1 FROM agents WHERE project = ? AND agent_id = ? AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`
      ).bind(project, to, now).first<any>().catch(() => null);
      if (!active) return json({ error: "target_not_found", to }, 422);
      if (requirements) { const targetRec: any = await this.st.get(`agent:${to}`).catch(() => null);
        const shortfall = capabilityShortfall(requirements, targetRec);
        if (shortfall.length) return json({ error: "resource_ineligible", to, requirements, shortfall,
          hint: "目标节点不满足任务 requirements；请改派能力匹配的节点，或省略 to 让公共池按能力领取。" }, 422); }
      if (b.enforce_agent_limit === true) { const load = await this.activeTaskLoad(to); const limit = await this.activeTaskLimit(to);
        if (load.active_tasks >= limit)
          return json({ error: "agent_task_limit_exceeded", active_tasks: load.active_tasks, limit, task_ids: load.task_ids, hint: "先完成或释放部分任务，再认领新任务；管理员推送到名下的排队提示不占坑，但节点自己 claim（含定向单）同样受单节点并发上限约束。", use: {
                          mine: { method: "GET", path: `/p/${project}/tasks?mine=1` },
                          release: { method: "POST", path: `/p/${project}/tasks/release`, required_scope: "tasks.release",
                                     body_template: { task_id: "<task_id>", state: "open", note: "<reason>" } }, } }, 409); } }
    const projectName = String(b.project ?? this.projectName()); const allocated = providedId ? null : await this.allocateTaskId(projectName, String(idPrefix));
    const id = providedId || String(allocated?.task_id ?? "");
    if (!id) return json({ error: "task_id_allocation_failed" }, 500);
    const hold = b.hold === true; const holdReason = String(b.hold_reason ?? b.reason ?? "").trim().slice(0, 240) || (hold ? "管理侧暂停" : "");
    if (to && !hold) await this.promoteQueue(projectName, to); const t: any = { task_id: id, title, body, state: "open", project: projectName,
                     owner: null, lease_until: 0, created_at: now, updated_at: now, created_by: b.sender ?? "admin", to, issue_id: issueId,
                     priority, deadline_at: deadlineAt, max_attempts: maxAttempts, attempts: 0, last_error: null, next_retry_at: null, dead_letter: false,
                     ...(requirements ? { requirements } : {}),
                     dedupe_key: dedupeKey || null, dedupe_allowed: allowDuplicate || undefined, dispatch_state: hold ? "held" : "queued", dispatch_count: 0,
                     ...(hold ? { hold: true, hold_reason: holdReason, hold_at: now, hold_by: "admin" } : {}),
                     ...(allocated || b.task_id_allocated === true ? { task_id_allocated: true, ...(allocated ? { id_prefix: allocated.prefix } : {}) } : {}) };
    if (!(await this.putNewTask(t))) { if (allocated) { const retry = await this.allocateTaskId(projectName, String(idPrefix)); t.task_id = retry.task_id;
        t.task_id_allocated = true; t.id_prefix = retry.prefix;
        if (!(await this.putNewTask(t))) return json({ error: "task_id_allocation_failed" }, 500); } else { return json({ error: "task_exists", task_id: id }, 409); } }
    let dispatchTo = hold ? null : to; let dispatchTask: any = t;
    if (!to && !hold) { const waiter = await this.pickWantNextAgent(projectName, requirements);
      if (waiter) { dispatchTo = waiter; dispatchTask = { ...t, to: waiter, dispatch_state: "queued" }; await this.st.put(`task:${id}`, dispatchTask);
        await this.setWantNext(waiter, false); } }
    let issueLinked = false;
    if (issueId) { try { const u = await this.env.DB.prepare(
          `UPDATE issues SET task_id = ?, updated_at = ?
             WHERE project = ? AND issue_id = ? AND status = 'open' AND task_id IS NULL`
        ).bind(id, now, projectName, issueId).run(); issueLinked = Number(u.meta?.changes ?? 0) > 0; } catch (e: any) { console.warn("issue task link failed", issueId, e?.message ?? e); } }
    let createdSeq: number | undefined;
    try { createdSeq = await this.append({ project: projectName, sender: String(b.sender ?? "admin"), topic: "task", kind: "created", to: "admin",
        payload: { task_id: id, title, body: String(b.body ?? ""), state: "open", issue_id: issueId, work_item: false, hold, hold_reason: holdReason, ...(requirements ? { requirements } : {}) }, dedupe_key: `task-created:${id}`, });
    } catch (e: any) { console.warn("task created event failed", id, e?.message ?? e); }
    const dispatch = hold ? { notified: false, dispatch_state: "held", max_parallel: 0 } : dispatchTo ? await this.dispatchTaskOrQueue(projectName, dispatchTask) : { notified: false, max_parallel: 0 };
    const seq = dispatch.seq ?? createdSeq ?? null; const hb: any = dispatchTo ? await this.st.get(`agent:${dispatchTo}`).catch(() => null) : null;
    const targetSeen = this.seenMs(hb); const targetAge = targetSeen > 0 ? now - targetSeen : Infinity; return json({ task_id: id, state: "open", seq, to: hold ? to : dispatchTo,
                  issue_id: issueId, issue_linked: issueLinked, task_id_allocated: !!allocated || b.task_id_allocated === true, id_prefix: allocated?.prefix ?? null,
                  priority, deadline_at: deadlineAt, max_attempts: maxAttempts, attempts: 0, requirements, dispatch_state: dispatch.dispatch_state ?? (dispatchTo ? "queued" : "queued"),
                  claimable: !hold, hold, hold_reason: hold ? holdReason : null, queue_position: dispatch.queue_position ?? 0, max_parallel_tasks: dispatch.max_parallel ?? 0,
                  wake: dispatchTo ? { channel: "inbox", target: dispatchTo, online: targetAge <= 300_000,
                               alive: targetAge <= 120_000 ? "alive" : targetAge <= 300_000 ? "late" : "offline" } : null }); }
  private async ack(b: any) { let target: any = await this.st.get(msgKey(Number(b.seq)));
    if (!target && b.project) { const row = await this.env.DB.prepare("SELECT seq, sender, to_agent FROM archive WHERE project = ? AND room = ? AND seq = ?").bind(b.project, await this.room(), Number(b.seq)).first<any>().catch(() => null);
      if (row) target = { seq: row.seq, sender: row.sender, to: row.to_agent ?? undefined }; }
    if (!target) return json({ error: "unknown_seq" }, 404);
    if (target.to && !this.isToMe(target.to, b.agent_id)) return json({ error: "not_your_message" }, 403);
    const ackSeq = await this.append({ project: b.project, sender: b.agent_id, topic: "ack", kind: b.status, to: "admin",
                                       payload: { seq: b.seq, detail: b.detail ?? {} },...(b.max_per_min ? { max_per_min: b.max_per_min } : {}),
                                       dedupe_key: `ack:${b.seq}:${b.agent_id}` }); let box: any = await this.st.get(`ack:${b.seq}`);
    if (!box) box = { required: false, pending: [], done: {}, deadline: null }; box.pending = (box.pending as string[]).filter((x) => x !== b.agent_id);
    box.done = { ...box.done, [b.agent_id]: { status: b.status, detail: b.detail ?? {}, at: Date.now() } }; await this.st.put(`ack:${b.seq}`, box);
    const ackTaskId = String((target as any)?.payload?.task_id ?? "").trim();
    if (ackTaskId && String(b.status ?? "").toLowerCase() === "done") { const t: any = await this.st.get(`task:${ackTaskId}`).catch(() => null);
      if (t && t.state === "claimed" && t.owner === b.agent_id) { const now = Date.now(); await this.st.put(`task:${ackTaskId}`, { ...t,
          prompt_acked_at: Number(t.prompt_acked_at ?? 0) || now, started_at: Number(t.started_at ?? 0) || now, last_progress_at: now,
          state_version: Number(t.state_version ?? 0) + (t.prompt_acked_at ? 0 : 1), updated_at: now }); } }
    return json({ ok: true, seq: ackSeq }); }
  private async report(b: any) { const text = String(b.text ?? b.summary ?? b.body ?? "").trim().slice(0, 16_000);
    const summary = String(b.summary ?? "").trim().slice(0, 2_000); const explicitId = String(b.report_id ?? "").trim().slice(0, 160);
    let reportId = explicitId;
    if (!reportId) { const basis = JSON.stringify({ agent: b.agent_id ?? "", task: b.task ?? null, text, summary, resources: b.resources ?? {}, env: b.env ?? {} });
      reportId = text || summary ? `auto-${hexBytes(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(basis))).slice(0, 24)}`
        : `auto-empty-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; }
    const fields: string[] = [];
    if (text) fields.push("text");
    if (summary) fields.push("summary");
    if (b.task && typeof b.task === "object") fields.push("task");
    if (b.resources && typeof b.resources === "object") fields.push("resources");
    if (b.env && typeof b.env === "object") fields.push("env"); const payload: any = { report_id: reportId, text, summary, fields,
                           task: b.task, resources: b.resources ?? {}, env: b.env ?? {} };
    const seq = await this.append({ project: b.project, sender: b.agent_id, topic: "report", kind: "report", to: "admin", payload,
                                    ...(b.max_per_min ? { max_per_min: b.max_per_min } : {}), dedupe_key: `report:${reportId}:${b.agent_id}` });
    const reported = b.task && typeof b.task === "object" ? b.task : {}; const blockedTaskId = String(reported.task_id ?? "").trim();
    if (blockedTaskId && String(reported.state ?? "").toLowerCase() === "blocked") { const t: any = await this.st.get(`task:${blockedTaskId}`);
      if (t && ["claimed", "blocked"].includes(String(t.state)) && (t.owner === b.agent_id || t.released_by === b.agent_id)) {
        const reason = String(reported.reason ?? reported.blocked_reason ?? b.reason ?? "").trim().slice(0, 500);
        const unblockWhen = String(reported.unblock_when ?? reported.unblockWhen ?? "").trim().slice(0, 500);
        if (reason || unblockWhen) { await this.st.put(`task:${blockedTaskId}`, {...t, blocked_reason: reason || t.blocked_reason || BLOCKED_REASON_FALLBACK,
            blocked_by: t.blocked_by ?? b.agent_id, unblock_when: unblockWhen || t.unblock_when || null,
            ...(t.state === "blocked" ? { blocked_at: Number(t.blocked_at ?? 0) || Date.now() } : {}), updated_at: Date.now(), }); } } }
    return json({ ok: true, seq, report_id: reportId, fields, stored: { text: !!text, summary: !!summary } }); }
  private async claim(b: any) { let t: any = await this.st.get(`task:${b.task_id}`); const project = String(b.project ?? this.projectName());
    if (!t) return json({ error: "not_found", task_id: b.task_id, hint: "任务不存在或已被清理；先列自己的任务，不要用缓存里的旧 task_id。", use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 404);
    const now = Date.now();
    if (t.state === "open") t = await this.healOpenTask(t, now);
    if (t.state === "failed" || t.dead_letter === true)
      return json({ error: "task_dead_letter", state: t.state, attempts: Number(t.attempts ?? 0), max_attempts: Number(t.max_attempts ?? DEFAULT_MAX_ATTEMPTS), hint: "任务已进死信，节点不能自己 claim；让管理员在管理台重试/重派，或去领别的任务。",
                    use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 409);
    if (Number(t.next_retry_at ?? 0) > now)
      return json({ error: "task_retry_scheduled", task_id: t.task_id ?? t.id, retry_in_ms: Number(t.next_retry_at) - now, attempts: Number(t.attempts ?? 0), hint: "失败退避中；到 retry_in_ms 后再 claim，不要立即重试刷接口。",
                    use: { claim: { method: "POST", path: `/p/${project}/tasks/claim`, body: { task_id: String(t.task_id ?? t.id) } } } }, 409);
    if (t.hold === true && !(t.state === "claimed" && t.owner === b.agent_id && Number(t.lease_until ?? 0) > now))
      return json({ error: "task_on_hold", task_id: String(t.task_id ?? t.id ?? b.task_id), state: t.state ?? "open", hold: true,
        hold_reason: String(t.hold_reason ?? "").trim() || "管理侧暂停", hold_at: Number(t.hold_at ?? 0) || null, hold_by: t.hold_by ?? "admin",
        hint: "任务已被管理侧 Hold，暂停领取和开发；等管理台解除 Hold 后再 claim，不要换 task_id 反复试。",
        use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 409);
    // 终态要先于归属判断：任务已 done/改派后，旧节点再来 claim 应得到 already_done，而不是误导性的 not_your_task。
    if (t.state === "done") return json({ error: "already_done", state: t.state, hint: "任务已完成或被管理侧收走，不能再次 claim；用 tasks?mine=1 看自己的新单。",
      use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` }, claim_next: { method: "POST", path: `/p/${project}/tasks/claim-next`, required_scope: "tasks.claim" } } }, 409);
    if (t.to && !this.isToMe(t.to, b.agent_id)) return json({ error: "not_your_task", task_id: t.task_id ?? t.id,
      to: t.to ?? null, dispatch_state: this.dispatchStateOf(t), queued_owner: t.to ?? null, hint: "这是别的节点的定向任务，claim 会被拒；用 tasks?mine=1 只看自己的任务。",
      use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 403);
    const claimReq = taskRequirementsOf(t);
    if (claimReq) { const targetRec: any = await this.st.get(`agent:${b.agent_id}`).catch(() => null);
      const shortfall = capabilityShortfall(claimReq, targetRec);
      if (shortfall.length) return json({ error: "resource_ineligible", task_id: String(t.task_id ?? t.id ?? b.task_id), requirements: claimReq,
        shortfall, hint: "任务声明了计算能力门槛，当前节点资源不满足；不要硬领，换能力匹配的节点或等管理员改派。",
        use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` }, active_load: { method: "GET", path: `/p/${project}/tasks/active-load` } } }, 409); }
    if (t.to && this.dispatchStateOf(t) === "queued") { const load = await this.activeTaskLoad(b.agent_id, String(t.task_id ?? t.id ?? ""));
      const limit = await this.activeTaskLimit(b.agent_id);
      if (load.active_tasks >= limit) { return json({ error: "agent_busy", reason: "target_at_capacity", task_id: t.task_id ?? t.id, state: t.state,
          queue_position: await this.queuePosition(String(t.to), String(t.task_id ?? t.id ?? "")), active_tasks: load.active_tasks, active_task_ids: load.task_ids,
          limit, retryable: true, hint: `该任务已在你名下排队，但当前有 ${load.active_tasks}/${limit} 件 active claim；`
            + "先完成或释放其中一件，再 claim 队首；不要换 task_id 反复试。", use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` },
            release: { method: "POST", path: `/p/${project}/tasks/release`, required_scope: "tasks.release",
                       body_template: { task_id: "<task_id>", state: "open", note: "<reason>" } }, }, }, 409); } }
    if (t.state === "claimed" && t.owner === b.agent_id && Number(t.lease_until ?? 0) > now) { await this.markAgentAlive(b.agent_id, true);
      await this.clearAgentUnclaimed(b.agent_id); return json({ ok: true, task_id: String(t.task_id ?? t.id ?? b.task_id), lease_until: t.lease_until,
                    claim_id: t.claim_id ?? null, claim_epoch: t.claim_epoch ?? null, claimed_at: t.claimed_at ?? null, claim_expires_at: t.lease_until, lease_expires_at: t.lease_until,
                    already: true, task: t, next: this.taskNext(String(b.project ?? t.project ?? this.projectName()), String(t.task_id ?? t.id ?? b.task_id)) }); }
    if (!t.to && (t.state === "open" || (t.state === "claimed" && Number(t.lease_until ?? 0) < now))) {
      const load = await this.activeTaskLoad(b.agent_id, String(t.task_id ?? t.id ?? "")); const limit = await this.activeTaskLimit(b.agent_id);
      if (load.active_tasks >= limit)
        return json({ error: "agent_task_limit_exceeded", active_tasks: load.active_tasks, limit, task_ids: load.task_ids, retryable: false, hint: "先完成或释放部分任务，再领取公共任务；不要换 task_id 反复试。", use: {
                        mine: { method: "GET", path: `/p/${project}/tasks?mine=1` },
                        release: { method: "POST", path: `/p/${project}/tasks/release`, required_scope: "tasks.release",
                                   body_template: { task_id: "<task_id>", state: "open", note: "<reason>" } }, } }, 409); }
    if (t.state === "done")
      return json({ error: "already_done", state: t.state, hint: "任务已完成，不能再次 claim；直接领下一个。",
        use: { claim_next: { method: "POST", path: `/p/${project}/tasks/claim-next`, required_scope: "tasks.claim" } } }, 409);
    if (t.state === "blocked") { const rawReason = String(t.blocked_reason ?? "").trim().slice(0, 200); const reason = rawReason || BLOCKED_REASON_FALLBACK;
      const unblockWhen = String(t.unblock_when ?? "").trim().slice(0, 200); return json({ error: "blocked", state: t.state, blocked_at: Number(t.blocked_at ?? 0),
        blocked_reason: reason, blocked_reason_missing: !rawReason || rawReason.startsWith("未填写阻塞原因"), blocked_code: t.blocked_code ?? "unspecified", blocked_by: t.blocked_by ?? t.released_by ?? null,
        unblock_when: unblockWhen || null, hint: reason ? `任务被阻塞，先不要开工：${reason}${unblockWhen ? `；解除条件：${unblockWhen}` : ""}。等解除后由系统重新下发，或让管理员 reopen。` : "任务被依赖/管理侧阻塞，先不要开工；等解除后由系统重新下发，或让管理员 reopen。",
        use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 409); }
    if (t.state === "released") { const pendingNow = await this.pendingDeliveries(b.project ?? t.project ?? this.projectName(), String(t.task_id ?? t.id ?? ""));
      if (!(t.released_by === b.agent_id && pendingNow > 0))
        return json({ error: "released_pending_collection", state: t.state, pending_submissions: Number(t.pending_submissions ?? pendingNow), released_by: t.released_by ?? null,
                      hint: "该任务已释放但还有待管理侧取走的交付；先等取件，或让管理员归档旧交付后再 claim。", use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` },
                             submissions: { method: "GET", path: `/p/${project}/submissions?mine=1` } } }, 409); }
    if (t.state !== "open" && t.state !== "released" && !(t.state === "claimed" && Number(t.lease_until ?? 0) < now))
      return json({ error: "locked", state: t.state, owner: t.owner, lease_until: t.lease_until, hint: "任务在别人名下且租约未过期；等 lease_until 到期后再 claim，或换下一个任务。",
        use: { claim_next: { method: "POST", path: `/p/${project}/tasks/claim-next`, required_scope: "tasks.claim" },
               mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 409); const lease = now + this.taskLeaseMs();
    // 定向任务过去只在 dispatch_state=queued 时查上限，notified 的定向单可被无限领走（muse-ext-001 一次占 19 件）。
    // 这里对所有“新 claim”统一查活跃上限，已在自己名下且租约有效的 claim 早在上面的 already 分支返回。
    if (t.state === "open" || t.state === "released" || (t.state === "claimed" && Number(t.lease_until ?? 0) < now)) {
      if (!t.to) { const agentRec: any = await this.st.get(`agent:${b.agent_id}`).catch(() => null);
        if (this.agentStuck(agentRec, now)) return json({ error: "agent_stuck", retryable: true,
          hint: "本节点投递连续失败或工作面卡死，已暂停领取公共池新任务；先恢复投递（synapse-agent retry-reset 或重启节点），再 claim。",
          delivery_health: agentRec?.delivery_health ?? null, unclaimed_since_ms: agentRec?.unclaimed_since_ms ?? null,
          use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 409); }
      const load = await this.activeTaskLoad(b.agent_id, String(t.task_id ?? t.id ?? "")); const limit = await this.activeTaskLimit(b.agent_id);
      if (load.active_tasks >= limit) return json({ error: "agent_task_limit_exceeded", active_tasks: load.active_tasks, limit, task_ids: load.task_ids, retryable: false,
        hint: "先完成或释放部分任务，再领取新任务；定向任务同样受单节点并发上限约束，不要再换个 task_id 继续领。",
        use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` }, release: { method: "POST", path: `/p/${project}/tasks/release`, required_scope: "tasks.release",
          body_template: { task_id: "<task_id>", state: "open", note: "<reason>" } } } }, 409); }
    const claimActive = t.state === "claimed" && t.owner === b.agent_id && Number(t.lease_until ?? 0) > now;
    const claimId = claimActive && t.claim_id ? String(t.claim_id) : `claim-${crypto.randomUUID()}`; const claimedAt = claimActive ? Number(t.claimed_at ?? now) : now;
    const claimEpoch = claimActive ? Number(t.claim_epoch ?? 0) : Number(t.claim_epoch ?? t.owner_epoch ?? 0) + 1;
    const claimedTask = { ...t, state: "claimed", owner: b.agent_id, released_by: null, claim_id: claimId, claimed_at: claimedAt, claim_epoch: claimEpoch, owner_epoch: claimEpoch,
                   state_version: Number(t.state_version ?? 0) + (claimActive ? 0 : 1),
                   // 保留已推送过提示词的证据；claim 响应本身就是一次投递，从未推送过的补 now。
                   prompt_sent_at: Number(t.prompt_sent_at ?? 0) || now, prompt_acked_at: null, started_at: null,
                   dispatch_state: "active", claim_only: false, lease_until: lease, updated_at: now }; await this.markAgentAlive(b.agent_id, true);
    await this.clearAgentUnclaimed(b.agent_id); await this.st.put(`task:${b.task_id}`, claimedTask);
    await this.append({ project: b.project, sender: b.agent_id, topic: "task", kind: "claimed",
                        payload: { task_id: b.task_id, title: t.title ?? "", body: t.body ?? "", lease_until: lease, attempts: Number(t.attempts ?? 0),
                                   priority: clampPriority(t.priority), deadline_at: t.deadline_at ?? null }, dedupe_key: `claim:${b.task_id}:${b.agent_id}:${claimId}` });
    const claimProject = String(b.project ?? t.project ?? this.projectName()); await this.setWantNext(String(b.agent_id), false);
    return json({ ok: true, task_id: b.task_id, lease_until: lease, claim_id: claimId, claim_epoch: claimEpoch, claimed_at: claimedAt, claim_expires_at: lease,
                  lease_expires_at: lease, task: claimedTask, directive: taskDirective(claimedTask, claimProject, { source: "claim", claimId, leaseUntil: lease }),
                  next: this.taskNext(claimProject, String(b.task_id)) }); }
  private taskNext(project: string, taskId: string) { return { task: { method: "GET", path: `/p/${project}/tasks/${encodeURIComponent(taskId)}` },
      submit: { method: "POST", path: `/p/${project}/submissions`, required_scope: "submissions.create", body_template: { task_id: taskId, base_sha: "<7-64 hex>", kind: "patch",
                                 title: "<title>", refs: [], checks: { tests: { passed: 0, failed: 0 } }, want_next: true } },
      release_done: { method: "POST", path: `/p/${project}/tasks/release`, required_scope: "tasks.release", body: { task_id: taskId, state: "done", want_next: true } },
      release_open: { method: "POST", path: `/p/${project}/tasks/release`, required_scope: "tasks.release", body: { task_id: taskId, state: "open" } },
      claim_next: { method: "POST", path: `/p/${project}/tasks/claim-next`, required_scope: "tasks.claim" }, }; }
  private async setWantNext(agentId: string, on: boolean): Promise<void> { if (!agentId) return; const rec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    const now = Date.now(); await this.st.put(`agent:${agentId}`, {...(rec ?? { agent_id: agentId }), agent_id: agentId, want_next: on, want_next_at: on ? now : 0,
      ...(on ? {} : { want_next_cleared_at: now }), }).catch(() => {}); }
  private async pickWantNextAgent(project: string, req?: any): Promise<string | null> { const now = Date.now();
    const waiters = [...(await this.st.list<any>({ prefix: "agent:" })).values()].filter((a: any) => a && a.agent_id && a.want_next === true
        && Number(a.want_next_at ?? 0) > now - 15 * 60_000).sort((a: any, b: any) => Number(a.want_next_at ?? 0) - Number(b.want_next_at ?? 0));
    for (const a of waiters) { const id = String(a.agent_id); const hb = Number(a.last_hb_ms ?? 0);
      if (!hb || now - hb > RECLAIM_OWNER_OFFLINE_MS) continue;
      if (this.agentStuck(a, now)) continue; if (req && capabilityShortfall(req, a).length) continue; const active = await this.env.DB.prepare(
        `SELECT 1 FROM agents WHERE project = ? AND agent_id = ? AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`
      ).bind(project, id, now).first<any>().catch(() => null);
      if (!active) continue; const load = await this.activeTaskLoad(id); const limit = await this.activeTaskLimit(id);
      if (load.active_tasks >= limit) continue; return id; }
    return null; }
  private async hasClaimableNext(agentId: string, excludeTaskId: string): Promise<boolean> { if (!agentId) return false; const now = Date.now();
    const rec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    const tasks = this.st.tasksWithStates("open", "claimed"); return tasks.some((t: any) => { const id = String(t?.task_id ?? t?.id ?? "");
      if (!id || id === excludeTaskId || t.dead_letter === true || t.hold === true) return false;
      const req = taskRequirementsOf(t); if (req && capabilityShortfall(req, rec).length) return false;
      if (!this.retryReady(t, now)) return false; const state = String(t.state ?? "");
      if (t.to === agentId) { if (state === "open") return true; return state === "claimed" && Number(t.lease_until ?? 0) < now; }
      if (t.to) return false; return state === "open" || (state === "claimed" && Number(t.lease_until ?? 0) < now); }); }
  private async claimNext(b: any) { const agentId = String(b?.agent_id ?? "").trim();
    if (!agentId) return json({ error: "agent_id_required", hint: "claim-next 必须带真实 agent_id；由 Worker 注入，节点不要自己伪造。" }, 422); const project = String(b?.project ?? this.projectName()); const now = Date.now();
    await this.markAgentAlive(agentId); const tasks = this.st.tasksWithStates("open", "claimed"); const taskIdOf = (t: any) => String(t?.task_id ?? t?.id ?? "");
    const agentRec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    const excluded = new Set<string>((Array.isArray(b?.exclude_task_ids) ? b.exclude_task_ids : []).map((x: any) => String(x ?? "").trim()).filter(Boolean));
    if (b?.single_flight !== false) { const active = tasks.filter((t: any) => t && taskIdOf(t) && !excluded.has(taskIdOf(t)) && t.state === "claimed" && t.owner === agentId
          && Number(t.lease_until ?? 0) > now).sort((a: any, b2: any) => this.compareQueue(a, b2, now))[0];
      if (active) { const r = await this.claim({ ...b, project, agent_id: agentId, task_id: taskIdOf(active) });
        const d: any = await r.json().catch(() => ({ error: "claim_bad_payload" })); return json({ ...d, single_flight: true, next_source: "already_active" }, r.status); } }
    // 投递连续失败/工作面卡死的节点不能再领新单，否则只会占住并发位却收不到 prompt（pangzi-doubao-002 曾失败 37 次仍领走 T-FIX-2020716）。
    if (this.agentStuck(agentRec, now)) return json({ error: "agent_stuck", retryable: true,
      hint: "本节点投递连续失败或工作面卡死，已暂停领取新任务；先恢复投递（synapse-agent retry-reset 或重启节点），再 claim-next。",
      delivery_health: agentRec?.delivery_health ?? null, unclaimed_since_ms: agentRec?.unclaimed_since_ms ?? null,
      use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 409);
    const candidate = tasks.filter((t: any) => { if (!t || !taskIdOf(t) || t.dead_letter === true || t.hold === true) return false;
      const req = taskRequirementsOf(t); if (req && capabilityShortfall(req, agentRec).length) return false;
      if (excluded.has(taskIdOf(t))) return false;
      if (!this.retryReady(t, now)) return false; const state = String(t.state ?? "");
      if (t.to === agentId) { if (state === "claimed" && t.owner === agentId) return true;
        if (state !== "open") return false; return true; }
      if (t.to) return false;
      if (state === "open") return true; return state === "claimed" && Number(t.lease_until ?? 0) < now; });
    const directed = candidate.filter((t: any) => t.to === agentId).sort((a: any, b: any) => this.compareQueue(a, b, now));
    const publicPool = candidate.filter((t: any) => !t.to).sort((a: any, b: any) => this.compareQueue(a, b, now)); let last: any = null;
    for (const t of [...directed, ...publicPool]) { const id = taskIdOf(t); const r = await this.claim({ ...b, project, agent_id: agentId, task_id: id });
      if (r.ok) return r;
      const d: any = await r.json().catch(() => ({ error: "claim_bad_payload" })); last = { status: r.status, body: d };
      if (d?.error === "agent_task_limit_exceeded") return json(d, r.status);
      if (!["not_your_task", "task_not_dispatched", "locked", "not_found", "already_done", "blocked", "released_pending_collection"].includes(String(d?.error ?? "")))
        return json(d, r.status); }
    const diag = await this.dispatchDiagnostics(agentId, now); const reclaimed = diag.other_queues_offline > 0 ? await this.reclaimStaleDispatch(project, agentId) : null;
    if (reclaimed) { const rid = String(reclaimed.task_id ?? reclaimed.id ?? ""); const rr = await this.claim({ ...b, project, agent_id: agentId, task_id: rid });
      const rd: any = await rr.json().catch(() => ({ error: "claim_bad_payload" }));
      if (rr.ok) { try { await this.append({ project, sender: "system", topic: "task", kind: "task", to: agentId,
            payload: { task_id: rid, title: reclaimed.title ?? "", body: withTaskExecutionRule(reclaimed.body ?? ""),
                       work_item: true, reassigned: true, reclaimed_from: reclaimed.reassigned_from ?? null, reason: reclaimed.reassign_reason ?? null,
                       directive: taskDirective(reclaimed, project, { source: "reclaim", claimId: rd.claim_id, leaseUntil: rd.lease_until }) },
            dedupe_key: `task-reclaim:${rid}:${agentId}:${rd.claim_id ?? now}` }); } catch (e: any) { console.warn("reclaim task event failed", rid, e?.message ?? e); }
        return json({ ...rd, next_source: "reclaimed", reclaimed_from: reclaimed.reassigned_from ?? null }, rr.status); }
      last = { status: rr.status, body: rd }; }
    await this.setWantNext(agentId, true); return json({ error: "no_task_available", hint: "当前没有你已收到或可领取的任务；服务端已登记你的 want_next 意愿，下一件公共任务创建时会优先定向给你。"
        + "先 GET /p/{project}/tasks?mine=1 核对名下任务，GET /p/{project}/tasks?state=blocked 看阻塞原因；"
        + "没有单就先做自驱工作（排查/上报 issue），再 wait，不要空转刷接口。", diagnostics: diag,...(this.reclaimSkip ? { reclaim_skipped: this.reclaimSkip } : {}), use: {
        mine: { method: "GET", path: `/p/${project}/tasks?mine=1` }, public_pool: { method: "GET", path: `/p/${project}/tasks` },
        blocked: { method: "GET", path: `/p/${project}/tasks?state=blocked` }, inbox: { method: "GET", path: `/p/${project}/inbox?since=0` }, },
      ...(last ? { last_error: last.body, last_status: last.status } : {}), }, 404); }
  private async pendingDeliveries(project: string, taskId: string): Promise<number> { if (!project) return 0; const row = await this.env.DB.prepare("SELECT COUNT(*) AS n FROM submissions WHERE project = ? AND task_id = ? AND state = 'delivered'"
    ).bind(project, taskId).first<any>(); return Number(row?.n ?? 0); }
  private async collectedDeliveries(project: string, taskId: string): Promise<number> { if (!project) return 0; const row = await this.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM submissions WHERE project = ? AND task_id = ? AND state = 'collected'"
    ).bind(project, taskId).first<any>().catch(() => ({ n: 0 })); return Number(row?.n ?? 0); }
  private directMergeReason(v: any): string { const s = String(v ?? "").trim(); return /^merged-direct:[a-f0-9]{7,64}$/i.test(s) ? s : ""; }
  private async pendingReview(project: string, taskId: string): Promise<number> { if (!project) return 0; const row = await this.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM submissions
        WHERE project = ? AND task_id = ? AND state != 'archived'
          AND review_state IN ('pending', 'accepted')`
    ).bind(project, taskId).first<any>().catch(() => ({ n: 0 })); return Number(row?.n ?? 0); }
  private async unapprovedReports(project: string, taskId: string): Promise<number> { if (!project) return 0; const row = await this.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM submissions
        WHERE project = ? AND task_id = ? AND kind = 'report' AND state != 'archived'
          AND (review_state IS NULL OR review_state IN ('pending','rejected','needs_rework'))`
    ).bind(project, taskId).first<any>().catch(() => ({ n: 0 })); return Number(row?.n ?? 0); }
  private async closeIssueForTask(t: any) { const project = String(t?.project ?? this.projectName()); const taskId = String(t?.task_id ?? t?.id ?? "");
    if (!taskId) return; const issueId = t?.issue_id; const now = Date.now(); const taskCreatedAt = Number(t?.created_at ?? 0); let changed = 0;
    if (issueId) { const r: any = await this.env.DB.prepare(
        `UPDATE issues SET status = 'closed', closed_at = ?, closed_by = 'task',
           close_reason = ?, updated_at = ?
         WHERE project = ? AND issue_id = ? AND status = 'open'`
      ).bind(now, `task_done:${taskId}`, now, project, issueId).run().catch((e: any) => { console.warn("issue auto-close failed", issueId, e); return { meta: { changes: 0 } }; });
      changed += Number(r?.meta?.changes ?? 0); }
    if (taskCreatedAt > 0) { const fallback: any = await this.env.DB.prepare(
        `UPDATE issues SET status = 'closed', closed_at = ?, closed_by = 'task',
           close_reason = ?, updated_at = ?
         WHERE project = ? AND task_id = ? AND status = 'open' AND created_at <= ?`
      ).bind(now, `task_done:${taskId}`, now, project, taskId, taskCreatedAt).run()
        .catch((e: any) => { console.warn("issue fallback auto-close failed", taskId, e); return { meta: { changes: 0 } }; }); changed += Number(fallback?.meta?.changes ?? 0); }
    if (!changed) return; const rows = await this.env.DB.prepare(
      `SELECT issue_id FROM issues WHERE project = ? AND (task_id = ? OR issue_id = ?)
         AND status = 'closed' AND closed_by = 'task' AND closed_at = ?`
    ).bind(project, taskId, String(issueId ?? ""), now).all<any>().catch(() => ({ results: [] }));
    for (const row of (rows.results ?? [])) { await this.append({ project, sender: "system", topic: "issue", kind: "closed",
        payload: { issue_id: String(row.issue_id), task_id: taskId, status: "closed", closed_by: "task", closed_at: now, message: `任务 ${taskId} 完成，issue 自动关闭` },
        dedupe_key: `issue-close:${row.issue_id}:${taskId}`, }).catch(() => {}); } }
  private async reopenIssueForTask(t: any) { const project = String(t?.project ?? this.projectName()); const taskId = String(t?.task_id ?? t?.id ?? "");
    if (!taskId) return; const now = Date.now(); const issueId = String(t?.issue_id ?? ""); const r: any = await this.env.DB.prepare(
      `UPDATE issues SET status = 'open', closed_at = NULL, closed_by = NULL,
         close_reason = NULL, updated_at = ?
       WHERE project = ? AND (task_id = ? OR issue_id = ?) AND status = 'closed' AND closed_by = 'task'`
    ).bind(now, project, taskId, issueId).run().catch((e: any) => { console.warn("issue auto-reopen failed", taskId, e); return { meta: { changes: 0 } }; });
    if (!Number(r?.meta?.changes ?? 0)) return; const rows = await this.env.DB.prepare(
      `SELECT issue_id FROM issues WHERE project = ? AND (task_id = ? OR issue_id = ?)
         AND status = 'open' AND updated_at = ?`
    ).bind(project, taskId, issueId, now).all<any>().catch(() => ({ results: [] }));
    for (const row of (rows.results ?? [])) { await this.append({ project, sender: "system", topic: "issue", kind: "reopened",
        payload: { issue_id: String(row.issue_id), task_id: taskId, status: "open", reopened_by: "review", message: `任务 ${taskId} 重新打开，issue 恢复` },
        dedupe_key: `issue-reopen:${row.issue_id}:${taskId}:${now}`, }).catch(() => {}); } }
  private async announceAutoNextTask(project: string, agentId: string, task: any): Promise<any> {
    const id = String(task?.task_id ?? task?.id ?? "").trim();
    if (!id) return { queued: false, error: "missing_task_id" };
    const now = Date.now(); const stored: any = await this.st.get(`task:${id}`).catch(() => null);
    const count = Number(task?.dispatch_count ?? 0);
    // 同一任务的重复派发会复用 dispatch_count；auto-next 再次认领时若沿用旧 dedupe_key，append 会返回旧 seq，
    // 节点 inbox cursor 已越过该 seq 就会把新 prompt 当作重复跳过（线上 agy-apple2011 卡 4h 的根因）。
    // 因此每次 claim 必须生成新的投递键；claim_id 在 claim() 中生成，重复调用同一 claim 时仍保持幂等。
    const claimKey = String(task?.claim_id ?? task?.claimed_at ?? now);
    const dedupeKey = `task-dispatch:${id}:${count}:${claimKey}`;
    try {
      const seq = await this.append({
        project, sender: "admin", topic: "task", kind: "task", to: agentId,
        payload: { task_id: id, title: task?.title ?? "", body: withTaskExecutionRule(task?.body ?? ""), work_item: true,
          dispatch_count: count, auto_next: true, priority: clampPriority(task?.priority),
          effective_priority: this.effectivePriority(task), deadline_at: task?.deadline_at ?? null,
          attempts: Number(task?.attempts ?? 0), retried: Number(task?.attempts ?? 0) > 0,
          directive: taskDirective(task, project, { source: "auto-next", claimId: task?.claim_id, leaseUntil: task?.lease_until }) },
        dedupe_key: dedupeKey,
      });
      if (stored) await this.st.put(`task:${id}`, { ...stored, prompt_sent_at: stored.prompt_sent_at ?? now, updated_at: now });
      return { queued: true, seq, dedupe_key: dedupeKey, transport: "inbox" };
    } catch (e: any) {
      console.warn("auto-next task announcement failed", id, e?.message ?? e);
      return { queued: false, error: "announce_failed", message: String(e?.message ?? e).slice(0, 240) };
    }
  }
  private async claimNextOutcome(project: string, agentId: string, excluded: string[] = [], singleFlight = true): Promise<any> {
    const r = await this.claimNext({ project, agent_id: agentId, exclude_task_ids: excluded, single_flight: singleFlight });
    const d: any = await r.json().catch(() => ({ error: "claim_bad_payload" }));
    if (r.ok && d?.task) { const source = d.next_source ?? (d.already ? "already_active" : "claimed");
               const delivery = await this.announceAutoNextTask(project, agentId, d.task);
               return { next_task: d.task, claim_id: d.claim_id ?? null,
               claim_expires_at: d.claim_expires_at ?? d.lease_until ?? null, next_source: source, next_status: r.status,
               next_delivery: delivery,
               next_directive: continueDirective(d.task, project, null, delivery) }; }
    const nextError = String(d?.error ?? "no_task_available"); return { next_task: null, next_error: nextError, next_hint: d?.hint ?? null, next_status: r.status,
             ...(d?.diagnostics ? { next_diagnostics: d.diagnostics } : {}),...(d?.reclaim_skipped ? { next_reclaim_skipped: d.reclaim_skipped } : {}),
             next_delivery: { queued: false, error: nextError },
             next_directive: continueDirective(null, project, nextError),...(d?.active_tasks != null ? { active_tasks: d.active_tasks } : {}) }; }
  private async autoNext(b: any): Promise<any> { if (b?.want_next !== true) { return { attempted: false, next_task: null, next_error: "not_requested" }; }
    const project = String(b?.project ?? this.projectName()); const agentId = String(b?.agent_id ?? "").trim();
    const taskId = String(b?.task_id ?? "").trim();
    if (!agentId || !taskId) { return { attempted: true, auto_release: { state: "not_bound" }, next_task: null, next_error: "task_unbound" }; }
    const t: any = await this.st.get(`task:${taskId}`);
    if (!t) return { attempted: true, auto_release: { state: "not_found" }, next_task: null, next_error: "task_not_found" };
    const settledBySelf = !!agentId && t.released_by === agentId;
    if (t.state === "blocked") { if (!settledBySelf) { return { attempted: true, auto_release: { state: "blocked", already: true },
                 next_task: null, next_error: "task_blocked" }; }
      const nextBlocked = await this.claimNextOutcome(project, agentId, [taskId], true);
      return { attempted: true, auto_release: { state: "blocked", already: true }, ...nextBlocked }; }
    if (t.state !== "claimed") { if (settledBySelf) { const nextSettled = await this.claimNextOutcome(project, agentId, [taskId], true);
        return { attempted: true, auto_release: { state: t.state, already: true }, ...nextSettled }; }
      return { attempted: true, auto_release: { state: t.state, already: true }, next_task: null, next_error: "already_settled" }; }
    if (t.owner !== agentId) { return { attempted: true, auto_release: { state: "not_owned" }, next_task: null, next_error: "task_not_owned" }; }
    let release: any = { state: t.state, already: false };
    if (t.state === "claimed") { const hasNext = await this.hasClaimableNext(agentId, taskId);
      const rr = await this.release({ ...b, project, agent_id: agentId, task_id: taskId, state: "done", want_next: false, no_next: !hasNext });
      const rd: any = await rr.json().catch(() => ({ error: "release_bad_payload" }));
      if (!rr.ok) { return { attempted: true, auto_release: rd, next_task: null, next_error: String(rd?.error ?? "release_failed") }; }
      release = rd; }
    const next = await this.claimNextOutcome(project, agentId, [taskId], true); return { attempted: true, auto_release: release, ...next }; }
  private async inlineReleaseReport(b: any, project: string, state: string, t: any): Promise<any> { const raw: any = b?.report;
    if (!raw) return null; const obj = typeof raw === "string" ? { text: raw } : raw;
    if (!obj || typeof obj !== "object") return null; const text = String(obj.text ?? obj.summary ?? obj.body ?? "").trim().slice(0, 16_000);
    const summary = String(obj.summary ?? "").trim().slice(0, 2_000);
    if (!text && !summary) return null;
    try { const rr = await this.report({ project, agent_id: b.agent_id, report_id: String(obj.report_id ?? "").trim().slice(0, 160) || `report-${b.task_id}-${state}`,
        text, summary, resources: obj.resources ?? {}, env: obj.env ?? {}, task: obj.task && typeof obj.task === "object"
          ? obj.task : { task_id: b.task_id, title: t.title ?? "", state }, }); const rd: any = await rr.json().catch(() => ({}));
      return rd?.report_id ? { report_id: rd.report_id, seq: rd.seq ?? null } : { error: "inline_report_failed" }; } catch (e: any) {
      return { error: "inline_report_failed", message: String(e?.message ?? e).slice(0, 240) }; } }
  private async release(b: any) { let t: any = await this.st.get(`task:${b.task_id}`);
    if (!t) return json({ error: "not_found" }, 404);
    if (t.state === "open") t = await this.healOpenTask(t); const want = b.state ?? "done";
    if (!["done", "open", "blocked"].includes(want))
      return json({ error: "bad_release_state", allowed: ["done", "open", "blocked"] }, 422); const sameReleased = t.owner === null && t.released_by === b.agent_id;
    const canReopenBlocked = sameReleased && t.state === "blocked" && want === "open";
    if (t.owner !== b.agent_id && !(sameReleased && t.state === "blocked" && want === "blocked") && !canReopenBlocked)
      return json({ error: "not_owner" }, 403);
    const suppliedClaimId = String(b.claim_id ?? b.claimId ?? "").trim();
    if (suppliedClaimId && t.claim_id && suppliedClaimId !== String(t.claim_id))
      return json({ error: "stale_claim", task_id: b.task_id, supplied_claim_id: suppliedClaimId, current_claim_id: t.claim_id, current_owner: t.owner ?? null,
        hint: "该任务已被重新 claim/改派，旧 claim_id 不能 release；保留工作成果，重新 claim 或交给当前 owner。" }, 409);
    const blockReason = String(b.reason ?? b.blocked_reason ?? "").trim().slice(0, 500)
      || String(b.note ?? b.message ?? "").trim().slice(0, 500); const unblockWhen = String(b.unblock_when ?? b.unblockWhen ?? "").trim().slice(0, 500);
    const blockedCode = normalizeBlockedCode(b.blocked_code ?? b.blockedCode ?? b.code);
    if (want === "blocked" && !blockReason)
      return json({ error: "blocked_reason_required", blocked_code: blockedCode ?? "unspecified", hint: "release(state=blocked) 必须带 reason，并建议带 blocked_code（premise/resource/context/missing_artifact/permission/dependency/other）。没有原因的阻塞无法被批量复核，会被拒绝。",
        use: { release: { method: "POST", path: `/p/${t.project ?? this.projectName()}/tasks/release`, body_template: { task_id: b.task_id, state: "blocked", reason: "<具体原因>", blocked_code: "premise", unblock_when: "<解除条件>" } } } }, 422);
    if (t.state === want && !t.owner && t.released_by === b.agent_id) { const alreadyReport = await this.inlineReleaseReport(
        b, String(b.project ?? t.project ?? this.projectName()), String(t.state), t); const metadataChanged = want === "blocked"
        && ((blockReason && blockReason !== String(t.blocked_reason ?? "")) || (unblockWhen && unblockWhen !== String(t.unblock_when ?? "")));
      if (metadataChanged) { const next = { ...t, blocked_reason: blockReason || t.blocked_reason || BLOCKED_REASON_FALLBACK, blocked_by: t.blocked_by ?? b.agent_id,
                       unblock_when: unblockWhen || t.unblock_when || null, updated_at: Date.now() }; await this.st.put(`task:${b.task_id}`, next);
        await this.append({ project: b.project, sender: b.agent_id, topic: "task", kind: "blocked", to: b.agent_id,
                            payload: { task_id: b.task_id, title: t.title ?? "", body: t.body ?? "", pending_submissions: next.pending_submissions ?? 0,
                                       blocked_reason: next.blocked_reason, blocked_by: next.blocked_by, unblock_when: next.unblock_when, metadata_only: true },
                            dedupe_key: `release-meta:${b.task_id}:${b.agent_id}:${t.claim_id ?? "noclaim"}:${blockReason.slice(0, 80)}` });
        return json({ ok: true, state: t.state, pending_submissions: next.pending_submissions ?? 0, already: true, metadata_updated: true,
                      blocked_reason: next.blocked_reason, blocked_by: next.blocked_by, unblock_when: next.unblock_when,
                      report: alreadyReport, report_error: alreadyReport?.error ?? null }); }
      return json({ ok: true, state: t.state, pending_submissions: t.pending_submissions ?? 0, already: true, blocked_reason: t.blocked_reason ?? null,
                    blocked_by: t.blocked_by ?? t.released_by ?? null, unblock_when: t.unblock_when ?? null, report: alreadyReport, report_error: alreadyReport?.error ?? null,
                    next_task: null, next_error: b.want_next === true ? (t.state === "blocked" ? "task_blocked" : "already_settled") : "not_requested" }); }
    let state = want; const project = b.project ?? t.project ?? ""; const pending = await this.pendingDeliveries(project, b.task_id);
    const pendingReview = await this.pendingReview(project, b.task_id);
    const collected = await this.collectedDeliveries(project, b.task_id); const directReason = this.directMergeReason(b.close_reason);
    const mergedSha = String(t.merged_sha ?? "").trim().toLowerCase(); const hasMergedSha = /^[a-f0-9]{7,64}$/.test(mergedSha);
    if (want === "done" && pending === 0 && collected === 0 && !directReason && !hasMergedSha)
      return json({ error: "done_requires_delivery", task_id: b.task_id, state: t.state,
        hint: "任务置 done 前必须至少有一条 collected 交付；若改动已直接合入主分支，release 时带 close_reason=merged-direct:<sha>。没有交付的空单请让管理员关闭并说明原因。",
        use: { submit: { method: "POST", path: `/p/${project}/submissions` }, mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 409);
    if (want === "done" && pending > 0 && b.no_next !== true && b.want_next === true) { b.no_next = !(await this.hasClaimableNext(String(b.agent_id), String(b.task_id)));
    }
    if (want === "done" && pending > 0) state = b.no_next === true ? "done" : "released"; const now = Date.now();
    const patch: any = { state, owner: null, lease_until: 0, claim_id: null, pending_submissions: pending, pending_review: pendingReview, updated_at: now, released_by: b.agent_id,
                         delivery_evidence: collected > 0 ? "collected" : pending > 0 ? "delivered" : directReason ? "merged_direct" : hasMergedSha ? "merged_sha" : "none",
                         ...(state === "done" ? { close_reason: directReason || (collected > 0 ? "collected" : hasMergedSha ? `merged-sha:${mergedSha}` : "") } : {}),
                         empty_queue_done: state === "done" && pending > 0 && b.no_next === true, next_retry_at: null,...(state === "open"
                           ? (t.hold === true ? { dispatch_state: "held", claim_only: false, notified_at: null }
                              : { dispatch_state: "queued", claim_only: true, notified_at: null })
                           : { dispatch_state: "closed", claim_only: false, notified_at: null }),
                         blocked_at: state === "blocked" ? now : 0, blocked_reason: state === "blocked"
                           ? (blockReason || String(t.blocked_reason ?? "").trim() || BLOCKED_REASON_FALLBACK) : "",
                         blocked_by: state === "blocked" ? (t.blocked_by ?? b.agent_id) : null, unblock_when: state === "blocked"
                           ? (unblockWhen || t.unblock_when || null) : null, blocked_code: state === "blocked" ? (blockedCode ?? t.blocked_code ?? "unspecified") : null };
    if (state === "done") { patch.closed_at = now; patch.closed_by = "agent"; patch.hold = false; patch.hold_reason = ""; patch.hold_at = 0; patch.hold_by = null;
      patch.hold_active_claim = false; patch.hold_prev_dispatch_state = null; }
    const current: any = await this.st.get(`task:${b.task_id}`);
    if (!current || current.owner !== b.agent_id || (t.claim_id && String(current.claim_id ?? "") !== String(t.claim_id))) {
      return json({ error: "task_context_mismatch", task_id: b.task_id, detail: { reason: "task_changed_during_release", expected_claim_id: t.claim_id ?? null, current_claim_id: current?.claim_id ?? null,
                              current_owner: current?.owner ?? null, current_to: current?.to ?? null } }, 409); }
    const next = { ...t, ...patch }; await this.st.put(`task:${b.task_id}`, next);
    const purged_prompts = await this.purgeTaskAnnouncementsFor(String(b.task_id), [t.to, t.owner]);
    if (state === "done") await this.closeIssueForTask(next); await this.append({ project: b.project, sender: b.agent_id, topic: "task", kind: state, to: b.agent_id,
                        payload: { task_id: b.task_id, title: t.title ?? "", body: t.body ?? "", pending_submissions: pending,...(state === "blocked" ? {
                                     blocked_reason: next.blocked_reason, blocked_code: next.blocked_code, blocked_by: next.blocked_by, unblock_when: next.unblock_when, } : {}),
                                   ...(state === "open" ? { abandoned_by: b.agent_id } : {}) },
                        dedupe_key: `release:${b.task_id}:${b.agent_id}:${t.claim_id ?? "noclaim"}` }); const promoted = t.hold === true ? [] : await this.promoteQueue(project, t.to);
    const report = await this.inlineReleaseReport(b, project, state, t); return json({ ok: true, state, pending_submissions: pending, promoted, purged_prompts,
                  report, report_error: report?.error ?? null, blocked_reason: next.blocked_reason || null, blocked_code: next.blocked_code ?? null, blocked_by: next.blocked_by ?? null,
                  unblock_when: next.unblock_when ?? null,...(b.want_next === true && state !== "blocked"
                    ? await this.claimNextOutcome(project, b.agent_id, [b.task_id], true)
                    : { next_task: null, next_error: b.want_next === true ? "task_blocked" : "not_requested" }) }); }
  private async submissionSettled(b: any) { const t: any = await this.st.get(`task:${b.task_id}`);
    if (!t) return json({ error: "not_found" }, 404); const project = b.project ?? t.project ?? ""; const pending = await this.pendingDeliveries(project, b.task_id);
    const pendingReview = await this.pendingReview(project, b.task_id); const unapproved = await this.unapprovedReports(project, b.task_id); let state = t.state;
    if (b.reopen_on_withdraw === true) { const now = Date.now(); const reopened = { ...t, state: "open", owner: null, lease_until: 0, claim_id: null,
        pending_submissions: pending, pending_review: pendingReview, updated_at: now, closed_at: null, closed_by: null, reopened_at: now, reopened_by: "submission_withdraw",
        dispatch_state: t.hold === true ? "held" : "queued", claim_only: false, notified_at: null }; await this.st.put(`task:${b.task_id}`, reopened); await this.reopenIssueForTask(reopened);
      await this.append({ project, sender: b.sender ?? "system", topic: "task", kind: "open", to: t.released_by ?? t.to ?? undefined,
                          payload: { task_id: b.task_id, reopened_by: "submission_withdraw", reason: "delivery_withdrawn" }, dedupe_key: `withdraw-reopen:${b.task_id}:${now}` });
      const promoted = await this.promoteQueue(project, t.to); return json({ ok: true, task_id: b.task_id, state: "open", pending_submissions: pending,
                    pending_review: pendingReview, unapproved_reports: unapproved, promoted, hold: reopened.hold === true }); }
    if (b.reopen_on_reject === true && t.state === "done") { state = "open"; const reopened = { ...t, state, owner: null, lease_until: 0, claim_id: null,
        pending_submissions: pending, pending_review: pendingReview, updated_at: Date.now(),
        closed_at: null, closed_by: null, reopened_at: Date.now(), reopened_by: "review", dispatch_state: t.hold === true ? "held" : "queued", claim_only: false, notified_at: null };
      await this.st.put(`task:${b.task_id}`, reopened); await this.reopenIssueForTask(reopened);
      await this.append({ project, sender: b.sender ?? "admin", topic: "task", kind: "open", to: t.to ?? undefined,
                          payload: { task_id: b.task_id, reopened_by: "review", reason: "delivery_rejected" }, dedupe_key: `reopen:${b.task_id}:${Date.now()}` });
      const promoted = await this.promoteQueue(project, t.to); return json({ ok: true, task_id: b.task_id, state, pending_submissions: pending,
                    pending_review: pendingReview, unapproved_reports: unapproved, promoted }); }
    const canClose = pending === 0 && unapproved === 0 && (t.state === "claimed" || t.state === "released");
    if (canClose) { state = "done"; const now = Date.now(); const collected = await this.collectedDeliveries(project, b.task_id); const closed = { ...t, state, owner: null, lease_until: 0, claim_id: null,
                       pending_submissions: 0, pending_review: pendingReview, updated_at: now, closed_at: now,
                       delivery_evidence: collected > 0 ? "collected" : pending > 0 ? "delivered" : "none", close_reason: collected > 0 ? "collected" : "no_pending_after_review",
                       dispatch_state: "closed", claim_only: false, notified_at: null, closed_by: b.closed_by === "approval" ? "approval" : "collection",
                       hold: false, hold_reason: "", hold_at: 0, hold_by: null, hold_active_claim: false, hold_prev_dispatch_state: null };
      await this.st.put(`task:${b.task_id}`, closed); await this.closeIssueForTask(closed);
      await this.append({ project, sender: b.sender ?? "admin", topic: "task", kind: "done", to: t.owner ?? t.to ?? undefined,
                          payload: { task_id: b.task_id, title: t.title ?? "", body: t.body ?? "",
                                     closed_by: b.closed_by === "approval" ? "approval" : "collection", pending_review: pendingReview }, dedupe_key: `close:${b.task_id}` });
      await this.promoteQueue(project, t.to); } else { await this.st.put(`task:${b.task_id}`, { ...t, pending_submissions: pending,
                                               pending_review: pendingReview, updated_at: Date.now() }); }
    return json({ ok: true, task_id: b.task_id, state, pending_submissions: pending, pending_review: pendingReview, unapproved_reports: unapproved }); }
  private async failTask(b: any) { const id = this.taskIdOf(b);
    if (!id) return json({ error: "task_id_required" }, 422); const t: any = await this.st.get(`task:${id}`);
    if (!t) return json({ error: "not_found", task_id: id }, 404);
    if (t.owner !== b.agent_id) return json({ error: "not_owner", owner: t.owner ?? null }, 403);
    if (t.state !== "claimed") return json({ error: "task_not_claimed", state: t.state }, 409); const project = String(b.project ?? t.project ?? this.projectName());
    const pending = await this.pendingDeliveries(project, id);
    if (pending > 0) return json({ error: "has_pending_deliveries", pending }, 409); const now = Date.now(); const attempts = Number(t.attempts ?? 0) + 1;
    const maxAttempts = Number.isFinite(Number(t.max_attempts)) ? Math.max(1, Math.min(MAX_ATTEMPTS, Math.floor(Number(t.max_attempts)))) : DEFAULT_MAX_ATTEMPTS;
    const retryable = b.retryable !== false && attempts < maxAttempts; const error = String(b.error ?? b.message ?? "task_failed").trim().slice(0, 500); const dead = !retryable;
    const nextRetryAt = dead || t.hold === true ? null : now + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * (2 ** Math.max(0, attempts - 1))); const patch: any = {
      state: dead ? "failed" : "open", owner: null, lease_until: 0, claim_id: null, updated_at: now, attempts, last_error: error, last_failed_at: now, next_retry_at: nextRetryAt,
      dead_letter: dead,...(dead ? { dead_lettered_at: now } : {}), dispatch_state: dead ? "closed" : (t.hold === true ? "held" : "queued"), claim_only: false,
      ...(dead ? { notified_at: null, hold: false, hold_reason: "", hold_at: 0, hold_by: null, hold_active_claim: false, hold_prev_dispatch_state: null } : {}), }; const next = { ...t, ...patch }; await this.st.put(`task:${id}`, next);
    const purged_prompts = await this.purgeTaskAnnouncementsFor(id, [t.owner, t.to]); const copy = dead
      ? `任务失败 ${attempts}/${maxAttempts} 次，已进入死信；管理端重试后可再次下发。` : t.hold === true
      ? `任务失败 ${attempts}/${maxAttempts} 次；任务处于 Hold，暂不自动重试，解除 Hold 后重新排队。`
      : `任务失败 ${attempts}/${maxAttempts} 次，将在 ${Math.max(1, Math.round((nextRetryAt! - now) / 1000))}s 后重试。`;
    await this.append({ project, sender: b.agent_id, topic: "task", kind: "failed", to: t.owner ?? t.to ?? "admin",
      payload: { task_id: id, title: t.title ?? "", body: t.body ?? "", work_item: false, attempts, max_attempts: maxAttempts,
                 error, retryable, dead_letter: dead, next_retry_at: nextRetryAt, message: copy }, dedupe_key: `task-fail:${id}:${attempts}:${now}`, });
    if (dead) { await this.append({ project, sender: b.agent_id, topic: "task", kind: "dead_lettered", to: t.owner ?? t.to ?? "admin",
        payload: { task_id: id, title: t.title ?? "", work_item: false, attempts, max_attempts: maxAttempts, error, message: "任务已进入死信，管理端重试后可再次下发。" },
        dedupe_key: `task-dead-lettered:${id}:${attempts}:${now}`, }); }
    if (nextRetryAt) { await this.append({ project, sender: "agent", topic: "task", kind: "retry_scheduled", to: t.owner ?? t.to ?? "admin",
        payload: { task_id: id, title: t.title ?? "", work_item: false, attempts, max_attempts: maxAttempts, retry_at: nextRetryAt,
                   retry_in_ms: Math.max(0, nextRetryAt - now), message: copy }, dedupe_key: `task-retry-scheduled:${id}:${attempts}:${now}`, }); }
    if (nextRetryAt) await this.setAlarmAt(nextRetryAt); const promoted = t.hold === true ? [] : await this.promoteQueue(project, t.to);
    const report = await this.inlineReleaseReport({ ...b, task_id: id }, project, "failed", t);
    return json({ ok: true, task_id: id, state: next.state, attempts, max_attempts: maxAttempts,
                  retry_at: nextRetryAt, retry_in_ms: nextRetryAt ? Math.max(0, nextRetryAt - now) : null, dead_letter: dead, promoted, purged_prompts, message: copy,
                  report, report_error: report?.error ?? null,...(b.want_next === true ? await this.claimNextOutcome(project, b.agent_id, [id], true)
                    : { next_task: null, next_error: "not_requested" }) }); }
  private async adminRetry(b: any) { const got = await this.loadTaskForAdmin(b);
    if (got instanceof Response) return got; const { t, project } = got;
    if (!["failed", "blocked"].includes(String(t.state)) && t.dead_letter !== true)
      return json({ error: "task_not_retryable", state: t.state, hint: "只有 failed（死信）或 blocked 任务需要手动重试" }, 409); const now = Date.now(); const task = {
      ...t, state: "open", owner: null, lease_until: 0, claim_id: null, attempts: 0, next_retry_at: null, dead_letter: false, manual_retries: Number(t.manual_retries ?? 0) + 1,
      last_error: t.last_error ?? null, retried_at: now, updated_at: now, dispatch_state: t.hold === true ? "held" : "queued", claim_only: false, notified_at: null,
      blocked_at: 0, blocked_reason: "", blocked_by: null, unblock_when: null, }; await this.st.put(`task:${t.task_id ?? t.id}`, task);
    const purged_prompts = await this.purgeTaskAnnouncementsFor(String(t.task_id ?? t.id), [t.owner, t.to, task.to]);
    const reason = this.adminReason(b) || "管理员手动重试"; await this.append({ project, sender: "admin", topic: "task", kind: "retried",
      to: t.owner ?? t.to ?? "admin", payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", body: t.body ?? "",
                 work_item: false, manual: true, reason, manual_retries: task.manual_retries, prev_state: t.state }, dedupe_key: `task-retry:${t.task_id ?? t.id}:${now}`, });
    const promoted = t.to && t.hold !== true ? await this.promoteQueue(project, String(t.to)) : []; return json({ ok: true, task_id: t.task_id ?? t.id, state: "open",
                  dispatch_state: task.dispatch_state, promoted, purged_prompts, manual_retries: task.manual_retries, hold: t.hold === true }); }
  private async adminMerge(b: any) { const got = await this.loadTaskForAdmin(b);
    if (got instanceof Response) return got; const { t, project } = got; const sha = String(b.merged_sha ?? b.sha ?? "").trim().toLowerCase();
    if (!/^[a-f0-9]{7,64}$/.test(sha))
      return json({ error: "bad_merged_sha", hint: "merged_sha 需要 7–64 位十六进制提交号" }, 422);
    if (t.state === "failed" || t.dead_letter === true)
      return json({ error: "task_not_mergeable", state: t.state, hint: "死信任务先重试成功，再回写合入" }, 409); const now = Date.now(); const task = {
      ...t, merged_sha: sha, merged_at: now, merged_by: "admin", merged_branch: String(b.branch ?? b.merged_branch ?? "").trim().slice(0, 120) || null,
      merge_note: String(b.note ?? "").trim().slice(0, 500) || null, updated_at: now, }; await this.st.put(`task:${t.task_id ?? t.id}`, task); await this.append({
      project, sender: "admin", topic: "task", kind: "merged", to: t.owner ?? t.to ?? "admin",
      payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", body: t.body ?? "", work_item: false, merged_sha: sha, merged_at: now,
                 merged_branch: task.merged_branch, note: task.merge_note, message: `已合入 ${sha.slice(0, 12)}` }, dedupe_key: `task-merged:${t.task_id ?? t.id}:${sha}`, });
    return json({ ok: true, task_id: t.task_id ?? t.id, state: t.state, merged_sha: sha, merged_at: now, merged_branch: task.merged_branch }); }
  private async adminRequeue(b: any) { const got = await this.loadTaskForAdmin(b);
    if (got instanceof Response) return got; const { t, project } = got;
    if (t.state !== "open")
      return json({ error: "task_not_requeueable", state: t.state, hint: "只有 open 任务可以退回公共池" }, 409); const now = Date.now(); const from = t.to ? String(t.to) : null;
    if (!from && t.hold !== true && this.dispatchStateOf(t) === "queued" && t.claim_only !== true) { const healed = await this.healOpenTask(t, now);
      return json({ ok: true, already: true, task_id: healed.task_id ?? healed.id, state: "open", dispatch_state: "queued", requeued_to: "public",
                    message: "任务已经是公共池 queued 态，无需重复退回" }); }
    const task = {...t, to: null, owner: null, lease_until: 0, claim_id: null, dispatch_state: t.hold === true ? "held" : "queued", claim_only: false, notified_at: null,
      requeued_at: now, requeued_from: from, reassigned_from: from, reassigned_at: now, updated_at: now, }; await this.st.put(`task:${t.task_id ?? t.id}`, task);
    const purged_prompts = await this.purgeTaskAnnouncementsFor(String(t.task_id ?? t.id), [from, t.owner]);
    if (from) { await this.append({ project, sender: "admin", topic: "task", kind: "requeued", to: from,
        payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", body: t.body ?? "", work_item: false, from, requeued_to: "public",
                   reason: this.adminReason(b) || "排队超时/目标离线，退回公共池", message: "任务已退回公共池，原定向节点不再收到该任务；请重新认领或由管理端改派。" }, dedupe_key: `task-requeued:${t.task_id ?? t.id}:${now}`, }); }
    return json({ ok: true, task_id: t.task_id ?? t.id, state: "open", dispatch_state: task.dispatch_state, requeued_from: from, requeued_to: "public", purged_prompts,
                  claimable: t.hold !== true, hold: t.hold === true }); }
  private async getTask(b: any) { const id = this.taskIdOf(b);
    if (!id) return json({ error: "task_id_required" }, 422); const raw: any = await this.st.get(`task:${id}`);
    if (!raw) return json({ error: "not_found", task_id: id }, 404); const t: any = raw.state === "open" ? await this.healOpenTask(raw) : raw;
    if (b?.full === true) return json({ task: { ...t, task_id: t.task_id ?? t.id, dispatch_state: this.dispatchStateOf(t) } });
    return json({
      task_id: t.task_id ?? t.id, state: t.state, owner: t.owner ?? null, to: t.to ?? null, project: t.project ?? this.projectName(), dispatch_state: this.dispatchStateOf(t),
      dispatch_count: Number(t.dispatch_count ?? 0), notified_at: Number(t.notified_at ?? 0) || null, }); }
  private async activeTaskLimit(agentId: string): Promise<number> { const rec: any = await this.st.get(`agent:${agentId}`).catch(() => null);
    // 客户端只有一个执行槽时，claim 上限也必须跟着收：否则会像 muse-ext-001 一样名下压 22 件、心跳只跑 1 件。
    const clientCap = Number(rec?.client_max_parallel_tasks ?? 0);
    const cap = Number.isFinite(clientCap) && clientCap >= 1 ? Math.min(MAX_ACTIVE_TASKS, Math.floor(clientCap)) : MAX_ACTIVE_TASKS;
    const raw = Number(rec?.max_active_tasks ?? 0);
    if (Number.isFinite(raw) && raw >= 1) return Math.min(cap, Math.floor(raw)); return Math.min(cap, ACTIVE_TASK_LIMIT); }
  private async activeTaskLoad(agentId: string, excludeTaskId = ""): Promise<{ active_tasks: number; task_ids: string[] }> { const now = Date.now();
    const ids: string[] = [];
    for (const t of this.st.tasksForOwner(agentId)) { if (!t || t.state !== "claimed" || t.owner !== agentId || Number(t.lease_until ?? 0) <= now) continue;
      const tid = String(t.task_id ?? t.id ?? "");
      if (excludeTaskId && tid === excludeTaskId) continue;
      if (tid) ids.push(tid); }
    return { active_tasks: ids.length, task_ids: ids.slice(0, 20) }; }
  private async blockedTaskLoad(agentId: string): Promise<{ blocked_tasks: number; task_ids: string[]; reasons: string[] }> { const ids: string[] = [];
    const reasons: string[] = [];
    for (const t of this.st.tasksWithState("blocked")) { const toMe = Array.isArray(t.to) ? t.to.includes(agentId) : t.to === agentId;
      if (t.released_by !== agentId && t.blocked_by !== agentId && t.owner !== agentId && !toMe) continue; const tid = String(t.task_id ?? t.id ?? "");
      if (tid) ids.push(tid); const r = String(t.blocked_reason ?? "").trim();
      if (r) reasons.push(r); }
    return { blocked_tasks: ids.length, task_ids: ids.slice(0, 20), reasons: reasons.slice(0, 5) }; }
  private async activeLoad(b: any) { const agentId = String(b?.agent_id ?? "").trim();
    if (!agentId) return json({ error: "agent_id_required" }, 422);
    if (b?.seen === true) await this.markAgentAlive(agentId); return json({ agent_id: agentId, ...(await this.activeTaskLoad(agentId)),
                  limit: await this.activeTaskLimit(agentId) }); }
  private taskStaleCount(tasks: any[], agents: Map<string, any>, now: number) {
    let stale = 0;
    for (const t of tasks) {
      if (!t) continue; const state = String(t.state ?? "");
      if (state === "claimed") {
        const owner = t.owner ? String(t.owner) : ""; const ownerSeen = owner ? this.seenMs(agents.get(owner)) : 0;
        if (Number(t.lease_until ?? 0) <= now || !(ownerSeen > 0) || now - ownerSeen > 300_000) stale++;
      } else if (state === "open" && t.to && this.dispatchStateOf(t) !== "queued") {
        const toSeen = this.seenMs(agents.get(String(t.to))); const age = now - Number(t.notified_at || t.updated_at || 0);
        if (!(toSeen > 0) || now - toSeen > 300_000 ? age > 120_000 : age > 600_000) stale++;
      }
    }
    return stale;
  }
  private taskSummaryOf(tasks: any[], now = Date.now()) {
    const counts: Record<string, number> = { total: 0, open: 0, claimed: 0, released: 0, blocked: 0, done: 0, failed: 0 };
    const agentById = new Map<string, any>();
    for (const [k, a] of this.st.agents) agentById.set(k.startsWith("agent:") ? k.slice(6) : k, a);
    const healthTasks: any[] = []; const activeTasks: any[] = [];
    for (const t of tasks) {
      if (!t) continue; counts.total++; const state = String(t.state ?? ""); if (state in counts) counts[state]++;
      if (state !== "open" && state !== "claimed") continue; activeTasks.push(t);
      if (state === "claimed") { const owner = t.owner ? String(t.owner) : "";
        const ownerActive = owner ? String((agentById.get(owner) as any)?.surface?.active_task_id ?? "").trim() : "";
        healthTasks.push({ state, prompt_sent_at: t.prompt_sent_at, notified_at: t.notified_at, claimed_at: t.claimed_at,
          started: !!ownerActive && ownerActive === String(t.task_id ?? t.id ?? "") }); }
    }
    return { counts, dispatch_health: buildDispatchHealth(healthTasks, now),
      stale_count: this.taskStaleCount(activeTasks, agentById, now) };
  }
  private async listTasks(sp: URLSearchParams) {
    const now = Date.now(); const sf = String(sp.get("state") ?? "").trim(); const af = String(sp.get("agent") ?? "").trim();
    const q = String(sp.get("q") ?? "").trim().slice(0, 120); const limit = parseTaskLimit(sp.get("limit")); const offset = parseTaskOffset(sp.get("offset"));
    const full = parseTaskFull(sp.get("full")); const summaryOnly = sp.get("summary") === "1";
    const ckey = [summaryOnly ? "summary" : "list", sf, af, q, limit, offset, full ? 1 : 0, this.st.taskVer, this.st.agentVer, Math.floor(now / 1000)].join(":");
    if (this.listTasksCache?.key === ckey) { return new Response(this.listTasksCache.body, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }); }
    if (summaryOnly) {
      const sum = this.taskSummaryOf([...this.st.tasks.values()], now);
      const body = jsonBody({ tasks: [], total: sum.counts.total, offset: 0, limit: 0, has_more: false, next_offset: null,
        counts: sum.counts, dispatch_health: sum.dispatch_health, stale_count: sum.stale_count, summary: true, full: false,
        generated_at: new Date(now).toISOString() });
      this.listTasksCache = { key: ckey, body };
      return new Response(body, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
    }
    let sourceTasks: any[];
    if (af) {
      sourceTasks = sf ? this.st.tasksForActor(af).filter((t: any) => t.state === sf) : this.st.tasksForActor(af);
    } else if (sf === "active") {
      sourceTasks = this.st.tasksWithStates("open", "claimed", "blocked", "released");
    } else if (sf === "held") {
      sourceTasks = [...this.st.tasks.values()].filter((t: any) => t?.hold === true);
    } else {
      sourceTasks = sf ? this.st.tasksWithState(sf) : [...this.st.tasks.values()];
    }
    // 1.3 万条任务时先切片再 enrich：以前对全量逐条算 effective_priority/在线态，单页 2–6 秒。
    const sel = selectTaskPage(sourceTasks, { q, limit, offset });
    const agents = new Map<string, any>();
    for (const [k, a] of this.st.agents) agents.set(k.startsWith("agent:") ? k.slice(6) : k, a);
    // 队列位置始终按全项目 open 队列算，避免筛选后位置跳变。
    const queuedBy = new Map<string, any[]>();
    for (const anyT of this.st.tasksWithStates("open")) {
      if (anyT.hold === true || !anyT.to || this.dispatchStateOf(anyT) !== "queued" || !this.retryReady(anyT, now)) continue;
      const list = queuedBy.get(String(anyT.to)) ?? []; list.push(anyT); queuedBy.set(String(anyT.to), list); }
    const queuePos = new Map<string, number>();
    for (const [to, list] of queuedBy) { list.sort((a: any, b: any) => this.compareQueue(a, b, now));
      list.forEach((t: any, i: number) => queuePos.set(String(t.task_id ?? t.id ?? ""), i + 1)); }
    const tasks = sel.tasks.map((t: any) => { const ownerSeen = t.owner ? this.seenMs(agents.get(t.owner)) : 0; const toSeen = t.to ? this.seenMs(agents.get(t.to)) : 0;
      const ownerAge = ownerSeen > 0 ? now - ownerSeen : Infinity; const toAge = toSeen > 0 ? now - toSeen : Infinity; const deadlineAt = Number(t.deadline_at ?? 0) || null;
      const ownerActive = t.owner ? String((agents.get(t.owner) as any)?.surface?.active_task_id ?? "").trim() : "";
      return {...t, priority: clampPriority(t.priority), effective_priority: this.effectivePriority(t, now), deadline_at: deadlineAt,
        deadline_left_ms: deadlineAt ? deadlineAt - now : null, sla_breached: !!deadlineAt && deadlineAt <= now && !["done", "failed"].includes(String(t.state)),
        attempts: Number(t.attempts ?? 0), max_attempts: Number(t.max_attempts ?? DEFAULT_MAX_ATTEMPTS),
        retry_in_ms: t.next_retry_at ? Math.max(0, Number(t.next_retry_at) - now) : null, dispatch_state: this.dispatchStateOf(t),
        // 心跳的 surface.active_task_id 是“真的在跑”的唯一外部证据；ack 只代表提示词送达到界面。
        started: t.state === "claimed" && !!ownerActive && ownerActive === String(t.task_id ?? t.id ?? ""),
        queue_position: queuePos.get(String(t.task_id ?? t.id ?? "")) ?? 0, lease_left_ms: Math.max(0, Number(t.lease_until ?? 0) - now),
        owner_online: t.owner ? ownerAge <= 300_000 : null,
        owner_alive: t.owner ? (ownerAge <= 120_000 ? "alive" : ownerAge <= 300_000 ? "late" : "offline") : null,
        to_online: !t.owner && t.to ? toAge <= 300_000 : null,
        to_alive: !t.owner && t.to ? (toAge <= 120_000 ? "alive" : toAge <= 300_000 ? "late" : "offline") : null, pending_review: Number(t.pending_review ?? 0), };
    });
    // 派单健康度只看 claimed（最多几十条），按整个项目算；agent 过滤时只看该节点。
    const claimed = (af ? this.st.tasksForActor(af) : this.st.tasksWithState("claimed")).filter((t: any) => t && t.state === "claimed");
    const healthTasks = claimed.map((t: any) => { const act = t.owner ? String((agents.get(t.owner) as any)?.surface?.active_task_id ?? "").trim() : "";
      return { state: t.state, prompt_sent_at: t.prompt_sent_at, notified_at: t.notified_at, claimed_at: t.claimed_at,
               started: !!act && act === String(t.task_id ?? t.id ?? "") }; });
    const trimmed = tasks.map((t: any) => trimTaskForList(t, full, now));
    const staleCount = (!sf && !af && !q) ? this.taskStaleCount(this.st.tasksWithStates("open", "claimed"), agents, now) : 0;
    const body = jsonBody({ tasks: trimmed, total: sel.total, offset: sel.offset, limit: sel.limit, has_more: sel.has_more, next_offset: sel.next_offset,
      counts: sel.counts, dispatch_health: buildDispatchHealth(healthTasks, now), stale_count: staleCount, full, generated_at: new Date(now).toISOString() });
    this.listTasksCache = { key: ckey, body }; return new Response(body, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }); }
  private adminReason(b: any): string { return String(b?.reason ?? "").trim().slice(0, 240); }
  private activeLease(t: any, now = Date.now()): boolean { return t?.state === "claimed" && !!t.owner && Number(t.lease_until ?? 0) > now; }
  private leaseConflict(t: any, op: string): Response { const now = Date.now(); return json({ error: "task_active_lease", task_id: t.task_id ?? t.id, state: t.state,
      owner: t.owner ?? null, lease_until: Number(t.lease_until ?? 0), lease_left_ms: Math.max(0, Number(t.lease_until ?? 0) - now),
      hint: `任务仍在 ${t.owner} 的有效租约内；先让 owner release 或等租约到期，确认要覆盖时传 force:true 强制${op}`, }, 409); }
  private async notifyLeaseEvicted(project: string, t: any, to: string | null, reason: string, forced: boolean, kind: string) { const prev = t?.owner;
    if (!prev || prev === to) return; const id = String(t.task_id ?? t.id ?? "");
    try { await this.append({ project, sender: "admin", topic: "task", kind, to: prev, payload: { task_id: id, title: t.title ?? "", body: "",
          to, reason, forced, message: "任务所有权已被管理侧收回，请立即停止该任务的修改与提交，避免交付被判越权。", }, dedupe_key: `${kind}:${id}:${prev}:${Date.now()}`, }); } catch (e: any) {
      console.warn(`${kind} notify failed`, id, e?.message ?? e); } }
  private async appendReclaimAudit(project: string, t: any, o: { reason: string; trigger: string; action: string; actor?: string; forced?: boolean;
    extra?: Record<string, any>; }): Promise<void> { const id = String(t?.task_id ?? t?.id ?? "");
    if (!id) return; const now = Date.now(); const leaseUntil = Number(t?.lease_until ?? 0);
    try { await this.append({ project: project || String(t?.project ?? this.projectName()), sender: "system", topic: "task", kind: "reclaimed", to: "admin",
        payload: { task_id: id, title: t?.title ?? "", prev_state: t?.state ?? null, prev_owner: t?.owner ?? null, prev_to: t?.to ?? null,
          prev_claim_id: t?.claim_id ?? null, prev_claimed_at: t?.claimed_at ?? null, reason: o.reason, trigger: o.trigger, actor: o.actor ?? "system:cron", action: o.action,
          forced: o.forced === true, lease_until: leaseUntil, lease_remaining_ms: leaseUntil ? Math.max(0, leaseUntil - now) : 0, before_expiry: leaseUntil > now,
          reclaimed_at: now,...(o.extra ?? {}), message: `任务回收：${o.reason}（trigger=${o.trigger}，action=${o.action}）`, }, max_per_min: 1000,
        dedupe_key: `reclaim-audit:${id}:${o.trigger}:${now}`, }); } catch (e: any) { console.error("reclaim audit append failed", id, o.trigger, e?.message ?? e); } }
  private taskIdOf(b: any): string | null { const id = String(b?.task_id ?? "").trim(); return id || null; }
  private async loadTaskForAdmin(b: any): Promise<{ t: any; project: string } | Response> { if (b?.sender !== "admin") return json({ error: "admin_only" }, 403);
    const id = this.taskIdOf(b);
    if (!id) return json({ error: "task_id_required" }, 422); const raw: any = await this.st.get(`task:${id}`);
    if (!raw) return json({ error: "not_found", task_id: id }, 404); const t: any = raw.state === "open" ? await this.healOpenTask(raw) : raw;
    return { t, project: String(b.project ?? t.project ?? this.projectName()) }; }
  private async adminClose(b: any) { const got = await this.loadTaskForAdmin(b);
    if (got instanceof Response) return got; const { t, project } = got;
    if (t.state === "done") return json({ ok: true, task: t, already: true }); const now = Date.now(); const reason = this.adminReason(b);
    const pending = await this.pendingDeliveries(project, t.task_id ?? t.id); const collected = await this.collectedDeliveries(project, t.task_id ?? t.id); const task = { ...t, state: "done", owner: null, lease_until: 0, claim_id: null,
                   pending_submissions: pending, delivery_evidence: collected > 0 ? "collected" : pending > 0 ? "delivered" : "none",
                   close_reason: reason || "admin_closed", updated_at: now, dispatch_state: "closed", claim_only: false, notified_at: null, closed_at: now, closed_by: "admin",
                   hold: false, hold_reason: "", hold_at: 0, hold_by: null, hold_active_claim: false, hold_prev_dispatch_state: null,
                   blocked_at: 0, blocked_reason: "", blocked_code: null, blocked_by: null, unblock_when: null }; await this.st.put(`task:${t.task_id ?? t.id}`, task);
    const purged_prompts = await this.purgeTaskAnnouncementsFor(String(t.task_id ?? t.id), [t.to, t.owner]);
    await this.closeIssueForTask(task); await this.append({ project, sender: "admin", topic: "task", kind: "done", to: t.owner ?? t.to ?? undefined,
                        payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", body: t.body ?? "",
                                   closed_by: "admin", pending_submissions: pending, prev_state: t.state, reason },
                        dedupe_key: `admin-close:${t.task_id ?? t.id}:${now}` }); const promoted = await this.promoteQueue(project, t.to);
    return json({ ok: true, task, promoted, purged_prompts }); }
  private async adminReclaim(b: any) { const got = await this.loadTaskForAdmin(b);
    if (got instanceof Response) return got; const { t, project } = got;
    if (t.state === "done") return json({ error: "task_done", task_id: t.task_id ?? t.id }, 409); const now = Date.now(); const forced = b?.force === true;
    if (this.activeLease(t, now) && !forced) return this.leaseConflict(t, "取回"); const reason = this.adminReason(b); const auditReason = reason || "admin_reclaim：管理侧未填写原因";
    const prevOwner = t.owner ?? null; const prevTo = t.to ?? null; const leaseUntil = Number(t.lease_until ?? 0);
    const pending = await this.pendingDeliveries(project, t.task_id ?? t.id); const task = { ...t, state: "open", owner: null, lease_until: 0, to: null,
                   claim_id: null, claimed_at: 0, claim_epoch: Number(t.claim_epoch ?? 0) + 1, owner_epoch: Number(t.owner_epoch ?? 0) + 1,
                   state_version: Number(t.state_version ?? 0) + 1, pending_submissions: pending, updated_at: now, reclaimed_at: now, reclaimed_from: prevOwner, forced_reclaim: forced,
                   reclaim_trigger: "admin", release_reason: auditReason, dispatch_state: t.hold === true ? "held" : "queued", claim_only: false, notified_at: null,
                   blocked_at: 0, blocked_reason: "", blocked_code: null, blocked_by: null, unblock_when: null }; await this.st.put(`task:${t.task_id ?? t.id}`, task);
    if (prevTo || prevOwner) await this.purgeTaskAnnouncementsFor(String(t.task_id ?? t.id), [prevTo, prevOwner]);
    if (prevOwner) await this.notifyLeaseEvicted(project, t, null, auditReason, forced, "reclaimed_away");
    await this.append({ project, sender: "admin", topic: "task", kind: "reclaimed", to: prevOwner ?? prevTo ?? undefined,
                        payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", body: t.body ?? "", prev_state: t.state, prev_owner: prevOwner,
                                   prev_to: t.to ?? null, reason: auditReason, forced, trigger: "admin", actor: String(b?.actor ?? b?.sender ?? "admin"),
                                   action: "admin_reclaim", lease_until: leaseUntil, lease_remaining_ms: Math.max(0, leaseUntil - now), before_expiry: leaseUntil > now,
                                   message: `管理侧收回任务：${auditReason}` }, dedupe_key: `admin-reclaim:${t.task_id ?? t.id}:${now}` }); await this.appendReclaimAudit(project, t, {
      reason: auditReason, trigger: "admin", action: "admin_reclaim", actor: String(b?.actor ?? b?.sender ?? "admin"), forced, });
    const promoted = t.hold === true ? [] : await this.promoteQueue(project, prevTo); return json({ ok: true, task, promoted, hold: t.hold === true }); }
  private async adminReassign(b: any) { const got = await this.loadTaskForAdmin(b);
    if (got instanceof Response) return got; const { t, project } = got;
    if (t.state === "done") return json({ error: "task_done", task_id: t.task_id ?? t.id }, 409); const to = String(b.to ?? "").trim();
    if (!to) return json({ error: "assignee_required" }, 422); const now = Date.now(); const ds = this.dispatchStateOf(t); const sameLane = t.to === to && t.claim_only !== true
      && (t.state === "claimed" ? t.owner === to : ["queued", "notified", "active"].includes(ds));
    if (sameLane)
      return json({ ok: true, task: t, already: true, brief_embedded: true }); const forced = b?.force === true;
    if (this.activeLease(t, now) && !forced) return this.leaseConflict(t, "转派"); const agent = await this.env.DB.prepare(
      `SELECT agent_id FROM agents WHERE project = ? AND agent_id = ?
         AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`
    ).bind(project, to, now).first<any>();
    if (!agent) return json({ error: "assignee_not_found", agent_id: to }, 422); const reason = this.adminReason(b); const prevOwner = t.owner ?? null; const prevTo = t.to ?? null;
    const pending = await this.pendingDeliveries(project, t.task_id ?? t.id); const task = { ...t, state: "open", owner: null, lease_until: 0, to,
                   claim_id: null, claimed_at: 0, claim_epoch: Number(t.claim_epoch ?? 0) + 1, owner_epoch: Number(t.owner_epoch ?? 0) + 1,
                   state_version: Number(t.state_version ?? 0) + 1, pending_submissions: pending, updated_at: now, reassigned_at: now, reassigned_from: prevOwner ?? prevTo,
                   forced_reassign: forced, dispatch_state: t.hold === true ? "held" : "queued", claim_only: false, notified_at: null,
                   blocked_at: 0, blocked_reason: "", blocked_code: null, blocked_by: null, unblock_when: null }; await this.st.put(`task:${t.task_id ?? t.id}`, task);
    if (prevTo || prevOwner) await this.purgeTaskAnnouncementsFor(String(t.task_id ?? t.id), [prevTo, prevOwner]);
    if (prevOwner) await this.notifyLeaseEvicted(project, t, to, reason, forced, "reassigned_away");
    if (!prevOwner && prevTo && prevTo !== to) { await this.append({ project, sender: "admin", topic: "task", kind: "reassigned_away", to: prevTo,
                          payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", to, reason, forced, message: "任务已转派，请停止当前任务的修改与提交。" },
                          dedupe_key: `reassigned-away:${t.task_id ?? t.id}:${prevTo}:${now}` }); }
    const promoted = t.hold === true ? [] : await this.promoteQueue(project, prevTo); const dispatched = await this.dispatchTaskOrQueue(project, task,
      { reassigned: true, to, prev_state: t.state, prev_owner: prevOwner, prev_to: prevTo, reason, forced });
    const stored: any = await this.st.get(`task:${t.task_id ?? t.id}`); return json({ ok: true, task: stored ?? task, brief_embedded: true,
                  dispatch_state: dispatched.dispatch_state ?? (t.hold === true ? "held" : "queued"), queue_position: dispatched.queue_position ?? 0, promoted,
                  hold: t.hold === true, warning: t.hold === true ? { code: "task_held", message: "任务仍处于 Hold，不会立即派发；解除 Hold 后才会通知新节点。" } : undefined }); }
  private async adminHold(b: any) { if (b?.sender !== "admin") return json({ error: "admin_only" }, 403);
    const rawIds = Array.isArray(b?.task_ids) ? b.task_ids : typeof b?.task_ids === "string" ? [b.task_ids] : b?.task_id ? [b.task_id] : [];
    const ids = [...new Set<string>(rawIds.map((x: any) => String(x ?? "").trim()).filter((x: string) => !!x))];
    if (!ids.length) return json({ error: "task_ids_required" }, 422);
    if (ids.length > 100) return json({ error: "too_many_tasks", limit: 100, count: ids.length }, 422);
    const hold = b?.hold !== false; const project = String(b?.project ?? this.projectName());
    const reason = String(b?.reason ?? "").trim().slice(0, 240) || (hold ? "管理侧暂停" : "管理侧解除 Hold"); const results: any[] = [];
    for (const id of ids) {
      const raw: any = await this.st.get(`task:${id}`);
      if (!raw) { results.push({ task_id: id, ok: false, error: "not_found" }); continue; }
      const t: any = raw.state === "open" ? await this.healOpenTask(raw) : raw; const now = Date.now();
      if (hold) {
        if (t.hold === true) { results.push({ task_id: id, ok: true, already: true, state: t.state, hold: true, dispatch_state: "held",
          hold_reason: t.hold_reason ?? null, hold_at: t.hold_at ?? null, hold_by: t.hold_by ?? null }); continue; }
        if (["done", "failed"].includes(String(t.state))) { results.push({ task_id: id, ok: false, error: "task_terminal", state: t.state }); continue; }
        const activeClaim = t.state === "claimed" && !!t.owner && Number(t.lease_until ?? 0) > now; const prevDispatch = this.dispatchStateOf(t);
        const next = { ...t, hold: true, hold_reason: reason, hold_at: now, hold_by: "admin", updated_at: now,
          dispatch_state: "held", hold_prev_dispatch_state: prevDispatch, notified_at: null, next_retry_at: null,
          ...(activeClaim ? { hold_active_claim: true } : {}) };
        await this.st.put(`task:${id}`, next);
        try { await this.append({ project, sender: "admin", topic: "task", kind: activeClaim ? "hold_notice" : "held", to: t.owner ?? t.to ?? "admin",
          payload: { task_id: id, title: t.title ?? "", body: t.body ?? "", work_item: false, hold: true, active_claim: activeClaim,
            prev_state: t.state, prev_dispatch_state: prevDispatch, hold_reason: reason, hold_at: now, hold_by: "admin",
            message: activeClaim ? `任务已被管理侧 Hold；当前执行不中断，先取回可立即停止，之后不会再重派。` : "任务已被管理侧 Hold，暂停领取和开发；解除后会重新排队/派发。" },
          dedupe_key: `task-hold:${id}:${now}` }); } catch (e: any) { console.warn("task hold event failed", id, e?.message ?? e); }
        results.push({ task_id: id, ok: true, state: next.state, hold: true, dispatch_state: "held", active_claim: activeClaim,
          hold_reason: reason, hold_at: now, hold_by: "admin",
          ...(activeClaim ? { warning: "任务已有 active claim；Hold 不会中断当前执行。要立即停止请用 tasks/reclaim（force 或等租约）取回。" } : {}) });
      } else {
        if (t.hold !== true) { results.push({ task_id: id, ok: true, already: true, state: t.state, hold: false,
          dispatch_state: this.dispatchStateOf(t) }); continue; }
        const next: any = { ...t, hold: false, hold_reason: "", hold_at: 0, hold_by: null, hold_active_claim: false, hold_prev_dispatch_state: null, updated_at: now };
        if (t.state === "open") { next.dispatch_state = "queued"; next.notified_at = null; next.next_retry_at = null; }
        else if (t.state === "claimed") next.dispatch_state = "active"; else next.dispatch_state = "closed";
        await this.st.put(`task:${id}`, next);
        try { await this.append({ project, sender: "admin", topic: "task", kind: "hold_released", to: t.owner ?? t.to ?? "admin",
          payload: { task_id: id, title: t.title ?? "", body: t.body ?? "", work_item: false, hold: false, prev_state: t.state,
            message: "任务 Hold 已解除，可按原定向关系重新领取/派发。" }, dedupe_key: `task-hold-release:${id}:${now}` }); } catch (e: any) { console.warn("task hold release event failed", id, e?.message ?? e); }
        let dispatched: any = null; if (t.state === "open") dispatched = await this.dispatchTaskOrQueue(project, next);
        results.push({ task_id: id, ok: true, state: next.state, hold: false, dispatch_state: dispatched?.dispatch_state ?? next.dispatch_state,
          queue_position: dispatched?.queue_position ?? 0, dispatched: !!dispatched?.notified });
      }
    }
    const held = results.filter((r) => r.ok && r.hold === true).length; const released = results.filter((r) => r.ok && r.hold === false).length;
    return json({ ok: results.some((r) => r.ok), hold, held, released, skipped: results.filter((r) => !r.ok).length, results }); }
  private async broadcast(b: any) { if (!b?.broadcast_id) return json({ error: "broadcast_id_required" }, 422); const dup = await this.st.get<number>(`bc:${b.broadcast_id}`);
    if (dup) return json({ seq: dup, deduped: true }); const seq = await this.append({ project: b.project, sender: b.sender ?? "admin",
                                    topic: "announce", kind: "broadcast", payload: { ...b, notice: true },...(b.max_per_min ? { max_per_min: b.max_per_min } : {}),
                                    dedupe_key: `bc:${b.broadcast_id}` }); await this.st.put(`bc:${b.broadcast_id}`, seq);
    const agents = await this.st.list<any>({ prefix: "agent:" }); await this.st.put(`ack:${seq}`, { required: !!b.action_required?.ack_required,
      pending: [...agents.values()].map((a) => a.agent_id), done: {}, deadline: b.action_required?.deadline ?? null, });
    if (b.supersedes) { const old = await this.st.get<number>(`bc:${b.supersedes}`);
      if (old) await this.st.put(`superseded:${old}`, true); }
    return json({ seq }); }
  private async removeAgent(b: any) { const id = String(b?.agent_id ?? "").trim();
    if (!id) return json({ error: "agent_id_required" }, 422); await this.st.delete(`agent:${id}`); return json({ ok: true }); }
  private async setAgentConfig(b: any) { const id = String(b?.agent_id ?? "").trim();
    if (!id) return json({ error: "agent_id_required" }, 422); const hasParallel = !!b && Object.prototype.hasOwnProperty.call(b, "max_parallel_tasks");
    const hasActive = !!b && Object.prototype.hasOwnProperty.call(b, "max_active_tasks");
    if (!hasParallel && !hasActive)
      return json({ error: "no_config_field", fields: ["max_parallel_tasks", "max_active_tasks"] }, 422); const rec: any = await this.st.get(`agent:${id}`);
    if (!rec) return json({ error: "agent_not_found", agent_id: id }, 404); const next: any = { ...rec, updated_at: Date.now() }; let parallel = Number(rec.max_parallel_tasks ?? 0);
    let active = Number(rec.max_active_tasks ?? 0);
    if (hasParallel) { const raw = Number(b.max_parallel_tasks);
      if (!Number.isFinite(raw) || raw < 0 || raw > MAX_PARALLEL_TASKS || Math.floor(raw) !== raw)
        return json({ error: "bad_max_parallel_tasks", min: 0, max: MAX_PARALLEL_TASKS }, 422); parallel = raw; next.max_parallel_tasks = raw > 0 ? raw : null; }
    if (hasActive) { const raw = Number(b.max_active_tasks);
      if (!Number.isFinite(raw) || raw < 0 || raw > MAX_ACTIVE_TASKS || Math.floor(raw) !== raw)
        return json({ error: "bad_max_active_tasks", min: 0, max: MAX_ACTIVE_TASKS }, 422); active = raw; next.max_active_tasks = raw > 0 ? raw : null; }
    await this.st.put(`agent:${id}`, next); const promoted = hasParallel ? await this.promoteQueue(this.projectName(), id) : 0;
    return json({ ok: true, agent_id: id, max_parallel_tasks: parallel, max_active_tasks: active, effective: await this.agentMaxParallel(id),
                  effective_active_tasks: await this.activeTaskLimit(id), promoted }); }
  private async controlAgent(b: any) { const id = String(b?.agent_id ?? "").trim();
    if (!id) return json({ error: "agent_id_required" }, 422); const rec: any = await this.st.get(`agent:${id}`);
    if (!rec) return json({ error: "agent_not_found", agent_id: id }, 404); const raw = b?.remote_control;
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      return json({ error: "remote_control_required" }, 422); const hasAuto = "auto_forward" in raw; const hasDebug = "debug" in raw; const hasHeartbeat = "heartbeat_s" in raw;
    const hasDiskClean = "disk_clean" in raw; const hasDiskPolicy = "disk_policy" in raw;
    if (!hasAuto && !hasDebug && !hasHeartbeat && !hasDiskClean && !hasDiskPolicy)
      return json({ error: "control_field_required" }, 422); const prev = normalizeRemoteControl(rec.remote_control) ?? {
      rev: 0, auto_forward: "inherit", debug: false, heartbeat_s: null, updated_at: 0, updated_by: "admin", };
    const auto = hasAuto ? launchEnum(raw.auto_forward, ["inherit", "on", "off"]) : prev.auto_forward;
    if (hasAuto && !auto) return json({ error: "bad_auto_forward" }, 422);
    if (auto === "on") { const launch = rec.launch; const hasTarget = !!(launch?.delivery?.target || launch?.effective?.window_app
        || launch?.effective?.tmux_target || launch?.effective?.notify_cmd);
      if (!launch || !hasTarget)
        return json({ error: "delivery_target_missing" }, 422); }
    let debug = prev.debug;
    if (hasDebug) { if (typeof raw.debug !== "boolean") return json({ error: "bad_debug" }, 422); debug = raw.debug; }
    let heartbeat = prev.heartbeat_s;
    if (hasHeartbeat) { if (raw.heartbeat_s === null || raw.heartbeat_s === 0) { heartbeat = null; } else { const n = Number(raw.heartbeat_s);
        if (!Number.isFinite(n) || n < 15 || n > 300 || Math.floor(n) !== n)
          return json({ error: "bad_heartbeat_s", min: 15, max: 300, clear_with: 0 }, 422); heartbeat = n; } }
    let diskClean = prev.disk_clean ?? null;
    if (hasDiskClean) { if (raw.disk_clean === null) diskClean = null; else {
        diskClean = normalizeDiskClean({ ...raw.disk_clean, issued_by: String(b?.sender ?? "admin") });
        if (!diskClean) return json({ error: "bad_disk_clean", allowed_modes: ["clean", "recycle", "clean+recycle"], hint: "disk_clean 只接受白名单动作；不接受任意路径/任意命令。" }, 422); } }
    let diskPolicy = prev.disk_policy ?? null;
    if (hasDiskPolicy) { diskPolicy = raw.disk_policy === null ? null : normalizeDiskPolicy(raw.disk_policy);
      if (raw.disk_policy !== null && !diskPolicy) return json({ error: "bad_disk_policy" }, 422); }
    const next = {...prev, rev: Number(prev.rev ?? 0) + 1, auto_forward: auto ?? "inherit", debug, heartbeat_s: heartbeat, disk_clean: diskClean, disk_policy: diskPolicy,
      updated_at: Date.now(), updated_by: String(b?.sender ?? "admin").slice(0, 80), };
    await this.st.put(`agent:${id}`, { ...rec, remote_control: next, updated_at: Date.now() }); return json({ ok: true, agent_id: id, remote_control: next }); }
  private agentView(a: any, now = Date.now()) { const seen = this.seenMs(a); const age = seen > 0 ? now - seen : Infinity;
    const alive = age <= 120_000 ? "alive" : age <= 300_000 ? "late" : "offline";
    const view = { ...a, last_seen_ms: seen, alive, age_s: Number.isFinite(age) ? Math.round(age / 1000) : null };
    if (view.sdk_state !== "current" && view.sdk_state !== "outdated" && view.sdk_state !== "unknown") {
      view.sdk_state = sdkVersionState(view.sdk_version, view.sdk_latest); }
    if (view.sdk_state === "unknown") view.sdk_outdated = false; return view; }
  private recentClientErrors(errors: any, now = Date.now()): any[] { if (!Array.isArray(errors)) return []; const cutoff = now - CLIENT_ERROR_RECENT_MS;
    return errors.filter((e) => { const ts = Number(e?.ts ?? 0); return Number.isFinite(ts) && ts > 0 && ts >= cutoff;
    }).sort((a, b) => Number(b.ts ?? 0) - Number(a.ts ?? 0)); }
  private async agents() { const now = Date.now(); const ckey = `${this.st.agentVer}:${Math.floor(now / 1000)}`;
    if (this.agentsCache?.key === ckey) { return new Response(this.agentsCache.body, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }); }
    const r = this.st.agents; const list = [...r.values()].map((a) => { const view = this.agentView(a, now); const launch = view.launch; const health = view.delivery_health;
      const errors = Array.isArray(view.client_errors) ? view.client_errors : []; const recentErrors = this.recentClientErrors(errors, now);
      const remote = view.remote_control; const { launch: _launch, debug: _debug, client_errors: _errors, ...rest } = view; return {...rest, launch_summary: launch ? {
          auto: launch.delivery?.auto === true, kind: launch.delivery?.kind ?? "none", target: launch.delivery?.target ?? null, backend: launch.delivery?.backend ?? null, started_at: launch.started_at ?? null,
          received_at: view.launch_received_ms ?? launch.received_at ?? null, auto_since_ms: view.auto_since_ms ?? null, auto_off_since_ms: view.auto_off_since_ms ?? null,
          restart_count: view.restart_count ?? 0, launch_hash: view.launch_hash ?? null, change_count: view.launch_change_count ?? 0, } : null, delivery_health: health ? {
          status: health.status, last_attempt_ms: health.last_attempt_ms, last_ok_ms: health.last_ok_ms, last_error: health.last_error,
          consecutive_failures: health.consecutive_failures, } : null, debug_enabled: view.debug?.enabled === true, error_count: recentErrors.length,
        error_count_total: errors.length, last_error_at: recentErrors.length ? recentErrors[0]?.ts ?? null : null,
        last_error_at_total: errors.length ? errors[0]?.ts ?? null : null, error_window_ms: CLIENT_ERROR_RECENT_MS, remote_control: remote ? { rev: remote.rev,
          auto_forward: remote.auto_forward, debug: remote.debug, heartbeat_s: remote.heartbeat_s, updated_at: remote.updated_at, applied_rev: view.control_applied_rev ?? 0,
        } : null, }; }); const body = jsonBody({ agents: list }); this.agentsCache = { key: ckey, body };
    return new Response(body, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }); }
  private async getAgent(url: URL) { const id = String(url.searchParams.get("id") ?? "").trim();
    if (!id) return json({ error: "agent_id_required" }, 422); const rec: any = await this.st.get<any>(`agent:${id}`);
    if (!rec) return json({ error: "agent_not_found", agent_id: id }, 404); const view = this.agentView(rec);
    const errors = Array.isArray(view.client_errors) ? view.client_errors : []; const recentErrors = this.recentClientErrors(errors); return json({ agent: { ...view,
      client_errors: errors, recent_client_errors: recentErrors, error_count: recentErrors.length, error_count_total: errors.length, error_window_ms: CLIENT_ERROR_RECENT_MS,
    } }); }
  private async markActivity(b: any) { const agentId = String(b?.agent_id ?? "").trim();
    if (!agentId) return json({ error: "agent_id_required" }, 422); const project = String(b?.project ?? "").trim();
    if (!project) return json({ error: "project_required" }, 422); const kind = String(b?.kind ?? "activity"); const now = Date.now();
    try { await this.env.DB.prepare(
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
      ).bind(project, agentId, now, kind === "task_list" ? now : 0, kind === "issue_list" ? now : 0, now,).run(); } catch (e) { console.warn("agent activity write failed", project, agentId, e);
    }
    return json({ ok: true }); }
  private async idleConfig(project: string) { const fallback = { enabled: true, idle_after_s: IDLE_AFTER_DEFAULT_S, followup_after_s: IDLE_FOLLOWUP_DEFAULT_S,
      message: IDLE_DEFAULT_MESSAGE, };
    if (!project) return { ...fallback, enabled: false };
    try { const row = await this.env.DB.prepare(
        `SELECT enabled, idle_after_s, followup_after_s, message
           FROM idle_reminder_config WHERE project = ?`
      ).bind(project).first<any>();
      if (!row) return fallback; return { enabled: Number(row.enabled) !== 0, idle_after_s: Math.max(1, Math.min(86400, Number(row.idle_after_s) || IDLE_AFTER_DEFAULT_S)),
        followup_after_s: Math.max(1, Math.min(86400, Number(row.followup_after_s) || IDLE_FOLLOWUP_DEFAULT_S)), message: String(row.message || IDLE_DEFAULT_MESSAGE), };
    } catch (e) { console.warn("idle config read failed", project, e); return { ...fallback, enabled: false }; } }
  private renderIdleMessage(template: string, project: string, agentId: string, idleAfterS: number, followupS: number) { const vars: Record<string, string> = {
      project, agent_id: agentId, idle_minutes: String(Math.round(idleAfterS / 60)), followup_minutes: String(Math.round(followupS / 60)),
      task_endpoint: `/p/${project}/tasks`, issue_endpoint: `/p/${project}/issues`, }; return String(template).replace(/\{(project|agent_id|idle_minutes|followup_minutes|task_endpoint|issue_endpoint)\}/g, (_, k) => vars[k] ?? `{${k}}`); }
  private async saveIdleRow(project: string, agentId: string, row: any) { await this.env.DB.prepare(
      `INSERT OR REPLACE INTO agent_idle
         (project, agent_id, idle_since_ms, reminded_at, flagged_at,
          last_task_list_ms, last_issue_list_ms, last_active_ms)
       VALUES (?,?,?,?,?,?,?,?)`
    ).bind(project, agentId, Number(row.idle_since_ms ?? 0), Number(row.reminded_at ?? 0), Number(row.flagged_at ?? 0),
      Number(row.last_task_list_ms ?? 0), Number(row.last_issue_list_ms ?? 0), Number(row.last_active_ms ?? 0),
    ).run().catch((e) => console.warn("idle row save failed", project, agentId, e)); }
  private async idleTick(project: string) { const cfg = await this.idleConfig(project); const now = Date.now();
    if (!cfg.enabled) { await this.env.DB.prepare(
        `UPDATE agent_idle SET idle_since_ms = ?, reminded_at = 0, flagged_at = 0
           WHERE project = ?`
      ).bind(now, project).run().catch((e) => console.warn("idle reset failed", project, e)); return { reminded: 0, flagged: 0 }; }
    let rows: any[] = [];
    try { const r = await this.env.DB.prepare(
        `SELECT project, agent_id, idle_since_ms, reminded_at, flagged_at,
                last_task_list_ms, last_issue_list_ms, last_active_ms
           FROM agent_idle WHERE project = ?`
      ).bind(project).all<any>(); rows = r.results ?? []; } catch (e) { console.warn("idle rows read failed", project, e); return { reminded: 0, flagged: 0 }; }
    const byId = new Map(rows.map((r) => [String(r.agent_id), r])); const agents = await this.st.list<any>({ prefix: "agent:" }); let reminded = 0, flagged = 0;
    for (const rec of agents.values()) { const agentId = String(rec?.agent_id ?? "").trim();
      if (!agentId || rec.role === "admin") continue; const hbAge = now - Number(rec.last_hb_ms ?? 0);
      if (hbAge > IDLE_ONLINE_MS) continue; const load = await this.activeTaskLoad(agentId); const blocked = await this.blockedTaskLoad(agentId);
      let row: any = byId.get(agentId) ?? { idle_since_ms: 0, reminded_at: 0, flagged_at: 0, last_task_list_ms: 0, last_issue_list_ms: 0, last_active_ms: 0, };
      let dirty = false;
      if (load.active_tasks > 0 || blocked.blocked_tasks > 0) { if (row.idle_since_ms || row.reminded_at || row.flagged_at) {
          row.idle_since_ms = row.reminded_at = row.flagged_at = 0; dirty = true; }
        if (dirty) await this.saveIdleRow(project, agentId, row); continue; }
      if (!row.idle_since_ms) { row.idle_since_ms = now; dirty = true; }
      if (Number(row.last_active_ms ?? 0) > Number(row.idle_since_ms ?? 0)) { row.idle_since_ms = Number(row.last_active_ms); dirty = true; }
      if (cfg.enabled && Number(row.reminded_at) === 0 && now - Number(row.idle_since_ms) >= cfg.idle_after_s * 1000) {
        const message = this.renderIdleMessage(cfg.message, project, agentId, cfg.idle_after_s, cfg.followup_after_s);
        try { await this.append({ project, sender: "system", topic: "system", kind: "idle_reminder", to: agentId, payload: { title: "空闲提醒：去公共池找任务或上报 Issue", body: message, notice: true,
              agent_id: agentId, task_endpoint: `/p/${project}/tasks`, issue_endpoint: `/p/${project}/issues`, }, max_per_min: 1000,
            dedupe_key: `idle-reminder:${agentId}:${row.idle_since_ms}`, } as any); row.reminded_at = now; row.flagged_at = 0; dirty = true; reminded++; } catch (e) {
          console.warn("idle reminder append failed", project, agentId, e); } }
      if (Number(row.reminded_at) > 0 && Number(row.flagged_at) === 0 && now - Number(row.reminded_at) >= cfg.followup_after_s * 1000) {
        if (Number(row.last_active_ms ?? 0) > Number(row.reminded_at)) { row.reminded_at = 0; row.flagged_at = 0;
          row.idle_since_ms = Math.max(now, Number(row.last_active_ms)); } else { row.flagged_at = now; flagged++; }
        dirty = true; }
      if (dirty) await this.saveIdleRow(project, agentId, row); }
    return { reminded, flagged }; }
  private async idleList(b: any) { const project = String(b?.project ?? "").trim();
    if (!project) return json({ agents: [] }); const cfg = await this.idleConfig(project);
    if (!cfg.enabled) return json({ agents: [] }); let rows: any[] = [];
    try { const r = await this.env.DB.prepare(
        `SELECT * FROM agent_idle WHERE project = ? AND flagged_at > 0
           ORDER BY flagged_at ASC`
      ).bind(project).all<any>(); rows = r.results ?? []; } catch (e) { console.warn("idle list read failed", project, e); return json({ agents: [], error: "idle_list_read_failed" }); }
    const now = Date.now(); const records = await this.st.list<any>({ prefix: "agent:" }); const agents: any[] = [];
    for (const row of rows) { const rec = records.get(`agent:${row.agent_id}`);
      if (!rec || rec.role === "admin") continue;
      if (now - Number(rec.last_hb_ms ?? 0) > IDLE_ONLINE_MS) continue;
      if (Number(row.last_active_ms ?? 0) > Number(row.flagged_at ?? 0)) continue; const load = await this.activeTaskLoad(String(row.agent_id));
      const blocked = await this.blockedTaskLoad(String(row.agent_id));
      if (load.active_tasks > 0 || blocked.blocked_tasks > 0) continue; agents.push({ agent_id: row.agent_id, online: true, last_hb_ms: rec.last_hb_ms ?? 0,
        active_tasks: load.active_tasks, idle_since_ms: row.idle_since_ms ?? 0, reminded_at: row.reminded_at ?? 0, flagged_at: row.flagged_at ?? 0,
        last_task_list_ms: row.last_task_list_ms ?? 0, last_issue_list_ms: row.last_issue_list_ms ?? 0, last_active_ms: row.last_active_ms ?? 0, }); }
    return json({ agents }); }
  private async idleRemind(b: any) { const project = String(b?.project ?? "").trim(); const agentId = String(b?.agent_id ?? "").trim();
    if (!project) return json({ error: "project_required" }, 422);
    if (!agentId) return json({ error: "agent_id_required" }, 422); const now = Date.now(); const rec = await this.st.get<any>(`agent:${agentId}`);
    if (!rec) return json({ error: "agent_not_found", agent_id: agentId }, 404);
    if (rec.role === "admin") return json({ error: "admin_not_idle_target" }, 409);
    if (rec.project && String(rec.project) !== project)
      return json({ error: "agent_project_mismatch" }, 409); const hbAge = now - Number(rec.last_hb_ms ?? 0);
    if (hbAge > IDLE_ONLINE_MS)
      return json({ error: "agent_offline", agent_id: agentId, hb_age_s: Math.round(hbAge / 1000) }, 409); const load = await this.activeTaskLoad(agentId);
    if (load.active_tasks > 0)
      return json({ error: "agent_has_tasks", agent_id: agentId, active_tasks: load.active_tasks }, 409); const blocked = await this.blockedTaskLoad(agentId);
    if (blocked.blocked_tasks > 0)
      return json({ error: "agent_has_blocked_tasks", agent_id: agentId, blocked_tasks: blocked.blocked_tasks, task_ids: blocked.task_ids, reasons: blocked.reasons,
                    hint: "该节点有阻塞任务在等待前置/裁决，先处理阻塞或派新单；不要把它当空闲节点催办。" }, 409); const cfg = await this.idleConfig(project);
    if (!cfg.enabled) return json({ error: "idle_disabled" }, 409); let row: any = null;
    try { row = await this.env.DB.prepare(
        `SELECT idle_since_ms, reminded_at, flagged_at,
                last_task_list_ms, last_issue_list_ms, last_active_ms
           FROM agent_idle WHERE project = ? AND agent_id = ?`
      ).bind(project, agentId).first<any>(); } catch (e) { console.warn("idle remind read failed", project, agentId, e); return json({ error: "idle_migration_required" }, 503); }
    const idleSince = Number(row?.idle_since_ms ?? 0) || now; const message = this.renderIdleMessage(cfg.message, project, agentId, cfg.idle_after_s, cfg.followup_after_s);
    try { await this.append({ project, sender: "system", topic: "system", kind: "idle_reminder", to: agentId, payload: { title: "空闲提醒：去公共池找任务或上报 Issue", body: message, notice: true,
          agent_id: agentId, task_endpoint: `/p/${project}/tasks`, issue_endpoint: `/p/${project}/issues`, manual: true, }, max_per_min: 1000,
        dedupe_key: `idle-reminder:manual:${agentId}:${now}`, } as any); } catch (e: any) { console.warn("idle reminder manual append failed", project, agentId, e);
      return json({ error: "idle_remind_failed" }, 503); }
    try { await this.env.DB.prepare(
        `INSERT OR REPLACE INTO agent_idle
           (project, agent_id, idle_since_ms, reminded_at, flagged_at,
            last_task_list_ms, last_issue_list_ms, last_active_ms)
         VALUES (?,?,?,?,?,?,?,?)`
      ).bind(project, agentId, idleSince, now, 0, Number(row?.last_task_list_ms ?? 0), Number(row?.last_issue_list_ms ?? 0), Number(row?.last_active_ms ?? 0),).run();
    } catch (e) { console.warn("idle reminder state save failed", project, agentId, e); return json({ error: "idle_state_save_failed", sent: true, agent_id: agentId }, 503); }
    return json({ ok: true, agent_id: agentId, reminded_at: now, idle_since_ms: idleSince }); }
  private async setAlarmAt(at: number) { const storage: any = this.st;
    if (typeof storage.setAlarm !== "function") return; const current = typeof storage.getAlarm === "function" ? await storage.getAlarm().catch(() => null) : null;
    if (current && Number(current) > 0 && Number(current) <= at) return; await storage.setAlarm(at).catch(() => {}); }
  private async processRetries() { const now = Date.now(); let due = 0; let retried = 0; const tasks = this.st.tasksWithState("open");
    for (const t of tasks) { if (!t || t.state !== "open" || !t.next_retry_at || Number(t.next_retry_at) > now) continue;
      if (t.hold === true) { await this.st.put(`task:${t.task_id ?? t.id}`, { ...t, next_retry_at: null, updated_at: now }); continue; }
      const project = String(t.project ?? this.projectName()); const cleared = { ...t, next_retry_at: null, updated_at: now };
      await this.st.put(`task:${t.task_id ?? t.id}`, cleared); due++;
      if (t.to) { const promoted = await this.promoteQueue(project, String(t.to));
        if (promoted.some((p: any) => String(p.task_id) === String(t.task_id ?? t.id))) retried++; } else { await this.append({
          project, sender: "system", topic: "task", kind: "retried", to: "admin",
          payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", work_item: false, attempts: Number(t.attempts ?? 0), pool: true, message: "公共池任务退避结束，可重新领取。" },
          dedupe_key: `task-retry-ready:${t.task_id ?? t.id}:${now}`, }).catch(() => {}); } }
    let next = Infinity;
    for (const t of this.st.tasksWithState("open")) { if (t?.state === "open" && t.next_retry_at) next = Math.min(next, Number(t.next_retry_at)); }
    if (next < Infinity) await this.setAlarmAt(next); return { due, retried }; }
  async alarm() {
    this.st.beginScope();
    try {
      await this.st.ensureHydrated();
      try { await this.flushWebhooks(); } catch (e) { console.warn("webhook alarm failed", e); }
      try { await this.processRetries(); } catch (e) { console.warn("retry alarm failed", e); }
      try { await this.cleanupDedupe((await this.st.get<number>("seq")) ?? 0); } catch (e) { console.warn("dedupe cleanup failed", e); }
    } finally {
      await this.st.flushNow().catch((fe) => console.warn("alarm flush failed", fe));
      this.st.endScope();
    }
  }
  private async ciStatus() { const latest: any = await this.st.get("ci:latest"); return json({ ci: latest ?? null, latest: latest ?? null }); }
  private async observability(b: any) {
    const now = Date.now(); const rawWindow = Number(b?.window_ms ?? 24 * 60 * 60_000);
    const obsKey = `${this.st.taskVer}:${this.st.agentVer}:${this.st.msgVer}:${rawWindow}:${Math.floor(now / 2000)}`;
    if (this.obsCache?.key === obsKey) return new Response(this.obsCache.body, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }); const windowMs = Number.isFinite(rawWindow)
      ? Math.max(60 * 60_000, Math.min(7 * 24 * 60 * 60_000, rawWindow)) : 24 * 60 * 60_000; const tasks = await this.listRawTasks();
    const agents = [...(await this.st.list<any>({ prefix: "agent:" })).values()];
    const doneWindow = tasks.filter((t: any) => t.state === "done" && Number(t.closed_at ?? 0) >= now - windowMs);
    const failedWindow = tasks.filter((t: any) => Number(t.last_failed_at ?? 0) >= now - windowMs
      || (t.state === "failed" && Number(t.dead_lettered_at ?? t.last_failed_at ?? 0) >= now - windowMs));
    const queued = tasks.filter((t: any) => t.to && t.state === "open" && this.dispatchStateOf(t) === "queued" && this.retryReady(t, now));
    const retryWait = tasks.filter((t: any) => t.to && t.state === "open" && Number(t.next_retry_at ?? 0) > now);
    const publicPool = tasks.filter((t: any) => !t.to && t.state === "open"); const inFlight = tasks.filter((t: any) => t.to && !this.isTerminalDispatch(t)
      && ["notified", "active"].includes(this.dispatchStateOf(t))); const claimed = tasks.filter((t: any) => t.state === "claimed"); const waitValues: number[] = [];
    for (const t of tasks) { if (!t.created_at) continue; const activeOrQueued = !["done", "failed", "blocked"].includes(String(t.state));
      if (Number(t.notified_at ?? 0) > 0 && (activeOrQueued || Number(t.notified_at) >= now - windowMs))
        waitValues.push(Math.max(0, Number(t.notified_at) - Number(t.created_at))); else if (t.to && t.state === "open" && this.dispatchStateOf(t) === "queued")
        waitValues.push(Math.max(0, now - Number(t.created_at))); }
    const queueAges = queued.map((t: any) => Math.max(0, now - Number(t.created_at ?? now)));
    const cycleValues = doneWindow.map((t: any) => Number(t.closed_at ?? t.updated_at ?? now) - Number(t.created_at ?? now)).filter((x: number) => x >= 0);
    const deadLetters = tasks.filter((t: any) => t.state === "failed" || t.dead_letter === true); const slaBreaches = tasks.filter((t: any) => {
      const deadline = Number(t.deadline_at ?? 0);
      if (!deadline) return false;
      if (["done", "failed"].includes(String(t.state))) return Number(t.closed_at ?? now) > deadline; return deadline <= now; });
    const queueP95 = percentile(waitValues, 95); const oldestQueueAge = queueAges.length ? Math.max(...queueAges) : 0; const hbByAgent = new Map<string, number>();
    for (const a of agents) hbByAgent.set(String(a.agent_id ?? ""), Number(a.last_hb_ms ?? 0)); const queueAlertsAll = queued.map((t: any) => {
      const ageMs = Math.max(0, now - Number(t.created_at ?? now)); const hb = hbByAgent.get(String(t.to ?? "")) ?? 0; const toAge = hb ? now - hb : Infinity;
      const toAlive = toAge <= 120_000 ? "alive" : toAge <= 300_000 ? "late" : "offline"; const stale = ageMs >= QUEUE_STALE_MS;
      const offline = toAge >= QUEUE_OFFLINE_STALE_MS; return { task_id: t.task_id ?? t.id, title: t.title ?? "", to: t.to ?? null,
        age_ms: ageMs, to_online: toAge <= 300_000, to_alive: toAlive, created_at: Number(t.created_at ?? 0), stale, target_offline: offline,
        reason: stale && offline ? "排队超时且目标离线" : stale ? "排队超过 2 小时" : "目标离线超过 1 小时", }; }).filter((x: any) => x.stale || x.target_offline)
      .sort((a: any, b: any) => b.age_ms - a.age_ms); const queueAlerts = queueAlertsAll.slice(0, 20); const failedCount = failedWindow.length;
    const denominator = doneWindow.length + failedCount; const healthReasons: string[] = [];
    if (deadLetters.length) healthReasons.push(`${deadLetters.length} 个死信待处理`);
    if (oldestQueueAge > 2 * 60 * 60_000) healthReasons.push(`最老排队已 ${Math.round(oldestQueueAge / 60_000)} 分钟`);
    if (queueAlertsAll.length) healthReasons.push(`${queueAlertsAll.length} 个排队任务超时或目标离线`);
    if (queued.some((t: any) => { const age = now - Number(agents.find((a: any) => a.agent_id === t.to)?.last_hb_ms ?? 0); return age > 5 * 60_000;
    }) && !queueAlerts.length) healthReasons.push("有排队任务的目标节点离线");
    if (queueP95 !== null && queueP95 > 30 * 60_000) healthReasons.push(`等待 P95 ${Math.round(queueP95 / 60_000)} 分钟`);
    const health = healthReasons.length ? (deadLetters.length || oldestQueueAge > 2 * 60 * 60_000 ? "bad" : "warn") : "ok"; const lanes: any[] = [];
    for (const a of agents) { const id = String(a.agent_id ?? ""); const maxParallel = await this.agentMaxParallel(id);
      const laneQueued = queued.filter((t: any) => t.to === id); const laneRetry = retryWait.filter((t: any) => t.to === id);
      const laneInFlight = inFlight.filter((t: any) => t.to === id); const laneDone = doneWindow.filter((t: any) => t.to === id || t.released_by === id || t.owner === id);
      const laneFailed = failedWindow.filter((t: any) => t.to === id || t.owner === id || t.released_by === id);
      const laneDead = deadLetters.filter((t: any) => t.to === id || t.owner === id);
      const laneAges = laneQueued.map((t: any) => Math.max(0, now - Number(t.created_at ?? now)));
      const laneWait = laneQueued.map((t: any) => Math.max(0, now - Number(t.created_at ?? now)))
        .concat(laneRetry.map((t: any) => Math.max(0, now - Number(t.created_at ?? now)))); const hbAge = now - Number(a.last_hb_ms ?? 0); lanes.push({ agent_id: id,
        online: hbAge <= 300_000, alive: hbAge <= 120_000 ? "alive" : hbAge <= 300_000 ? "late" : "offline", max_parallel: maxParallel,
        in_flight: laneInFlight.length, queued: laneQueued.length, retry_wait: laneRetry.length, oldest_queue_age_ms: laneAges.length ? Math.max(...laneAges) : 0,
        wait_p50_ms: percentile(laneWait, 50), wait_p95_ms: percentile(laneWait, 95), utilization: maxParallel ? Math.round((laneInFlight.length / maxParallel) * 100) : 0,
        completed_window: laneDone.length, failed_window: laneFailed.length, dead_letters: laneDead.length, }); }
    lanes.sort((a: any, b: any) => b.queued - a.queued || b.retry_wait - a.retry_wait || a.agent_id.localeCompare(b.agent_id)); const recentDead = deadLetters
      .sort((a: any, b: any) => Number(b.dead_lettered_at ?? b.last_failed_at ?? 0)
        - Number(a.dead_lettered_at ?? a.last_failed_at ?? 0)).slice(0, 20).map((t: any) => ({ task_id: t.task_id ?? t.id, title: t.title ?? "", to: t.to ?? null,
        attempts: Number(t.attempts ?? 0), max_attempts: Number(t.max_attempts ?? DEFAULT_MAX_ATTEMPTS),
        last_error: t.last_error ?? null, at: t.dead_lettered_at ?? t.last_failed_at ?? t.updated_at ?? 0, })); const _obsBody = jsonBody({ generated_at: now, window_ms: windowMs,
      dead_letters_total: deadLetters.length, queue_alerts_total: queueAlertsAll.length, recent_dead_returned: recentDead.length, queue_alerts_returned: queueAlerts.length,
      summary: { tasks_total: tasks.length, active: tasks.filter((t: any) => !["done", "failed"].includes(String(t.state))).length,
        wip: tasks.filter((t: any) => t.state === "claimed" || (!!t.to && !this.isTerminalDispatch(t) && this.dispatchStateOf(t) === "notified")).length,
        claimed: claimed.length, queued: queued.length, retry_wait: retryWait.length, public_pool: publicPool.length, done_window: doneWindow.length,
        failed_window: failedCount, retries_window: failedWindow.reduce((sum: number, t: any) => sum + Number(t.attempts ?? 0), 0), dead_letters: deadLetters.length,
        sla_breaches: slaBreaches.length, oldest_queue_age_ms: oldestQueueAge, queue_wait_p50_ms: percentile(waitValues, 50), queue_wait_p95_ms: queueP95,
        cycle_p50_ms: percentile(cycleValues, 50), cycle_p95_ms: percentile(cycleValues, 95),
        failure_rate: denominator ? Math.round((failedCount / denominator) * 1000) / 1000 : null,
        throughput_per_hour: Math.round((doneWindow.length / (windowMs / 3_600_000)) * 100) / 100, }, public_pool: { open: publicPool.length,
        claimed: tasks.filter((t: any) => !t.to && t.state === "claimed").length, oldest_age_ms: publicPool.length
          ? Math.max(0, ...publicPool.map((t: any) => Math.max(0, now - Number(t.created_at ?? now)))) : 0, }, lanes, recent_dead: recentDead, queue_alerts: queueAlerts,
      health: { status: health, reasons: healthReasons }, }); this.obsCache = { key: obsKey, body: _obsBody }; return new Response(_obsBody, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }); }
  private async taskTimeline(b: any) { const id = this.taskIdOf(b);
    if (!id) return json({ error: "task_id_required" }, 422); const t: any = await this.st.get(`task:${id}`);
    if (!t) return json({ error: "not_found", task_id: id }, 404); const project = String(b?.project ?? t.project ?? this.projectName()); const room = await this.room();
    const linkedIssueRows = await this.env.DB.prepare(
      `SELECT issue_id, title, status, task_id, reporter, priority, merged_into,
              closed_by, close_reason, created_at, closed_at, updated_at
         FROM issues WHERE project = ? AND (task_id = ? OR issue_id = ?)
       ORDER BY created_at ASC LIMIT 50`
    ).bind(project, id, String(t.issue_id ?? "")).all<any>().catch(() => ({ results: [] }));
    const linkedIssueIds = new Set<string>((linkedIssueRows.results ?? []).map((r: any) => String(r.issue_id))); const events: any[] = []; const seen = new Set<string>();
    const addRaw = (m: any) => { const p: any = safeJson(m?.payload);
      if (String(p?.task_id ?? "") !== id && !linkedIssueIds.has(String(p?.issue_id ?? ""))) return; const e = this.clientEventOf(m as Msg);
      if (e) { const key = `msg:${e.seq}`;
        if (!seen.has(key)) { seen.add(key); events.push(e); } } };
    for (const m of (await this.st.list<Msg>({ prefix: "msg:", limit: 2000 })).values()) addRaw(m); const archived = await this.env.DB.prepare(
      `SELECT seq, sender, topic, kind, to_agent, payload_json, ts FROM archive
        WHERE project = ? AND room = ? AND payload_json LIKE ? ORDER BY seq ASC LIMIT 500`
    ).bind(project, room, `%${id}%`).all<any>().catch(() => ({ results: [] }));
    for (const r of archived.results ?? []) { addRaw({ seq: r.seq, sender: r.sender, topic: r.topic, kind: r.kind,
               to: r.to_agent ?? undefined, payload: safeJson(r.payload_json), ts: r.ts }); }
    const derived = (type: string, at: number, data: any = {}, state?: string, actor = "system") => { if (!at) return; const ts = new Date(at).toISOString();
      if (events.some((e: any) => e.type === type && Math.abs(new Date(e.ts).getTime() - at) <= 2000)) return;
      events.push({ id: `tl-${id}-${type}-${at}`, version: 1, source: "synapse-agent-hub", project, type, seq: 0, ts, actor, to: null, task_id: id,...(state ? { state } : {}),
                    data: { task_id: id, ...data, derived: true } }); };
    derived("task.created", Number(t.created_at ?? 0), { title: t.title ?? "" }, "open", t.created_by ?? "system");
    derived("task.dispatched", Number(t.notified_at ?? 0), { dispatch_count: t.dispatch_count ?? 0 }, "open", t.created_by ?? "admin");
    derived("task.claimed", Number(t.claimed_at ?? 0), { owner: t.owner ?? null }, "claimed", t.owner ?? "system");
    derived("task.failed", Number(t.last_failed_at ?? 0), { attempts: t.attempts ?? 0, error: t.last_error ?? null }, t.dead_letter ? "failed" : "open", t.owner ?? "system");
    derived("task.done", Number(t.closed_at ?? 0), { closed_by: t.closed_by ?? null }, "done", t.closed_by ?? "system");
    derived("task.merged", Number(t.merged_at ?? 0), { merged_sha: t.merged_sha ?? null, merged_branch: t.merged_branch ?? null, note: t.merge_note ?? null },
            t.state, t.merged_by ?? "admin"); derived("task.requeued", Number(t.requeued_at ?? 0), { from: t.requeued_from ?? null,
                                                           to: "public" }, "open", "admin"); const rows = await this.env.DB.prepare(
      `SELECT submission_id, state, review_state, created_at FROM submissions
        WHERE project = ? AND task_id = ? ORDER BY created_at ASC LIMIT 100`
    ).bind(project, id).all<any>().catch(() => ({ results: [] }));
    for (const s of rows.results ?? []) { const at = Number(s.created_at ?? 0); derived("submission.created", at, { submission_id: s.submission_id, state: s.state,
                                           review_state: s.review_state }); }
    for (const i of linkedIssueRows.results ?? []) { derived("issue.created", Number(i.created_at ?? 0), { issue_id: i.issue_id, title: i.title,
                                                             status: "open", reporter: i.reporter ?? null }, "open", i.reporter ?? "system");
      if (i.status === "merged") { derived("issue.merged", Number(i.closed_at ?? i.updated_at ?? 0),
                { issue_id: i.issue_id, merged_into: i.merged_into ?? null }, undefined, "admin"); } else if (i.status === "closed") {
        derived("issue.closed", Number(i.closed_at ?? i.updated_at ?? 0), { issue_id: i.issue_id, closed_by: i.closed_by ?? null,
                  close_reason: i.close_reason ?? null }, undefined, i.closed_by ?? "system"); } }
    events.sort((a: any, b: any) => String(a.ts).localeCompare(String(b.ts)) || Number(a.seq) - Number(b.seq)); const limited = events.slice(-200);
    const latestCi: any = await this.st.get("ci:latest").catch(() => null); const mergedSha = String(t.merged_sha ?? "").toLowerCase();
    const ci = latestCi && (!mergedSha || String(latestCi.sha ?? "").toLowerCase().startsWith(mergedSha)
                            || mergedSha.startsWith(String(latestCi.sha ?? "").toLowerCase())) ? latestCi : null; return json({
      task_id: id, task: { ...t, dispatch_state: this.dispatchStateOf(t), effective_priority: this.effectivePriority(t),
                           retry_in_ms: t.next_retry_at ? Math.max(0, Number(t.next_retry_at) - Date.now()) : null }, issue: (linkedIssueRows.results ?? [])[0] ?? null, ci,
      events: limited, count: limited.length, truncated: events.length > 200, }); }
  private snapCache: any = null;
  private async snapshot() {
    const now = Date.now();
    const sk = `${this.st.taskVer}:${this.st.agentVer}:${this.st.msgVer}:${Math.floor(now / 1000)}`;
    if (this.snapCache?.key === sk) return new Response(this.snapCache.body, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
    const seq = (await this.st.get<number>("seq")) ?? 0;
    const agentRecs = await this.st.list<any>({ prefix: "agent:" }); const agents = [...agentRecs.values()].map((a) => { const seen = this.seenMs(a);
      const age = seen > 0 ? now - seen : Infinity; return { ...a, last_seen_ms: seen, alive: age <= 120_000 ? "alive" : age <= 300_000 ? "late" : "offline",
               age_s: Number.isFinite(age) ? Math.round(age / 1000) : null }; }); const taskRecs = await this.st.list<Task>({ prefix: "task:" });
    const _sb = jsonBody({ seq, agents, tasks: [...taskRecs.values()] }); this.snapCache = { key: sk, body: _sb }; return new Response(_sb, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }); }
  private async releaseDeadOwnerClaims(now: number) { const tasks = this.st.tasksWithState("claimed"); let released = 0;
    for (const t of tasks) { if (!t || t.state !== "claimed" || !t.owner) continue;
      if (Number(t.pending_submissions ?? 0) > 0) continue; const claimedAt = Number(t.claimed_at ?? t.updated_at ?? now);
      if (now - claimedAt < RECLAIM_MIN_IDLE_MS) continue; const hbAge = await this.agentHbAge(String(t.owner), now);
      const lastLiveAt = Number.isFinite(hbAge) ? now - hbAge : 0; const livenessAnchor = Math.max(claimedAt, lastLiveAt);
      if (now - livenessAnchor < RECLAIM_OWNER_OFFLINE_MS) continue; const prev = String(t.owner);
      if (this.hasLiveWebSocket(prev)) continue; const leaseUntil = Number(t.lease_until ?? 0);
      const reason = `owner_offline：${prev} 超过 ${Math.round(RECLAIM_OWNER_OFFLINE_MS / 60000)} 分钟无心跳，任务收回公共池`;
      const draft: any = { ...t, state: "open", owner: null, lease_until: 0, updated_at: now, to: null, dispatch_state: t.hold === true ? "held" : "queued", claim_only: false, notified_at: null,
                           released_from_dead: prev, released_from_dead_at: now, reclaimed_at: now, reclaimed_from: prev, reclaim_trigger: "owner_offline",
                           release_reason: reason }; await this.st.put(`task:${String(t.task_id ?? t.id ?? "")}`, draft);
      try { await this.append({ project: String((t as any).project ?? this.projectName()), sender: "system", topic: "task", kind: "reclaimed_away", to: prev,
          payload: { task_id: t.task_id ?? t.id, reason: "owner_offline", trigger: "cron:dead_owner", actor: "system:cron", action: "release_to_pool", lease_until: leaseUntil,
                     lease_remaining_ms: Math.max(0, leaseUntil - now), before_expiry: leaseUntil > now, message: "你这个节点已离线，任务已收回公共池；恢复后重新 claim 即可。" },
          dedupe_key: `dead-owner:${String(t.task_id ?? t.id ?? "")}:${now}` }); if (t.hold !== true) await this.append({ project: String((t as any).project ?? this.projectName()),
          sender: "system", topic: "task", kind: "task", payload: { task_id: t.task_id ?? t.id, title: t.title ?? "", body: t.body ?? "",
                     work_item: true, public_release: true, priority: clampPriority(t.priority), reason: "owner_offline", trigger: "cron:dead_owner", message: "任务已从离线节点收回公共池，任何空闲节点可 claim。" },
          dedupe_key: `public-release:${String(t.task_id ?? t.id ?? "")}:${now}` }); } catch (e: any) { console.warn("dead owner event failed", e?.message ?? e); }
      await this.appendReclaimAudit(String((t as any).project ?? this.projectName()), t, {
        reason: `owner_offline：owner=${prev} 超过 ${Math.round(RECLAIM_OWNER_OFFLINE_MS / 60000)} 分钟无心跳`, trigger: "cron:dead_owner", action: "release_to_pool", actor: "system:cron",
        extra: { owner_last_hb_age_ms: Number.isFinite(hbAge) ? hbAge : null }, }); released++; }
    return { released }; }
  private async reviveForSubmit(b: any) { const id = String(b.task_id ?? "").trim(); const agent = String(b.agent_id ?? "").trim();
    if (!id || !agent) return json({ error: "task_id_and_agent_required" }, 422); const t: any = await this.st.get(`task:${id}`);
    if (!t) return json({ error: "not_found", task_id: id }, 404);
    if (t.hold === true) return json({ error: "task_on_hold", task_id: id, hold_reason: t.hold_reason ?? null, hint: "任务已被管理侧 Hold，不能恢复执行；等管理台解除 Hold。" }, 409);
    if (t.state !== "blocked")
      return json({ error: "not_blocked", task_id: id, state: t.state }, 409); const mine = t.to === agent || t.released_by === agent || t.owner === agent;
    if (!mine)
      return json({ error: "not_assignee", task_id: id, to: t.to ?? null, released_by: t.released_by ?? null }, 403);
    if (Number(t.pending_submissions ?? 0) > 0)
      return json({ error: "already_has_pending", task_id: id, pending_submissions: Number(t.pending_submissions) }, 409); const now = Date.now();
    const history = Array.isArray(t.blocked_history) ? t.blocked_history.slice(-9) : []; const revived: any = { ...t, state: "claimed", owner: agent, claimed_at: now,
      lease_until: now + this.taskLeaseMs(), dispatch_state: "active", blocked_history: [...history, { reason: t.blocked_reason ?? null, by: t.blocked_by ?? null,
        unblock_when: t.unblock_when ?? null, since: t.blocked_since ?? null, at: now }], blocked_reason: null, blocked_by: null, unblock_when: null, blocked_since: null,
      revived_at: now, revive_reason: "submit_after_block", updated_at: now }; await this.st.put(`task:${id}`, revived);
    await this.append({ project: b.project ?? t.project ?? this.projectName(), sender: "system", topic: "task", kind: "claimed", to: agent,
      payload: { task_id: id, title: t.title ?? "", owner: agent, revived_from_blocked: true, blocked_reason: t.blocked_reason ?? null, message: "任务原为 blocked，收到交付前先恢复成你 claimed；交付落库后按正常流程结算。" },
      dedupe_key: `revive:${id}:${now}` }).catch(() => {}); return json({ ok: true, task: revived, revived: true }); }
  private async clearAgentUnclaimed(agentId: string) { const id = String(agentId ?? "").trim();
    if (!id) return; const rec: any = await this.st.get(`agent:${id}`).catch(() => null);
    if (!rec || !Number(rec.unclaimed_since_ms ?? 0)) return; await this.st.put(`agent:${id}`, {...rec, unclaimed_since_ms: null, unclaimed_last_ms: 0, unclaimed_count: 0,
      unclaimed_task_id: null, }); }
  // 清理“投递未认领”的陈旧标记：标记指向的任务已经不在该节点名下（完成/改派/退回）时必须清，
  // 否则 agentStuck 恒真 → 该节点永远不再被派单，也永远没机会 claim 来触发清除（线上曾锁死 2 天）。
  // 保守起见：任务仍是它待领的 notified/active 时不清；只有超过 2 小时且节点确实双 idle 才兜底清。
  private async clearStaleUnclaimed(rec: any, now: number): Promise<boolean> {
    const id = String(rec?.agent_id ?? "").trim(); const since = Number(rec?.unclaimed_since_ms ?? 0);
    if (!id || !since) return false;
    const taskId = String(rec?.unclaimed_task_id ?? "").trim(); let stale = !taskId;
    if (!stale) {
      const t: any = await this.st.get(`task:${taskId}`).catch(() => null);
      if (!t) stale = true; else {
        const owner = String(t.owner ?? ""); const toMe = String(t.to ?? "") === id;
        const claimedByMe = t.state === "claimed" && owner === id;
        const pendingDelivery = t.state === "open" && toMe && ["notified", "active"].includes(this.dispatchStateOf(t));
        if (!claimedByMe && !pendingDelivery) stale = true;
        else if (now - since >= 2 * 3600_000) { const sf: any = rec.surface ?? {}; const wk: any = rec.work ?? {};
          if (!String(sf.active_task_id ?? "").trim() && String(sf.state ?? "") === "idle" && String(wk.state ?? "") !== "busy") stale = true; }
      }
    }
    if (!stale) return false;
    await this.st.put(`agent:${id}`, { ...rec, unclaimed_since_ms: null, unclaimed_last_ms: 0, unclaimed_count: 0, unclaimed_task_id: null });
    rec.unclaimed_since_ms = null; rec.unclaimed_last_ms = 0; rec.unclaimed_count = 0; rec.unclaimed_task_id = null;
    await this.append({ project: this.projectName(), sender: "system", topic: "alert", kind: "unclaimed_flag_cleared", to: "admin",
      payload: { agent_id: id, cleared_task_id: taskId || null, age_ms: Math.max(0, now - since),
        message: "未认领标记指向的任务已不在该节点名下（或节点双 idle 超 2 小时），标记自动清除，恢复派单。" },
      dedupe_key: `unclaimed-clear:${id}:${taskId || "none"}:${since}` }).catch(() => {});
    return true; }
  // blocked 原因补录只做一次：历史实现把 `now` 放进 dedupe_key，且把兜底文案仍判为“缺原因”，
  // 导致同一任务每个 tick 追加一条告警、updated_at 永远刷新（线上单个任务刷了 2700+ 条）。
  private async backfillBlockedReasons(tasks: any[], now: number) {
    let backfilled = 0;
    for (const t of tasks) {
      const id = String(t?.task_id ?? t?.id ?? ""); if (!id) continue;
      const k = `task:${id}`; const reason = String(t?.blocked_reason ?? "").trim();
      const reasonMissing = !reason || reason === BLOCKED_REASON_FALLBACK || reason.startsWith("未填写阻塞原因");
      if (!reasonMissing) { if (t.blocked_reason_backfilled === true) await this.st.put(k, { ...t, blocked_reason_backfilled: false }); continue; }
      if (t.blocked_reason_backfilled === true) continue;
      const next = { ...t, blocked_at: Number(t.blocked_at ?? 0) || now, blocked_reason: reason || BLOCKED_REASON_FALLBACK,
        blocked_reason_missing: true, blocked_reason_backfilled: true, blocked_by: t.blocked_by ?? t.released_by ?? null,
        ...(reason ? {} : { updated_at: now }) };
      await this.st.put(k, next);
      // 已有兜底文案的历史任务：只打标止血，不再补发告警，也不刷新 updated_at（否则永远显示“刚刚更新”）。
      if (reason) continue;
      backfilled++;
      await this.append({ project: String(t.project ?? this.projectName()),
        sender: "system", topic: "alert", kind: "blocked_reason_backfilled", to: "admin", payload: { task_id: id,
          blocked_reason: next.blocked_reason, blocked_by: next.blocked_by, message: "blocked 任务缺少可读原因，已补兜底文案；请 owner/管理台补录真实原因。" },
        dedupe_key: `blocked-reason-backfill:${id}` }).catch(() => {});
    }
    return { scanned: tasks.length, backfilled };
  }
  private agentStuck(rec: any, now: number): boolean { if (!rec) return false; const hb = Number(rec.last_hb_ms ?? 0);
    if (!hb || now - hb > RECLAIM_OFFLINE_MS) return false;
    if (Number(rec.unclaimed_since_ms ?? 0) > 0) return true;
    if (Number(rec.delivery_health?.consecutive_failures ?? 0) >= 3) return true; const sf: any = rec.surface ?? {}; const wk: any = rec.work ?? {};
    if (sf.active_task_id) return false;
    if (String(sf.state ?? "") !== "idle") return false; return String(wk.state ?? "") === "busy"; }
  private ghostGraceMs(): number { return Math.max(60_000, Number((this.env as any).GHOST_ACTIVE_MS ?? 10 * 60_000)); }
  private taskStillAssignedToAgent(t: any, agentId: string): boolean { if (!t || !agentId) return false; const state = String(t.state ?? "");
    const owner = String(t.owner ?? ""); const toMe = Array.isArray(t.to) ? t.to.includes(agentId) : String(t.to ?? "") === agentId;
    if (state === "claimed") return owner === agentId;
    if (state === "open") return toMe && this.dispatchStateOf(t) !== "queued";
    if (state === "blocked" || state === "released") return owner === agentId || toMe; return false; }
  private async agentGhostActive(rec: any, now: number): Promise<string | null> { if (!rec) return null; const hb = Number(rec.last_hb_ms ?? 0);
    if (!hb || now - hb > RECLAIM_OFFLINE_MS) return null; const activeId = String(rec.surface?.active_task_id ?? "").trim();
    if (!activeId) return null; const t: any = await this.st.get(`task:${activeId}`).catch(() => null);
    if (t && this.taskStillAssignedToAgent(t, String(rec.agent_id ?? ""))) return null; return activeId; }
  private async flagGhostAgents(now: number) { const ghosts: any[] = [];
    for (const a of (await this.st.list<any>({ prefix: "agent:" })).values()) { const id = String(a.agent_id ?? "");
      if (!id) continue; const activeId = await this.agentGhostActive(a, now); const since = Number(a.ghost_since_ms ?? 0);
      const prevTask = String(a.ghost_task_id ?? "");
      if (activeId) { const sameRun = !!since && prevTask === activeId; const started = sameRun ? since : now;
        if (!sameRun) await this.st.put(`agent:${id}`, { ...a, ghost_since_ms: started, ghost_task_id: activeId, ghost_notified_ms: 0 });
        ghosts.push({ agent_id: id, active_task_id: activeId, for_ms: now - started, work: a.work?.state ?? null, surface: a.surface?.state ?? null,
                      kind: a.surface?.kind ?? null }); const notified = Number(a.ghost_notified_ms ?? 0);
        if (!notified && now - started >= GHOST_NOTICE_MS) { await this.st.put(`agent:${id}`, { ...a, ghost_since_ms: started, ghost_task_id: activeId,
                                             ghost_notified_ms: now }); await this.append({ project: this.projectName(), sender: "system", topic: "alert",
              kind: "client_ghost_active", to: "admin", payload: { agent_id: id, active_task_id: activeId, message: "节点心跳正常，但 surface 自报正在执行的任务已不在它名下（被关单/收回/改派）。"
                           + "客户端会一直停在旧任务上，不再领新单；它名下的排队 claim 会被停租并退回。" }, dedupe_key: `client-ghost:${id}:${activeId}:${started}` }).catch(() => {});
          await this.append({ project: this.projectName(), sender: "system", topic: "task", kind: "closed",
              to: id, payload: { task_id: activeId, closed_by: "system", reason: "ghost_active", message: "服务端复核：该任务已不在你名下（已完成/被收回/已改派），停止执行并领下一条。" },
              dedupe_key: `ghost-close:${id}:${activeId}:${started}` }).catch(() => {}); } } else if (since) {
        await this.st.put(`agent:${id}`, { ...a, ghost_since_ms: 0, ghost_task_id: null, ghost_notified_ms: 0 }); } }
    return { agents: ghosts }; }
  private async releaseGhostClaims(now: number) { const grace = this.ghostGraceMs(); const agents = [...(await this.st.list<any>({ prefix: "agent:" })).values()];
    const ghost = new Map<string, string>();
    for (const a of agents) { const id = String(a.agent_id ?? ""); const since = Number(a.ghost_since_ms ?? 0);
      if (!id || !since || now - since < grace) continue; const activeId = await this.agentGhostActive(a, now);
      if (activeId) ghost.set(id, activeId); }
    if (!ghost.size) return { released: 0, agents: 0 }; const tasks = this.st.tasksWithState("claimed"); let released = 0;
    for (const t of tasks) { if (!t || t.state !== "claimed" || !t.owner) continue; const ghostTask = ghost.get(String(t.owner));
      if (!ghostTask) continue;
      if (Number(t.pending_submissions ?? 0) > 0) continue;
      if (now - Number(t.claimed_at ?? t.updated_at ?? now) < grace) continue; const id = String(t.task_id ?? t.id ?? "");
      const leaseUntil = Number(t.lease_until ?? 0); const reason = `owner_ghost_active：节点 ${t.owner} 仍停在已结束任务 ${ghostTask} 上，claim 未在执行，已退回`;
      const draft: any = { ...t, state: "open", owner: null, lease_until: 0, updated_at: now,...(t.hold === true
        ? { dispatch_state: "held", notified_at: null }
        : (t.to ? { dispatch_state: "notified", notified_at: now } : { dispatch_state: "queued", notified_at: null })),
        reclaimed_at: now, reclaimed_from: t.owner, reclaim_trigger: "owner_ghost_active", release_reason: reason }; await this.st.put(`task:${id}`, draft);
      await this.append({ project: String((t as any).project ?? this.projectName()), sender: "system", topic: "task", kind: "reclaimed", to: String(t.owner),
        payload: { task_id: id, prev_owner: t.owner, reason: "owner_ghost_active", trigger: "cron:ghost_active", actor: "system:cron", action: "release_to_pool",
                   lease_until: leaseUntil, lease_remaining_ms: Math.max(0, leaseUntil - now), before_expiry: leaseUntil > now, ghost_task_id: ghostTask,
                   message: "你的 surface 还停在已结束任务上，这单已退回；恢复后重新 claim，或等改派。" }, dedupe_key: `ghost-reclaim:${id}:${now}` }).catch(() => {});
      await this.appendReclaimAudit(String((t as any).project ?? this.projectName()), t, { reason: `owner_ghost_active：owner=${t.owner} 停在已结束任务 ${ghostTask}`,
        trigger: "cron:ghost_active", action: "release_to_pool", actor: "system:cron", extra: { ghost_task_id: ghostTask }, }); released++; }
    return { released, agents: ghost.size }; }
  private async flagStuckAgents(now: number) { const stuck: any[] = [];
    for (const a of (await this.st.list<any>({ prefix: "agent:" })).values()) { const id = String(a.agent_id ?? "");
      if (!id) continue; await this.clearStaleUnclaimed(a, now).catch(() => false); const isStuck = this.agentStuck(a, now); const since = Number(a.stuck_since_ms ?? 0);
      if (isStuck) { const started = since || now; const alertCount = Number(a.stuck_alert_count ?? (since ? 1 : 0));
        const lastAlert = Number(a.stuck_last_alert_ms ?? since ?? 0); let nextCount = alertCount; let nextLast = lastAlert;
        const unclaimed = Number(a.unclaimed_since_ms ?? 0) > 0; const deliveryFailures = Number(a.delivery_health?.consecutive_failures ?? 0);
        const deliveryBlocked = deliveryFailures >= 3; const deliveryError = String(a.delivery_health?.last_error ?? "").slice(0, 160);
        const deliveryQueue = Number(a.surface?.queue ?? 0);
        if (!since) { nextCount = 1; nextLast = now; await this.st.put(`agent:${id}`, { ...a, stuck_since_ms: started,
            stuck_alert_count: nextCount, stuck_last_alert_ms: nextLast }); await this.append({ project: this.projectName(), sender: "system", topic: "alert",
              kind: "client_stuck", to: "admin", payload: { agent_id: id, unclaimed: unclaimed, unclaimed_task_id: a.unclaimed_task_id ?? null,
                delivery_failures: deliveryFailures, delivery_error: deliveryError, surface_queue: deliveryQueue, message: unclaimed
                  ? `节点收到任务 ${a.unclaimed_task_id ?? "?"} 后超过 10 分钟没有 claim（active_task_id 仍指向该未认领单）：`
                    + "已停止给它派新单，避免控制台继续显示假忙。请重启该节点；名下排队单可改派。" : deliveryBlocked ? `节点连续 ${deliveryFailures} 次外部投递失败（${deliveryError || "无错误详情"}），`
                      + `surface.queue=${deliveryQueue}：消息没有进入窗口，控制台却显示 idle。`
                      + "已停止给它派新单；请检查窗口/转发进程并重启该节点。" : "节点心跳正常但 work=busy/surface=idle 且无 active_task_id："
                      + "客户端卡在投递或执行里，不会再 claim。需要重启该节点；它名下的定向单可改派。", work: a.work ?? null, surface: a.surface ?? null }, dedupe_key: `client-stuck:${id}:${started}` }).catch(() => {});
        } else if (nextCount < STUCK_ESCALATE_MAX && now - nextLast >= STUCK_ESCALATE_MS) { nextCount++; nextLast = now;
          await this.st.put(`agent:${id}`, { ...a, stuck_since_ms: started, stuck_alert_count: nextCount, stuck_last_alert_ms: nextLast });
          await this.append({ project: this.projectName(), sender: "system", topic: "alert", kind: "client_stuck_escalated", to: "admin",
              payload: { agent_id: id, stuck_for_ms: now - started, alert_count: nextCount, unclaimed: unclaimed, unclaimed_task_id: a.unclaimed_task_id ?? null,
                delivery_failures: deliveryFailures, delivery_error: deliveryError, surface_queue: deliveryQueue, work: a.work ?? null, surface: a.surface ?? null,
                message: unclaimed ? `节点仍未恢复（收到 ${a.unclaimed_task_id ?? "?"} 后未 claim）已 ${Math.round((now - started) / 60000)} 分钟；`
                    + "请重启节点，或把它名下的排队单改派给健康节点。" : deliveryBlocked ? `节点投递仍失败（连续 ${deliveryFailures} 次，${deliveryError || "无详情"}），`
                      + `surface.queue=${deliveryQueue}，已 ${Math.round((now - started) / 60000)} 分钟；`
                      + "请检查窗口/转发进程并重启节点。" : `节点仍卡死（work=busy/surface=idle，无 active_task_id）已 ${Math.round((now - started) / 60000)} 分钟；`
                      + "请重启节点，或把它名下的排队单改派给健康节点。" }, dedupe_key: `client-stuck-esc:${id}:${started}:${nextCount}` }).catch(() => {}); }
        stuck.push({ agent_id: id, for_ms: now - started, work: a.work?.state ?? null, surface: a.surface?.state ?? null,
                     kind: a.surface?.kind ?? null, alert_count: nextCount, delivery_failures: deliveryFailures, delivery_error: deliveryError,
                     surface_queue: deliveryQueue }); } else if (since) { await this.st.put(`agent:${id}`, { ...a, stuck_since_ms: 0,
          stuck_alert_count: 0, stuck_last_alert_ms: 0 }); } }
    return { stuck }; }
  private async failoverStuckNotifications(now: number, maxMoves = 3) { const agents = [...(await this.st.list<any>({ prefix: "agent:" })).values()];
    const byId = new Map<string, any>(agents.map((a: any) => [String(a.agent_id ?? ""), a])); const tasks = this.st.tasksWithState("open");
    const stuckOwners = new Set<string>(); const ghostGrace = this.ghostGraceMs();
    for (const a of agents) if (this.agentStuck(a, now)) stuckOwners.add(String(a.agent_id ?? ""));
    for (const a of agents) { const since = Number(a.ghost_since_ms ?? 0);
      if (since && now - since >= ghostGrace) stuckOwners.add(String(a.agent_id ?? "")); }
    if (!stuckOwners.size) return { moved: 0, skipped: "no_stuck_owner" };
    // 改派目标必须真的还有空位：按“已 claim + 已投通知”的总量算，而不是只看它名下 queued 的 open 单。
    const saturated = new Set<string>();
    for (const a of agents) { const id = String(a.agent_id ?? ""); if (!id) continue;
      const load = await this.directedInFlight(id, now); const max = await this.agentMaxParallel(id); if (load >= max) saturated.add(id); }
    const healthy = agents.filter((a: any) => { const id = String(a.agent_id ?? "");
      if (!id || stuckOwners.has(id)) return false; const hb = Number(a.last_hb_ms ?? 0);
      if (!hb || now - hb >= RECLAIM_OFFLINE_MS) return false;
      if (saturated.has(id)) return false; return true; }); const candidates = tasks.filter((t: any) => { if (!t || !t.to || t.state !== "open") return false;
      if (!stuckOwners.has(String(t.to))) return false; const ds = this.dispatchStateOf(t);
      if (ds !== "notified" && ds !== "queued") return false; const since = Number(ds === "notified" ? (t.notified_at ?? t.updated_at ?? t.created_at ?? now)
                                              : (t.updated_at ?? t.created_at ?? now)); return now - since >= (ds === "notified" ? 10 * 60_000 : RECLAIM_MIN_IDLE_MS);
    }).sort((a: any, b: any) => this.compareQueue(a, b, now));
    if (!candidates.length) return { moved: 0, skipped: "no_stuck_queue" }; const project = String((candidates[0] as any).project ?? this.projectName()); let moved = 0;
    for (const t of candidates) { if (moved >= maxMoves) break; const fromKind = String((byId.get(String(t.to))?.surface?.kind) ?? "");
      const req = taskRequirementsOf(t); const idx = healthy.findIndex((a: any) => String(a.surface?.kind ?? "") === fromKind && !(req && capabilityShortfall(req, a).length));
      const target = idx >= 0 ? healthy.splice(idx, 1)[0] : null;
      if (!target) break; await this.reassignStaleDispatch(project, t, String(target.agent_id), true,
        `stuck_owner_failover：${String(t.to)} work=busy/surface=idle，${this.dispatchStateOf(t)} 单已改派`); moved++; }
    return { moved, skipped: moved ? undefined : "no_idle_same_kind" }; }
  private async releaseOrphanClaims(now: number) { const minMs = Math.max(60_000, Number((this.env as any).ORPHAN_IDLE_MS ?? 30 * 60_000));
    const tasks = this.st.tasksWithState("claimed"); let released = 0; let headless = 0; let headlessSkipped = 0; let interactiveSkipped = 0;
    for (const t of tasks) { if (!t || t.state !== "claimed" || !t.owner) continue;
      if (Number(t.pending_submissions ?? 0) > 0) continue;
      if (now - Number(t.claimed_at ?? t.updated_at ?? now) < minMs) continue; const rec: any = await this.st.get(`agent:${t.owner}`).catch(() => null);
      const hb = Number(rec?.last_hb_ms ?? 0);
      if (!hb || now - hb > RECLAIM_OFFLINE_MS) continue; const s: any = rec?.surface ?? {}; const kind = String(s.kind ?? "").toLowerCase();
      const interactive = kind === "window" || kind === "tmux"; const workState = String(rec?.work?.state ?? "").toLowerCase();
      const isHeadless = kind === "none" || kind === "";
      const idleSurface = String(s.state ?? "") === "idle" || (isHeadless && !String(s.state ?? ""));
      if (!idleSurface || s.active_task_id) continue;
      if (!interactive && !isHeadless) continue;
      if (workState === "busy") continue; const id = String(t.task_id ?? t.id ?? "");
      const claimedAt = Number(t.claimed_at ?? t.updated_at ?? now); const claimKey = String(t.claim_id ?? "") || String(t.claimed_at ?? "noclaim");
      // 交互节点默认开启回收，但走两段确认：先登记疑似并告警，确认窗口（默认 10 分钟）后仍 idle 才重派，
      // 避免一次抖动就误回收。阈值 ORPHAN_INTERACTIVE_MS 默认 45 分钟。
      const allowHeadless = String((this.env as any).ORPHAN_HEADLESS_RECLAIM ?? "0") === "1";
      const allowInteractive = String((this.env as any).ORPHAN_INTERACTIVE_RECLAIM ?? "1") === "1";
      const interactiveMs = Math.max(minMs, Number((this.env as any).ORPHAN_INTERACTIVE_MS ?? 45 * 60_000));
      const confirmMs = Math.max(60_000, Number((this.env as any).ORPHAN_CONFIRM_MS ?? 10 * 60_000));
      const suspectAlert = (why: string) => this.append({ project: String((t as any).project ?? this.projectName()), sender: "system", topic: "alert",
            kind: "orphan_claim_suspect", to: "admin", payload: { task_id: id, title: t.title ?? "", owner: t.owner, surface_kind: kind || null,
              surface_state: String(s.state ?? ""), claim_id: String(t.claim_id ?? "") || null, claimed_for_ms: Math.max(0, now - claimedAt),
              message: why }, dedupe_key: `orphan-suspect:${id}:${claimKey}`, }).catch(() => {});
      if (isHeadless) { if (!allowHeadless) { headlessSkipped++; continue; } }
      else {
        if (!allowInteractive) { interactiveSkipped++; await suspectAlert("交互节点自报 idle 且 active_task_id 为空；自动回收已关闭（ORPHAN_INTERACTIVE_RECLAIM=0），请节点确认或管理侧 reclaim/reassign。"); continue; }
        if (now - claimedAt < interactiveMs) continue;
        const suspectAt = Number((t as any).orphan_suspect_at ?? 0); const sameClaim = String((t as any).orphan_suspect_claim ?? "") === claimKey;
        if (!sameClaim || !suspectAt) { await this.st.put(`task:${id}`, { ...t, orphan_suspect_at: now, orphan_suspect_claim: claimKey });
          interactiveSkipped++; await suspectAlert("交互节点自报 idle 且 active_task_id 为空，claim 疑似未执行；已登记，确认窗口后仍 idle 将自动重派。"); continue; }
        if (now - suspectAt < confirmMs) { interactiveSkipped++; continue; }
      }
      if (claimKey && String(t.orphan_released_claim ?? "") === claimKey) continue; const leaseUntil = Number(t.lease_until ?? 0); const orphanReason = interactive
        ? "owner_idle_no_active：节点自报 idle 且 active_task_id 为空，claim 未在执行，已重新下发" : "owner_idle_headless：headless 节点自报 idle 且无 active_task_id，claim 已退回公共池"; const base: any = { ...t, state: "open", owner: null, lease_until: 0, updated_at: now,
        orphan_released_at: now, orphan_released_claim: claimKey, reclaimed_at: now, reclaimed_from: t.owner, reclaim_trigger: "owner_idle_no_active" }; const draft: any = interactive
        ? { ...base, dispatch_state: t.hold === true ? "held" : "notified", claim_only: false, notified_at: t.hold === true ? null : now, release_reason: orphanReason }
        : { ...base, to: null, dispatch_state: t.hold === true ? "held" : "queued", claim_only: false, notified_at: null, reclaim_trigger: "owner_idle_headless", release_reason: orphanReason };
      await this.st.put(`task:${id}`, draft);
      try { if (interactive) { await this.append({ project: String((t as any).project ?? this.projectName()),
            sender: "system", topic: "task", kind: "reclaimed", to: String(t.owner), payload: { task_id: id, prev_owner: t.owner, reason: "owner_idle_no_active",
                       trigger: "cron:orphan_idle", action: "redispatch", lease_until: leaseUntil, lease_remaining_ms: Math.max(0, leaseUntil - now), before_expiry: leaseUntil > now,
                       message: "服务端判定 claim 未在执行，已重新下发；先释放旧 active 锁再 claim。" }, dedupe_key: `orphan-reclaim:${id}:${claimKey}:${now}` }).catch(() => {});
          if (t.hold !== true) await this.append({ project: String((t as any).project ?? this.projectName()), sender: "system", topic: "task", kind: "task", to: String(t.owner),
            payload: { task_id: id, title: t.title ?? "", body: withTaskExecutionRule(t.body ?? ""), work_item: true, redispatch: true, reason: "orphan_claim",
                       trigger: "cron:orphan_idle", action: "redispatch", lease_until: leaseUntil, lease_remaining_ms: Math.max(0, leaseUntil - now), message: "你名下这单在服务端是 claimed，但你的 surface 自报 idle、没有 active_task_id，"
                         + "已重新下发；请重新 claim 后继续，或 release(state=open)。", directive: taskDirective(t, String((t as any).project ?? this.projectName()), { source: "redispatch" }) },
            dedupe_key: `orphan:${id}:${claimKey}:${now}` }); } else { await this.append({ project: String((t as any).project ?? this.projectName()),
            sender: "system", topic: "task", kind: "task", payload: { task_id: id, title: t.title ?? "", body: t.body ?? "", work_item: true,
                       public_release: true, reason: "orphan_headless", trigger: "cron:orphan_idle", action: "release_to_pool",
                       lease_until: leaseUntil, lease_remaining_ms: Math.max(0, leaseUntil - now), message: "headless 节点长期 idle 但仍持有 claim，任务已退回公共池，任何在线节点可 claim。" },
            dedupe_key: `orphan-public:${id}:${claimKey}:${now}` }); headless++; } } catch (e: any) { console.warn("orphan redispatch failed", e?.message ?? e); }
      await this.appendReclaimAudit(String((t as any).project ?? this.projectName()), t, { reason: orphanReason, trigger: "cron:orphan_idle",
        action: interactive ? "redispatch" : "release_to_pool", actor: "system:cron", extra: { owner_surface_state: String(s.state ?? ""), claim_id: claimKey || null,
                 redispatch_to_owner: interactive }, }); released++; }
    return { released, headless, headless_skipped: headlessSkipped, interactive_skipped: interactiveSkipped }; }
  private async blockedAgingRows(now: number) { const tasks = this.st.tasksWithState("blocked"); return tasks.map((t: any) => {
      const since = Number(t.blocked_at ?? 0) || Number(t.updated_at ?? t.created_at ?? now); const reason = String(t.blocked_reason ?? "").trim();
      const unblock = String(t.unblock_when ?? "").trim(); return { task_id: String(t.task_id ?? t.id ?? ""), title: String(t.title ?? ""),
        blocked_for_ms: Math.max(0, now - since), blocked_at: since || null, blocked_by: t.blocked_by ?? t.released_by ?? null,
        blocked_reason: reason || BLOCKED_REASON_FALLBACK, blocked_reason_missing: !reason || reason === "unspecified" || reason.startsWith("未填写阻塞原因"),
        blocked_code: (t as any).blocked_code ?? "unspecified",
        unblock_when: unblock || null, reason_missing: !reason || reason === "unspecified" || reason.startsWith("未填写阻塞原因"), unblock_missing: !unblock, };
    }).sort((a: any, b: any) => b.blocked_for_ms - a.blocked_for_ms); }
  private async blockedAging(now: number) { const rows = await this.blockedAgingRows(now); const stale = rows.filter((r: any) => r.blocked_for_ms >= BLOCKED_STALE_MS);
    const missingReason = rows.filter((r: any) => r.reason_missing); const missingUnblock = rows.filter((r: any) => r.unblock_missing);
    const bucket = Math.floor(now / BLOCKED_ALERT_EVERY_MS); let alerted = 0;
    for (const r of stale.filter((x: any) => x.reason_missing || x.unblock_missing)) { const dedupe = `blocked-aging:${r.task_id}:${bucket}`;
      if (await this.st.get(`dedupe:system:${dedupe}`).catch(() => null)) continue; await this.append({ project: this.projectName(), sender: "system", topic: "alert",
        kind: "blocked_aging", to: "admin", payload: { task_id: r.task_id, title: r.title, blocked_for_ms: r.blocked_for_ms,
                   blocked_by: r.blocked_by, blocked_reason: r.blocked_reason, unblock_when: r.unblock_when, reason_missing: r.reason_missing,
                   unblock_missing: r.unblock_missing, message: "阻塞超过 72 小时且缺少原因/解除条件：请裁决解阻、关闭重复单，或补录原因与解除条件。" }, dedupe_key: dedupe }).catch(() => {}); alerted++; }
    return { total: rows.length, stale: stale.length, missing_reason: missingReason.length, missing_unblock: missingUnblock.length,
             oldest_ms: rows.length ? rows[0].blocked_for_ms : 0, alerted, top: rows.slice(0, 5) }; }
  private async blockedAgingList() { const now = Date.now(); const rows = await this.blockedAgingRows(now); return json({ ok: true, total: rows.length,
                  stale: rows.filter((r: any) => r.blocked_for_ms >= BLOCKED_STALE_MS).length, missing_reason: rows.filter((r: any) => r.reason_missing).length,
                  missing_unblock: rows.filter((r: any) => r.unblock_missing).length, oldest_ms: rows.length ? rows[0].blocked_for_ms : 0, tasks: rows }); }
  private async annotateBlocked(b: any) { if (b?.sender !== "admin") return json({ error: "admin_only" }, 403); const id = this.taskIdOf(b);
    if (!id) return json({ error: "task_id_required" }, 422); const t: any = await this.st.get(`task:${id}`);
    if (!t) return json({ error: "not_found", task_id: id }, 404);
    if (t.state !== "blocked")
      return json({ error: "not_blocked", state: t.state, hint: "只有 blocked 任务需要补录阻塞原因；其它状态请用 release/reassign。" }, 409); const hasReason = b?.reason !== undefined; const hasUnblock = b?.unblock_when !== undefined;
    const codeRaw = b?.blocked_code ?? b?.blockedCode ?? b?.code; const hasCode = codeRaw !== undefined; const blockedCode = normalizeBlockedCode(codeRaw);
    if (!hasReason && !hasUnblock && !hasCode)
      return json({ error: "nothing_to_update", hint: "至少提供 reason、blocked_code 或 unblock_when 之一。" }, 422); const reason = hasReason ? String(b.reason ?? "").trim().slice(0, 500) : null;
    const unblock = hasUnblock ? String(b.unblock_when ?? "").trim().slice(0, 300) : null;
    if (hasReason && reason === "" && hasUnblock && unblock === "")
      return json({ error: "nothing_to_update", hint: "reason 与 unblock_when 不能同时清空。" }, 422); const now = Date.now(); const task: any = { ...t, updated_at: now, blocked_by: t.blocked_by ?? "admin",
                        blocked_at: Number(t.blocked_at ?? 0) || now };
    if (hasReason) task.blocked_reason = reason;
    if (hasUnblock) task.unblock_when = unblock;
    if (hasCode) task.blocked_code = blockedCode ?? "other"; await this.st.put(`task:${id}`, task); await this.append({ project: String(b.project ?? t.project ?? this.projectName()),
      sender: "admin", topic: "task", kind: "blocked_annotated", payload: { task_id: id, blocked_reason: task.blocked_reason ?? null, blocked_code: task.blocked_code ?? null,
                 unblock_when: task.unblock_when ?? null, blocked_by: task.blocked_by }, dedupe_key: `blocked-annotate:${id}:${now}` }).catch(() => {});
    return json({ ok: true, task }); }
  private async settleReleasedBacklog(now: number, maxClose = 40) { const tasks = this.st.tasksWithState("released").filter((t: any) =>
      t && t.state === "released" && Number(t.pending_submissions ?? 0) === 0);
    if (!tasks.length) return { closed: 0, remaining: 0 }; const project = String((tasks[0] as any).project ?? this.projectName());
    const ids = tasks.map((t: any) => String(t.task_id ?? t.id ?? "")); const blocking = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 80) { const chunk = ids.slice(i, i + 80); const ph = chunk.map(() => "?").join(",");
      const r = await this.env.DB.prepare(
        `SELECT task_id, COUNT(*) AS n FROM submissions
          WHERE project = ? AND task_id IN (${ph}) AND state != 'archived'
            AND (review_state IS NULL OR review_state IN ('pending','rejected','needs_rework'))
          GROUP BY task_id`).bind(project, ...chunk).all<any>().catch(() => ({ results: [] }));
      for (const row of r.results ?? []) blocking.set(String(row.task_id), Number(row.n ?? 0)); }
    const closable = tasks.filter((t: any) => !(blocking.get(String(t.task_id ?? t.id)) ?? 0)); let closed = 0;
    for (const t of closable.slice(0, maxClose)) { const id = String(t.task_id ?? t.id ?? "");
      const task: any = { ...t, state: "done", owner: null, lease_until: 0, pending_submissions: 0, updated_at: now, closed_at: now, closed_by: "collection",
        delivery_evidence: "collected", close_reason: "backlog_collected", dispatch_state: "closed", claim_only: false, notified_at: null, hold: false, hold_reason: "", hold_at: 0, hold_by: null,
        hold_active_claim: false, hold_prev_dispatch_state: null }; await this.st.put(`task:${id}`, task); await this.closeIssueForTask(task);
      await this.append({ project: String((t as any).project ?? project), sender: "system", topic: "task", kind: "done", to: t.owner ?? t.to ?? undefined,
        payload: { task_id: id, title: t.title ?? "", closed_by: "collection", backlog: true, message: "交付均已取走，自动结单。" }, dedupe_key: `close:${id}` }).catch(() => {});
      closed++; }
    return { closed, remaining: Math.max(0, closable.length - closed) }; }
  private async pingStalledClaims(now: number) { const tasks = this.st.tasksWithState("claimed"); const agents = new Map<string, any>();
    for (const a of (await this.st.list<any>({ prefix: "agent:" })).values())
      agents.set(String(a.agent_id ?? ""), a); let pinged = 0; let finalized = 0; let released = 0;
    for (const t of tasks) { if (!t || t.state !== "claimed" || !t.owner) continue;
      if (Number(t.pending_submissions ?? 0) > 0) continue; const age = now - Number(t.claimed_at ?? t.updated_at ?? now);
      if (age < 4 * 3600_000) continue; const id = String(t.task_id ?? t.id ?? ""); const n = Number(t.stall_pings ?? 0);
      if (n >= 3) { if (age < STALLED_FINAL_MS || Number(t.stall_final_alerted_at ?? 0) > 0) continue; const rec: any = agents.get(String(t.owner)) ?? null;
        const activeId = String(rec?.surface?.active_task_id ?? rec?.work?.task_id ?? "").trim(); const secondary = !!activeId && activeId !== id;
        if (secondary) { const leaseUntil = Number(t.lease_until ?? 0);
          const reason = `stalled_secondary：${t.owner} 正在跑 ${activeId}，这单 ${Math.round(age / 3600_000)} 小时无进展，已退回公共池`;
          const draft: any = { ...t, state: "open", owner: null, lease_until: 0, updated_at: now,
            to: null, dispatch_state: t.hold === true ? "held" : "queued", claim_only: false, notified_at: null, stall_released_at: now,
            reclaimed_at: now, reclaimed_from: t.owner, reclaim_trigger: "stalled_secondary", release_reason: reason }; await this.st.put(`task:${id}`, draft);
          await this.append({ project: String((t as any).project ?? this.projectName()), sender: "system", topic: "task", kind: "reclaimed_away", to: String(t.owner),
            payload: { task_id: id, reason: "stalled_secondary", active_task_id: activeId, trigger: "cron:stalled_secondary", actor: "system:cron", action: "release_to_pool", lease_until: leaseUntil,
                       lease_remaining_ms: Math.max(0, leaseUntil - now), before_expiry: leaseUntil > now, message: "这单已在你名下超过 8 小时且你不是当前 active 任务，已退回公共池以免占槽。" },
            dedupe_key: `stalled-secondary:${id}:${now}` }).catch(() => {}); await this.appendReclaimAudit(String((t as any).project ?? this.projectName()), t, {
            reason: `stalled_secondary：owner=${t.owner} 正在跑 ${activeId}，本单 ${Math.round(age / 3600_000)} 小时无进展`, trigger: "cron:stalled_secondary", action: "release_to_pool", actor: "system:cron",
            extra: { active_task_id: activeId, claimed_for_ms: age }, }); if (t.hold !== true) await this.append({ project: String((t as any).project ?? this.projectName()),
            sender: "system", topic: "task", kind: "task", payload: { task_id: id, title: t.title ?? "", body: t.body ?? "", work_item: true,
                       public_release: true, reason: "stalled_secondary", trigger: "cron:stalled_secondary", action: "release_to_pool", message: "节点长占的二次 claim 已退回公共池，任何空闲节点可 claim。" },
            dedupe_key: `stalled-public:${id}:${now}` }).catch(() => {}); released++; } else { await this.st.put(`task:${id}`, { ...t, stall_final_alerted_at: now });
          await this.append({ project: String((t as any).project ?? this.projectName()), sender: "system", topic: "alert", kind: "claim_stalled_final", to: "admin",
            payload: { task_id: id, title: t.title ?? "", owner: t.owner, claimed_for_ms: age, active_task_id: activeId || null, message: "任务 claim 超过 8 小时仍无进展，且看起来是节点当前 active 任务；"
                         + "请让节点交进度，或由管理侧强制收回/改派。" }, dedupe_key: `stall-final:${id}` }).catch(() => {}); finalized++; }
        continue; }
      const last = Number(t.stall_ping_at ?? 0);
      if (last && now - last < 2 * 3600_000) continue; await this.st.put(`task:${id}`, { ...t, stall_pings: n + 1, stall_ping_at: now });
      await this.append({ project: String((t as any).project ?? this.projectName()), sender: "system", topic: "task", kind: "task_ping", to: String(t.owner),
        payload: { task_id: id, title: t.title ?? "", claimed_for_ms: age, ping: n + 1, message: `这单已在你名下 ${Math.round(age / 3600_000)} 小时没有任何状态变化：`
                     + "要么交一版（哪怕先 report 进度），要么 release(state=open) 让别的节点接。"
                     + "连续不响应会被管理侧强制收回。" }, dedupe_key: `stall-ping:${id}:${n + 1}` }).catch(() => {});
      if (n === 0) { await this.append({ project: String((t as any).project ?? this.projectName()),
          sender: "system", topic: "alert", kind: "claim_stalled", to: "admin",
          payload: { task_id: id, title: t.title ?? "", owner: t.owner, claimed_for_ms: age, message: "任务 claim 超过 4 小时无进展；可让节点交进度，或在任务页强制收回。" },
          dedupe_key: `stall-alert:${id}` }).catch(() => {}); }
      pinged++; }
    return { pinged, finalized, released }; }
  private async rebalanceOfflineQueues(now: number, maxMoves = 6) { const tasks = this.st.tasksWithState("open"); const hb = new Map<string, number>();
    const agentRecs = await this.st.list<any>({ prefix: "agent:" });
    const recById = new Map<string, any>();
    for (const [, a] of agentRecs) { const aid = String(a.agent_id ?? ""); recById.set(aid, a); hb.set(aid, Number(a.last_hb_ms ?? 0)); }
    const age = (id: string) => { const v = hb.get(id) ?? 0; return v ? now - v : Infinity; };
    const idle: { id: string; rec: any }[] = [];
    for (const [id, rec] of recById) { if (!id || age(id) >= RECLAIM_OFFLINE_MS) continue; const busy = tasks.some((t: any) => t && t.to === id && !this.isTerminalDispatch(t)
        && ["queued", "notified", "active"].includes(this.dispatchStateOf(t)));
      if (!busy) idle.push({ id, rec }); }
    if (!idle.length) return { moved: 0, skipped: "no_idle_online_node" }; const stale = tasks.filter((t: any) => {
      if (!t || !t.to || t.to === "" || t.state !== "open") return false;
      if (!["queued", "notified"].includes(this.dispatchStateOf(t))) return false;
      if (!this.retryReady(t, now)) return false;
      if (now - Number(t.updated_at ?? t.created_at ?? 0) <= RECLAIM_MIN_IDLE_MS) return false; return age(String(t.to)) >= RECLAIM_OFFLINE_MS;
    }).sort((a: any, b: any) => this.compareQueue(a, b, now));
    if (!stale.length) return { moved: 0, skipped: "no_stale_queue" }; const project = String((stale[0] as any).project ?? this.projectName()); let moved = 0;
    for (const t of stale) { if (moved >= maxMoves) break; const req = taskRequirementsOf(t);
      const idx = idle.findIndex((x) => !(req && capabilityShortfall(req, x.rec).length)); const target = idx >= 0 ? idle.splice(idx, 1)[0] : null;
      if (!target) continue; await this.reassignStaleDispatch(project, t, target.id, true); moved++; }
    return { moved }; }
  private async dedupeDuplicateTasks(now: number, maxClose = 20) { const tasks = this.st.tasksWithStates("open", "claimed", "blocked"); const groups = new Map<string, any[]>();
    for (const t of tasks) { if (!t || t.dedupe_allowed || t.hold === true) continue; const title = String(t.title ?? "").trim(); const body = String(t.body ?? "").trim();
      if (!title && !body) continue; const created = Number(t.created_at ?? t.updated_at ?? 0);
      const fp = `${taskFingerprint(t)}\u0002${Math.floor(created / TASK_DEDUPE_BATCH_MS)}`; const arr = groups.get(fp) ?? []; arr.push(t); groups.set(fp, arr); }
    let closed = 0; let grouped = 0;
    for (const group of groups.values()) { if (group.length < 2) continue; const open = group.filter((t: any) => t.state === "open" && !t.owner
        && Number(t.pending_submissions ?? 0) === 0);
      if (!open.length) continue; const done = group.filter((t: any) => t.state === "done")
        .sort((a: any, b: any) => Number(b.closed_at ?? b.updated_at ?? 0) - Number(a.closed_at ?? a.updated_at ?? 0))[0];
      const claimed = group.filter((t: any) => t.state === "claimed")
        .sort((a: any, b: any) => Number(a.claimed_at ?? a.updated_at ?? 0) - Number(b.claimed_at ?? b.updated_at ?? 0))[0];
      const oldestOpen = [...open].sort((a: any, b: any) => Number(a.created_at ?? a.updated_at ?? 0) - Number(b.created_at ?? b.updated_at ?? 0))[0];
      const keep = done ?? claimed ?? oldestOpen;
      if (!done && !claimed && open.length < 2) continue; grouped++;
      for (const t of open) { if (closed >= maxClose) break;
        if (String(t.task_id ?? t.id ?? "") === String(keep?.task_id ?? keep?.id ?? "")) continue; const id = String(t.task_id ?? t.id ?? "");
        const draft: any = { ...t, state: "done", owner: null, lease_until: 0, updated_at: now, closed_at: now, closed_by: "dedupe", pending_submissions: 0,
          delivery_evidence: "none", close_reason: "dedupe_auto",
          duplicate_of: String(keep?.task_id ?? keep?.id ?? ""), dispatch_state: "closed", release_reason: "duplicate_guard：同 title/body/issue 已有代表任务，重复项自动结单" }; await this.st.put(`task:${id}`, draft);
        await this.append({ project: String((t as any).project ?? this.projectName()),
          sender: "system", topic: "task", kind: "done", to: t.owner ?? t.to ?? "admin",
          payload: { task_id: id, title: t.title ?? "", closed_by: "dedupe", duplicate_of: draft.duplicate_of, message: "检测到同标题/正文/Issue 的重复任务，已自动结单；保留代表任务继续执行。" },
          dedupe_key: `dedupe-close:${id}` }).catch(() => {}); closed++; } }
    return { closed, groups: grouped }; }
  private async tick(b: any = {}) { const now = Date.now(); let reclaimed = 0;
    const hbBy = new Map<string, number>();
    for (const a of this.st.agents.values()) hbBy.set(String(a.agent_id ?? ""), Number(a.last_hb_ms ?? 0));
    const openTasks = this.st.tasksWithState("open"); const claimedTasks = this.st.tasksWithState("claimed"); const blockedTasks = this.st.tasksWithState("blocked");
    const claimableHeal = await this.healOpenTaskStates(now, openTasks).catch((e: any) => {
      console.warn("claimable task heal failed", e?.message ?? e); return { healed: 0, scanned: 0 }; });
    const reasonBackfill = await this.backfillBlockedReasons(blockedTasks, now).catch((e: any) => {
      console.warn("blocked reason backfill failed", e?.message ?? e); return { scanned: 0, backfilled: 0 }; });
    const renewBefore = now + Math.floor(this.taskLeaseMs() / 2);
    for (const t of claimedTasks) { if (t.state !== "claimed" || !t.owner) continue; const k = `task:${String((t as any).task_id ?? (t as any).id ?? "")}`; const ownerId = String(t.owner); const ownerHb = hbBy.get(ownerId) ?? 0;
      const wsAlive = this.hasLiveWebSocket(ownerId);
      if ((!ownerHb || now - ownerHb > RECLAIM_OFFLINE_MS) && !wsAlive) continue;
      if (Number(t.lease_until ?? 0) < renewBefore && Number(t.lease_until ?? 0) > now) { await this.st.put(k, { ...t, lease_until: now + this.taskLeaseMs() }); } }
    for (const t of openTasks) { if (!t.to || t.state !== "open" || this.dispatchStateOf(t) !== "queued") continue;
      if (t.claim_only === true) continue; const age = Math.max(0, now - Number(t.created_at ?? now)); const hb = hbBy.get(String(t.to)) ?? 0;
      const offlineAge = hb ? now - hb : Infinity;
      if (age < QUEUE_STALE_MS && offlineAge < QUEUE_OFFLINE_STALE_MS) continue; const key = `queue-alert:${String(t.task_id ?? t.id ?? "")}`;
      const last = await this.st.get<number>(key).catch(() => 0);
      if (last && now - Number(last) < 24 * 3600_000) continue; await this.st.put(key, now).catch(() => {}); await this.append({
        project: String((t as any).project ?? this.projectName()), sender: "system", topic: "alert", kind: "queue_stale", to: "admin", payload: {
          task_id: t.task_id ?? t.id, title: t.title ?? "", to: t.to, age_ms: age, target_offline: offlineAge >= QUEUE_OFFLINE_STALE_MS,
          reason: age >= QUEUE_STALE_MS && offlineAge >= QUEUE_OFFLINE_STALE_MS ? "排队超时且目标离线" : age >= QUEUE_STALE_MS ? "排队超过 2 小时" : "目标离线超过 1 小时", message: "排队任务长期未消化；可在观测页退回公共池或改派在线节点。", },
        dedupe_key: `queue-stale:${String(t.task_id ?? t.id ?? "")}:${now}`, }).catch(() => {}); }
    for (const t of claimedTasks) { if (t.state === "claimed" && t.lease_until < now) { const k = `task:${String((t as any).task_id ?? (t as any).id ?? "")}`; const prevOwner = t.owner; const leaseUntil = Number(t.lease_until ?? 0);
        const draft: any = { ...t, state: "open", owner: null, lease_until: 0, updated_at: now, reclaimed_at: now, reclaimed_from: prevOwner,
                             reclaim_trigger: "lease_expired", release_reason: `lease_expired：${prevOwner ?? "unknown"} 的租约已于 `
                               + `${new Date(leaseUntil).toISOString()} 到期，任务退回公共池`,...(t.hold === true ? { dispatch_state: "held", notified_at: null }
                               : (t.to ? { dispatch_state: "notified", notified_at: t.notified_at ?? now } : { dispatch_state: "queued", notified_at: null })),
                             claim_only: false }; await this.st.put(k, draft);
        await this.append({ project: (t as any).project ?? this.projectName(), sender: "system", topic: "task", kind: "reclaimed",
                            to: prevOwner ?? (t as any).to ?? undefined, payload: { task_id: (t as any).task_id ?? (t as any).id, prev_owner: prevOwner,
                                       reason: "lease_expired", trigger: "cron:tick", actor: "system:cron", action: "release_to_pool", lease_until: leaseUntil,
                                       lease_remaining_ms: 0, before_expiry: false, reclaimed_at: now }, max_per_min: 1000,
                            dedupe_key: `reclaim:${(t as any).task_id ?? (t as any).id}:${now}` });
        await this.appendReclaimAudit(String((t as any).project ?? this.projectName()), t, { reason: `lease_expired：租约到期（原至 ${new Date(leaseUntil).toISOString()}）`,
          trigger: "cron:tick", action: "release_to_pool", actor: "system:cron", extra: { expired_at: leaseUntil }, }); reclaimed++; } }
    const deadOwner = await this.releaseDeadOwnerClaims(now).catch((e: any) => { console.warn("dead owner release failed", e?.message ?? e); return { released: 0 }; });
    const adopted = await this.adoptExecutingClaims(now).catch((e: any) => { console.warn("adopt executing claims failed", e?.message ?? e); return { adopted: 0 }; });
    const orphan = await this.releaseOrphanClaims(now).catch((e: any) => { console.warn("orphan claim release failed", e?.message ?? e); return { released: 0 }; });
    const notifiedRetry = await this.expireUnclaimedNotifications(now).catch((e: any) => { console.warn("notified expiry failed", e?.message ?? e);
      return { requeued: 0, released: 0, cleared_active: 0, skipped: 0 }; }); const queuePromotion = await this.promoteIdleQueues(now).catch((e: any) => {
      console.warn("idle queue promotion failed", e?.message ?? e); return { queued_agents: 0, agents: 0, promoted: 0, skipped: 0 }; });
    const ghostFlag = await this.flagGhostAgents(now).catch((e: any) => { console.warn("ghost flag failed", e?.message ?? e); return { agents: [] as any[] }; });
    const ghost = await this.releaseGhostClaims(now).catch((e: any) => { console.warn("ghost claim release failed", e?.message ?? e); return { released: 0, agents: 0 }; });
    const stuckFlag = await this.flagStuckAgents(now).catch((e: any) => { console.warn("stuck flag failed", e?.message ?? e); return { stuck: [] as any[] }; });
    const failover = await this.failoverStuckNotifications(now).catch((e: any) => { console.warn("stuck failover failed", e?.message ?? e); return { moved: 0, skipped: "error" }; });
    const settled = await this.settleReleasedBacklog(now).catch((e: any) => { console.warn("released backlog settle failed", e?.message ?? e); return { closed: 0, remaining: 0 }; });
    const dedupe = await this.dedupeDuplicateTasks(now).catch((e: any) => { console.warn("duplicate dedupe failed", e?.message ?? e); return { closed: 0, groups: 0 }; });
    const blocked = await this.blockedAging(now).catch((e: any) => { console.warn("blocked aging failed", e?.message ?? e);
      return { total: 0, stale: 0, missing_reason: 0, missing_unblock: 0, oldest_ms: 0, alerted: 0, top: [] }; });
    const stalled = await this.pingStalledClaims(now).catch(() => ({ pinged: 0 })); const balance = await this.rebalanceOfflineQueues(now).catch((e: any) => {
      console.warn("rebalance failed", e?.message ?? e); return { moved: 0, skipped: "error" }; }); const project = String(b?.project ?? "").trim();
    const idle = project ? await this.idleTick(project) : { reminded: 0, flagged: 0 }; const webhook = await this.flushWebhooks(); const retry = await this.processRetries();
    return json({ ok: true, reclaimed, claimable_heal: claimableHeal, dead_owner: deadOwner, orphan, notified_retry: notifiedRetry, queue_promotion: queuePromotion,
                  adopted, ghost: { agents: ghostFlag.agents, released: ghost.released }, stuck: { agents: stuckFlag.stuck, failover }, settled, dedupe,
                  blocked: { total: blocked.total, stale: blocked.stale, missing_reason: blocked.missing_reason, missing_unblock: blocked.missing_unblock,
                             oldest_ms: blocked.oldest_ms, alerted: blocked.alerted }, reason_backfill: reasonBackfill,
                  stalled, rebalanced: balance, webhook, retry, ...idle }); } }
function jsonBody(value: unknown): string { return JSON.stringify(value, (key, val) => key === "stack" || key === "stackTrace" ? undefined : val); }
function json(o: unknown, status = 200) { return new Response(jsonBody(o), { status, headers: { "content-type": "application/json" } }); }
