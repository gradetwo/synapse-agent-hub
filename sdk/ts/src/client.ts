/**
 * Agent Hub SDK（TypeScript）。与 Python 版同构：心跳托管、游标续传、离线队列。
 * 在 Cloudflare Workers 内使用时不要起定时器，改由 ctx.waitUntil 驱动 tick()。
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, existsSync, chmodSync, unlinkSync, statfsSync } from "node:fs";
import { createHash } from "node:crypto";
import { cpus, freemem, homedir, totalmem } from "node:os";
import { spawnSync } from "node:child_process";
import { detectProfile } from "./profile.js";
import { join, basename, dirname } from "node:path";
import { Admin } from "./admin.js";

export type WorkState = "busy" | "idle" | "blocked";
export interface Work { state: WorkState; taskId?: string; phase?: string; progressPct?: number }

export interface ClientOptions {
  endpoint: string; project: string; token: string; agentId: string;
  stateDir?: string; heartbeatS?: number;
}

const VERSION = "0.6.2";
const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

function readText(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

function cgroupRel(controller = ""): string {
  const txt = readText("/proc/self/cgroup") || "";
  for (const line of txt.split("\n")) {
    const parts = line.split(":", 3);
    if (parts.length !== 3) continue;
    const [id, ctr, rel] = parts;
    const hit = controller ? ctr.split(",").includes(controller) : ctr === "";
    if (hit) return rel.replace(/^\/+/, "");
  }
  return "";
}

function cgroupFile(controller: string, name: string): string | null {
  const rel = cgroupRel(controller);
  let roots: string[];
  if (!controller) roots = ["/sys/fs/cgroup"];
  else if (controller === "memory") roots = ["/sys/fs/cgroup/memory"];
  else roots = ["/sys/fs/cgroup/cpu,cpuacct", "/sys/fs/cgroup/cpu", "/sys/fs/cgroup/cpuacct",
                "/sys/fs/cgroup/cpuset", "/sys/fs/cgroup"];
  for (const root of roots) {
    const candidates = [join(root, rel, name), join(root, name)];
    for (const p of candidates) if (existsSync(p)) return p;
  }
  return null;
}

function parseQuota(raw: string): number | null {
  const [q, p] = raw.trim().split(/\s+/);
  if (q === "max" || !p) return null;
  const quota = Number(q), period = Number(p);
  return quota > 0 && period > 0 ? quota / period : null;
}

function countCpuList(raw: string): number | null {
  let n = 0;
  for (const part of raw.trim().split(",")) {
    if (!part) continue;
    if (part.includes("-")) {
      const [a, b] = part.split("-", 2).map(Number);
      if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
      n += b - a + 1;
    } else {
      if (!Number.isFinite(Number(part))) return null;
      n += 1;
    }
  }
  return n > 0 ? n : null;
}

function readProcStat(): [number, number] | null {
  const line = (readText("/proc/stat") || "").split("\n")[0];
  const nums = line.trim().split(/\s+/).slice(1).map(Number);
  if (nums.length < 4) return null;
  const idle = (nums[3] || 0) + (nums[4] || 0);
  return [nums.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0), idle];
}

function decodeMount(raw: string): string {
  return raw.replace(/\\040/g, " ").replace(/\\011/g, "\t").replace(/\\134/g, "\\");
}

function realMount(device: string, fstype: string): boolean {
  const pseudo = new Set(["proc", "sysfs", "devtmpfs", "devpts", "tmpfs", "cgroup", "cgroup2", "mqueue",
    "debugfs", "tracefs", "securityfs", "pstore", "bpf", "configfs", "fusectl", "autofs",
    "hugetlbfs", "ramfs", "squashfs", "nsfs", "rpc_pipefs", "selinuxfs", "efivarfs"]);
  if (pseudo.has(fstype)) return false;
  return device.startsWith("/dev/") || ["overlay", "zfs", "btrfs"].includes(fstype);
}

/** 服务端 4xx/5xx：保留 code/hint/use，调用方可以直接打印下一步。 */
export class SynapseAPIError extends Error {
  status: number;
  code: string;
  hint?: string;
  use?: any;
  body: any;
  constructor(status: number, body: any) {
    const payload = body && typeof body === "object" ? body : { error: String(body ?? "").slice(0, 300) };
    const code = String(payload.error ?? payload.code ?? status);
    const hint = payload.hint ? `｜${payload.hint}` : "";
    const use = payload.use ? `｜next=${JSON.stringify(payload.use)}` : "";
    super(`HTTP ${status} ${code}${hint}${use}`);
    this.status = status; this.code = code; this.hint = payload.hint;
    this.use = payload.use; this.body = payload;
  }
}

async function throwApiError(res: Response): Promise<never> {
  const text = await res.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = { error: `http_${res.status}`, text: text.slice(0, 300) }; }
  throw new SynapseAPIError(res.status, body);
}

const LAUNCH_SECRET_FLAGS = new Set(["--token", "--admin-token", "--api-key", "--secret", "--password", "--proxy"]);

/** 启动参数进管理台前先脱敏；代理/token 只留参数名。 */
function redactedArgv(argv: string[], limit = 64): string[] {
  const out: string[] = [];
  let hideNext = false;
  for (const raw of argv.slice(0, limit)) {
    const s = String(raw).slice(0, 512);
    if (hideNext) { out.push("***"); hideNext = false; continue; }
    const lower = s.toLowerCase();
    if (LAUNCH_SECRET_FLAGS.has(lower)) {
      out.push(s);
      hideNext = true;
    } else if (["--token", "--admin-token", "--api-key", "--secret", "--password", "--proxy"]
      .some((k) => lower.startsWith(k + "="))) {
      out.push(s.split("=")[0] + "=***");
    } else {
      out.push(s);
    }
  }
  return out;
}

function fetchT(url: string, init: any = {}) {
  // 无超时的 fetch 会把心跳链一起拖死（实测可挂 300s）
  return fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 30_000) });
}

/** 去掉末尾的 `/`，不用 `/+$` 正则，避免端点字符串触发 ReDoS 扫描。 */
function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}

/** 稳定 JSON：对象键排序，保证 launch_hash 不会因 HashMap 顺序抖动。 */
function stableStringify(value: any): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export class Client {
  private opts: Required<ClientOptions>;
  private work: Work = { state: "idle" };
  private timer?: any;
  private running = false;
  private hb = 0;
  private readonly startedAt = Date.now();
  private eventListeners = new Set<(event: any) => void>();
  private remoteControl: any = null;
  private remoteRev = 0;
  private remoteApplied = 0;
  private needLaunch = true;
  private debugLogs: any[] = [];
  private clientErrors: any[] = [];
  private cpuPrev: any = null;
  private deliveryHealth = {
    last_attempt_ms: 0, last_ok_ms: 0, last_error: "", consecutive_failures: 0,
  };

  constructor(opts: ClientOptions) {
    if (opts.endpoint.startsWith("http://")) {
      let host = "";
      try { host = new URL(opts.endpoint).hostname.toLowerCase(); } catch { host = ""; }
      if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host))
        throw new Error("refuse plaintext http; use https");
    }
    this.opts = {
      ...opts,
      stateDir: opts.stateDir || join(homedir(), ".synapse-agent"),
      heartbeatS: opts.heartbeatS || 60,
    } as Required<ClientOptions>;
    mkdirSync(this.opts.stateDir, { recursive: true });
    this.loadErrorOutbox();
    this.installExceptionHooks();
  }

  /** 安装时调用一次：写 600 配置；heartbeat 由运行环境 profile 决定。 */
  static init(opts: { endpoint: string; project: string; token: string; agentId?: string; stateDir?: string }): Client {
    if (!opts.token) throw new Error("init 需要 token");
    const stateDir = opts.stateDir ?? join(homedir(), ".synapse-agent");
    const agentId = opts.agentId ?? `agent-${Math.random().toString(16).slice(2, 8)}`;
    const prof = detectProfile(agentId);
    mkdirSync(stateDir, { recursive: true });
    const cfg = { endpoint: trimTrailingSlashes(opts.endpoint), project: opts.project, agent_id: agentId,
                  token: opts.token, heartbeat_s: prof.heartbeatS, state_dir: stateDir };
    const file = join(stateDir, "config.json");
    writeFileSync(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    try { chmodSync(file, 0o600); } catch {}
    return Client.fromConfig(file, false);
  }

  static fromConfig(path?: string, auto = true): Client {
    let p = path ?? join(homedir(), ".synapse-agent", "config.json");
    if (!existsSync(p)) {
      const legacy = join(homedir(), ".yanshi-agent", "config.json");
      if (existsSync(legacy)) p = legacy;
    }
    const raw = JSON.parse(readFileSync(p, "utf8"));
    // 兼容 Python 写的 config.json（agent_id / state_dir / heartbeat_s）
    const cfg = { endpoint: raw.endpoint, project: raw.project,
                  agentId: raw.agentId ?? raw.agent_id,
                  stateDir: raw.stateDir ?? raw.state_dir,
                  heartbeatS: raw.heartbeatS ?? raw.heartbeat_s };
    const token = process.env.SYNAPSE_TOKEN ?? process.env.YANSHI_TOKEN ?? raw.token;
    const c = new Client({ ...cfg, token } as ClientOptions);
    if (auto) c.start();                      // 构造即开始心跳，调用方无需手动触发
    return c;
  }

  /** 常驻：心跳 + 出站补发，直到 SIGINT/SIGTERM。 */
  async runDaemon(_drainMs = 5000): Promise<void> {
    this.start();
    const stop = () => { this.stop(); process.exit(0); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    await new Promise<void>(() => {});        // 永不 resolve，保活
  }

  get endpoint(): string { return this.opts.endpoint; }
  get project(): string { return this.opts.project; }
  get agentId(): string { return this.opts.agentId; }

  setWork(w: Partial<Work>) { this.work = { ...this.work, ...w }; }

  // ── 客户端诊断与远程控制 ────────────────────────────────
  private errorOutboxPath(): string { return join(this.opts.stateDir, "error-outbox.json"); }

  private loadErrorOutbox(): void {
    try {
      const items = JSON.parse(readFileSync(this.errorOutboxPath(), "utf8"));
      if (Array.isArray(items)) this.clientErrors = items.slice(-20);
    } catch {}
  }

  private saveErrorOutbox(): void {
    try { writeFileSync(this.errorOutboxPath(), JSON.stringify(this.clientErrors.slice(-20))); } catch {}
  }

  private recordError(kind: string, message: string, detail?: string): void {
    const now = Date.now();
    this.clientErrors.push({
      id: `${now}-${Math.random().toString(16).slice(2, 8)}`,
      ts: now, kind, message: String(message).slice(0, 500),
      detail: detail ? String(detail).slice(0, 1200) : null,
    });
    this.clientErrors = this.clientErrors.slice(-20);
    this.saveErrorOutbox();
    this.debugLog("error", message);
  }

  private debugLog(level: string, msg: string): void {
    this.debugLogs.push({ ts: Date.now(), level, msg: String(msg).slice(0, 600) });
    this.debugLogs = this.debugLogs.slice(-60);
  }

  private installExceptionHooks(): void {
    process.on("uncaughtExceptionMonitor", (err) => {
      this.recordError("exception", `${err?.name ?? "Error"}: ${err?.message ?? err}`, err?.stack);
    });
    process.on("unhandledRejection", (reason: any) => {
      this.recordError("exception", `unhandledRejection: ${reason?.message ?? reason}`, reason?.stack);
    });
  }

  private applyRemoteControl(control: any): void {
    const prev = this.remoteRev;
    const prevControl = this.remoteControl;
    if (!control || typeof control !== "object") {
      const hadControl = Boolean(prev || prevControl);
      this.remoteControl = null;
      this.remoteRev = 0;
      if (hadControl) {
        this.remoteApplied = Date.now();
        this.needLaunch = true;
        this.debugLog("info", "remote control cleared; follow local config");
      }
      return;
    }
    const rev = Number(control.rev ?? 0);
    if (rev && rev < prev) return;
    const hbS = Number(control.heartbeat_s ?? 0);
    const nextControl = {
      rev, auto_forward: ["inherit", "on", "off"].includes(control.auto_forward)
        ? control.auto_forward : "inherit",
      debug: Boolean(control.debug),
      heartbeat_s: hbS >= 15 && hbS <= 300 ? hbS : 0,
    };
    const changed = stableStringify(nextControl) !== stableStringify(prevControl);
    this.remoteControl = nextControl;
    this.remoteRev = rev;
    if (changed) {
      this.remoteApplied = Date.now();
      this.needLaunch = true;
      this.debugLog("info", `remote control applied rev=${rev}`);
    }
  }

  private autoMode(): string { return this.remoteControl?.auto_forward ?? "inherit"; }
  private debugEnabled(): boolean { return Boolean(this.remoteControl?.debug); }
  private heartbeatS(): number {
    const remote = Number(this.remoteControl?.heartbeat_s ?? 0);
    return remote >= 15 && remote <= 300 ? remote : this.opts.heartbeatS;
  }

  private launchHash(launch: any): string {
    return createHash("sha256").update(stableStringify(launch)).digest("hex");
  }

  private debugPayload(): any {
    return this.debugEnabled()
      ? { enabled: true, logs: this.debugLogs.slice(-60) }
      : { enabled: false };
  }

  // ── 心跳 ──────────────────────────────────────────────
  private launchSnapshot() {
    const mode = this.autoMode();
    return {
      schema: "synapse.launch.v1",
      kind: "ts",
      version: VERSION,
      started_at: this.startedAt,
      argv: redactedArgv(process.argv),
      cwd: process.cwd(),
      config_dir: this.opts.stateDir,
      platform: process.platform,
      arch: process.arch,
      pid: process.pid,
      sources: {
        auto_forward: mode !== "inherit" ? "remote" : "default",
        debug: this.remoteRev ? "remote" : "default",
        heartbeat_s: this.remoteControl?.heartbeat_s ? "remote" : "config",
      },
      control: {
        rev: this.remoteRev, auto_forward: mode, debug: this.debugEnabled(),
        heartbeat_s: this.heartbeatS(), applied_at: this.remoteApplied,
      },
      delivery: {
        auto: false, kind: "none", target: "",
        window_forward: false, tmux_forward: false, tmux_verify: true,
      },
      effective: {
        cmd: "sdk", role: "agent", agent_id: this.opts.agentId,
        project: this.opts.project, heartbeat_s: this.heartbeatS(),
        config_dir: this.opts.stateDir,
        auto_forward: mode, debug: this.debugEnabled(),
      },
    };
  }

  async heartbeatOnce(): Promise<any> {
    this.hb++;
    const launch = this.launchSnapshot();
    const payload: any = {
      hb: this.hb, agent_id: this.opts.agentId, work: this.work,
      surface: { kind: "none", forward: false }, max_parallel_tasks: 2,
      load: await this.collectLoad(), env: this.collectEnv(), sdk_version: VERSION,
      launch_hash: this.launchHash(launch),
      delivery_health: { ...this.deliveryHealth },
      debug: this.debugPayload(),
      errors: this.clientErrors.slice(-20),
    };
    if (this.needLaunch) payload.launch = launch;
    try {
      const res = await this.post(`/p/${this.opts.project}/heartbeat`, payload);
      const prevRev = this.remoteRev;
      this.applyRemoteControl(res?.control);
      this.needLaunch = Boolean(res?.launch_required) || this.remoteRev !== prevRev;
      this.debugLog("debug", `heartbeat ok control_rev=${this.remoteRev}`);
      return res;
    } catch (e) {
      this.recordError("heartbeat", "heartbeat request failed", String(e));
      this.needLaunch = true;
      return { ok: false, error: String(e) };
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const tick = async () => {
      if (!this.running) return;
      await this.heartbeatOnce();
      if (!this.running) return;
      this.timer = setTimeout(tick, (this.heartbeatS() + Math.random() * 15) * 1000);
    };
    void tick();
  }
  stop(): void {
    this.running = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
  }

  // ── 消息 ──────────────────────────────────────────────
  async *events(topics?: string): AsyncGenerator<any> {
    this.start();
    while (true) {
      const since = this.cursorLoad();
      const q = `/p/${this.opts.project}/inbox?since=${since}${topics ? `&topics=${encodeURIComponent(topics)}` : ""}`
                  + `&agent=${encodeURIComponent(this.opts.agentId)}`;
      const r = await this.get(q);
      const nextCursor = Number(r.next_cursor ?? since);
      for (const m of r.messages ?? []) {
        yield m;
        this.cursorSave(m.seq);
      }
      if (!(r.messages?.length)) {
        // 整页都是项目事件时 messages 为空，但 next_cursor 已前进；保存它避免死循环。
        if (Number.isFinite(nextCursor) && nextCursor > since) this.cursorSave(nextCursor);
        await new Promise((s) => setTimeout(s, 1000));
      } else if (Number.isFinite(nextCursor) && nextCursor > since) {
        this.cursorSave(Math.max(nextCursor, this.cursorLoad()));
      }
    }
  }

  publish(topic: string, kind: string, payload: unknown, dedupeKey?: string) {
    return this.post(`/p/${this.opts.project}/publish`, {
      topic, kind, payload, dedupe_key: dedupeKey ?? `${this.opts.agentId}:${crypto.randomUUID()}`,
    });
  }

  /** 订阅客户端实时事件（task.* / submission.* / announce 等）。返回取消订阅函数。 */
  onEvent(listener: (event: any) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  dispatchEvent(event: any): void {
    if (!event) return;
    const seq = Number(event.seq) || 0;
    if (seq > 0 && seq > this.eventCursorLoad()) this.eventCursorSave(seq);
    for (const fn of this.eventListeners) {
      try { fn(event); } catch { /* 单个通知回调不能打断 WS 收包 */ }
    }
  }

  /** 降级轮询事件流：与消息流使用独立游标，不会把任务消息消费掉。 */
  async *eventStream(topics?: string, signal?: AbortSignal): AsyncGenerator<any> {
    this.start();
    while (!signal?.aborted) {
      const events = await this.pollEvents(topics);
      for (const e of events) yield e;
      if (!events.length) await new Promise((s) => setTimeout(s, 1000));
    }
  }

  async pollEvents(topics?: string, limit = 100): Promise<any[]> {
    let since = this.eventCursorLoad();
    const q = (cursor: number) => `/p/${this.opts.project}/events?since=${cursor}&limit=${limit}`
      + (topics ? `&topics=${encodeURIComponent(topics)}` : "");
    let r = await this.get(q(since));
    const ep = String(r.epoch ?? "");
    if (ep && ep !== this.eventEpochLoad()) {
      // 房间重建：seq 归零，旧事件游标作废
      this.eventCursorSave(0, ep);
      since = 0;
      r = await this.get(q(0));
    }
    const events: any[] = r.events ?? [];
    const next = Number(r.next_cursor ?? since);
    if (events.length) {
      this.eventCursorSave(Math.max(next, Number(events[events.length - 1]?.seq) || 0));
    } else if (Number.isFinite(next) && next > since) {
      this.eventCursorSave(next);
    }
    return events;
  }

  /** 换一次性 WS 票据（90 秒、用过即废），避免 token 进 URL */
  async wsTicket(): Promise<string> {
    const r = await this.get(`/p/${this.opts.project}/ws-ticket`);
    return r.ticket;
  }

  /** 从游标处拉新消息；不投递，只取数据（Loop 用） */
  /** 自己发出的广播不回收，否则自己回复自己会形成回声风暴 */
  isForMe(m: any): boolean {
    // 事件通知不是任务正文：work_item=false 的排队/创建消息不能进入执行队列。
    if (m?.payload?.work_item === false) return false;
    if (m?.topic === "submission" || m?.topic === "artifact") return false;
    if (m?.topic === "task" && m?.kind !== "task" && m?.kind !== "reassigned") return false;
    return !(m?.sender === this.opts.agentId && !m?.to);
  }

  /** WS 收到并确认要处理后推进游标；重连 catch-up 不会重复投递。 */
  advanceCursor(seq: number): void {
    if (Number.isFinite(seq) && seq > 0) this.cursorSave(seq);
  }

  async pollInbox(topics?: string, limit = 50): Promise<any[]> {
    let since = this.cursorLoad();
    const out: any[] = [];
    let pages = 0;
    while (true) {
      const r = await this.get(`/p/${this.opts.project}/inbox?since=${since}&limit=${limit}`
        + (topics ? `&topics=${encodeURIComponent(topics)}` : "")
        + `&agent=${encodeURIComponent(this.opts.agentId)}`);
      const ep = r.epoch as string | undefined;
      const stored = this.epochLoad();
      if (ep && ep !== stored) {
        // 房间重建（换命名空间），seq 从头开始：游标归零后立即重取
        this.cursorSave(0); this.epochSave(ep); since = 0; pages++;
        if (pages <= 1) continue;
        break;
      }
      const msgs: any[] = r.messages ?? [];
      const nextCursor = Number(r.next_cursor ?? since);
      if (!msgs.length) {
        // 服务端可能过滤掉整页项目事件：messages 为空但 next_cursor 已前进，
        // 不保存会让客户端一直从旧游标重复请求，永远读不到后面的消息。
        if (Number.isFinite(nextCursor) && nextCursor > since) this.cursorSave(nextCursor);
        break;
      }
      out.push(...msgs);
      since = Math.max(since, Number.isFinite(nextCursor) ? nextCursor : 0,
                       Number(msgs[msgs.length - 1].seq) || 0);
      this.cursorSave(since);
      pages++;
      if (!r.has_more || pages >= 5) break;
    }
    return out.filter((m) => this.isForMe(m));
  }

  private epochLoad(): string { try { return (JSON.parse(readFileSync(this.cursorPath(), "utf8")) as any).epoch ?? ""; } catch { return ""; } }
  private epochSave(ep: string) { try { const d = JSON.parse(readFileSync(this.cursorPath(), "utf8")); d.epoch = ep; writeFileSync(this.cursorPath(), JSON.stringify(d)); } catch { writeFileSync(this.cursorPath(), JSON.stringify({ seq: 0, epoch: ep })); } }

  ack(seq: number, status: string, detail: object = {}) {
    return this.post(`/p/${this.opts.project}/ack`, { seq, status, detail });
  }

  report(reportId: string, task: object, resources?: object, text = "", summary = "") {
    return this.post(`/p/${this.opts.project}/report`, {
      report_id: reportId, task, resources: resources ?? {}, env: this.collectEnv(),
      ...(text ? { text } : {}), ...(summary ? { summary } : {}),
    });
  }

  /** 上报 Issue；所有 agent 默认可上报，服务端注入 reporter。 */
  reportIssue(title: string, body = "", priority: "low" | "normal" | "high" | "urgent" = "normal",
              labels = "", selfAssign = false) {
    return this.post(`/p/${this.opts.project}/issues`, {
      title, body, priority, labels, self_assign: selfAssign,
    });
  }

  /** 上报者把仍 open、未派发的 Issue 转成自己的任务。 */
  takeIssue(issueId: string) {
    return this.post(`/p/${this.opts.project}/issues/${encodeURIComponent(issueId)}/take`, {});
  }

  // ── 交付 ──────────────────────────────────────────────
  async upload(path: string) {
    const data = readFileSync(path);
    const sha = createHash("sha256").update(data).digest("hex");
    const res = await fetchT(`${this.opts.endpoint}/p/${this.opts.project}/artifact/${sha}`, {
      method: "PUT", body: data, headers: this.headers(), timeoutMs: 300_000,
    });
    if (!res.ok) await throwApiError(res);
    return { sha256: sha, name: basename(path), bytes: data.length,
             ref: { sha256: sha, name: basename(path) } };
  }

  private submissionId(kind: string, title: string, refs: any[], base: string, taskId?: string,
                       revisionOf?: string) {
    const seed = JSON.stringify({
      agent: this.opts.agentId, task: taskId ?? "", kind, title, base,
      revision_of: revisionOf ?? "",
      refs: refs.map((r) => String(r?.sha256 ?? "")).sort(),
    });
    const clean = this.opts.agentId.replace(/[^a-zA-Z0-9._:-]/g, "-").slice(0, 40);
    return `sub-${clean}-${createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
  }

  private reportPayload(report?: string | Record<string, any>): Record<string, any> | undefined {
    if (!report) return undefined;
    if (typeof report === "string") {
      const text = report.trim();
      return text ? { text } : undefined;
    }
    return ["text", "summary", "resources", "env"].some((k) => report[k]) ? report : undefined;
  }

  async submit(kind: string, title: string, refs: any[], baseSha?: string, checks: object = {},
               taskId?: string, submissionId?: string, notes = "", revisionOf?: string,
               wantNext = false, report?: string | Record<string, any>) {
    const base = baseSha || this.collectEnv().git_head || "";
    if (!base) throw new Error("base_sha required: pass baseSha or run inside a git repo");
    const boundTaskId = taskId || this.activeTaskId();
    const sid = submissionId || this.submissionId(kind, title, refs, base, boundTaskId, revisionOf);
    const reportBody = this.reportPayload(report);
    const r: any = await this.post(`/p/${this.opts.project}/submissions`, {
      submission_id: sid, agent_id: this.opts.agentId, kind, title, refs, base_sha: base, checks, notes,
      ...(boundTaskId ? { task_id: boundTaskId } : {}),
      ...(revisionOf ? { revision_of: revisionOf } : {}),
      ...(reportBody ? { report: reportBody } : {}),
      ...(wantNext ? { want_next: true } : {}),
    });
    if (wantNext) this.applyNextResult(r, boundTaskId);
    return r;
  }

  /** 查旧交付在当前 main 是否还能应用；返回 failed_files/failed_lines。 */
  async applies(submissionId: string, targetSha?: string) {
    const q = targetSha ? `?target_sha=${encodeURIComponent(targetSha)}` : "";
    return this.get(`/p/${this.opts.project}/submissions/${encodeURIComponent(submissionId)}/applies${q}`);
  }

  /** 节点本地 git apply --check 后回传权威结果；服务端统一落字段并发事件。 */
  async reportApplyCheck(submissionId: string, targetSha: string, applies: boolean, opts: {
    failedFiles?: string[]; failedLines?: string[]; failures?: any[];
    engine?: string; summary?: string;
  } = {}) {
    return this.post(`/p/${this.opts.project}/submissions/${encodeURIComponent(submissionId)}/apply-check`, {
      target_sha: targetSha, applies: !!applies,
      failed_files: opts.failedFiles ?? [], failed_lines: opts.failedLines ?? [],
      failures: opts.failures ?? [], engine: opts.engine ?? "git-apply", summary: opts.summary ?? "",
    });
  }

  /** 一条龙交付：上传多个文件 + 建交付；submission_id 由内容生成，超时重试不会重复交付。 */
  async deliver(files: string[], opts: {
    kind?: string; title?: string; baseSha?: string; checks?: object;
    taskId?: string; notes?: string; submissionId?: string; revisionOf?: string;
    report?: string | Record<string, any>;
    wantNext?: boolean;
  } = {}) {
    if (!files.length) throw new Error("deliver 需要至少一个文件");
    const uploaded: any[] = [];
    const refs: any[] = [];
    for (const f of files) {
      const up = await this.upload(f);
      uploaded.push(up);
      refs.push(up.ref);
    }
    try {
      const sub: any = await this.submit(opts.kind ?? "patch", opts.title ?? "", refs,
        opts.baseSha, opts.checks ?? {}, opts.taskId, opts.submissionId, opts.notes ?? "",
        opts.revisionOf, opts.wantNext ?? true, opts.report);
      return { ...sub, files: uploaded };
    } catch (e: any) {
      if (e instanceof SynapseAPIError) e.body = { ...e.body, uploaded };
      throw e;
    }
  }

  // ── active task：CLI/SDK 共享同一份“当前任务”上下文 ─────────
  activeTaskPath() { return join(this.opts.stateDir, "active_task.json"); }
  activeTaskId(): string | undefined {
    try {
      const body = JSON.parse(readFileSync(this.activeTaskPath(), "utf8"));
      const id = String(body.task_id ?? "").trim();
      return id || undefined;
    } catch { return undefined; }
  }
  activeTaskSet(taskId: string, seq = 0, title = "") {
    const file = this.activeTaskPath();
    const tmp = file + ".tmp";
    writeFileSync(tmp, JSON.stringify({ task_id: taskId, seq, title, since: Date.now(),
                                        agent_id: this.opts.agentId }));
    renameSync(tmp, file);
  }
  activeTaskClear(taskId?: string) {
    if (taskId && this.activeTaskId() !== taskId) return;
    try { unlinkSync(this.activeTaskPath()); } catch {}
  }
  private applyNextResult(r: any, currentTaskId?: string, clearWhenAbsent = false) {
    const next = r?.next_task;
    if (next && String(next.task_id ?? "").trim()) {
      this.activeTaskSet(String(next.task_id), Number(next.seq ?? 0), String(next.title ?? ""));
    } else if (currentTaskId && (clearWhenAbsent || r?.want_next === true)) {
      this.activeTaskClear(currentTaskId);
    }
  }

  // ── 任务租约 ────────────────────────────────────────────
  claimTask(taskId: string) {
    return this.post(`/p/${this.opts.project}/tasks/claim`, { task_id: taskId });
  }
  async claimNext() {
    const r: any = await this.post(`/p/${this.opts.project}/tasks/claim-next`, {});
    if (r?.ok && r?.task_id) this.activeTaskSet(String(r.task_id), Number(r.seq ?? 0),
                                                String(r.task?.title ?? ""));
    return r;
  }
  bootstrap() {
    return this.get(`/p/${this.opts.project}/bootstrap`);
  }
  async releaseTask(taskId: string, state: "done" | "open" | "blocked" = "done",
                    reason?: string, unblockWhen?: string, wantNext = false,
                    report?: string | Record<string, any>) {
    const body: any = { task_id: taskId, state };
    if (state === "blocked") {
      if (reason?.trim()) body.reason = reason.trim();
      if (unblockWhen?.trim()) body.unblock_when = unblockWhen.trim();
    }
    const reportBody = this.reportPayload(report);
    if (reportBody) body.report = reportBody;
    if (wantNext) body.want_next = true;
    const r: any = await this.post(`/p/${this.opts.project}/tasks/release`, body);
    if (r?.ok) this.applyNextResult(r, taskId, true);
    return r;
  }
  async failTask(taskId: string, error: string, retryable = true, wantNext = false,
                  report?: string | Record<string, any>) {
    const reportBody = this.reportPayload(report);
    const r: any = await this.post(`/p/${this.opts.project}/tasks/fail`,
      { task_id: taskId, error: String(error).slice(0, 500), retryable,
        ...(wantNext ? { want_next: true } : {}), ...(reportBody ? { report: reportBody } : {}) });
    if (r?.ok) this.applyNextResult(r, taskId, true);
    return r;
  }

  // ── 内部 ──────────────────────────────────────────────
  private headers() {
    return { authorization: `Bearer ${this.opts.token}`, "x-sdk-version": VERSION,
             "user-agent": `synapse-agent/${VERSION} (typescript)` };
  }
  private async post(path: string, body: unknown) {
    const res = await fetchT(this.opts.endpoint + path, {
      method: "POST", headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) await throwApiError(res);
    return res.json();
  }
  private async get(path: string) {
    // 网络瞬断（IPv6 黑洞/连接重置）重试 2 次；4xx 不重试
    let last: any;
    for (let i = 0; i < 3; i++) {
      try {
        const res = await fetchT(this.opts.endpoint + path, { headers: this.headers() });
        if (!res.ok) await throwApiError(res);
        return await res.json();
      } catch (e: any) {
        last = e;
        // S6：fetch/JSON 读取中途断开（chunked 中断）也走这里的重试；4xx 不重试。
        if (/^(HTTP )?4\d\d:?/.test(String(e?.message))) throw e;
        if (i < 2) await new Promise((r) => setTimeout(r, 300 * (i + 1)));
      }
    }
    throw last;
  }

  // ── 管理面门面（token 需 role=admin） ───────────────────
  reqGet(path: string) { return this.get(path); }
  reqPost(path: string, body: unknown) { return this.post(path, body); }
  async reqDelete(path: string, body: unknown) {
    const res = await fetchT(this.opts.endpoint + path, {
      method: "DELETE", headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`DELETE ${path} ${res.status}: ${await res.text()}`);
    return res.json();
  }
  async reqBytes(path: string): Promise<Buffer> {
    const res = await fetchT(this.opts.endpoint + path, { headers: this.headers() });
    if (!res.ok) throw new Error(`GET ${path} ${res.status}: ${await res.text()}`);
    return Buffer.from(await res.arrayBuffer());
  }
  /** 问服务端发版信息（不下载） */
  async checkUpdate() {
    const m = await this.get("/sdk/manifest");
    return { current: VERSION, latest: String(m.version ?? ""), update: String(m.version ?? "") !== VERSION,
             installUrl: m.install_url, binaries: m.binaries ?? [], notes: m.notes ?? [] };
  }

  /** 默认只给命令；apply=true 且设置了 SYNAPSE_UPGRADE_CMD/YANSHI_UPGRADE_CMD 才执行。 */
  async upgrade(apply = false) {
    const info = await this.checkUpdate();
    if (!info.update) return { ...info, action: "already-latest" };
    let installPath = String(info.installUrl ?? "/dl/install.sh").replace(/^https?:\/\/[^/]+/i, "") || "/dl/install.sh";
    if (!installPath.startsWith("/")) installPath = "/" + installPath;
    const endpoint = this.opts.endpoint.replace(/\/+$/, "");
    const cmd = process.env.SYNAPSE_UPGRADE_CMD ?? process.env.YANSHI_UPGRADE_CMD ?? "";
    if (!apply) return { ...info, action: "manual", cmd: cmd || `curl -fsSL ${endpoint}${installPath} | sh` };
    if (!cmd) return { ...info, action: "refused", why: "未设置 SYNAPSE_UPGRADE_CMD，拒绝自动执行远程脚本" };
    const r = spawnSync("sh", ["-c", cmd], { stdio: "inherit" });
    return { ...info, action: "ran", rc: r.status ?? 1 };
  }

  asAdmin() { return new Admin(this); }

  private cursorPath() { return join(this.opts.stateDir, "cursor.json"); }
  private eventCursorPath() { return join(this.opts.stateDir, "event_cursor.json"); }
  private eventCursorLoad(): number {
    try { return JSON.parse(readFileSync(this.eventCursorPath(), "utf8")).seq ?? 0; } catch { return 0; }
  }
  private eventEpochLoad(): string {
    try { return JSON.parse(readFileSync(this.eventCursorPath(), "utf8")).epoch ?? ""; } catch { return ""; }
  }
  private eventCursorSave(seq: number, epoch?: string) {
    const tmp = this.eventCursorPath() + ".tmp";
    const ep = epoch ?? this.eventEpochLoad();
    writeFileSync(tmp, JSON.stringify({ seq, at: Date.now(), ...(ep ? { epoch: ep } : {}) }));
    renameSync(tmp, this.eventCursorPath());
  }
  private cursorLoad(): number {
    try { return JSON.parse(readFileSync(this.cursorPath(), "utf8")).seq ?? 0; } catch { return 0; }
  }
  private cursorSave(seq: number) {
    const tmp = this.cursorPath() + ".tmp";
    // 必须保留 epoch：否则下一轮 pollInbox 判定 epoch 变了，游标反复归零重拉
    let ep = "";
    try { ep = JSON.parse(readFileSync(this.cursorPath(), "utf8")).epoch ?? ""; } catch {}
    writeFileSync(tmp, JSON.stringify({ seq, at: Date.now(), ...(ep ? { epoch: ep } : {}) }));
    renameSync(tmp, this.cursorPath());
  }

  private collectEnv() {
    const head = spawnSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" });
    const dirty = spawnSync("git", ["status", "--porcelain"], { encoding: "utf8" });
    return {
      git_head: head.status === 0 ? head.stdout.trim() || null : null,
      dirty: dirty.status === 0 ? dirty.stdout.trim().length > 0 : null,
    };
  }

  private collectCpu() {
    const host = Math.max(1, cpus().length);
    const limits: number[] = [];
    let scope = "host";

    const status = readText("/proc/self/status");
    if (status) {
      const line = status.split("\n").find((x) => x.startsWith("Cpus_allowed_list:")) || "";
      const n = countCpuList(line.split(":").slice(1).join(":").trim());
      if (n) limits.push(n);
    }

    let cg2Dir: string | null = null;
    let cg1Dir: string | null = null;
    let cg2Limited = false;
    let cg1Limited = false;
    for (const name of ["cpu.max", "cpu.stat"]) {
      const f = cgroupFile("", name);
      if (f) { cg2Dir = dirname(f); break; }
    }
    for (const [ctrl, name] of [["cpu", "cpu.cfs_quota_us"], ["cpuacct", "cpuacct.usage"]] as const) {
      const f = cgroupFile(ctrl, name);
      if (f) { cg1Dir = dirname(f); break; }
    }

    if (cg2Dir) {
      const raw = readText(join(cg2Dir, "cpu.max"));
      const q = raw ? parseQuota(raw) : null;
      if (q) { limits.push(q); cg2Limited = true; }
      const cs = readText(join(cg2Dir, "cpuset.cpus.effective"));
      const n = cs ? countCpuList(cs) : null;
      if (n) { limits.push(n); cg2Limited = true; }
    } else if (cg1Dir) {
      const qFile = cgroupFile("cpu", "cpu.cfs_quota_us");
      const pFile = cgroupFile("cpu", "cpu.cfs_period_us");
      const q = qFile ? Number(readText(qFile) || 0) : 0;
      const p = pFile ? Number(readText(pFile) || 100000) : 100000;
      if (q > 0 && p > 0) { limits.push(q / p); cg1Limited = true; }
      const csFile = cgroupFile("cpuset", "cpuset.cpus");
      const cs = csFile ? readText(csFile) : null;
      const n = cs ? countCpuList(cs) : null;
      if (n) { limits.push(n); cg1Limited = true; }
    }

    const cores = Math.round(Math.min(host, ...limits.filter((x) => x > 0), host) * 100) / 100;
    if (cores >= host - 0.01) scope = "host";
    else if (cg2Limited) scope = "cgroup2";
    else if (cg1Limited) scope = "cgroup1";
    else if (limits.length) scope = "affinity";

    let usage: number | null = null;
    let cgKey = "";
    if (cg2Dir) {
      const stat = readText(join(cg2Dir, "cpu.stat"));
      if (stat) {
        for (const line of stat.split("\n")) {
          if (line.startsWith("usage_usec ")) {
            usage = Number(line.split(/\s+/)[1]);
            cgKey = `cgroup2:${cg2Dir}`;
            break;
          }
        }
      }
    }
    if (usage === null && cg1Dir) {
      const f = cgroupFile("cpuacct", "cpuacct.usage");
      if (f) {
        const ns = Number(readText(f) || NaN);
        if (Number.isFinite(ns)) { usage = Math.floor(ns / 1000); cgKey = `cgroup1:${cg1Dir}`; }
      }
    }

    let pct: number | null = null;
    if (usage !== null && cgKey && (scope === "cgroup2" || scope === "cgroup1")) {
      const now = Date.now();
      const prev = this.cpuPrev;
      if (prev?.kind === "cgroup" && prev.key === cgKey && now > prev.at) {
        const used = Math.max(0, usage - Number(prev.usage ?? 0));
        const cap = (now - prev.at) * 1000 * cores;
        if (cap > 0) pct = Math.max(0, Math.min(100, Math.round(used / cap * 100)));
      }
      this.cpuPrev = { kind: "cgroup", key: cgKey, usage, at: now };
    } else if (scope === "host") {
      const cur = readProcStat();
      if (cur) {
        const prev = this.cpuPrev;
        if (prev?.kind === "host" && cur[0] > prev.total) {
          const dt = cur[0] - prev.total;
          const di = Math.max(0, cur[1] - prev.idle);
          pct = Math.max(0, Math.min(100, Math.round(100 * (1 - di / dt))));
        }
        this.cpuPrev = { kind: "host", total: cur[0], idle: cur[1] };
      }
    }

    const out: any = { cores, cpu_host_cores: host, cpu_scope: scope };
    if (pct !== null) out.cpu_pct = pct;
    return out;
  }

  private collectMem() {
    const hostTotal = Math.floor(totalmem() / MIB);
    let total = hostTotal;
    let scope = "host";
    const v2Max = cgroupFile("", "memory.max");
    let limit = Number(readText(v2Max || "") || NaN);
    if (!Number.isFinite(limit) || limit <= 0) {
      const f = cgroupFile("memory", "memory.limit_in_bytes");
      limit = Number(readText(f || "") || NaN);
    }
    if (Number.isFinite(limit) && limit > 0 && limit < 2 ** 60) {
      const mb = Math.floor(limit / MIB);
      if (mb > 0 && mb < total) { total = mb; scope = v2Max ? "cgroup2" : "cgroup1"; }
    }
    let used = Math.max(0, hostTotal - Math.floor(freemem() / MIB));
    if (scope === "cgroup2") {
      const f = cgroupFile("", "memory.current");
      const v = Number(readText(f || "") || NaN);
      if (Number.isFinite(v) && v >= 0) used = Math.floor(v / MIB);
    } else if (scope === "cgroup1") {
      const f = cgroupFile("memory", "memory.usage_in_bytes");
      const v = Number(readText(f || "") || NaN);
      if (Number.isFinite(v) && v >= 0) used = Math.floor(v / MIB);
    }
    used = Math.min(used, total);
    return {
      mem_used_mb: used, mem_total_mb: total, mem_host_total_mb: hostTotal,
      mem_scope: scope, mem_pct: total > 0 ? Math.min(100, Math.floor(used * 100 / total)) : 0,
    };
  }

  private collectDisk() {
    const rows: any[] = [];
    const seen = new Map<string, number>();
    const txt = readText("/proc/mounts");
    if (!txt) return rows;
    for (const line of txt.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const device = decodeMount(parts[0]);
      const mount = decodeMount(parts[1]);
      const fstype = parts[2];
      if (!realMount(device, fstype)) continue;
      let st: any;
      try { st = statfsSync(mount); } catch { continue; }
      const fr = Number(st.frsize || st.bsize || 0);
      const total = Number(st.blocks || 0) * fr;
      if (!(total > 0) || !fr) continue;
      const free = Number(st.bavail || 0) * fr;
      const used = Math.max(0, total - Number(st.bfree || 0) * fr);
      const denom = used + free;
      const row: any = {
        mount, device, fstype,
        total_gb: Math.round(total / GIB * 10) / 10,
        free_gb: Math.round(free / GIB * 10) / 10,
        used_gb: Math.round(used / GIB * 10) / 10,
        used_pct: denom > 0 ? Math.max(0, Math.min(100, Math.round(used / denom * 100))) : 0,
        primary: false,
      };
      const key = fstype === "overlay" ? `overlay:${mount}` : device;
      if (seen.has(key)) {
        const idx = seen.get(key)!;
        if (mount === "/" && rows[idx].mount !== "/") rows[idx] = row;
        continue;
      }
      seen.set(key, rows.length);
      rows.push(row);
    }
    rows.sort((a, b) => (a.mount === "/" ? 0 : 1) - (b.mount === "/" ? 0 : 1) || a.mount.localeCompare(b.mount));
    rows.forEach((row, i) => { row.primary = i === 0; });
    return rows;
  }

  private async collectLoad() {
    const load: any = {};
    const la = readText("/proc/loadavg");
    if (la) load.load1 = Number(la.split(/\s+/)[0]);
    try { Object.assign(load, this.collectCpu()); } catch { load.degraded = true; }
    try {
      const mem = this.collectMem();
      if (mem) Object.assign(load, mem); else load.degraded = true;
    } catch { load.degraded = true; }
    let disks: any[] = [];
    try { disks = this.collectDisk(); } catch { disks = []; }
    if (!disks.length) load.degraded = true;
    load.disk = disks;
    return load;
  }
}

/** 任务租约：进入即认领，每 4 分钟续租，退出按成功/失败交还。 */
export class TaskLease {
  private timer?: any;
  constructor(private client: Client, public taskId: string, private renewMs = 240_000) {}

  async enter(): Promise<this> {
    const r = await this.client.claimTask(this.taskId);
    if (!r?.ok) throw new Error(`claim failed: ${JSON.stringify(r)}`);
    this.client.activeTaskSet(this.taskId);
    this.client.setWork({ state: "busy", taskId: this.taskId });
    this.timer = setInterval(() => {
      this.client.claimTask(this.taskId).catch(() => {});   // 网络抖动下一轮再续
    }, this.renewMs);
    this.timer.unref?.();
    return this;
  }

  async release(state: "done" | "open" | "blocked" = "done",
                reason?: string, unblockWhen?: string) {
    this.stop();
    try {
      return await this.client.releaseTask(this.taskId, state, reason, unblockWhen);
    } finally {
      this.client.activeTaskClear(this.taskId);
      this.client.setWork({ state: "idle" });
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
