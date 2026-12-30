import { continueDirective, withTaskExecutionRule } from "./directive";
import { Env, IDLE_AFTER_DEFAULT_S, IDLE_DEFAULT_MESSAGE, IDLE_FOLLOWUP_DEFAULT_S } from "./types";
import CONSOLE_HTML from "../../admin/index.html";
import { ACTIVE_TASK_LIMIT } from "./project-room";
import { AGENT_CAPABILITIES, AGENT_SKILL_BODY } from "./skill";
export { ProjectRoom } from "./project-room";
const AGENT_SCOPES = ["poll", "ack", "report", "heartbeat", "publish", "tasks.claim", "tasks.release", "tasks.read", "issues.read", "issues.report", "artifact.write", "submissions.read", "submissions.create"];
const ADMIN_SCOPES = ["admin", ...AGENT_SCOPES, "artifact.read"];
const ALL_SCOPES = new Set([...ADMIN_SCOPES, ...AGENT_SCOPES]);
const OBSERVER_SCOPES = ["poll", "heartbeat", "tasks.read", "issues.read", "submissions.read"];
const BUILD_TAG = "perf-hardened-20261215c";
const SDK_VERSION = "0.7.3";
function randomHex(n: number): string { return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join(""); }
const _isoCache = new Map<string, { exp: number; val: any }>();
const _shaCache = new Map<string, string>();
async function sha256Cached(s: string): Promise<string> {
  const hit = _shaCache.get(s);
  if (hit) return hit;
  const h = await sha256(s);
  if (_shaCache.size > 256) _shaCache.clear();
  _shaCache.set(s, h);
  return h;
}
async function isoCached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> { const now = Date.now();
  const hit = _isoCache.get(key);
  if (hit && hit.exp > now) return hit.val as T; const val = await load();
  if (_isoCache.size > 512) _isoCache.clear(); _isoCache.set(key, { exp: now + ttlMs, val }); return val; }
function isoInvalidate(prefix: string) { for (const k of _isoCache.keys()) if (k.startsWith(prefix)) _isoCache.delete(k); }
async function submissionCountsForTasks(env: Env, project: string, taskIds: string[]) {
  const pending = new Map<string, number>();
  const collected = new Map<string, { n: number; oldest: number }>();
  // 脚本显式 full/大页时退回原来的项目级聚合，避免为几千条任务顺序发几十次 D1 查询。
  if (taskIds.length > 500) {
    const counts = await env.DB.prepare(
      `SELECT task_id, COUNT(*) AS n FROM submissions
        WHERE project = ? AND task_id IS NOT NULL AND state != 'archived'
          AND review_state IN ('pending', 'accepted')
        GROUP BY task_id`
    ).bind(project).all<any>().catch(() => ({ results: [] }));
    for (const row of counts.results ?? []) pending.set(String(row.task_id ?? ""), Number(row.n ?? 0));
    const cols = await env.DB.prepare(
      `SELECT task_id, COUNT(*) AS n, MIN(updated_at) AS oldest FROM submissions
        WHERE project = ? AND task_id IS NOT NULL AND state = 'collected'
        GROUP BY task_id`
    ).bind(project).all<any>().catch(() => ({ results: [] }));
    for (const row of cols.results ?? []) collected.set(String(row.task_id ?? ""), { n: Number(row.n ?? 0), oldest: Number(row.oldest ?? 0) || 0 });
    return { pending, collected };
  }
  for (let i = 0; i < taskIds.length; i += 50) {
    const chunk = taskIds.slice(i, i + 50).filter(Boolean);
    if (!chunk.length) continue;
    const placeholders = chunk.map(() => "?").join(",");
    const q = await env.DB.prepare(
      `SELECT task_id,
              SUM(CASE WHEN state != 'archived' AND review_state IN ('pending', 'accepted') THEN 1 ELSE 0 END) AS pending_review,
              SUM(CASE WHEN state = 'collected' THEN 1 ELSE 0 END) AS collected,
              MIN(CASE WHEN state = 'collected' THEN updated_at END) AS oldest
         FROM submissions
        WHERE project = ? AND task_id IN (${placeholders})
        GROUP BY task_id`
    ).bind(project, ...chunk).all<any>().catch(() => ({ results: [] }));
    for (const row of q.results ?? []) {
      const id = String(row.task_id ?? "");
      if (!id) continue;
      pending.set(id, Number(row.pending_review ?? 0));
      collected.set(id, { n: Number(row.collected ?? 0), oldest: Number(row.oldest ?? 0) || 0 });
    }
  }
  return { pending, collected };
}
export default { async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> { const res = await this.handleRequest(req, env, ctx);
    try { ctx.waitUntil(recordApiError(env, req, res).catch(() => {})); } catch {  }
    return res; }, async handleRequest(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> { const url = new URL(req.url); const path = url.pathname;
    if (path === "/") return html(LANDING);
    if (path === "/skill") return skillResponse(req);
    if (path === "/capabilities") return capabilitiesResponse();
    if (path === "/manifest.webmanifest")
      return new Response(MANIFEST, { headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=3600" } });
    if (path === "/auth/whoami") { const jwt = req.headers.get("cf-access-jwt-assertion") ?? ""; const out: any = { access_jwt: !!jwt };
      if (jwt) { try { const [, p2] = jwt.split("."); const pl = JSON.parse(new TextDecoder().decode(b64urlToBytes(p2)));
          out.aud = pl.aud; out.iss = pl.iss; out.email = pl.email; out.exp_ok = pl.exp * 1000 > Date.now(); out.verified = !!(await verifyAccessJwt(req, env));
        } catch { out.decode_error = "invalid_assertion"; } }
      out.session = !!(await readSession(req, env)); out.ok = out.verified || out.session; return json(out); }
    if (path === "/sw.js")
      return new Response(SW_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
    if (path.startsWith("/console/admin/")) { const u2 = new URL(req.url); u2.pathname = path.slice("/console".length);
      try { return await admin(req, env, u2); } catch (e) { console.warn("console admin route failed", e); return dbUnavailable(); } }
    if (path === "/console/debug") { const via = await verifyAccessJwt(req, env); const cookieId = await accessIdentityFromCookie(req); const identity = via?.email ?? cookieId;
      if (identity && !adminEmailAllowed(env, identity))
        return new Response(JSON.stringify({ error: "admin_required" }), { status: 403, headers: { "content-type": "application/json", ...SEC_HEADERS }, });
      const names = [...req.headers.keys()].filter((k) => k.toLowerCase().startsWith("cf-")).sort(); const jwt = req.headers.get("cf-access-jwt-assertion") ?? "";
      const email = req.headers.get("cf-access-authenticated-user-email") ?? ""; const body: any = { host: req.headers.get("host"), access_headers: names, jwt_present: !!jwt,
        email_present: !!email, verified: jwt ? !!(await verifyAccessJwt(req, env)) : false,
        cookie_names: (req.headers.get("cookie") ?? "").split(";").map((x) => x.split("=")[0].trim()).filter(Boolean),
        session: !!(await readSession(req, env)), cookie_identity: await accessIdentityFromCookie(req), }; return new Response(JSON.stringify(body, null, 2), {
        status: jwt || email ? 200 : 401, headers: { "content-type": "application/json", ...SEC_HEADERS }, }); }
    if (path === "/console/ws") { if ((req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") return err(426, "upgrade_required");
      const via = await verifyAccessJwt(req, env); const cookieId = await accessIdentityFromCookie(req); const sess = await readSession(req, env);
      if (!sess && !via && !cookieId) return err(401, "unauthorized"); const email = via?.email ?? cookieId ?? (sess?.includes("@") ? sess : "");
      if (email && !adminEmailAllowed(env, email)) return err(403, "admin_required"); const project = new URL(req.url).searchParams.get("project") ?? "";
      const row = await env.DB.prepare("SELECT status FROM projects WHERE project = ?").bind(project).first<any>();
      if (!row || row.status !== "active") return err(403, "project_unavailable"); const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project));
      return stub.fetch(new Request("https://do/ws", { headers: { upgrade: "websocket", "x-agent-id": "admin-panel", "x-role": "admin" }, })); }
    if (path === "/console/whoami") { const via = await verifyAccessJwt(req, env); const cookieId = await accessIdentityFromCookie(req);
      if (!via && !cookieId) return new Response(JSON.stringify({ ok: false, via: null }), { status: 401, headers: { "content-type": "application/json", ...SEC_HEADERS }, });
      const who = via?.email ?? cookieId ?? "access";
      if (!adminEmailAllowed(env, who)) return new Response(JSON.stringify({ ok: false, error: "admin_required" }), { status: 403, headers: { "content-type": "application/json", ...SEC_HEADERS },
      });
      if (!env.SESSION_SECRET) return err(503, "session_secret_missing"); const cookie = await makeSession(who, env.SESSION_SECRET, await sessEpoch(env));
      return new Response(JSON.stringify({ ok: true, via: "access", email: who }), { headers: { "content-type": "application/json", "set-cookie": cookie, ...SEC_HEADERS }, }); }
    if (path === "/console" || path === "/console/") { const viaAccess = await verifyAccessJwt(req, env); const accessEmail = req.headers.get("cf-access-authenticated-user-email") ?? "";
      const cookieId = await accessIdentityFromCookie(req); const identity = viaAccess?.email ?? cookieId;
      if (identity && !adminEmailAllowed(env, identity))
        return new Response(GATE_HTML, { status: 403, headers: secHeaders("text/html; charset=utf-8") }); const sessionWho = identity ? "" : await readSession(req, env);
      if (!identity && sessionWho?.includes("@") && !adminEmailAllowed(env, sessionWho))
        return new Response(GATE_HTML, { status: 403, headers: secHeaders("text/html; charset=utf-8") }); const sess = identity ?? sessionWho;
      if (!sess) return new Response(GATE_HTML, { status: 401, headers: secHeaders("text/html; charset=utf-8") });
      if (identity && !env.SESSION_SECRET) return err(503, "session_secret_missing"); const cookie = identity ? await makeSession(identity, env.SESSION_SECRET, await sessEpoch(env)) : null;
      const headers: Record<string, string> = { ...secHeaders("text/html; charset=utf-8"), "cache-control": "no-store, must-revalidate" };
      if (cookie) headers["set-cookie"] = cookie; return new Response(CONSOLE_HTML, { headers }); }
    if ((path === "/auth/login" || path === "/admin/login") && req.method === "POST") { const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
      let g: Awaited<ReturnType<typeof globalCheck>>; let gate: Awaited<ReturnType<typeof guardCheck>>;
      try { g = await globalCheck(env); gate = await guardCheck(ip, env); } catch (e) { console.warn("login guard db unavailable", e); return dbUnavailable(); }
      if (g.blocked) { return new Response(JSON.stringify({ error: "too_many_attempts", retry_after_s: g.retry }), {
          status: 429, headers: { "content-type": "application/json", "retry-after": String(g.retry), ...SEC_HEADERS }, }); }
      if (gate.blocked) { return new Response(JSON.stringify({ error: gate.permanent ? "ip_blocked" : "too_many_attempts", retry_after_s: gate.retry }), {
          status: 429, headers: { "content-type": "application/json", "retry-after": String(gate.retry), ...SEC_HEADERS }, }); }
      const b: any = await req.json().catch(() => ({})); const raw = String(b.token ?? "").trim();
      if (!raw) { await guardFail(ip, env).catch(() => {}); await globalFail(env).catch(() => {}); return err(401, "bad_credentials"); }
      const sha = await sha256(raw); let row: any;
      try { row = await env.DB.prepare(
          `SELECT agent_id FROM agents WHERE token_sha = ? AND role = 'admin' AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > ?)`
        ).bind(sha, Date.now()).first<any>(); } catch (e) { console.warn("login token lookup failed", e); return dbUnavailable(); }
      if (!row) { await guardFail(ip, env).catch(() => {}); await globalFail(env).catch(() => {}); return err(401, "bad_credentials"); }
      await guardReset(ip, env).catch(() => {});
      if (!env.SESSION_SECRET) return err(503, "session_secret_missing"); const cookie = await makeSession(row.agent_id, env.SESSION_SECRET, await sessEpoch(env));
      return new Response(JSON.stringify({ ok: true, agent: row.agent_id }), { headers: { "content-type": "application/json", "set-cookie": cookie, ...SEC_HEADERS }, }); }
    if (path.startsWith("/admin/")) { try { return await admin(req, env, url); } catch (e) { console.warn("admin route failed", e); return dbUnavailable(); } }
    if (path.startsWith("/x/admin/")) { const u2 = new URL(url.toString()); u2.pathname = path.replace(/^\/x\/admin/, "/admin");
      try { return await admin(req, env, u2); } catch (e) { console.warn("x-admin route failed", e); return dbUnavailable(); } }
    if (path === "/dl" || path === "/dl/index") { const list = (await env.BLOBS.list({ prefix: "bin/" })).objects.map((o) => ({
        name: o.key.replace(/^bin\//, ""), size: o.size, url: `/dl/${o.key.replace(/^bin\//, "")}`, sha256: (o.customMetadata as any)?.sha256 ?? null, }));
      return Response.json({ binaries: list }); }
    if (path.startsWith("/dl/")) { const name = path.slice(4);
      if (!/^[a-z0-9._-]+$/i.test(name)) return err(400, "bad_name"); const obj = await env.BLOBS.get(`bin/${name}`);
      if (!obj) return err(404, "not_found"); let shaMeta = String((obj as any).customMetadata?.sha256 ?? ""); let body: Uint8Array | null = null;
      if (!shaMeta && !name.endsWith(".sha256")) { try { const buf = new Uint8Array(await obj.arrayBuffer()); body = buf; shaMeta = await sha256Bytes(buf);
          await env.BLOBS.put(`bin/${name}`, buf, { customMetadata: { sha256: shaMeta } }); } catch { shaMeta = ""; } }
      return new Response(req.method === "HEAD" ? null : (body ?? obj.body), { headers: { "content-type": "application/octet-stream", "content-length": String(obj.size),
          "content-disposition": `attachment; filename="${name}"`, "x-sha256": shaMeta,...SEC_HEADERS, }, }); }
    if (path === "/sdk/manifest") { const x64Key = "bin/synapse-agent-x86_64-linux-musl"; const arm64Key = "bin/synapse-agent-aarch64-linux-musl"; const x64GnuKey = "bin/synapse-agent-x86_64-linux-gnu"; const arm64GnuKey = "bin/synapse-agent-aarch64-linux-gnu";
      const winX64Key = "bin/synapse-agent-x86_64-windows-msvc.exe"; const macX64Key = "bin/synapse-agent-x86_64-apple-darwin"; const macArm64Key = "bin/synapse-agent-aarch64-apple-darwin";
      const [shaX64, shaArm64, shaX64Gnu, shaArm64Gnu, shaWinX64, shaMacX64, shaMacArm64] = await Promise.all([r2Sha(env, x64Key), r2Sha(env, arm64Key), r2Sha(env, x64GnuKey),
        r2Sha(env, arm64GnuKey), r2Sha(env, winX64Key), r2Sha(env, macX64Key), r2Sha(env, macArm64Key),]); const binaries: any[] = [];
      if (shaX64) binaries.push({ platform: "linux-x86_64", url: "/dl/synapse-agent-x86_64-linux-musl", sha256: shaX64 });
      if (shaArm64) binaries.push({ platform: "linux-aarch64", url: "/dl/synapse-agent-aarch64-linux-musl", sha256: shaArm64 });
      if (shaX64Gnu) binaries.push({ platform: "linux-x86_64-gnu", url: "/dl/synapse-agent-x86_64-linux-gnu", sha256: shaX64Gnu });
      if (shaArm64Gnu) binaries.push({ platform: "linux-aarch64-gnu", url: "/dl/synapse-agent-aarch64-linux-gnu", sha256: shaArm64Gnu });
      if (shaWinX64) binaries.push({ platform: "windows-x86_64", url: "/dl/synapse-agent-x86_64-windows-msvc.exe", sha256: shaWinX64 });
      if (shaMacX64) binaries.push({ platform: "darwin-x86_64", url: "/dl/synapse-agent-x86_64-apple-darwin", sha256: shaMacX64 });
      if (shaMacArm64) binaries.push({ platform: "darwin-aarch64", url: "/dl/synapse-agent-aarch64-apple-darwin", sha256: shaMacArm64 }); return json({ version: SDK_VERSION, install_url: "/dl/install.sh", binaries,
        notes: ["长连接优先，自动回退轮询", "SDK 回声过滤", "管理面 Admin 门面"], at: Date.now(), }); }
    if (path === "/ver")
      return json({ ...(await versionPayload()), at: Date.now() });
    if (path === "/p/enroll" || path.startsWith("/p/enroll/")) return enroll(req, env, url, path); const m = path.match(/^\/p\/([a-z0-9-]+)\/(.+)$/);
    if (!m) return err(404, "not_found"); const [, project, action] = m;
    if (action === "ws") return wsConnect(req, env, project, url);
    if (action === "ws-ticket" && req.method === "GET") return wsTicket(req, env, project);
    if (action === "wsstat" && req.method === "GET") { const auth = await authenticate(req, env, project);
      if (!auth.ok) return err(auth.status, auth.reason!); const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project));
      const r = await stub.fetch(new Request("https://do/wsstat", { headers: { "content-type": "application/json" } }));
      return new Response(r.body, { headers: { "content-type": "application/json", ...SEC_HEADERS } }); }
    if (action.startsWith("artifact/")) return artifact(req, env, project, action); const auth = await authenticate(req, env, project);
    if (!auth.ok) return err(auth.status, auth.reason!);
    if (action === "whoami" && req.method === "GET")
      return json({ agent_id: auth.agentId, project, role: auth.role, scopes: auth.scopes, server_version: { sdk: SDK_VERSION, build: BUILD_TAG } });
    if (action === "bootstrap" && req.method === "GET")
      return bootstrapPayload(env, project, auth);
    if (auth.role === "observer" && req.method !== "GET" && !action.startsWith("heartbeat"))
      return err(403, "observer_read_only");
    if (action === "send" || action === "messages") { const post = req.method === "POST"; return err(404, "wrong_endpoint", { action, method: req.method, hint: post
          ? "普通节点没有 /send 或 /messages POST 接口；/x/admin/.../send 是管理侧入口。节点给管理员发消息请用 POST /p/{project}/publish（scope publish），body 带 dedupe_key，to=admin。" : "消息历史是管理台接口；节点收消息用 GET /p/{project}/inbox?since=<cursor> 或 GET /p/{project}/events。", use: post ? { method: "POST", path: `/p/${project}/publish`, required_scope: "publish",
          body: { topic: "admin", kind: "notice", to: "admin", dedupe_key: "node-report-<unique>", payload: { title: "<title>", body: "<body>" } }, } : {
          method: "GET", path: `/p/${project}/inbox`, params: { since: "<cursor>" }, }, docs: "/skill#给管理员发消息", capabilities: "/capabilities", }); }
    const subRead = req.method === "GET" && (action === "submissions" || /^submissions\/[^/]+\/(bundle|applies|ci)$/.test(action)); const taskPoolRead = req.method === "GET" && action === "tasks";
    const taskInternal = /^(claim|claim-next|release|create|list|get|active-load|admin-close|admin-reclaim|admin-reassign|fail|submission-settled)$/; const taskDetailRead = req.method === "GET" && /^tasks\/[A-Za-z0-9._:-]{1,64}$/.test(action) && !taskInternal.test(action.slice(6));
    const taskTimelineRead = req.method === "GET" && /^tasks\/[A-Za-z0-9._:-]{1,64}\/timeline$/.test(action); const issuePoolRead = req.method === "GET" && action === "issues";
    const ciRead = req.method === "GET" && action === "ci"; const requiredScope = taskPoolRead || taskDetailRead || taskTimelineRead || ciRead ? "tasks.read"
      : issuePoolRead ? "issues.read" : subRead ? "submissions.read" : need(action);
    if (!requiredScope)
      return err(404, "unknown_action", { action, hint: "数据面没有这个 action；管理动作必须走 /x/admin/p/{project}/…。节点发消息用 POST /p/{project}/publish。", });
    if (!inScope(auth.scopes!, requiredScope))
      return err(403, `insufficient_scope: 需要 ${requiredScope}，当前 [${(auth.scopes || []).join(",")}]`, { required_scope: requiredScope, granted_scopes: auth.scopes ?? [],
          hint: `当前 token 缺少 ${requiredScope} scope。先 GET /p/${project}/whoami 核对 scopes，再找管理员换发/扩权；不要改用 /x/admin 绕过权限。` });
    if (auth.projectStatus === "paused" && req.method !== "GET") return err(423, "project_paused");
    if (auth.projectStatus === "archived" && req.method !== "GET") return err(423, "project_archived");
    const idlePassive = action.startsWith("heartbeat") || action.startsWith("ack") || action === "inbox" || action === "events" || action === "ws-ticket";
    if (auth.role !== "admin" && auth.agentId && !idlePassive) { const kind = taskPoolRead ? "task_list" : issuePoolRead ? "issue_list" : "activity";
      ctx.waitUntil(markIdleActivity(env, project, auth.agentId, kind)); }
    if (taskPoolRead && url.searchParams.get("mine") === "1")
      return listMyTasks(env, project, url, auth.agentId!);
    if (taskDetailRead)
      return getTaskForAgent(env, project, action.slice(6), auth.agentId!, auth.role === "admin");
    if (taskPoolRead) { if (String(url.searchParams.get("state") ?? "").toLowerCase() === "blocked")
        return listBlockedTasks(env, project, url); return listPublicTasks(env, project, url); }
    if (taskTimelineRead) { const id = action.slice("tasks/".length, -"/timeline".length);
      return getTaskTimelineForAgent(env, project, id, auth.agentId ?? "", auth.role === "admin"); }
    if (issuePoolRead) return listOpenIssues(env, project, url);
    if (ciRead) return projectCiStatus(env, project, url);
    if (action === "submissions" && req.method === "POST")
      return createSubmission(req, env, project, auth.agentId!, auth.role === "admin"); const subCi = req.method === "GET" && /^submissions\/[^/]+\/ci$/.test(action);
    if (subCi) { const id = decodeURIComponent(action.slice("submissions/".length, -"/ci".length));
      return submissionCiStatus(env, project, id, auth.agentId ?? "", auth.role === "admin"); }
    if (action === "submissions" && req.method === "GET")
      return listSubmissions(env, project, url, auth.role === "admin", auth.agentId ?? ""); const subBundle = action.match(/^submissions\/([^/]+)\/bundle$/);
    if (subBundle && req.method === "GET")
      return bundleSubmission(env, project, subBundle[1], auth.agentId ?? "", auth.role === "admin"); const subApplies = action.match(/^submissions\/([^/]+)\/applies$/);
    if (subApplies && req.method === "GET")
      return submissionApplies(env, project, subApplies[1], url, auth.agentId ?? "", auth.role === "admin"); const subApplyCheck = action.match(/^submissions\/([^/]+)\/apply-check$/);
    if (subApplyCheck && req.method === "POST")
      return recordSubmissionApply(req, env, project, subApplyCheck[1], auth.agentId ?? "", auth.role === "admin"); const subWithdraw = action.match(/^submissions\/([^/]+)\/withdraw$/);
    if (subWithdraw && req.method === "POST")
      return withdrawSubmission(env, project, subWithdraw[1], auth.agentId ?? "", auth.role === "admin");
    if (action === "receipt-template" && req.method === "GET")
      return receiptTemplate(project, url);
    if (action === "issues" && req.method === "POST")
      return createIssue(req, env, project, auth.agentId!); const issueTake = action.match(/^issues\/([A-Za-z0-9._:-]{1,128})\/take$/);
    if (issueTake && req.method === "POST")
      return takeIssue(req, env, project, auth.agentId!, issueTake[1]); const issueClaim = action.match(/^issues\/([A-Za-z0-9._:-]{1,128})\/claim$/);
    if (issueClaim && req.method === "POST")
      return takeIssue(req, env, project, auth.agentId!, issueClaim[1], false); const issueDetailRead = req.method === "GET" && /^issues\/[A-Za-z0-9._:-]{1,128}$/.test(action);
    if (issueDetailRead) { const r = await getIssueForAgent(env, project, action.slice("issues/".length)); return r; }
    let pubMaxPerMin = 0;
    if (["publish", "report"].includes(action) && req.method === "POST") { pubMaxPerMin = (await projectQuota(env, project)).maxMsgsPerMin; }
    const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project)); let doSearch = url.search;
    if (action === "inbox" || action === "events") { const scopes = auth.scopes ?? [];
      const adminView = auth.role === "admin" || scopes.includes("admin") || scopes.includes("*"); const q = new URLSearchParams(url.search);
      q.set("agent", adminView ? "*" : (auth.agentId ?? "")); q.set("event_role", auth.role === "observer" ? "observer" : adminView ? "admin" : "agent");
      q.set("project", project); doSearch = "?" + q.toString(); }
    const doUrl = `https://do/${action}${doSearch}`; const init: RequestInit = { method: req.method, headers: { "content-type": "application/json" } }; let doBody: any = null;
    if (req.method !== "GET") { doBody = await req.json().catch(() => ({})); delete doBody.max_per_min; delete doBody.role;
      init.body = JSON.stringify({ ...doBody, project, agent_id: auth.agentId, sender: auth.agentId, role: auth.role,
                                   ...(action.startsWith("heartbeat") ? { latest_sdk_version: SDK_VERSION } : {}),...(pubMaxPerMin ? { max_per_min: pubMaxPerMin } : {}) }); }
    if (action === "events" && req.method === "GET") { const er = await stub.fetch(new Request(doUrl, init)); const ed: any = await er.json().catch(() => ({}));
      return json({ ...ed, server_version: { sdk: SDK_VERSION, build: BUILD_TAG } }, er.status); }
    if (action === "tasks/claim" && req.method === "POST" && doBody)
      return forwardClaimWithQuotaFallback(stub, doUrl, init, env, project, auth.agentId ?? "", doBody); const dr = await stub.fetch(new Request(doUrl, init));
    const out = new Response(dr.body, dr);
    for (const [k, v] of Object.entries(SEC_HEADERS)) out.headers.set(k, v); out.headers.set("content-type", "application/json"); return out; },
  async scheduled(_ev: ScheduledEvent, env: Env, ctx: ExecutionContext) { const rows = await env.DB.prepare("SELECT project, retention_days FROM projects WHERE status='active'").all<{ project: string; retention_days: number }>();
    ctx.waitUntil((async () => { for (const r of rows.results) { const main = await repoMainSha(env, r.project)
          .catch(() => ({ sha: null, error: "repo_main_unavailable", cached: false }));
        try { const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + r.project)); await stub.fetch(new Request("https://do/cron/tick", {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: r.project }), }));
          if (main.sha) { const key = `applymain:${r.project}`; const last = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<any>().catch(() => null);
            if (String(last?.value ?? "") !== main.sha) { const out = await checkCollectedApplies(env, r.project, main.sha, false); await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?,?) " +
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, main.sha).run().catch(() => {}); console.log("apply recheck", r.project, main.sha, out); } }
          const days = Math.max(1, Number(r.retention_days ?? 30)); const cutoff = new Date(Date.now() - days * 86400_000).toISOString(); await env.DB.prepare("DELETE FROM archive WHERE project = ? AND ts < ?")
            .bind(r.project, cutoff).run().catch(() => {}); const hbCutoff = Math.floor(Date.now() / 300_000) - 4032; await env.DB.prepare("DELETE FROM hb_hist WHERE project = ? AND bucket < ?")
            .bind(r.project, hbCutoff).run().catch(() => {}); await scheduledArtifactCleanup(env, r.project); } catch (e) { console.warn("cron project failed", r.project, e); } }
      await env.DB.prepare("DELETE FROM settings WHERE key LIKE 'api_err:%' AND updated_at < ?").bind(Date.now() - 30 * 86400_000).run().catch(() => {}); await env.DB.prepare("DELETE FROM settings WHERE key LIKE 'basecheck:%' AND updated_at < ?")
        .bind(Date.now() - 30 * 86400_000).run().catch(() => {}); })()); }, };
async function accessIdentityFromCookie(req: Request): Promise<string | null> { const cookie = req.headers.get("cookie") ?? "";
  if (!cookie.includes("CF_Authorization")) return null; const host = req.headers.get("host");
  if (!host) return null;
  try { const r = await fetch(`https://${host}/cdn-cgi/access/get-identity`, { headers: { cookie } });
    if (!r.ok) return null; const j: any = await r.json(); return typeof j?.email === "string" && j.email ? j.email : null; } catch { return null; } }
function adminEmailAllowed(env: Env, email?: string | null): boolean { if (!email) return false;
  const allow = String(env.ADMIN_EMAILS ?? "").split(/[,\s]+/).filter(Boolean).map((e) => e.toLowerCase());
  if (allow.length === 0) return false; return allow.includes(email.toLowerCase()); }
async function enroll(req: Request, env: Env, url: URL, path: string) { const m = path.match(/^\/p\/enroll\/([a-f0-9]{16})$/);
  if (req.method === "GET" && m) { const code = url.searchParams.get("code") ?? ""; const row = await env.DB.prepare("SELECT id, status, agent_id, scopes FROM enrollments WHERE id = ? AND code = ?"
    ).bind(m[1], code).first<any>();
    if (!row) return err(404, "not_found"); return json({ id: row.id, status: row.status, agent_id: row.agent_id, scopes: row.scopes }); }
  if (req.method !== "POST") return err(405, "method_not_allowed"); const b: any = await req.json().catch(() => ({})); const project = String(b.project ?? "").trim();
  const agentId = String(b.agent_id ?? "").trim(); const tokenSha = String(b.token_sha ?? "").trim().toLowerCase();
  if (!/^[a-z0-9-]{2,40}$/.test(project) || !/^[a-z0-9._-]{2,40}$/.test(agentId))
    return err(422, "bad_name");
  if (!/^[a-f0-9]{64}$/.test(tokenSha)) return err(422, "bad_token_sha"); let p: any = null;
  try { p = await env.DB.prepare("SELECT status, auto_enroll FROM projects WHERE project = ?").bind(project).first<any>(); } catch { p = await env.DB.prepare("SELECT status FROM projects WHERE project = ?").bind(project).first<any>(); }
  if (!p) return err(404, "unknown_project");
  if (String(p.status ?? "active") !== "active")
    return err(423, String(p.status) === "archived" ? "project_archived" : "project_paused"); const existing = await env.DB.prepare(
    `SELECT role, token_sha FROM agents
      WHERE project = ? AND agent_id = ? AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`
  ).bind(project, agentId, Date.now()).first<any>();
  if (existing && (String(existing.token_sha ?? "") !== tokenSha || existing.role === "admin"))
    return err(409, "agent_exists", { agent_id: agentId, hint: existing.role === "admin" ? "该 agent_id 是管理员身份，禁止自助注册；轮换请由管理员在控制台操作。" : "该 agent_id 已有活跃凭证。节点重装/换 token 需管理员先吊销旧凭证，再重新 enroll。", }); const samePending = await env.DB.prepare(
    `SELECT id, code FROM enrollments
      WHERE project = ? AND agent_id = ? AND token_sha = ? AND status = 'pending'
        AND expires_at > ?
      ORDER BY created_at DESC LIMIT 1`
  ).bind(project, agentId, tokenSha, Date.now()).first<any>();
  if (samePending) { return json({ id: samePending.id, code: samePending.code, status: "pending", poll_after_s: 5 }); }
  const ip = req.headers.get("cf-connecting-ip") ?? "0.0.0.0"; const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM enrollments WHERE ip = ? AND created_at > ?").bind(ip, Date.now() - 86400000).first<any>();
  if ((recent?.n ?? 0) >= 5) return err(429, "too_many_enrollments"); const pend = await env.DB.prepare("SELECT COUNT(*) AS n FROM enrollments WHERE project = ? AND status = 'pending'").bind(project).first<any>();
  if ((pend?.n ?? 0) >= 50) return err(429, "queue_full"); const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))]
    .map((x) => x.toString(16).padStart(2, "0")).join(""); const id = hex(8), code = hex(4); const rawScopes = b.scopes;
  const listScopes = Array.isArray(rawScopes) ? rawScopes.map((x: any) => String(x).trim()) : String(rawScopes ?? "").split(",").map((x) => x.trim());
  const allowed = ["heartbeat", "poll", "publish", "report", "ack", "tasks.claim", "tasks.release", "tasks.read", "issues.read", "issues.report",
                   "submissions.read", "submissions.create", "artifact.write", "artifact.read"]; const bad = listScopes.filter((x) => x && !allowed.includes(x));
  if (bad.length) return err(422, `bad_scope:${bad.join(",")}`); const scopes = listScopes.filter(Boolean).length ? [...new Set(listScopes.filter(Boolean))].join(",")
    : allowed.join(","); const now = Date.now(); await env.DB.prepare(
    `INSERT INTO enrollments (id, project, agent_id, token_sha, code, scopes, machine, ip,
                              created_at, expires_at, status)
     VALUES (?,?,?,?,?,?,?,?,?,?, 'pending')`
  ).bind(id, project, agentId, tokenSha, code, scopes, String(b.machine ?? "").slice(0, 80), ip, now, now + 86400000).run();
  if (Number(p?.auto_enroll ?? 0) === 1) { const q = await projectQuota(env, project); const n = await activeAgentCountExcluding(env, project, agentId);
    if (n < q.maxAgents) { await env.DB.prepare(
        `INSERT INTO agents (project, agent_id, role, scopes, token_sha, created_at, expires_at)
         VALUES (?,?,?,?,?,?,NULL)
         ON CONFLICT(project, agent_id, token_sha) DO UPDATE SET
           role = excluded.role, scopes = excluded.scopes,
           revoked_at = NULL, expires_at = NULL, created_at = excluded.created_at`
      ).bind(project, agentId, "agent", scopes, tokenSha, now).run(); await env.DB.prepare(
        `UPDATE agents SET revoked_at = ?
          WHERE project = ? AND agent_id = ? AND revoked_at IS NULL AND token_sha <> ?`
      ).bind(now, project, agentId, tokenSha).run(); await env.DB.prepare("UPDATE enrollments SET status='approved', decided_at=?, decided_by='auto_enroll' WHERE id=?").bind(now, id).run();
      return json({ id, code, status: "approved", auto: true, agent_id: agentId, project, scopes, poll_after_s: 0 }); }
    return json({ id, code, status: "pending", auto: false, warning: `agent_quota_exceeded:${n}/${q.maxAgents}`, poll_after_s: 10 }); }
  return json({ id, code, status: "pending", poll_after_s: 5 }); }
async function wsTicket(req: Request, env: Env, project: string) { const auth = await authenticate(req, env, project);
  if (!auth.ok) return err(auth.status, auth.reason!);
  const ticket = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, ""); const exp = Date.now() + 90_000;
  const scopes = auth.scopes ?? []; const adminView = auth.role === "admin" || scopes.includes("admin") || scopes.includes("*");
  const ticketRole = auth.role === "observer" ? "observer" : adminView ? "admin" : auth.role;
  try { await env.DB.prepare("INSERT INTO ws_tickets (ticket,project,agent_id,role,exp_ms,used) VALUES (?,?,?,?,?,0)").bind(ticket, project, auth.agentId, ticketRole, exp).run(); } catch (e) { console.warn("ws-ticket insert failed", e); return dbUnavailable(); }
  await env.DB.prepare("DELETE FROM ws_tickets WHERE exp_ms < ?").bind(Date.now() - 3600_000).run().catch(() => {}); return json({ ticket, exp_ms: exp, ttl_s: 90 }); }
async function wsConnect(req: Request, env: Env, project: string, url: URL) { if ((req.headers.get("upgrade") ?? "").toLowerCase() !== "websocket")
    return err(426, "upgrade_required"); const ticket = url.searchParams.get("ticket") ?? ""; let agentId = "", role = "";
  try { if (ticket) { const row = await env.DB.prepare("SELECT project, agent_id, role, exp_ms, used FROM ws_tickets WHERE ticket = ?").bind(ticket).first<any>();
      if (!row || row.project !== project) return err(401, "bad_ticket");
      if (row.used) return err(401, "ticket_used");
      if (row.exp_ms < Date.now()) return err(401, "ticket_expired"); const used = await env.DB.prepare("UPDATE ws_tickets SET used = 1 WHERE ticket = ? AND used = 0 AND exp_ms > ?").bind(ticket, Date.now()).run();
      if (Number(used?.meta?.changes ?? 0) !== 1) return err(401, "ticket_used"); agentId = row.agent_id; role = row.role; } else { const via = await verifyAccessJwt(req, env);
      const cookieId = await accessIdentityFromCookie(req); const sess = await readSession(req, env);
      if (!sess && !via && !cookieId) return err(401, "bad_ticket"); let identity = via?.email ?? cookieId ?? "";
      if (!identity && sess) { if (sess.includes("@")) identity = sess; else { const adm = await env.DB.prepare(
            `SELECT role FROM agents WHERE project = ? AND agent_id = ? AND role = 'admin'
               AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`
          ).bind(project, sess, Date.now()).first<any>().catch(() => null);
          if (adm) identity = sess; } }
      if (!identity) return err(403, "admin_required");
      if (identity.includes("@") && !adminEmailAllowed(env, identity)) return err(403, "admin_required"); agentId = "admin-panel"; role = "admin"; }
    const proj = await env.DB.prepare("SELECT status FROM projects WHERE project = ?").bind(project).first<any>();
    if (!proj || proj.status !== "active") return err(403, "project_unavailable"); } catch (e) { console.warn("ws connect db failed", e); return dbUnavailable(); }
  const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project)); return stub.fetch(new Request("https://do/ws", {
    headers: { upgrade: "websocket", "x-agent-id": agentId, "x-role": role }, })); }
async function authenticate(req: Request, env: Env, project: string) { const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!bearer) return { ok: false, status: 401, reason: "missing_token" as string }; const sha = await sha256Cached(bearer); const ckey = `auth:${project}:${sha}`;
  const now = Date.now(); const hit = _isoCache.get(ckey);
  if (hit && hit.exp > now) return hit.val; let row: any;
  try { row = await env.DB.prepare(
      `SELECT a.agent_id, a.role, a.scopes, a.revoked_at, a.expires_at, p.status
         FROM agents a JOIN projects p ON p.project = a.project
        WHERE a.token_sha = ? AND a.project = ?`
    ).bind(sha, project).first<any>(); } catch (e) { console.warn("token lookup failed", e); return { ok: false, status: 503, reason: "db_unavailable" as string }; }
  if (!row || row.revoked_at || (row.expires_at && row.expires_at < now))
    return { ok: false, status: 401, reason: "unauthorized" }; const res = { ok: true, agentId: row.agent_id, role: row.role,
    scopes: String(row.scopes ?? "").split(",").filter(Boolean), projectStatus: row.status, status: 200, reason: "" };
  const ttl = row.expires_at ? Math.min(15_000, Math.max(0, row.expires_at - now)) : 15_000;
  if (ttl > 0) { if (_isoCache.size > 512) _isoCache.clear(); _isoCache.set(ckey, { exp: now + ttl, val: res }); }
  return res; }
const ADMIN_ACTIONS = new Set(["tasks/list", "tasks/get", "tasks/active-load", "tasks/create", "tasks/allocate-id", "tasks/timeline", "tasks/update-body", "tasks/update", "tasks/unhold", "tasks/submission-settled", "tasks/revive-for-submit", "tasks/blocked-aging",
  "tasks/hold", "tasks/annotate-block", "observability", "ci/status", "broadcast", "agent/list", "agent/get", "agent/control", "agent/activity", "agents/config", "agents/idle-list", "agents/idle-remind", "agent/remove",
  "webhook/get", "webhook/set", "webhook/test", "snapshot", "cron/tick",]);
function need(action: string): string | null { if (action.startsWith("heartbeat")) return "heartbeat";
  if (action.startsWith("ack")) return "ack";
  if (action.startsWith("report")) return "report";
  if (action.startsWith("inbox") || action === "events") return "poll";
  if (action === "tasks/claim" || action === "tasks/claim-next") return "tasks.claim";
  if (action === "receipt-template") return "submissions.create";
  if (action === "tasks/release" || action === "tasks/fail" || action === "tasks/auto-next")
    return "tasks.release";
  if (action.startsWith("tasks/admin-")) return "admin";
  if (ADMIN_ACTIONS.has(action)) return "admin";
  if (action === "issues" || action.startsWith("issues/")) return "issues.report";
  if (action.startsWith("submissions")) return "submissions.create";
  if (action === "publish") return "publish"; return null; }
const inScope = (s: string[], n: string) => { if (s.includes("*")) return true;
  if (n === "issues.report") return true;
  if (n === "submissions.read")
    return s.includes("submissions.read") || s.includes("submissions.create") || s.includes("admin");
  if (n === "tasks.read")
    return s.includes("tasks.read") || s.includes("tasks.claim") || s.includes("tasks.release")
      || s.includes("poll") || s.includes("publish") || s.includes("heartbeat") || s.includes("admin"); return s.includes(n) || s.includes("admin") ||
    ((n === "tasks.claim" || n === "tasks.release") && s.includes("publish")); };
async function recordApiError(env: Env, req: Request, res: Response) { if (res.status < 400) return;
  const authed = !!(req.headers.get("authorization") || req.headers.get("cookie"));
  if (res.status === 401 || (!authed && res.status === 403)) return; const path = new URL(req.url).pathname; const m = path.match(/^\/(?:p|admin\/p|x\/admin\/p)\/([a-z0-9-]+)(?:\/|$)/); const project = m?.[1];
  if (!project) return; let code = `http_${res.status}`;
  try { const d: any = JSON.parse(await res.clone().text()); code = String(d?.error ?? d?.code ?? code).split(":")[0].slice(0, 80); } catch {  }
  const day = new Date().toISOString().slice(0, 10); const key = `api_err:${project}:${day}:${code}`; const now = Date.now(); await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?)
     ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT),
                                   updated_at = excluded.updated_at`
  ).bind(key, now).run(); await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(`api_err:last:${project}`, JSON.stringify({ at: now, code, path, status: res.status }), now).run(); }
async function d1ErrorSummary(env: Env, project: string, days = 7) {
  const windowDays = Math.max(1, Math.min(30, Math.floor(Number(days) || 7)));
  const payload = await isoCached(`errsum:${project}:${windowDays}`, 15_000, async () => {
    const cutoff = new Date(Date.now() - (windowDays - 1) * 86_400_000).toISOString().slice(0, 10);
    const prefix = `api_err:${project}:`;
    const [rows, lastRow] = await Promise.all([
      env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE ?").bind(prefix + "%").all<any>(),
      env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(`api_err:last:${project}`).first<any>().catch(() => null),
    ]);
    const counts: Record<string, number> = {}; let total = 0;
    for (const r of rows.results ?? []) {
      const key = String(r?.key ?? ""); const parts = key.slice(prefix.length).split(":");
      if (parts.length < 2) continue; const [day, ...rest] = parts;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < cutoff) continue;
      const code = rest.join(":"); const n = Number(r?.value ?? 0); counts[code] = (counts[code] ?? 0) + n; total += n;
    }
    let last: any = null; try { last = lastRow?.value ? JSON.parse(String(lastRow.value)) : null; } catch {}
    return { ok: true, days: windowDays, total, counts, last, generated_at: Date.now() };
  });
  return json(payload);
}

async function cleanupProjectArtifacts(env: Env, project: string, opts: { days: number; limit: number; dryRun: boolean }) {
  const t0 = Date.now(); const { days, limit, dryRun } = opts; const cutoff = Date.now() - days * 86_400_000;
  const mb = (b: any) => Math.round((Number(b ?? 0) / 1_048_576) * 100) / 100;
  const stat = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes FROM artifacts WHERE project = ? AND created_at < ?")
    .bind(project, cutoff).first<any>();
  const eligibleCount = Number(stat?.n ?? 0); const eligibleBytes = Number(stat?.bytes ?? 0);
  if (dryRun) {
    const sample = (await env.DB.prepare("SELECT sha, bytes, created_at FROM artifacts WHERE project = ? AND created_at < ? ORDER BY created_at ASC LIMIT 10")
      .bind(project, cutoff).all<any>()).results ?? [];
    const tot = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes FROM artifacts WHERE project = ?").bind(project).first<any>();
    return { ok: true, dry_run: true, project, days, cutoff, eligible_count: eligibleCount, eligible_mb: mb(eligibleBytes),
      total_count: Number(tot?.n ?? 0), total_mb: mb(Number(tot?.bytes ?? 0)), sample, elapsed_ms: Date.now() - t0 };
  }
  const rows = (await env.DB.prepare("SELECT sha, bytes FROM artifacts WHERE project = ? AND created_at < ? ORDER BY created_at ASC LIMIT ?")
    .bind(project, cutoff, limit).all<any>()).results ?? [];
  let deleted = 0; let deletedBytes = 0;
  for (let i = 0; i < rows.length; i += 80) {
    const chunk = rows.slice(i, i + 80); const keys = chunk.map((r: any) => `p/${project}/artifacts/${r.sha}`);
    await env.BLOBS.delete(keys);
    const placeholders = chunk.map(() => "?").join(",");
    await env.DB.prepare(`DELETE FROM artifacts WHERE project = ? AND sha IN (${placeholders})`)
      .bind(project, ...chunk.map((r: any) => r.sha)).run();
    for (const r of chunk) { deleted++; deletedBytes += Number(r.bytes ?? 0); }
  }
  const rem = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes FROM artifacts WHERE project = ? AND created_at < ?")
    .bind(project, cutoff).first<any>();
  const tot = await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes FROM artifacts WHERE project = ?").bind(project).first<any>();
  return { ok: true, dry_run: false, project, days, cutoff, limit, eligible_count: eligibleCount, eligible_mb: mb(eligibleBytes),
    deleted, deleted_mb: mb(deletedBytes), remaining_count: Number(rem?.n ?? 0), remaining_mb: mb(Number(rem?.bytes ?? 0)),
    has_more: Number(rem?.n ?? 0) > 0, total_count: Number(tot?.n ?? 0), total_mb: mb(Number(tot?.bytes ?? 0)), elapsed_ms: Date.now() - t0 };
}
async function scheduledArtifactCleanup(env: Env, project: string) {
  try {
    const now = Date.now(); const intervalRaw = Number(env.ARTIFACT_CLEANUP_EVERY_MS ?? 3600_000);
    const intervalMs = Number.isFinite(intervalRaw) && intervalRaw >= 300_000 ? Math.min(intervalRaw, 86_400_000) : 3600_000;
    const daysRaw = Number(env.ARTIFACT_RETENTION_DAYS ?? 7);
    const days = Number.isFinite(daysRaw) && daysRaw >= 1 ? Math.min(3650, Math.floor(daysRaw)) : 7;
    const limitRaw = Number(env.ARTIFACT_CLEANUP_LIMIT ?? 1000);
    const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.min(1000, Math.floor(limitRaw)) : 1000;
    const gateKey = `artifact_cleanup:next_at:${project}`; const nextAt = now + intervalMs;
    const claim = await env.DB.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE CAST(settings.value AS INTEGER) <= ?`
    ).bind(gateKey, String(nextAt), now, now).run();
    if (Number(claim?.meta?.changes ?? 0) === 0) return;
    const out = await cleanupProjectArtifacts(env, project, { days, limit, dryRun: false });
    const summary = { at: now, days, limit, deleted: out.deleted, deleted_mb: out.deleted_mb, remaining_count: out.remaining_count,
      remaining_mb: out.remaining_mb, total_count: out.total_count, total_mb: out.total_mb };
    await env.DB.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .bind(`artifact_cleanup:last:${project}`, JSON.stringify(summary), Date.now()).run().catch(() => {});
    if (out.deleted > 0) console.log("artifact cleanup", project, out.deleted, out.deleted_mb, "MB");
  } catch (e) { console.warn("artifact cleanup failed", project, e); }
}
async function projectQuota(env: Env, project: string) { return isoCached(`quota:${project}`, 30_000, async () => { const r = await env.DB.prepare("SELECT max_agents, max_storage_mb, max_msgs_per_min FROM projects WHERE project = ?"
    ).bind(project).first<any>().catch(() => null);
    return { maxAgents: Number(r?.max_agents ?? 200), maxStorageMb: Number(r?.max_storage_mb ?? 2048), maxMsgsPerMin: Number(r?.max_msgs_per_min ?? 60) }; }); }
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;
function normalizeGithubRepo(v: any): string { const s = String(v ?? "").trim();
  return GITHUB_REPO_RE.test(s) ? s : ""; }
function normalizeGithubBranch(v: any): string { const s = String(v ?? "").trim();
  if (!GITHUB_BRANCH_RE.test(s) || s.includes("..") || s.startsWith("/") || s.endsWith("/")) return ""; return s; }
type GithubRuntimeConfig = { repo: string;
  branch: string; repoSource: "project" | "env" | "unset"; branchSource: "project" | "env" | "default"; envRepo: string; envBranch: string;
  tokenConfigured: boolean; updatedBy: string; updatedAt: number | null; };
async function githubConfig(env: Env, project = ""): Promise<GithubRuntimeConfig> {
  return isoCached(`gh:${project}`, 30_000, () => _loadGithubConfig(env, project));
}
async function _loadGithubConfig(env: Env, project = ""): Promise<GithubRuntimeConfig> { let row: any = null;
  if (project) { try { row = await env.DB.prepare("SELECT github_repo, github_branch, updated_by, updated_at FROM projects WHERE project = ?").bind(project).first<any>(); } catch {  } }
  const envRepo = normalizeGithubRepo(env.GITHUB_REPO); const envBranch = normalizeGithubBranch(env.GITHUB_BRANCH); const projectRepo = normalizeGithubRepo(row?.github_repo);
  const projectBranch = normalizeGithubBranch(row?.github_branch); const repo = projectRepo || envRepo; const branch = projectBranch || envBranch || "main";
  const projectConfig = !!(projectRepo || projectBranch); return { repo, branch, repoSource: projectRepo ? "project" : (envRepo ? "env" : "unset"),
    branchSource: projectBranch ? "project" : (envBranch ? "env" : "default"), envRepo, envBranch, tokenConfigured: !!String(env.GITHUB_TOKEN ?? "").trim(),
    updatedBy: projectConfig ? String(row?.updated_by ?? "").slice(0, 120) : "", updatedAt: projectConfig ? (Number(row?.updated_at ?? 0) || null) : null, }; }
async function taskRepoOverride(env: Env, project: string, task: any): Promise<string> { const text = String(task?.body ?? "");
  const m = text.match(/(?:^|\n)\s*(?:仓库|repo|repository)\s*[:：]?\s*https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i); const repo = normalizeGithubRepo(m?.[1]);
  if (!repo) return ""; const cfg = await githubConfig(env, project); return [cfg.repo, cfg.envRepo].filter(Boolean).includes(repo) ? repo : ""; }
function projectConfigOf(row: any) { return { project: String(row?.project ?? ""), display_name: String(row?.display_name ?? ""),
    status: String(row?.status ?? "active"), max_agents: Number(row?.max_agents ?? 200), max_storage_mb: Number(row?.max_storage_mb ?? 2048),
    max_msgs_per_min: Number(row?.max_msgs_per_min ?? 60), retention_days: Number(row?.retention_days ?? 30), github_repo: String(row?.github_repo ?? ""),
    github_branch: String(row?.github_branch ?? ""), }; }
async function auditProjectChange(env: Env, project: string, action: string, actor: string, before: any, after: any,) { try { await env.DB.prepare(
      `INSERT INTO project_audit (project, action, actor, at, before_json, after_json)
       VALUES (?,?,?,?,?,?)`
    ).bind(project, action, String(actor || "admin").slice(0, 120), Date.now(), JSON.stringify(before ?? {}), JSON.stringify(after ?? {})).run(); } catch (e) {
    console.warn("project audit write failed", project, action, e); } }
function projectConfigChanged(before: any, after: any) { return ["display_name", "status", "max_agents", "max_storage_mb", "max_msgs_per_min", "retention_days", "github_repo", "github_branch"]
    .some((k) => before[k] !== after[k]); }
async function taskListFromDo(stub: any): Promise<any[]> { try { const r = await stub.fetch(new Request("https://do/tasks/list"));
    if (!r.ok) return []; const d: any = await r.json().catch(() => ({})); return Array.isArray(d?.tasks) ? d.tasks : []; } catch { return []; } }
async function forwardClaimWithQuotaFallback(stub: any, doUrl: string, init: RequestInit, env: Env, project: string, agentId: string, body: any,): Promise<Response> {
  const first = await stub.fetch(new Request(doUrl, init)); const d: any = await first.json().catch(() => ({}));
  if (first.ok) return json(d, first.status); const taskId = String(body?.task_id ?? "").trim(); const tasks = await taskListFromDo(stub);
  const current = tasks.find((t: any) => String(t.task_id ?? t.id ?? "") === taskId);
  if (d.error === "released_pending_collection" || d.error === "locked") { if (current && current.state === "released" && current.released_by === agentId) { try {
        const rr = await stub.fetch(new Request("https://do/tasks/admin-reassign", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ project, task_id: taskId, to: agentId, force: true, reason: "self_reclaim_released", sender: "system" }), }));
        if (rr.ok) { const cr = await stub.fetch(new Request(doUrl, init)); const cd: any = await cr.json().catch(() => ({}));
          return json({ ...cd, quota_fallback: true, release_reclaim: true }, cr.status); } } catch {  } }
    return json(d, first.status); }
  if (d.error !== "agent_task_limit_exceeded") return json(d, first.status); const actualIds = tasks.filter((t: any) => t.state === "claimed" && t.owner === agentId
      && String(t.task_id ?? t.id ?? "") !== taskId).map((t: any) => String(t.task_id ?? t.id ?? "")).filter(Boolean); const actual = actualIds.length;
  const limit = Number(d.limit ?? ACTIVE_TASK_LIMIT) || ACTIVE_TASK_LIMIT; const consistent = { error: "agent_task_limit_exceeded", active_tasks: actual, limit,
    task_ids: actualIds.slice(0, 20), message: `你当前名下已 claim 未完成任务 ${actual} 个，已达上限 ${limit}；请先完成或释放部分任务，再领取公共任务。`, };
  if (actual >= limit)
    return json({ ...consistent, quota_consistency: "worker_recount" }, 409);
  if (!current || current.to || !["open", "claimed"].includes(String(current.state)))
    return json({ ...consistent, quota_consistency: "stale_do", detail: "DO 返回的旧口径计数与 Worker 复核不一致，但当前任务不适合自动派发" }, 409);
  try { const rr = await stub.fetch(new Request("https://do/tasks/admin-reassign", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ project, task_id: taskId, to: agentId, force: true, reason: "quota_consistency_fallback", sender: "system" }), }));
    if (!rr.ok) return json({ ...consistent, quota_consistency: "stale_do", detail: `reassign_${rr.status}` }, 409); const cr = await stub.fetch(new Request(doUrl, init));
    const cd: any = await cr.json().catch(() => ({})); return json({ ...cd, quota_fallback: true, quota_consistency: "stale_do" }, cr.status); } catch {
    return json({ ...consistent, quota_consistency: "stale_do", detail: "fallback_unreachable" }, 409); } }
async function taskLoadWarning(stub: any, agentId: string): Promise<any | null> { if (!agentId) return null;
  const r = await stub.fetch(new Request("https://do/tasks/active-load", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent_id: agentId }),
  })).catch(() => null);
  if (!r || !r.ok) return null; const d: any = await r.json().catch(() => ({})); const active = Number(d.active_tasks ?? 0);
  const limit = Number(d.limit ?? ACTIVE_TASK_LIMIT) || ACTIVE_TASK_LIMIT;
  if (active <= limit) return null; return { code: "agent_task_load_high", agent_id: agentId, active_tasks: active, limit, task_ids: Array.isArray(d.task_ids) ? d.task_ids : [],
    message: `${agentId} 当前名下已 claim 未完成任务 ${active} 个，超过建议上限 ${limit}；仍已派发，请提醒其先完成或释放部分任务。`, }; }
const _idleActThrottle = new Map<string, number>();
async function markIdleActivity(env: Env, project: string, agentId: string, kind: string) {
  const now = Date.now(); const tk = `${project}:${agentId}:${kind}`;
  if (now - (_idleActThrottle.get(tk) ?? 0) < 30_000) return;
  if (_idleActThrottle.size > 1024) _idleActThrottle.clear();
  _idleActThrottle.set(tk, now);
  try { await env.DB.prepare(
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
    ).bind(project, agentId, now, kind === "task_list" ? now : 0, kind === "issue_list" ? now : 0, now,).run(); } catch (e) { console.warn("agent activity write failed", project, agentId, e); } }
async function idleConfig(env: Env, project: string) { return isoCached(`idle:${project}`, 30_000, () => _loadIdleConfig(env, project)); }
async function _loadIdleConfig(env: Env, project: string) { const fallback = { enabled: true, idle_after_s: IDLE_AFTER_DEFAULT_S, followup_after_s: IDLE_FOLLOWUP_DEFAULT_S,
    message: IDLE_DEFAULT_MESSAGE, ready: true, };
  try { const row = await env.DB.prepare(
      `SELECT enabled, idle_after_s, followup_after_s, message
         FROM idle_reminder_config WHERE project = ?`
    ).bind(project).first<any>();
    if (!row) return fallback; return { enabled: Number(row.enabled) !== 0, idle_after_s: Math.max(1, Math.min(86400, Number(row.idle_after_s) || IDLE_AFTER_DEFAULT_S)),
      followup_after_s: Math.max(1, Math.min(86400, Number(row.followup_after_s) || IDLE_FOLLOWUP_DEFAULT_S)), message: String(row.message || IDLE_DEFAULT_MESSAGE),
      ready: true, }; } catch (e) { console.warn("idle config read failed", project, e); return { ...fallback, enabled: false, ready: false }; } }
async function activeAgentCount(env: Env, project: string) { const r = await env.DB.prepare(
    `SELECT COUNT(DISTINCT agent_id) AS n FROM agents WHERE project = ? AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > ?)`
  ).bind(project, Date.now()).first<any>(); return Number(r?.n ?? 0); }
async function activeAgentCountExcluding(env: Env, project: string, agentId: string) { const r = await env.DB.prepare(
    `SELECT COUNT(DISTINCT agent_id) AS n FROM agents
       WHERE project = ? AND agent_id <> ? AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)`
  ).bind(project, agentId, Date.now()).first<any>(); return Number(r?.n ?? 0); }
async function artifact(req: Request, env: Env, project: string, action: string) { const auth = await authenticate(req, env, project);
  if (!auth.ok) return err(auth.status, auth.reason!); const canRead = inScope(auth.scopes!, "artifact.read") || inScope(auth.scopes!, "poll") ||
                  inScope(auth.scopes!, "publish") || auth.role === "admin"; const canWrite = inScope(auth.scopes!, "artifact.write") || auth.role === "admin";
  const sha = action.replace(/^artifact\//, "");
  if (!/^[a-f0-9]{64}$/.test(sha)) return err(400, "bad_sha");
  if (auth.projectStatus === "paused" && req.method === "PUT") return err(423, "project_paused");
  if (auth.projectStatus === "archived" && req.method === "PUT") return err(423, "project_archived");
  if (req.method === "PUT" && !canWrite)
    return err(403, "insufficient_scope", { required_scope: "artifact.write", hint: "上传 artifact 需要 artifact.write scope；先 GET /p/{project}/whoami 核对，再找管理员换发 token。" });
  if (req.method !== "PUT" && !canRead)
    return err(403, "insufficient_scope", { required_scope: "artifact.read 或 poll/publish", hint: "读取 artifact 需要 artifact.read（或 poll/publish）scope；先 GET /p/{project}/whoami 核对。" });
  if (req.method === "PUT") { if (!/^[a-f0-9]{64}$/.test(sha)) return err(400, "bad_sha"); const mb = Number(env.MAX_SUBMISSION_MB);
    const hard = (Number.isFinite(mb) && mb > 0 ? mb : 100) * 1024 * 1024; const quota = await projectQuota(env, project); const used = await env.DB.prepare("SELECT COALESCE(SUM(bytes),0) AS b FROM artifacts WHERE project = ?")
      .bind(project).first<any>().catch(() => ({ b: 0 })); const usedBytes = Number(used?.b ?? 0); const budget = quota.maxStorageMb * 1024 * 1024;
    const limit = Math.min(hard, budget); const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > 0 && declared > limit) return err(413, "too_large"); const buf = new Uint8Array(await req.arrayBuffer());
    if (buf.byteLength > limit) return err(413, "too_large"); const got = await sha256Bytes(buf);
    if (got !== sha) return err(422, `hash_mismatch:${got}`); const already = await env.DB.prepare("SELECT bytes FROM artifacts WHERE project = ? AND sha = ?").bind(project, sha).first<any>().catch(() => null);
    if (!already && usedBytes + buf.byteLength > budget) return err(413, "storage_quota_exceeded"); const key = `p/${project}/artifacts/${sha}`;
    await env.BLOBS.put(key, buf, { httpMetadata: { contentType: "application/octet-stream" }, customMetadata: { sha256: sha } }); await env.DB.prepare("INSERT OR REPLACE INTO artifacts (project, sha, bytes, created_at) VALUES (?,?,?,?)"
    ).bind(project, sha, buf.byteLength, Date.now()).run().catch(() => {}); return Response.json({ stored: true, sha256: sha, key, bytes: buf.byteLength }); }
  if (req.method === "GET") { const obj = await env.BLOBS.get(`p/${project}/artifacts/${sha}`);
    if (!obj) return err(404, "blob_not_found"); return new Response(obj.body, { headers: { "content-type": "application/octet-stream", etag: sha,...SEC_HEADERS, "cache-control": "private, max-age=31536000, immutable", } }); }
  return err(405, "method_not_allowed"); }
async function admin(req: Request, env: Env, url: URL) { const path = url.pathname;
  const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim(); let authorized = false; let identityEmail = "";
  let viaSession = false; let sessionWho = ""; let actor = "admin";
  if (bearer) { const sha = await sha256(bearer); const row = await env.DB.prepare(
      `SELECT project, agent_id, role FROM agents WHERE token_sha = ? AND role = 'admin' AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)`
    ).bind(sha, Date.now()).first<any>(); authorized = !!row;
    if (row) actor = `token:${row.project ?? "-"}/${row.agent_id ?? "admin"}`; else actor = "admin-token"; } else { const jwt = await verifyAccessJwt(req, env);
    if (jwt) { authorized = true; identityEmail = String(jwt.email ?? ""); actor = identityEmail || "access"; }
    if (!authorized) { const cookieEmail = await accessIdentityFromCookie(req);
      if (cookieEmail) { authorized = true; identityEmail = cookieEmail; actor = cookieEmail; } }
    if (!authorized) { const sess = await readSession(req, env);
      if (sess) { authorized = true; viaSession = true; sessionWho = sess; actor = sess || "session"; } } }
  if (authorized && !bearer) { const email = viaSession ? (sessionWho.includes("@") ? sessionWho : "") : identityEmail;
    if (viaSession && !email) { } else if (!adminEmailAllowed(env, email)) { const r = err(403, "admin_required"); r.headers.set("x-hub-auth", "not_admin"); return r; } }
  if (!authorized) { const r = err(403, "admin_required"); r.headers.set("x-hub-auth", "none"); return r; }
  if (!bearer && req.method !== "GET" && path !== "/admin/login" && path !== "/auth/login") { const site = req.headers.get("sec-fetch-site");
    const origin = req.headers.get("origin"); const host = req.headers.get("host");
    if (site && site !== "same-origin" && site !== "none") return err(403, "csrf_blocked");
    if (origin) { try { if (new URL(origin).host !== host) return err(403, "csrf_blocked"); } catch { return err(403, "csrf_blocked"); } } }
  if (path === "/admin/stats" && req.method === "GET") { const now = Date.now(); const fresh = url.searchParams.get("fresh") === "1";
    const project = String(url.searchParams.get("project") ?? "").trim(); const policy = await loadPolicy(env); const allRows = (await env.DB.prepare("SELECT project FROM projects WHERE status='active' ORDER BY created_at"
    ).all<any>()).results.map((r: any) => String(r.project)); let visible = policy.mode === "all" ? allRows : allRows.filter((p) => (policy.projects || []).includes(p));
    if (project) { if (!/^[a-z0-9-]{2,40}$/.test(project)) return err(422, "bad_project");
      if (!visible.includes(project)) return err(403, "project_not_visible"); visible = [project]; }
    const scope = project || "*"; const cacheKey = project ? `p:${project}` : `g:${policy.mode}:${visible.join(",")}`;
    if (!fresh) { const cached = cacheGet(STATS_CACHE, cacheKey, 180_000);
      if (cached) return json({ ...cached, at: now, cached: true }); }
    const inSql = visible.length ? ` AND project IN (${visible.map(() => "?").join(",")})` : " AND 0"; const args = visible.length ? [...visible] : [];
    const bkt = Math.floor(now / 300000);
    const [sub, issue, ag, enr, hb, perProj, online] = await Promise.all([
      env.DB.prepare("SELECT state, COUNT(*) AS n FROM submissions WHERE 1=1" + inSql + " GROUP BY state").bind(...args).all<any>(),
      env.DB.prepare("SELECT status, COUNT(*) AS n FROM issues WHERE 1=1" + inSql + " GROUP BY status").bind(...args).all<any>(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM agents WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)" + inSql).bind(now, ...args).first<any>(),
      env.DB.prepare("SELECT COUNT(*) AS n FROM enrollments WHERE status='pending'" + inSql).bind(...args).first<any>(),
      env.DB.prepare("SELECT COUNT(DISTINCT project || ':' || agent_id) AS n FROM hb_hist WHERE bucket > ?" + inSql).bind(bkt - 288, ...args).first<any>(),
      env.DB.prepare("SELECT project, COUNT(*) AS agents FROM agents WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)" + inSql + " GROUP BY project ORDER BY project").bind(now, ...args).all<any>(),
      env.DB.prepare("SELECT COUNT(DISTINCT project || ':' || agent_id) AS n FROM hb_hist WHERE bucket >= ?" + inSql).bind(bkt - 1, ...args).first<any>(),
    ]); const payload = { projects: visible.length, agents_online: online?.n ?? 0,
      agents_active: ag?.n ?? 0, enrollments_pending: enr?.n ?? 0, agents_heartbeat_24h: hb?.n ?? 0,
      submissions: Object.fromEntries(sub.results.map((r: any) => [r.state, Number(r.n ?? 0)])),
      issues: Object.fromEntries(issue.results.map((r: any) => [r.status, Number(r.n ?? 0)])), per_project: perProj.results, scope, generated_at: now, at: now, cached: false,
    }; cacheSet(STATS_CACHE, cacheKey, payload); return json(payload); }
  if (path === "/admin/analytics" && req.method === "GET") { const policy = await loadPolicy(env); const allRows = (await env.DB.prepare("SELECT project FROM projects WHERE status='active' ORDER BY created_at"
    ).all<any>()).results.map((r: any) => String(r.project)); let projects = policy.mode === "all" ? allRows : allRows.filter((p) => (policy.projects || []).includes(p));
    const only = String(url.searchParams.get("project") ?? "").trim();
    if (only) { if (!/^[a-z0-9-]{2,40}$/.test(only)) return err(422, "bad_project");
      if (!projects.includes(only)) return err(403, "project_not_visible"); projects = [only]; }
    const now = Date.now(); const days = analyticsDays(url.searchParams.get("days"), 7); const fresh = url.searchParams.get("fresh") === "1";
    const cacheKey = JSON.stringify([only, policy.mode, projects, days]);
    if (!fresh) { const cached = cacheGet(ANALYTICS_CACHE, cacheKey, 300_000);
      if (cached) return json({ ...cached, at: now, cached: true }); }
    const dayKeys = analyticsDayKeys(days); const sinceDay = dayKeys[0]; const prevStartDay = analyticsPrevStartDay(dayKeys, days);
    const prevStartMs = Date.parse(prevStartDay + "T00:00:00Z"); const range = { days, from: sinceDay, to: dayKeys[dayKeys.length - 1], previous_from: prevStartDay,
      previous_to: new Date(Date.parse(sinceDay + "T00:00:00Z") - 86_400_000).toISOString().slice(0, 10), };
    const zeroDaily = dayKeys.map((day) => ({ day, messages: 0, submissions: 0, issues: 0 })); const zeroTotals = { messages: 0, submissions: 0, issues: 0 };
    if (!projects.length) { return json({ at: now, scope: only || "all", projects: [], days, range, activity_available: true, daily: zeroDaily,
                    submission_states: {}, issue_states: {}, totals: zeroTotals, previous: zeroTotals }); }
    const inSql = projects.map(() => "?").join(","); const [archive, subs, states, issueDaily, issueStates] = await Promise.all([env.DB.prepare(
        `SELECT substr(ts,1,10) AS day, COUNT(*) AS n FROM archive
          WHERE project IN (${inSql}) AND ts >= ? GROUP BY day`
      ).bind(...projects, prevStartDay).all<any>(), env.DB.prepare(
        `SELECT date(created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM submissions
          WHERE project IN (${inSql}) AND created_at >= ? GROUP BY day`
      ).bind(...projects, prevStartMs).all<any>(), env.DB.prepare(`SELECT state, COUNT(*) AS n FROM submissions WHERE project IN (${inSql}) GROUP BY state`
      ).bind(...projects).all<any>(), env.DB.prepare(
        `SELECT date(created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM issues
          WHERE project IN (${inSql}) AND created_at >= ? GROUP BY day`
      ).bind(...projects, prevStartMs).all<any>(), env.DB.prepare(`SELECT status, COUNT(*) AS n FROM issues WHERE project IN (${inSql}) GROUP BY status`
      ).bind(...projects).all<any>(),]); const msgRows = activityRowsOf(archive); const subRows = activityRowsOf(subs); const issueRows = activityRowsOf(issueDaily);
    const msgMap = activityCountMap(msgRows); const subMap = activityCountMap(subRows); const issueMap = activityCountMap(issueRows); const daily = dayKeys.map((day) => ({
      day, messages: msgMap.get(day) ?? 0, submissions: subMap.get(day) ?? 0, issues: issueMap.get(day) ?? 0, })); const previous = {
      messages: activityPrevious(msgRows, sinceDay), submissions: activityPrevious(subRows, sinceDay), issues: activityPrevious(issueRows, sinceDay), };
    const totals = daily.reduce((a, b) => ({ messages: a.messages + b.messages, submissions: a.submissions + b.submissions, issues: a.issues + b.issues,
    }), { messages: 0, submissions: 0, issues: 0 }); const payload = { at: now, scope: only || "all", projects, days, range, activity_available: true, daily,
      submission_states: Object.fromEntries(states.results.map((r: any) => [r.state, Number(r.n)])),
      issue_states: Object.fromEntries(issueStates.results.map((r: any) => [r.status, Number(r.n)])), totals, previous, }; cacheSet(ANALYTICS_CACHE, cacheKey, payload);
    return json(payload); }
  if (path === "/admin/agents" && req.method === "GET") { const policy = await loadPolicy(env); const rows = (await env.DB.prepare("SELECT project FROM projects WHERE status='active' ORDER BY created_at").all<any>()).results;
    const visible = rows.map((r) => r.project as string).filter((p) => policy.mode === "all" || (policy.projects || []).includes(p)); const agents: any[] = [];
    let projectsOk = 0; const failedProjects: string[] = [];
    const results = await Promise.all(visible.map(async (project) => {
      try {
        const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project));
        const r = await stub.fetch(new Request("https://do/agent/list")); const d = await r.json<any>().catch(() => null);
        if (!r.ok || !d || !Array.isArray(d.agents)) return { project, ok: false, list: [] as any[] };
        return { project, ok: true, list: d.agents.map((a: any) => ({ ...a, project })) };
      } catch { return { project, ok: false, list: [] as any[] }; }
    }));
    for (const res of results) { if (res.ok) { projectsOk++; agents.push(...res.list); } else failedProjects.push(res.project); }
    agents.sort((a, b) => String(a.project ?? "").localeCompare(String(b.project ?? "")) ||
      String(a.agent_id ?? "").localeCompare(String(b.agent_id ?? ""))); const projectsFailed = visible.length - projectsOk;
    return json({ agents, at: Date.now(), projects_total: visible.length, projects_ok: projectsOk, projects_failed: projectsFailed,
                  projects_failed_names: failedProjects, partial: projectsFailed > 0 }); }
  if (path === "/admin/enrollments" && req.method === "GET") { const policy = await loadPolicy(env); const active = (await env.DB.prepare("SELECT project FROM projects WHERE status='active' ORDER BY created_at"
    ).all<any>()).results.map((r: any) => String(r.project)); const visible = policy.mode === "all" ? active : active.filter((p) => (policy.projects || []).includes(p));
    const inSql = visible.length ? ` AND project IN (${visible.map(() => "?").join(",")})` : " AND 0"; const args = visible.length ? [...visible] : [];
    const [rows, countRows] = await Promise.all([
      env.DB.prepare(`SELECT id, project, agent_id, scopes, machine, created_at, status, code FROM enrollments WHERE status IN ('pending','approved','rejected')` + inSql + ` ORDER BY created_at DESC LIMIT 50`).bind(...args).all(),
      env.DB.prepare(`SELECT status, COUNT(*) AS n FROM enrollments WHERE status IN ('pending','approved','rejected')` + inSql + ` GROUP BY status`).bind(...args).all<any>(),
    ]); const counts: Record<string, number> = { pending: 0, approved: 0, rejected: 0, total: 0 };
    for (const r of countRows.results ?? []) { const k = String(r.status ?? ""); const n = Number(r.n ?? 0);
      if (k in counts) counts[k] = n; counts.total += n; }
    return json({ enrollments: rows.results, counts, total: counts.total, limit: 50, returned: rows.results.length, truncated: counts.total > rows.results.length }); }
  const em = path.match(/^\/admin\/enrollments\/([a-f0-9]{16})\/(approve|reject)$/);
  if (em && req.method === "POST") { const id = em[1], verdict = em[2]; const e = await env.DB.prepare("SELECT * FROM enrollments WHERE id = ?").bind(id).first<any>();
    if (!e) return err(404, "not_found");
    if (e.status !== "pending") return err(409, "already_decided");
    if (Date.now() > e.expires_at) { await env.DB.prepare("UPDATE enrollments SET status='expired' WHERE id=?").bind(id).run(); return err(410, "expired"); }
    const who = actor; const now = Date.now();
    if (verdict === "approve") { let scopes = e.scopes; const b: any = await req.json().catch(() => ({}));
      if (Array.isArray(b.scopes) && b.scopes.length) scopes = b.scopes.join(","); const targetAgentId = String(b.agent_id ?? e.agent_id).trim();
      if (!/^[A-Za-z0-9._-]{2,40}$/.test(targetAgentId))
        return err(422, "bad_agent_id: Agent ID 需为 2-40 位字母/数字/点/下划线/短横线");
      if (targetAgentId !== e.agent_id) { const conflict = await env.DB.prepare(
          `SELECT 1 FROM agents WHERE project = ? AND agent_id = ? AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`
        ).bind(e.project, targetAgentId, now).first<any>();
        if (conflict) return err(409, `agent_id_conflict:${targetAgentId}`); }
      { const q = await projectQuota(env, e.project); const n = await activeAgentCountExcluding(env, e.project, targetAgentId);
        if (n >= q.maxAgents) return err(409, `agent_quota_exceeded:${n}/${q.maxAgents}`); }
      await env.DB.prepare(
        `INSERT INTO agents (project, agent_id, role, scopes, token_sha, created_at, expires_at)
         VALUES (?,?,?,?,?,?,NULL)
         ON CONFLICT(project, agent_id, token_sha) DO UPDATE SET
           role = excluded.role, scopes = excluded.scopes,
           revoked_at = NULL, expires_at = NULL, created_at = excluded.created_at`
      ).bind(e.project, targetAgentId, "agent", scopes, e.token_sha, now).run(); await env.DB.prepare(
        `UPDATE agents SET revoked_at = ?
          WHERE project = ? AND agent_id = ? AND revoked_at IS NULL AND token_sha <> ?`
      ).bind(now, e.project, targetAgentId, e.token_sha).run(); await env.DB.prepare("UPDATE enrollments SET status='approved', agent_id=?, scopes=?, decided_at=?, decided_by=? WHERE id=?").bind(targetAgentId, scopes, now, who, id).run();
      return json({ ok: true, status: "approved", agent_id: targetAgentId, previous_agent_id: e.agent_id, renamed: targetAgentId !== e.agent_id, project: e.project, scopes });
    }
    await env.DB.prepare("UPDATE enrollments SET status='rejected', decided_at=?, decided_by=? WHERE id=?").bind(now, who, id).run(); return json({ ok: true, status: "rejected" }); }
  const p = url.pathname;
  if (p === "/admin/visibility" && req.method === "GET")
    return Response.json(await loadPolicy(env));
  if (p === "/admin/visibility" && req.method === "POST") { const b: any = await req.json();
    if (b.mode !== "all" && b.mode !== "list") return err(422, "bad_mode"); const projects = (b.projects ?? []).filter((x: string) => /^[a-z0-9-]+$/.test(x));
    await env.DB.prepare(`INSERT OR REPLACE INTO admin_policy (scope, mode, projects_json, updated_at) VALUES ('*', ?, ?, ?)`
    ).bind(b.mode, JSON.stringify(projects), Date.now()).run(); isoInvalidate("policy"); return Response.json({ ok: true, mode: b.mode, projects }); }
  if (p === "/admin/security/revoke-sessions" && req.method === "POST") { const cur = Number(await sessEpoch(env)) || 0; const next = String(cur + 1);
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('sess_epoch', ?)").bind(next).run(); return json({ ok: true, epoch: next, note: "所有浏览器会话立即失效，需重新登录" }); }
  if (p === "/admin/security/blocks" && req.method === "GET") { const rows = (await env.DB.prepare("SELECT ip, fails, blocked_until FROM login_guard WHERE ip != '__global__' ORDER BY blocked_until DESC LIMIT 200").all<any>()).results; return Response.json({ blocks: rows.map((r) => ({
      ip: r.ip, fails: r.fails, permanent: Number(r.blocked_until) === -1, until: Number(r.blocked_until) === -1 ? null : Number(r.blocked_until),
      active: Number(r.blocked_until) === -1 || Number(r.blocked_until) > Date.now(), })) }); }
  if (p === "/admin/security/unblock" && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
    if (b.ip === "*") await env.DB.prepare("DELETE FROM login_guard WHERE ip != '__global__'").run(); else if (typeof b.ip === "string" && b.ip) await env.DB.prepare("DELETE FROM login_guard WHERE ip = ?").bind(b.ip).run();
    else return err(422, "ip_required"); return Response.json({ ok: true, ip: b.ip }); }
  if (p === "/admin/security/block" && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
    if (!b.ip) return err(422, "ip_required"); const mins = Number(b.minutes ?? 30); const until = mins === 0 ? -1 : Date.now() + mins * 60_000; await env.DB.prepare(
      `INSERT INTO login_guard (ip, fails, first_fail_at, blocked_until) VALUES (?, 20, ?, ?)
       ON CONFLICT(ip) DO UPDATE SET blocked_until = ?`
    ).bind(b.ip, Date.now(), until, until).run(); return Response.json({ ok: true, ip: b.ip, until }); }
  const cleanupMatch = p.match(/^\/admin\/p\/([a-z0-9-]+)\/artifacts\/cleanup$/);
  if (cleanupMatch && req.method === "POST") {
    const project = cleanupMatch[1]; const body: any = await req.json().catch(() => ({}));
    const proj = await env.DB.prepare("SELECT status FROM projects WHERE project = ?").bind(project).first<any>();
    if (!proj) return err(404, "project_not_found");
    const daysRaw = Number(body.days ?? body.older_than_days ?? 7);
    if (!Number.isFinite(daysRaw) || !Number.isInteger(daysRaw) || daysRaw < 1 || daysRaw > 3650)
      return err(422, "bad_days", { hint: "days 必须是 1..3650 的整数" });
    const limitRaw = Number(body.limit ?? 300);
    if (!Number.isFinite(limitRaw) || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 1000)
      return err(422, "bad_limit", { hint: "limit 必须是 1..1000 的整数" });
    const dryRun = body.dry_run === true || body.dry_run === 1 || body.dry_run === "1" || body.dry_run === "true";
    return json(await cleanupProjectArtifacts(env, project, { days: daysRaw, limit: limitRaw, dryRun }));
  }
  if (p === "/admin/projects" && req.method === "GET") { const policy = await loadPolicy(env); const rows = (await env.DB.prepare("SELECT * FROM projects ORDER BY created_at").all<any>()).results;
    const visible = policy.mode === "all" ? rows : rows.filter((r) => policy.projects.includes(r.project));
    const includeHidden = url.searchParams.get("include_hidden") === "1"; return Response.json({ policy, projects: visible, hidden: rows.length - visible.length,
                           ...(includeHidden ? { all_projects: rows } : {}) }); }
  if (p === "/admin/projects" && req.method === "POST") { const b: any = await req.json().catch(() => ({})); const project = String(b.project ?? "").trim();
    if (!/^[a-z0-9-]{2,40}$/.test(project)) return err(422, "bad_project_name"); const boundedInt = (v: any, fallback: number, min: number, max: number) => { const n = Number(v);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback; }; const maxAgents = boundedInt(b.max_agents, 200, 1, 1000);
    const maxStorage = boundedInt(b.max_storage_mb, 2048, 1, 102400); const maxMsgs = boundedInt(b.max_msgs_per_min, 60, 1, 1000);
    const retention = boundedInt(b.retention_days, 30, 1, 3650); const displayName = String(b.display_name ?? project).trim().slice(0, 80) || project;
    const existing = await env.DB.prepare("SELECT * FROM projects WHERE project = ?").bind(project).first<any>();
    if (existing) { return Response.json({ ok: true, created: false, existing: true, project, display_name: existing.display_name, status: existing.status,
        quotas: { max_agents: existing.max_agents, max_storage_mb: existing.max_storage_mb,
                  max_msgs_per_min: existing.max_msgs_per_min, retention_days: existing.retention_days }, }); }
    const now = Date.now(); const inserted = await env.DB.prepare(
      `INSERT OR IGNORE INTO projects
         (project, display_name, status, max_agents, max_storage_mb, max_msgs_per_min,
          retention_days, created_at, created_by, updated_by, updated_at)
       VALUES (?,?, 'active', ?,?,?,?,?,?,?,?)`
    ).bind(project, displayName, maxAgents, maxStorage, maxMsgs, retention, now, actor, actor, now).run(); const created = Number(inserted.meta.changes ?? 0) > 0;
    if (created) { await auditProjectChange(env, project, "create", actor, {}, { project, display_name: displayName, status: "active", max_agents: maxAgents,
        max_storage_mb: maxStorage, max_msgs_per_min: maxMsgs, retention_days: retention, github_repo: "", github_branch: "", }); }
    return Response.json({ ok: true, created, project, display_name: displayName, status: "active", created_by: actor, updated_by: actor, updated_at: now,
      quotas: { max_agents: maxAgents, max_storage_mb: maxStorage, max_msgs_per_min: maxMsgs, retention_days: retention }, }); }
  const projectUpdate = p.match(/^\/admin\/projects\/([a-z0-9-]{2,40})$/);
  if (projectUpdate && req.method === "PATCH") { const project = projectUpdate[1]; const row = await env.DB.prepare("SELECT * FROM projects WHERE project = ?").bind(project).first<any>();
    if (!row) return err(404, "project_not_found"); const b: any = await req.json().catch(() => ({}));
    const status = b.status === undefined ? String(row.status ?? "active") : String(b.status ?? "").toLowerCase();
    if (!["active", "paused", "archived"].includes(status))
      return err(422, "bad_project_status", { hint: "status 只能是 active / paused / archived" }); const displayName = b.display_name === undefined ? String(row.display_name ?? project)
      : String(b.display_name ?? "").trim().slice(0, 80) || project; const repoRaw = b.github_repo === undefined
      ? String(row.github_repo ?? "").trim() : String(b.github_repo ?? "").trim(); const branchRaw = b.github_branch === undefined
      ? String(row.github_branch ?? "").trim() : String(b.github_branch ?? "").trim(); const githubRepo = repoRaw ? normalizeGithubRepo(repoRaw) : "";
    const githubBranch = branchRaw ? normalizeGithubBranch(branchRaw) : "";
    if (repoRaw && !githubRepo)
      return err(422, "bad_github_repo", { hint: "github_repo 格式应为 owner/repo，留空则继承环境变量" });
    if (branchRaw && !githubBranch)
      return err(422, "bad_github_branch", { hint: "github_branch 只能含字母、数字、. _ / -，且不能有 ..；留空则继承环境变量" }); const badQuota = (key: string) => err(422, "bad_project_quota", { hint: `${key} 必须是范围内的整数`, });
    const quotaFields: Array<[string, number, number, number]> = [["max_agents", Number(row.max_agents ?? 200), 1, 1000],
      ["max_storage_mb", Number(row.max_storage_mb ?? 2048), 1, 102400], ["max_msgs_per_min", Number(row.max_msgs_per_min ?? 60), 1, 1000],
      ["retention_days", Number(row.retention_days ?? 30), 1, 3650],]; const next: any = {};
    for (const [key, fallback, min, max] of quotaFields) { if (b[key] === undefined) { next[key] = fallback; continue; }
      const n = Number(b[key]);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max)
        return badQuota(key); next[key] = n; }
    const before = projectConfigOf(row); const after = { project, display_name: displayName, status, max_agents: next.max_agents, max_storage_mb: next.max_storage_mb,
                    max_msgs_per_min: next.max_msgs_per_min, retention_days: next.retention_days, github_repo: githubRepo, github_branch: githubBranch };
    if (!projectConfigChanged(before, after)) { return Response.json({ ok: true, changed: false, project, before, after,
                             updated_by: row.updated_by ?? null, updated_at: row.updated_at ?? null }); }
    const now = Date.now(); await env.DB.prepare(
      `UPDATE projects SET display_name = ?, status = ?, max_agents = ?, max_storage_mb = ?,
         max_msgs_per_min = ?, retention_days = ?, github_repo = ?, github_branch = ?,
         updated_by = ?, updated_at = ?
       WHERE project = ?`
    ).bind(displayName, status, next.max_agents, next.max_storage_mb, next.max_msgs_per_min,
           next.retention_days, githubRepo || null, githubBranch || null, actor, now, project).run(); isoInvalidate(`quota:${project}`); isoInvalidate(`gh:${project}`); isoInvalidate(`auth:${project}:`); await auditProjectChange(env, project, "update", actor, before, after);
    return Response.json({ ok: true, changed: true, project, before, after, updated_by: actor, updated_at: now }); }
  const projectAudit = p.match(/^\/admin\/projects\/([a-z0-9-]{2,40})\/audit$/);
  if (projectAudit && req.method === "GET") { const project = projectAudit[1]; const rawLimit = Number(url.searchParams.get("limit") ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 20; let rows: any[] = []; let migrationRequired = false;
    try { const result = await env.DB.prepare("SELECT id, action, actor, at, before_json, after_json FROM project_audit " + "WHERE project = ? ORDER BY at DESC, id DESC LIMIT ?").bind(project, limit).all<any>(); rows = result.results ?? []; } catch { migrationRequired = true; }
    const entries = rows.map((r: any) => { const parse = (v: any) => { try { return JSON.parse(String(v ?? "{}")); } catch { return {}; } };
      return { id: r.id, action: r.action, actor: r.actor, at: r.at, before: parse(r.before_json), after: parse(r.after_json) }; });
    return json({ ok: true, project, entries, migration_required: migrationRequired }); }
  if (p === "/ver") return json({ ...(await versionPayload()), at: Date.now() }); const m = p.match(/^\/admin\/p\/([a-z0-9-]+)\/(.+)$/);
  if (m) { const [, project, action] = m; const policy = await loadPolicy(env);
    if (policy.mode === "list" && !policy.projects.includes(project))
      return err(403, "project_not_visible"); const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project));
    if (action === "enroll-policy" && (req.method === "GET" || req.method === "POST")) { if (req.method === "GET") { const row = await env.DB.prepare("SELECT auto_enroll FROM projects WHERE project = ?")
          .bind(project).first<any>().catch(() => null); return json({ project, auto_enroll: Number(row?.auto_enroll ?? 0) === 1 }); }
      const b: any = await req.json().catch(() => ({})); const on = b.auto_enroll === true || b.auto_enroll === 1 || b.auto_enroll === "1" ? 1 : 0;
      try { await env.DB.prepare("UPDATE projects SET auto_enroll = ?, updated_at = ? WHERE project = ?").bind(on, Date.now(), project).run(); } catch { return err(409, "migration_required: worker/migrations/20261129-auto-enroll.sql"); }
      return json({ ok: true, project, auto_enroll: on === 1, hint: on === 1 ? "该项目的 /p/enroll 现在免审批：客户端 enroll 落库即签发 token" : "已恢复人工审批；新 enroll 申请会停在 pending" }); }
    if (action === "repo/status" && req.method === "GET") { const cfg = await githubConfig(env, project); const main = await repoMainSha(env, project);
      const key = `applymain:${project}`; const last = await env.DB.prepare("SELECT value, updated_at FROM settings WHERE key = ?").bind(key).first<any>().catch(() => null);
      return json({ repo: cfg.repo || null, branch: cfg.branch, repo_source: cfg.repoSource, branch_source: cfg.branchSource, token_configured: cfg.tokenConfigured,
                    target_sha: main.sha, error: main.error ?? null, last_project_check: last?.value ?? null, last_project_check_at: last?.updated_at ?? null }); }
    if (action === "repo/applicability" && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
      let target = String(b.target_sha ?? "").trim().toLowerCase();
      if (!target) target = (await repoMainSha(env, project)).sha ?? "";
      if (!/^[a-f0-9]{7,64}$/.test(target))
        return err(422, "target_sha_not_hex", { hint: "target_sha 7-64 位十六进制；也可留空用当前配置的基线分支。" }); const notify = b.notify === true; const out = await checkCollectedApplies(env, project, target, notify);
      await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?,?) " + "ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(`applymain:${project}`, target).run().catch(() => {});
      return json({ ok: true, target_sha: target, notified: notify, ...out }); }
    if (action === "idle" && req.method === "GET") { const config = await idleConfig(env, project);
      if (!config.ready) return json({ config, agents: [], migration_required: true }); const r = await stub.fetch(new Request("https://do/agents/idle-list", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project }), })).catch(() => null);
      const d: any = r && r.ok ? await r.json().catch(() => null) : null; const listError = !r || !r.ok || !d || !!d.error || !Array.isArray(d.agents);
      return json({ config, agents: config.enabled && !listError ? d.agents : [], list_error: listError, list_error_detail: d?.error ?? null }); }
    if (action === "idle" && (req.method === "POST" || req.method === "PUT")) { const b: any = await req.json().catch(() => ({}));
      const enabled = b.enabled === false || b.enabled === 0 || b.enabled === "0" ? 0 : 1;
      const idleAfter = Math.max(1, Math.min(86400, Number(b.idle_after_s) || IDLE_AFTER_DEFAULT_S));
      const followup = Math.max(1, Math.min(86400, Number(b.followup_after_s) || IDLE_FOLLOWUP_DEFAULT_S));
      const message = String(b.message ?? "").trim().slice(0, 2000) || IDLE_DEFAULT_MESSAGE;
      try { await env.DB.prepare(
          `INSERT INTO idle_reminder_config
             (project, enabled, idle_after_s, followup_after_s, message, updated_at)
           VALUES (?,?,?,?,?,?)
           ON CONFLICT(project) DO UPDATE SET
             enabled = excluded.enabled,
             idle_after_s = excluded.idle_after_s,
             followup_after_s = excluded.followup_after_s,
             message = excluded.message,
             updated_at = excluded.updated_at`
        ).bind(project, enabled, idleAfter, followup, message, Date.now()).run(); isoInvalidate(`idle:${project}`); } catch (e) { console.warn("idle config save failed", project, e); return err(503, "idle_migration_required"); }
      return json({ ok: true, config: await idleConfig(env, project) }); }
    if (action === "idle/check" && req.method === "POST") { const r = await stub.fetch(new Request("https://do/cron/tick", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project }), })).catch(() => null);
      if (!r || !r.ok) return err(503, "idle_check_failed"); return json(await r.json().catch(() => ({ ok: true }))); }
    if (action === "idle/remind" && req.method === "POST") { const b: any = await req.json().catch(() => ({})); const agentId = String(b?.agent_id ?? "").trim();
      if (!agentId) return err(422, "agent_id_required"); const cfg = await idleConfig(env, project);
      if (!cfg.ready) return err(503, "idle_migration_required");
      if (!cfg.enabled) return err(409, "idle_disabled"); const r = await stub.fetch(new Request("https://do/agents/idle-remind", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project, agent_id: agentId }), })).catch(() => null); const d: any = r ? await r.json().catch(() => ({ error: "idle_remind_failed" }))
                       : { error: "idle_remind_failed" }; return json(d, r?.status || 503); }
    if (action === "agents") return stub.fetch(new Request("https://do/agent/list"));
    if (action === "agents/config" && req.method === "POST") { const b: any = await req.json().catch(() => ({})); const r = await stub.fetch(new Request("https://do/agents/config", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, project }), }));
      return Response.json(await r.json().catch(() => ({})), { status: r.status }); }
    if (action === "webhook" && req.method === "GET")
      return stub.fetch(new Request("https://do/webhook/get"));
    if (action === "webhook" && (req.method === "PUT" || req.method === "POST")) { const b: any = await req.json().catch(() => ({}));
      const r = await stub.fetch(new Request("https://do/webhook/set", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, project }), }));
      return Response.json(await r.json().catch(() => ({})), { status: r.status }); }
    if (action === "webhook/test" && req.method === "POST") { const r = await stub.fetch(new Request("https://do/webhook/test", { method: "POST" }));
      return Response.json(await r.json().catch(() => ({})), { status: r.status }); }
    if (action === "observability" && req.method === "GET") { const windowMs = Number(url.searchParams.get("window_ms") ?? 24 * 60 * 60_000);
      const r = await stub.fetch(new Request("https://do/observability", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, window_ms: windowMs }),
      })); const d: any = await r.json().catch(() => ({})); return json({ ...d, server_version: { sdk: SDK_VERSION, build: BUILD_TAG,
                                            at: new Date().toISOString() } }, r.status); }
    if (action === "error-stats" && req.method === "GET") {
      const rawDays = url.searchParams.get("days");
      const days = rawDays === null || rawDays.trim() === "" ? 7 : Number(rawDays);
      if (!Number.isFinite(days) || !Number.isInteger(days) || days < 1 || days > 30)
        return err(422, "bad_days", { hint: "days 必须是 1..30 的整数" });
      return d1ErrorSummary(env, project, days); }
    if (action === "tasks/timeline" && req.method === "GET") { const taskId = String(url.searchParams.get("task_id") ?? "").trim();
      if (!taskId) return err(422, "task_id_required"); const r = await stub.fetch(new Request("https://do/tasks/timeline", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project, task_id: taskId, sender: "admin" }), })); return Response.json(await r.json().catch(() => ({})), { status: r.status }); }
    if ((action === "tasks/update-body" || action === "tasks/update") && (req.method === "POST" || req.method === "PATCH")) { const b: any = await req.json().catch(() => ({}));
      if (!String(b.task_id ?? "").trim()) return err(422, "task_id_required"); const r = await stub.fetch(new Request("https://do/tasks/update-body", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, project, sender: "admin" }), }));
      const d: any = await r.json().catch(() => ({})); return Response.json(d, { status: r.status }); }
    if (action === "tasks/unhold" && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
      const raw = Array.isArray(b.task_ids) ? b.task_ids : typeof b.task_ids === "string" ? [b.task_ids] : b.task_id ? [b.task_id] : [];
      const ids = [...new Set<string>(raw.map((x: any) => String(x ?? "").trim()).filter((x: string) => !!x))];
      if (!ids.length) return err(422, "task_ids_required");
      const r = await stub.fetch(new Request("https://do/tasks/admin-hold", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project, sender: "admin", task_ids: ids, hold: false, reason: String(b.reason ?? "").slice(0, 240) }), }));
      return Response.json(await r.json().catch(() => ({})), { status: r.status }); }
    if (action === "tasks/hold" && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
      const raw = Array.isArray(b.task_ids) ? b.task_ids : typeof b.task_ids === "string" ? [b.task_ids] : b.task_id ? [b.task_id] : [];
      const ids = [...new Set<string>(raw.map((x: any) => String(x ?? "").trim()).filter((x: string) => !!x))];
      if (!ids.length) return err(422, "task_ids_required"); if (ids.length > 100) return err(422, "too_many_tasks");
      if (ids.some((x) => x.length > 128)) return err(422, "bad_task_id");
      const r = await stub.fetch(new Request("https://do/tasks/admin-hold", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project, sender: "admin", task_ids: ids, hold: b.hold !== false, reason: String(b.reason ?? "").slice(0, 240) }), }));
      return Response.json(await r.json().catch(() => ({})), { status: r.status }); }
    if (action === "tasks/merge" && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
      if (!String(b.task_id ?? "").trim()) return err(422, "task_id_required"); const r = await stub.fetch(new Request("https://do/tasks/admin-merge", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, project, sender: "admin" }), }));
      return Response.json(await r.json().catch(() => ({})), { status: r.status }); }
    if (action === "tasks/requeue" && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
      if (!String(b.task_id ?? "").trim()) return err(422, "task_id_required"); const r = await stub.fetch(new Request("https://do/tasks/admin-requeue", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, project, sender: "admin" }), }));
      return Response.json(await r.json().catch(() => ({})), { status: r.status }); }
    if (action === "ci" && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
      const status = String(b.status ?? b.state ?? "").trim().toLowerCase();
      if (!["ok", "red", "green", "failed", "passed", "pending"].includes(status))
        return err(422, "bad_ci_status"); const normalized = ["red", "failed"].includes(status) ? "red"
        : ["ok", "green", "passed"].includes(status) ? "green" : "pending";
      const sha = String(b.sha ?? b.commit ?? "").trim().toLowerCase().slice(0, 64);
      if (sha && !/^[a-f0-9]{7,64}$/.test(sha)) return err(422, "bad_commit_sha"); const now = Date.now(); const r = await stub.fetch(new Request("https://do/publish", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, sender: "admin", topic: "ci", kind: "status",
          payload: { status: normalized, sha: sha || null, branch: String(b.branch ?? "main").trim().slice(0, 120) || "main",
                     url: String(b.url ?? "").trim().slice(0, 500) || null, summary: String(b.summary ?? "").trim().slice(0, 500) || null,
                     message: normalized === "red" ? "main CI 变红" : `CI ${normalized}` }, dedupe_key: `ci:${normalized}:${sha}:${now}`, }), }));
      return Response.json({ ok: r.ok, ci: normalized, sha: sha || null, branch: String(b.branch ?? "main") }, { status: r.ok ? 200 : r.status }); }
    if (action === "tasks/retry" && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
      if (!String(b.task_id ?? "").trim()) return err(422, "task_id_required"); const r = await stub.fetch(new Request("https://do/tasks/admin-retry", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, project, sender: "admin" }), }));
      return Response.json(await r.json().catch(() => ({})), { status: r.status }); }
    if (action === "tasks/allocate-id" && req.method === "POST") { const b: any = await req.json().catch(() => ({})); const r = await stub.fetch(new Request("https://do/tasks/allocate-id", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, project, sender: "admin" }), }));
      return Response.json(await r.json().catch(() => ({})), { status: r.status }); }
    if (action === "tasks" && req.method === "POST") { const b: any = await req.json().catch(() => ({})); const quota = await projectQuota(env, project);
      const r = await stub.fetch(new Request("https://do/tasks/create", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...b, project, sender: "admin", max_per_min: quota.maxMsgsPerMin, enforce_agent_limit: false }), }));
      const d: any = await r.json().catch(() => ({}));
      if (r.ok && d?.task_id && b.to && !d.hold) { const ar = await stub.fetch(new Request("https://do/agent/list")); const ad: any = await ar.json().catch(() => ({ agents: [] }));
        const hb = (ad.agents ?? []).find((a: any) => a.agent_id === b.to); const seen = Number(hb?.last_seen_ms ?? hb?.last_hb_ms ?? 0);
        const age = seen > 0 ? Date.now() - seen : Infinity; d.wake = d.wake ?? { channel: "inbox", target: b.to, online: age <= 300_000,
                             alive: age <= 120_000 ? "alive" : age <= 300_000 ? "late" : "offline" }; const warning = await taskLoadWarning(stub, String(b.to));
        if (warning) d.warning = warning; }
      return Response.json(d, { status: r.status }); }
    if (action === "tasks/blocked-aging" && req.method === "GET")
      return stub.fetch(new Request("https://do/tasks/blocked-aging"));
    if (action === "tasks/annotate-block" && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
      if (!String(b.task_id ?? "").trim()) return err(422, "task_id_required"); const dr = await stub.fetch(new Request("https://do/tasks/annotate-block", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, project, sender: "admin" }), }));
      const d: any = await dr.json().catch(() => ({})); return Response.json(d, { status: dr.status }); }
    if (action === "tasks" && req.method === "GET") { const summaryOnly = url.searchParams.get("summary") === "1";
      const doParams = new URLSearchParams();
      for (const k of ["state", "agent", "q", "limit", "offset", "full"]) { const v = url.searchParams.get(k); if (v !== null && v !== "") doParams.set(k, v); }
      if (summaryOnly) doParams.set("summary", "1");
      const qs = doParams.toString(); const r = await stub.fetch(new Request("https://do/tasks/list" + (qs ? "?" + qs : "")));
      if (!r.ok) return r; const data: any = await r.json().catch(() => ({ tasks: [] }));
      if (summaryOnly) return Response.json(data);
      const rows: any[] = data.tasks ?? [];
      const { pending: byTask, collected: collectedBy } = await submissionCountsForTasks(env, project,
        rows.map((t: any) => String(t.task_id ?? t.id ?? "")).filter(Boolean));
      data.tasks = rows.map((t: any) => {
        const id = String(t.task_id ?? t.id ?? ""); const col = collectedBy.get(id) ?? { n: 0, oldest: 0 };
        return {...t,
          collected: col.n, oldest_collected_at: col.oldest || null, unmerged_collected: col.n > 0 && !t.merged_sha,
          pending_review: byTask.get(id) ?? 0, to_online: !t.owner && t.to ? (t.to_online ?? null) : null,
          to_alive: !t.owner && t.to ? (t.to_alive ?? null) : null, }; });
      return Response.json(data); }
    if (["tasks/close", "tasks/reclaim", "tasks/reassign"].includes(action) && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
      if (!String(b.task_id ?? "").trim()) return err(422, "task_id_required"); const doAction = action === "tasks/close" ? "tasks/admin-close"
        : action === "tasks/reclaim" ? "tasks/admin-reclaim" : "tasks/admin-reassign"; const dr = await stub.fetch(new Request("https://do/" + doAction, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...b, project, sender: "admin" }), }));
      const d: any = await dr.json().catch(() => ({})); let brief: any = null;
      if (action === "tasks/reassign" && dr.ok && b.to && d.brief_embedded !== true) { try { brief = await publishTaskBrief(env, project, String(b.task_id), String(b.to),
                                         String(b.reason ?? "").slice(0, 240)); } catch (e: any) { brief = { error: "brief_failed" }; }
        d.brief = brief; }
      if (action === "tasks/reassign" && dr.ok && b.to) { const warning = await taskLoadWarning(stub, String(b.to));
        if (warning) d.warning = warning; }
      return Response.json(d, { status: dr.status }); }
    if (action === "issues" && req.method === "GET") return listAdminIssues(env, project, url);
    const issueAction = action.match(/^issues\/([A-Za-z0-9._:-]{1,128})(?:\/(close|reopen|merge|dispatch))?$/);
    if (issueAction && req.method === "POST") { const [, issueId, op] = issueAction;
      if (!op) return err(405, "method_not_allowed"); const row = await env.DB.prepare("SELECT * FROM issues WHERE project = ? AND issue_id = ?").bind(project, issueId).first<any>();
      if (!row) return err(404, "issue_not_found"); const now = Date.now(); const b: any = await req.json().catch(() => ({}));
      if (op === "close") { if (row.status === "merged") return err(409, "issue_merged");
        const reason = String(b.reason ?? "").trim().slice(0, 240) || "管理员关闭"; const upd = await env.DB.prepare(
          `UPDATE issues SET status = 'closed', closed_at = ?, closed_by = 'admin',
             close_reason = ?, updated_at = ? WHERE project = ? AND issue_id = ? AND status != 'merged'`
        ).bind(now, reason, now, project, issueId).run();
        if (upd.meta.changes === 0) return err(409, "issue_merged"); await publishIssueEvent(env, project, { ...row, status: "closed" }, "closed",
                                { close_reason: reason }); return json({ ok: true, issue_id: issueId, status: "closed", close_reason: reason }); }
      if (op === "reopen") { const clearTask = row.closed_by === "task"; const upd = await env.DB.prepare(
          `UPDATE issues SET status = 'open', closed_at = NULL, closed_by = NULL,
             close_reason = NULL, merged_into = NULL, task_id = ${clearTask ? "NULL" : "task_id"},
             updated_at = ?
           WHERE project = ? AND issue_id = ? AND status IN ('closed', 'merged')`
        ).bind(now, project, issueId).run();
        if (upd.meta.changes === 0) return err(409, "issue_not_reopenable"); await publishIssueEvent(env, project, { ...row, status: "open",
                                                task_id: clearTask ? null : row.task_id }, "reopened", { task_id_cleared: clearTask });
        return json({ ok: true, issue_id: issueId, status: "open", task_id_cleared: clearTask }); }
      if (op === "merge") { const into = String(b.into ?? "").trim();
        if (!/^[A-Za-z0-9._:-]{1,128}$/.test(into)) return err(422, "into_required");
        if (into === issueId) return err(422, "merge_self");
        if (row.status !== "open") return err(409, "issue_not_open");
        if (row.task_id) return err(409, "issue_has_task", { task_id: row.task_id,
          hint: "该 Issue 已挂任务，不能直接合并；先让节点 release 该任务（或管理员关闭/取回），再重试 merge。",
          use: { release: { method: "POST", path: `/p/${project}/tasks/release`, body_template: { task_id: row.task_id, state: "open", note: "重复 Issue 合并前释放" } },
                 close: { method: "POST", path: `/console/admin/p/${project}/tasks/close`, body_template: { task_id: row.task_id, reason: "重复 Issue 合并" } } } });
        const target = await env.DB.prepare("SELECT issue_id, status, task_id FROM issues WHERE project = ? AND issue_id = ?").bind(project, into).first<any>();
        if (!target) return err(404, "target_issue_not_found");
        if (target.status !== "open") return err(409, "target_not_open"); const upd = await env.DB.prepare(
          `UPDATE issues SET status = 'merged', merged_into = ?, closed_at = ?, closed_by = 'admin',
             close_reason = 'merged', updated_at = ? WHERE project = ? AND issue_id = ?
             AND status = 'open' AND task_id IS NULL`
        ).bind(into, now, now, project, issueId).run();
        if (upd.meta.changes === 0) return err(409, "issue_changed"); await publishIssueEvent(env, project, { ...row, status: "merged" }, "merged", { merged_into: into });
        return json({ ok: true, issue_id: issueId, status: "merged", merged_into: into }); }
      const out = await dispatchIssueToTask(env, project, issueId, { to: b.to === undefined || b.to === null || String(b.to).trim() === ""
          ? null : String(b.to).trim(), sender: "admin", title: b.title, body: b.body, });
      if (!out.ok) return out.detail ? json(out.detail, out.status) : err(out.status, out.error);
      const target = b.to === undefined || b.to === null || String(b.to).trim() === "" ? "" : String(b.to).trim();
      const warning = target ? await taskLoadWarning(stub, target) : null;
      await publishIssueEvent(env, project, { ...row, status: "open", task_id: out.task_id }, "dispatched",
                              { target: target || "public", warning: warning ? warning.warning ?? null : null });
      return json({ ok: true, issue_id: issueId, status: "open", task_id: out.task_id, dispatched: true, task_link: out.task, ...(warning ? { warning } : {}) }); }
    if (action === "snapshot") return stub.fetch(new Request("https://do/snapshot")); const agentActivityMatch = action.match(/^agent\/([A-Za-z0-9._:-]{1,80})\/activity$/);
    if (agentActivityMatch && req.method === "GET") { const id = decodeURIComponent(agentActivityMatch[1]);
      const days = analyticsDays(url.searchParams.get("days"), 7); return json(await loadAgentActivity(env, project, id, days)); }
    const agentControlMatch = action.match(/^agent\/([A-Za-z0-9._:-]{1,80})\/control$/);
    if (agentControlMatch && req.method === "POST") { const id = decodeURIComponent(agentControlMatch[1]); const b: any = await req.json().catch(() => ({}));
      const remote: any = {};
      if ("auto_forward" in b) remote.auto_forward = b.auto_forward;
      if ("debug" in b) remote.debug = b.debug;
      if ("heartbeat_s" in b) remote.heartbeat_s = b.heartbeat_s;
      if (!Object.keys(remote).length) return err(422, "control_field_required"); const dr = await stub.fetch(new Request("https://do/agent/control", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent_id: id, remote_control: remote, sender: "admin" }), }));
      const d: any = await dr.json().catch(() => ({ error: "agent_control_failed" })); return json(d, dr.status); }
    if (action === "revoke" && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
      const ids: string[] = Array.isArray(b.agents) ? b.agents.filter(Boolean) : [];
      if (!ids.length) return err(422, "agents_required");
      if (!b.confirm) return err(422, "confirm_required"); const done = [];
      for (const id of ids) { await env.DB.prepare(`UPDATE agents SET revoked_at=? WHERE project=? AND agent_id=? AND revoked_at IS NULL`)
          .bind(Date.now(), project, id).run(); isoInvalidate(`auth:${project}:`); await stub.fetch(new Request("https://do/agent/remove", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ agent_id: id }), })).catch(() => {}); done.push(id); }
      return json({ ok: true, revoked: done }); }
    if (action.startsWith("agent/") && req.method === "GET") { const id = decodeURIComponent(action.slice(6));
      const days = analyticsDays(url.searchParams.get("days"), 7); const activity = await loadAgentActivity(env, project, id, days); let client: any = null;
      let clientAvailable = false;
      try { const cr = await stub.fetch(new Request(`https://do/agent/get?id=${encodeURIComponent(id)}`)); const cd: any = await cr.json().catch(() => null);
        if (!cr.ok || !cd || !cd.agent) throw new Error(`agent_get_${cr.status}`); client = cd.agent; clientAvailable = true; } catch {  }
      const hb = await env.DB.prepare(
        `SELECT bucket,cpu_pct,mem_used_mb,disk_used_pct,work_state FROM hb_hist
         WHERE project=? AND agent_id=? ORDER BY bucket DESC LIMIT 120`
      ).bind(project, id).all(); const subs = await env.DB.prepare(
        `SELECT submission_id,state,kind,title,base_sha,task_id,review_state,created_at,updated_at
           FROM submissions WHERE project=? AND agent_id=?
          ORDER BY created_at DESC LIMIT 50`
      ).bind(project, id).all(); const ag = await env.DB.prepare(
        `SELECT agent_id,role,scopes,created_at,expires_at,revoked_at FROM agents
         WHERE project=? AND agent_id=? AND revoked_at IS NULL
         ORDER BY created_at DESC LIMIT 1`).bind(project, id).first();
      let inbox: any = { messages: [] }; let messagesAvailable = false;
      try { const ir = await stub.fetch(new Request(`https://do/inbox?since=0&limit=200&agent=*&desc=1`)); const idata: any = await ir.json();
        if (!ir.ok || !idata || !Array.isArray(idata.messages)) throw new Error("inbox_bad_payload"); inbox = idata; messagesAvailable = true; } catch {  }
      const msgs = (inbox.messages ?? []).filter((m: any) => m.sender === id || (Array.isArray(m.to) ? m.to.includes(id) : m.to === id)).slice(-30); let allTasks: any[] = [];
      let tasksKnown = false;
      try { const tr = await stub.fetch(new Request("https://do/tasks/list")); const td: any = await tr.json();
        if (!tr.ok || !td || !Array.isArray(td.tasks)) throw new Error("task_list_bad_payload"); allTasks = td.tasks; tasksKnown = true; } catch {  }
      const touches = (t: any) => { const to = Array.isArray(t.to) ? t.to : t.to ? [t.to] : []; return t.owner === id || to.includes(id) || t.released_by === id
          || t.reassigned_from === id || t.reclaimed_from === id; }; const tasks = allTasks.filter(touches).sort((a: any, b: any) =>
        Number(b.updated_at ?? b.created_at ?? 0) - Number(a.updated_at ?? a.created_at ?? 0));
      const taskState: Record<string, number> = { open: 0, claimed: 0, released: 0, blocked: 0, done: 0 };
      for (const t of tasks) taskState[t.state] = (taskState[t.state] ?? 0) + 1; const subStats: any = await env.DB.prepare(
        `SELECT COUNT(*) total,
                SUM(CASE WHEN review_state='approved' THEN 1 ELSE 0 END) approved,
                SUM(CASE WHEN review_state IN ('rejected','needs_rework') THEN 1 ELSE 0 END) rejected,
                SUM(CASE WHEN review_state IN ('pending','accepted') THEN 1 ELSE 0 END) pending
           FROM submissions WHERE project=? AND agent_id=?`
      ).bind(project, id).first().catch(() => null); const issueStats: any = await env.DB.prepare(
        `SELECT COUNT(*) total,
                SUM(CASE WHEN status='open' THEN 1 ELSE 0 END) open,
                SUM(CASE WHEN status='closed' THEN 1 ELSE 0 END) closed,
                SUM(CASE WHEN status='merged' THEN 1 ELSE 0 END) merged
           FROM issues WHERE project=? AND reporter=?`
      ).bind(project, id).first().catch(() => null); const issues = await env.DB.prepare(
        `SELECT issue_id,title,status,priority,created_at,closed_at FROM issues
          WHERE project=? AND reporter=? ORDER BY created_at DESC LIMIT 12`
      ).bind(project, id).all().catch(() => ({ results: [] })); const idle: any = await env.DB.prepare(
        `SELECT last_active_ms,idle_since_ms,reminded_at,flagged_at FROM agent_idle
          WHERE project=? AND agent_id=?`
      ).bind(project, id).first().catch(() => null); const num = (x: any) => x === null || x === undefined ? null : Number(x); const num0 = (x: any) => Number(x ?? 0);
      return json({ agent: ag, client, client_available: clientAvailable, activity, hb: hb.results ?? [], submissions: subs.results ?? [], messages: msgs,
        messages_available: messagesAvailable, tasks: tasksKnown ? tasks.slice(0, 60) : [], issues: issues.results ?? [], stats_available: { tasks: tasksKnown,
          submissions: !!subStats, issues: !!issueStats, }, idle: idle ? { last_active_ms: num0(idle.last_active_ms), idle_since_ms: num0(idle.idle_since_ms),
          reminded_at: num0(idle.reminded_at), flagged_at: num0(idle.flagged_at), } : null, stats: { tasks_total: tasksKnown ? tasks.length : null,
          tasks_open: tasksKnown ? taskState.open : null, tasks_claimed: tasksKnown ? taskState.claimed : null, tasks_released: tasksKnown ? taskState.released : null,
          tasks_blocked: tasksKnown ? taskState.blocked : null, tasks_done: tasksKnown ? taskState.done : null, tasks_failed: tasksKnown ? (taskState.failed ?? 0) : null,
          submissions_total: num(subStats?.total), submissions_approved: subStats ? Number(subStats.approved ?? 0) : null,
          submissions_rejected: subStats ? Number(subStats.rejected ?? 0) : null, submissions_pending: subStats ? Number(subStats.pending ?? 0) : null,
          issues_total: issueStats ? Number(issueStats.total ?? 0) : null, issues_open: issueStats ? Number(issueStats.open ?? 0) : null,
          issues_closed: issueStats ? Number(issueStats.closed ?? 0) : null, issues_merged: issueStats ? Number(issueStats.merged ?? 0) : null,
          last_active_ms: idle?.last_active_ms ?? null, idle_since_ms: idle?.idle_since_ms ?? null, }, }); }
    if ((action === "send" || action === "messages") && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
      const targets: string[] = Array.isArray(b.to) ? b.to.filter(Boolean) : b.to ? [String(b.to)] : [];
      if (!targets.length) return err(422, "target_required");
      if (!b.body && !b.title) return err(422, "empty_message"); const out = [];
      for (const t of targets) { const kind = String(b.kind ?? "notice"); const workItem = b.work_item === true && !!b.task_id;
        const r = await stub.fetch(new Request("https://do/publish", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
            project, sender: "admin", topic: b.topic ?? "admin", kind, to: t,
            payload: { title: b.title ?? "", body: workItem ? withTaskExecutionRule(b.body ?? "") : (b.body ?? ""),
                       notice: b.notice !== false && !workItem,...(workItem ? { work_item: true, task_id: b.task_id } : {}),
                       action_required: { kind, ack_required: !!b.ack_required } }, max_per_min: (await projectQuota(env, project)).maxMsgsPerMin,
            dedupe_key: `dm:${t}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, }), })); out.push({ to: t, ...(await r.json<any>().catch(() => ({}))) }); }
      return json({ ok: true, sent: out, channel: "inbox" }); }
    if (action === "messages" && req.method === "GET") {
      const rawLimit = Number(url.searchParams.get("limit") ?? 200);
      const limit = Math.max(1, Math.min(500, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 200));
      const before = String(url.searchParams.get("before") ?? "").trim(); const since = String(url.searchParams.get("since") ?? "").trim();
      const qs = new URLSearchParams({ since: /^\d+$/.test(since) ? since : "0", limit: String(limit), agent: "*", desc: "1" });
      if (/^\d+$/.test(before)) qs.set("before", before);
      return stub.fetch(new Request(`https://do/inbox?${qs.toString()}`)); }
    if (action === "broadcast") { if (req.method !== "POST") return err(405, "method_not_allowed"); const b: any = await req.json();
      const quota = await projectQuota(env, project); return stub.fetch(new Request("https://do/broadcast", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...b, project, sender: "admin", max_per_min: quota.maxMsgsPerMin }), })); }
    if (action === "submissions" && req.method === "POST") { const b: any = await req.json().catch(() => ({}));
      if (!b.submission_id || !/^[a-zA-Z0-9._:-]{1,128}$/.test(String(b.submission_id).trim()))
        return err(422, "submission_id_required");
      if (!b.agent_id) return err(422, "agent_id_required");
      if (!b.base_sha) return err(422, "base_sha_required");
      if (!/^[a-f0-9]{7,64}$/.test(String(b.base_sha))) return err(422, "base_sha_not_hex"); const agentId = String(b.agent_id).trim();
      if (!/^[a-zA-Z0-9._:-]{1,80}$/.test(agentId)) return err(422, "bad_agent_id"); const activeAgent = await env.DB.prepare(
        `SELECT 1 FROM agents WHERE project = ? AND agent_id = ? AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`
      ).bind(project, agentId, Date.now()).first<any>();
      if (!activeAgent) return err(422, "agent_not_found"); const scan = JSON.stringify({ title: b.title, refs: b.refs, checks: b.checks });
      if (/(AKIA[0-9A-Z]{16}|-----BEGIN[^"]{0,40}PRIVATE KEY|ghp_[A-Za-z0-9]{20,}|xox[baprs]-)/.test(scan))
        return err(422, "secret_detected");
      const localPathProbe = JSON.stringify({ title: b.title, notes: b.notes, report: b.report }).match(/(?:[A-Za-z]:\\|\/home\/[^\s"]+\/workspace\/)[^\s"]*synapse-deliveries[^\s"]*/i);
      if (localPathProbe)
        return err(422, "local_path_in_delivery", { path: String(localPathProbe[0]).slice(0, 300), hint: "交付元数据不能引用执行机本机路径；先把文件 PUT /p/{project}/artifact/{sha} 上传，再用 refs 的 sha256 引用。", use: {
          upload: { method: "PUT", path: `/p/${project}/artifact/<sha256>` }, submit: { method: "POST", path: `/p/${project}/submissions` } } });
      const norm = normalizeRefs(b.refs);
      if (norm.error) return err(422, norm.error);
      for (const r of norm.refs) { let obj: any = null;
        for (let attempt = 0; attempt < 3 && !obj; attempt++) { obj = await env.BLOBS.head(`p/${project}/artifacts/${r.sha256}`);
          if (!obj) await new Promise((resolve) => setTimeout(resolve, 80)); }
        if (!obj) return err(422, "blob_missing", { ref: r.sha256, hint: "R2 里没有这个 artifact。先 PUT /p/{project}/artifact/{sha} 并确认返回 200；刚 upload 就 submit 的传播延迟可原样重试一次。", use: { upload: { method: "PUT", path: `/p/${project}/artifact/<sha256>` } }, }); }
      const kind = String(b.kind ?? "patch"); const allowOvertake = b.allow_overtake === true;
      const repoRaw = b.repo === undefined || b.repo === null ? "" : String(b.repo).trim(); let repoOverride = "";
      if (repoRaw) { const cfg = await githubConfig(env, project); const normalized = normalizeGithubRepo(repoRaw); const allowed = [cfg.repo, cfg.envRepo].filter(Boolean);
        if (!normalized || !allowed.includes(normalized))
          return err(422, "repo_not_allowed", { repo: repoRaw, allowed, hint: "repo 只能是项目配置的基线仓库或全局 GITHUB_REPO；留空则用项目默认仓库。", }); repoOverride = normalized; }
      const overtakeReason = String(b.overtake_reason ?? "").trim().slice(0, 240);
      if (allowOvertake && !overtakeReason) return err(422, "overtake_reason_required"); const rev = await resolveRevisionSubmission(
        env, project, agentId, b.revision_of ?? b.supersedes ?? b.rebase_of, kind, b.task_id === undefined || b.task_id === null ? null : String(b.task_id).trim(), true);
      if (rev.error) return rev.error; const bind = await resolveSubmissionTask(env, project, agentId, rev.taskId ?? b.task_id, allowOvertake, false, !!rev.row, b.claim_id);
      if (bind.error) return bind.error; const missing = deliveryFormatMissing(kind, norm.refs).concat(deliveryChecksMissing(kind, b.checks));
      if (missing.length) return deliveryFormatError(project, kind, missing); const effectiveRepo = repoOverride || await taskRepoOverride(env, project, bind.task);
      const contentMissing = await deliveryFormatContentMissing(env, project, kind, norm.refs, String(b.base_sha), b.checks, effectiveRepo);
      if (contentMissing.length) return deliveryFormatError(project, kind, contentMissing); const receiptBase = await submissionReceiptBase(env, project, norm.refs);
      const submittedBase = String(b.base_sha).trim().toLowerCase();
      const storedBase = receiptBase && (receiptBase.startsWith(submittedBase) || submittedBase.startsWith(receiptBase))
        ? (receiptBase.length >= submittedBase.length ? receiptBase : submittedBase) : submittedBase; const taskId = bind.taskId;
      const crossTaskRevision = rev.crossTask === true; const sid = String(b.submission_id).trim(); const now = Date.now();
      const contentDup = await findContentDuplicate(env, project, { agentId, taskId, baseSha: storedBase, kind,
        title: String(b.title ?? ""), refs: norm.refs, checks: b.checks ?? {}, supersedesId: rev.row?.submission_id ?? null, });
      if (contentDup) { return json({ submission_id: contentDup.submission_id, state: contentDup.state, review_state: contentDup.review_state,
          deduped: true, dedupe_reason: "same_content", duplicate_of: contentDup.submission_id, task_id: contentDup.task_id ?? taskId,
          task_assignee: contentDup.task_assignee ?? bind.assigneeAtSubmit ?? null, auto_bound: bind.autoBound, base_sha: contentDup.base_sha ?? storedBase,
          base_sha_receipt: receiptBase, base_sha_source: "normalized_receipt", want_next: b.want_next === true, auto_release: null, next_task: null, next_error: "duplicate_submission",
          next_directive: continueDirective(null, project, "duplicate_submission"), next_delivery: null, report: null, report_error: null, next: submissionNext(project, contentDup.submission_id,
                               contentDup.task_id ?? taskId, contentDup.state), }); }
      const res = await env.DB.prepare(
        `INSERT OR IGNORE INTO submissions
         (project, submission_id, agent_id, task_id, task_assignee, overtake, overtake_reason,
          base_sha, kind, title, refs_json, checks_json, supersedes_id, state, review_state, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'delivered', 'pending', ?, ?)`
      ).bind(project, sid, agentId, taskId, bind.assigneeAtSubmit ?? rev.row?.task_assignee ?? null, bind.overtake ? 1 : 0, bind.overtake ? overtakeReason : null,
             storedBase, kind, b.title ?? "", JSON.stringify(norm.refs), JSON.stringify(b.checks ?? {}), rev.row?.submission_id ?? null, now, now).run();
      if (res.meta.changes === 0) { const old = await env.DB.prepare("SELECT agent_id,task_id,state,review_state FROM submissions WHERE project = ? AND submission_id = ?").bind(project, sid).first<any>();
        if (old?.agent_id !== agentId) return err(409, "submission_id_conflict", { hint: "submission_id 已被其它 agent 占用；换一个 ID，或使用内容哈希生成稳定 ID。",
          use: { method: "POST", path: `/x/admin/p/${project}/submissions`, body_template: { submission_id: "sub-<new-id>" } }, });
        if (String(old?.state) === "archived" || String(old?.review_state) === "withdrawn") return err(409, "submission_archived", {
          submission_id: sid, state: old?.state, review_state: old?.review_state, hint: "这个 submission_id 已撤回归档，重试不能复活它；换新 ID 重新交付，或先 GET submissions 查看状态。",
          use: { method: "POST", path: `/x/admin/p/${project}/submissions`, body_template: { submission_id: "sub-<new-id>" } }, });
        const report = await inlineReportAfterSubmission(stub, project, agentId, sid, String(old?.task_id ?? taskId ?? ""), String(b.title ?? ""), b.report);
        const auto = await autoNextAfterSubmission(stub, project, agentId, sid, String(old?.task_id ?? taskId ?? ""), b.want_next === true);
        return json({ submission_id: sid, state: old?.state ?? "delivered", review_state: old?.review_state ?? "pending",
                      deduped: true, seq: null, task_id: old?.task_id ?? taskId,
                      task_assignee: bind.assigneeAtSubmit ?? rev.row?.task_assignee ?? null, auto_bound: bind.autoBound,
                      report: report?.report_id ? { report_id: report.report_id, seq: report.seq ?? null } : null, report_error: report?.error ?? null,
                      want_next: b.want_next === true, auto_release: auto.auto_release ?? null, next_task: auto.next_task ?? null,
                      next_directive: auto.next_directive ?? continueDirective(auto.next_task ?? null, project, auto.next_error ?? null, auto.next_delivery ?? null), next_delivery: auto.next_delivery ?? null, claim_id: auto.claim_id ?? null,
                      claim_expires_at: auto.claim_expires_at ?? null, next_error: auto.next_error ?? null, next_source: auto.next_source ?? null,
                      next: submissionNext(project, sid, old?.task_id ?? taskId, old?.state ?? "delivered") }); }
      if (rev.row?.submission_id) { await env.DB.prepare(
          `UPDATE submissions SET superseded_by = ?
            WHERE project = ? AND submission_id = ? AND superseded_by IS NULL`
        ).bind(sid, project, rev.row.submission_id).run(); }
      const seq = await stub.fetch(new Request("https://do/publish", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project, sender: agentId, topic: "artifact", kind, payload: { submission_id: sid, task_id: taskId,
                                          task_assignee: bind.assigneeAtSubmit ?? rev.row?.task_assignee ?? null, kind, title: b.title ?? "", base_sha: storedBase,
                                          review_state: "pending", refs: norm.refs, supersedes_id: rev.row?.submission_id ?? null,
                                          revision_scope: crossTaskRevision ? "cross_task" : (rev.row ? "same_task" : null),
                                          overtake: bind.overtake, overtake_reason: bind.overtake ? overtakeReason : null }, dedupe_key: `sub:${sid}` }), }));
      const seqBody = await seq.json(); const report = await inlineReportAfterSubmission(stub, project, agentId, sid, taskId, String(b.title ?? ""), b.report);
      const auto = await autoNextAfterSubmission(stub, project, agentId, sid, taskId, b.want_next === true);
      return Response.json({ submission_id: sid, state: "delivered", review_state: "pending", task_id: taskId,
                             task_assignee: bind.assigneeAtSubmit ?? rev.row?.task_assignee ?? null, auto_bound: bind.autoBound, revision_of: rev.row?.submission_id ?? null,
                             revision_scope: crossTaskRevision ? "cross_task" : (rev.row ? "same_task" : null), base_sha: storedBase, base_sha_receipt: receiptBase,
                             base_sha_source: "normalized_receipt", apply_state: "unknown", overtake: bind.overtake, seq: seqBody,
                             report: report?.report_id ? { report_id: report.report_id, seq: report.seq ?? null } : null, report_error: report?.error ?? null,
                             want_next: b.want_next === true, auto_release: auto.auto_release ?? null, next_task: auto.next_task ?? null,
                             next_directive: auto.next_directive ?? continueDirective(auto.next_task ?? null, project, auto.next_error ?? null, auto.next_delivery ?? null), next_delivery: auto.next_delivery ?? null,
                             claim_id: auto.claim_id ?? null, claim_expires_at: auto.claim_expires_at ?? null,
                             next_error: auto.next_error ?? null, next_source: auto.next_source ?? null, next: submissionNext(project, sid, taskId, "delivered") }); }
    const bun = action.match(/^submissions\/([^/]+)\/bundle$/);
    if (bun && req.method === "GET") return bundleSubmission(env, project, bun[1], "", true);
    if (action === "submissions" && req.method === "GET")
      return listSubmissions(env, project, url, true); const col = action.match(/^submissions\/([^/]+)\/(collect|archive|result)$/);
    if (col && req.method === "POST") { const [, id, op] = col; const row = await env.DB.prepare("SELECT submission_id, task_id, kind, state, review_state, agent_id FROM submissions WHERE project = ? AND submission_id = ?").bind(project, id).first<any>();
      if (!row) return err(404, "submission_not_found");
      if (op === "result") { const b: any = await req.json().catch(() => ({})); const raw = String(b.result ?? "").trim(); const verdict = raw.toLowerCase();
        const allowed = ["pending", "accepted", "approved", "rejected", "needs_rework"];
        if (!allowed.includes(verdict)) { await env.DB.prepare(`UPDATE submissions SET result = ?, updated_at = ? WHERE project = ? AND submission_id = ?`)
            .bind(raw, Date.now(), project, id).run(); return json({ ok: true, review_state: row.review_state ?? "pending", legacy: true }); }
        const note = String(b.note ?? "").trim().slice(0, 4000); const now = Date.now(); await env.DB.prepare(
          `UPDATE submissions
              SET review_state = ?, result = ?, reviewed_at = ?, reviewed_by = 'admin', updated_at = ?
            WHERE project = ? AND submission_id = ?`
        ).bind(verdict, note || raw, now, now, project, id).run(); await publishSubmissionEvent(env, project, row, verdict, {
          review_state: verdict, note: note || raw, reviewed_at: now, }); let taskLink: any = null;
        if (verdict === "approved" && row.task_id) { try { taskLink = await settleTaskAfterSubmission(env, project, row.task_id, "approval"); }
          catch (e: any) { taskLink = { error: "settle_unreachable" }; } }
        return json({ ok: true, review_state: verdict, task_id: row.task_id ?? null, task_link: taskLink }); }
      const state = op === "collect" ? "collected" : "archived"; const wasPending = row.review_state === "pending" || row.review_state === null;
      const review = op === "collect" && wasPending ? (String(row.kind) === "report" ? "accepted" : "approved") : row.review_state; const now = Date.now();
      await env.DB.prepare(
        `UPDATE submissions SET state = ?, review_state = COALESCE(?, review_state),
           reviewed_at = CASE WHEN ? = 'approved' AND reviewed_at IS NULL THEN ? ELSE reviewed_at END,
           reviewed_by = CASE WHEN ? = 'approved' AND reviewed_by IS NULL THEN 'collection' ELSE reviewed_by END,
           updated_at = ?
          WHERE project = ? AND submission_id = ?`
      ).bind(state, review, review, now, review, now, project, id).run(); await publishSubmissionEvent(env, project, row, op === "collect" ? "collected" : "archived", {
        review_state: review, state, reviewed_at: now, }); let taskLink: any = null;
      if (row.task_id) { try { taskLink = await settleTaskAfterSubmission(env, project, row.task_id, "collection"); } catch (e: any) { taskLink = { error: "settle_unreachable" }; } }
      return Response.json({ ok: true, task_link: taskLink }); } }
  if (p === "/admin/agents/move" && req.method === "POST") { const b: any = await req.json().catch(() => null);
    if (!b || typeof b !== "object") return err(400, "bad_json");
    if (!/^[a-z0-9-]{2,40}$/.test(String(b.from_project ?? ""))) return err(422, "bad_from_project");
    if (!/^[a-z0-9-]{2,40}$/.test(String(b.to_project ?? ""))) return err(422, "bad_to_project");
    if (b.from_project === b.to_project) return err(422, "same_project");
    if (!/^[a-zA-Z0-9._-]{2,40}$/.test(String(b.agent_id ?? ""))) return err(422, "bad_agent_id"); const keepSource = b.keep_source === true;
    const ttlDays = b.ttl_days === undefined ? 30 : Number(b.ttl_days);
    if (!Number.isFinite(ttlDays) || ttlDays < 0 || ttlDays > 3650) return err(422, "bad_ttl"); const targetProject = await env.DB.prepare("SELECT status FROM projects WHERE project = ?")
      .bind(b.to_project).first<any>();
    if (!targetProject || targetProject.status !== "active") return err(404, "target_project_not_found"); const source = await env.DB.prepare(
      `SELECT role, scopes FROM agents
        WHERE project = ? AND agent_id = ? AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
        ORDER BY created_at DESC LIMIT 1`
    ).bind(b.from_project, b.agent_id, Date.now()).first<any>();
    if (!source) return err(404, "source_agent_not_found"); const role = source.role === "admin" ? "admin" : source.role === "observer" ? "observer" : "agent";
    const scopes = String(source.scopes || "").split(",").map((x: string) => x.trim()).filter(Boolean);
    if (!scopes.length) return err(422, "source_agent_has_no_scopes"); const targetSame = await env.DB.prepare(
      `SELECT 1 FROM agents
        WHERE project = ? AND agent_id = ? AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?) LIMIT 1`
    ).bind(b.to_project, b.agent_id, Date.now()).first<any>(); const q = await projectQuota(env, b.to_project); const n = await activeAgentCount(env, b.to_project);
    if (!targetSame && n >= q.maxAgents) return err(409, `agent_quota_exceeded:${n}/${q.maxAgents}`); const plain = randomHex(32);
    const expiresAt = ttlDays > 0 ? Date.now() + ttlDays * 86400_000 : null; await env.DB.prepare("UPDATE agents SET revoked_at = ? WHERE project = ? AND agent_id = ? AND revoked_at IS NULL").bind(Date.now(), b.to_project, b.agent_id).run(); isoInvalidate(`auth:${b.to_project}:`);
    await env.DB.prepare(`INSERT INTO agents (project, agent_id, role, scopes, token_sha, created_at, expires_at) VALUES (?,?,?,?,?,?,?)`
    ).bind(b.to_project, b.agent_id, role, scopes.join(","), await sha256(plain), Date.now(), expiresAt).run();
    if (!keepSource) { await env.DB.prepare("UPDATE agents SET revoked_at = ? WHERE project = ? AND agent_id = ? AND revoked_at IS NULL").bind(Date.now(), b.from_project, b.agent_id).run(); isoInvalidate(`auth:${b.from_project}:`); }
    return Response.json({ token: plain, agent_id: b.agent_id, from_project: b.from_project, to_project: b.to_project, role, scopes: scopes.join(","),
      expires_at: expiresAt, ttl_days: ttlDays, kept_source: keepSource, }); }
  if (p === "/admin/agents" && req.method === "POST") { const b: any = await req.json().catch(() => null);
    if (!b || typeof b !== "object") return err(400, "bad_json");
    if (!/^[a-z0-9-]{2,40}$/.test(String(b.project ?? ""))) return err(422, "bad_project_name");
    if (!/^[a-zA-Z0-9._-]{2,40}$/.test(String(b.agent_id ?? ""))) return err(422, "bad_agent_id"); const role = b.role ?? "agent";
    if (role !== "admin" && role !== "agent" && role !== "observer") return err(422, "bad_role");
    const proj = await env.DB.prepare("SELECT status FROM projects WHERE project = ?").bind(b.project).first<any>();
    if (!proj || proj.status !== "active") return err(404, "project_not_found"); let list: string[];
    if (b.scopes === undefined || b.scopes === null || b.scopes === "") { list = role === "admin" ? [...ADMIN_SCOPES]
        : role === "observer" ? [...OBSERVER_SCOPES] : [...AGENT_SCOPES]; } else if (typeof b.scopes === "string") {
      list = b.scopes.split(",").map((x: string) => x.trim()).filter(Boolean); } else if (Array.isArray(b.scopes)) {
      list = b.scopes.map((x: any) => String(x).trim()).filter(Boolean); } else { return err(422, "bad_scopes"); }
    const unknown = list.filter((x) => !ALL_SCOPES.has(x));
    if (unknown.length) return err(422, `unknown_scopes:${unknown.join(",")}`);
    if (!list.length) return err(422, "empty_scopes");
    if (role !== "admin" && list.includes("admin")) return err(422, "admin_scope_requires_admin");
    if (role === "admin" && !list.includes("admin")) list.unshift("admin"); const plain = randomHex(32);
    const ttlDays = b.ttl_days === undefined ? 30 : Number(b.ttl_days);
    if (!Number.isFinite(ttlDays) || ttlDays < 0 || ttlDays > 3650) return err(422, "bad_ttl"); const expiresAt = ttlDays > 0 ? Date.now() + ttlDays * 86400_000 : null;
    const prev = await env.DB.prepare("SELECT 1 FROM agents WHERE project = ? AND agent_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) LIMIT 1").bind(b.project, b.agent_id, Date.now()).first<any>(); { const q = await projectQuota(env, b.project);
      const n = await activeAgentCount(env, b.project);
      if (!prev && n >= q.maxAgents) return err(409, `agent_quota_exceeded:${n}/${q.maxAgents}`); }
    if (b.rotate !== false) { await env.DB.prepare("UPDATE agents SET revoked_at = ? WHERE project = ? AND agent_id = ? AND revoked_at IS NULL").bind(Date.now(), b.project, b.agent_id).run(); isoInvalidate(`auth:${b.project}:`); }
    await env.DB.prepare(`INSERT INTO agents (project, agent_id, role, scopes, token_sha, created_at, expires_at) VALUES (?,?,?,?,?,?,?)`
    ).bind(b.project, b.agent_id, role, list.join(","), await sha256(plain), Date.now(), expiresAt).run();
    return Response.json({ token: plain, agent_id: b.agent_id, role, scopes: list.join(","), expires_at: expiresAt, ttl_days: ttlDays }); }
  if (p === "/admin/agents" && req.method === "PATCH") { const b: any = await req.json().catch(() => null);
    if (!b || typeof b !== "object") return err(400, "bad_json");
    if (!/^[a-z0-9-]{2,40}$/.test(String(b.project ?? ""))) return err(422, "bad_project_name");
    if (!/^[a-zA-Z0-9._-]{2,40}$/.test(String(b.agent_id ?? ""))) return err(422, "bad_agent_id"); const ag = await env.DB.prepare(
      `SELECT role, scopes FROM agents
       WHERE project=? AND agent_id=? AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY created_at DESC LIMIT 1`
    ).bind(b.project, b.agent_id, Date.now()).first<any>();
    if (!ag) return err(404, "agent_not_found"); let list: string[];
    if (b.scopes === undefined || b.scopes === null || b.scopes === "") { return err(422, "bad_scopes"); } else if (typeof b.scopes === "string") {
      list = b.scopes.split(",").map((x: string) => x.trim()).filter(Boolean); } else if (Array.isArray(b.scopes)) {
      list = b.scopes.map((x: any) => String(x).trim()).filter(Boolean); } else { return err(422, "bad_scopes"); }
    list = [...new Set(list)]; const unknown = list.filter((x) => !ALL_SCOPES.has(x));
    if (unknown.length) return err(422, `unknown_scopes:${unknown.join(",")}`);
    if (!list.length) return err(422, "empty_scopes");
    if (ag.role !== "admin" && list.includes("admin")) return err(422, "admin_scope_requires_admin");
    if (ag.role === "admin" && !list.includes("admin")) list.unshift("admin"); const r = await env.DB.prepare("UPDATE agents SET scopes = ? WHERE project = ? AND agent_id = ? AND role = ? AND revoked_at IS NULL"
    ).bind(list.join(","), b.project, b.agent_id, ag.role).run(); isoInvalidate(`auth:${b.project}:`); return Response.json({ ok: true, agent_id: b.agent_id, role: ag.role,
      scopes: list.join(","), updated: r.meta.changes, }); }
  if (p === "/admin/agents" && req.method === "DELETE") { const b: any = await req.json().catch(() => ({}));
    if (!b.project || !b.agent_id) return err(422, "project_and_agent_required"); const r = await env.DB.prepare("UPDATE agents SET revoked_at = ? WHERE project = ? AND agent_id = ? AND revoked_at IS NULL").bind(Date.now(), b.project, b.agent_id).run(); isoInvalidate(`auth:${b.project}:`);
    const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + b.project)); await stub.fetch(new Request("https://do/agent/remove", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent_id: b.agent_id }), })).catch(() => {});
    return Response.json({ ok: true, revoked_keys: r.meta.changes }); }
  return err(404, "unknown_admin_action"); }
const CRC_TABLE = (() => { const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) { let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[i] = c >>> 0; }
  return t; })();
function crc32(u8: Uint8Array) { let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function zipStore(files: { name: string; data: Uint8Array }[]): Uint8Array { const enc = new TextEncoder();
  const chunks: Uint8Array[] = []; const central: Uint8Array[] = []; let offset = 0; const u16 = (n: number) => new Uint8Array([n & 0xff, (n >>> 8) & 0xff]);
  const u32 = (n: number) => new Uint8Array([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]);
  for (const f of files) { const nameB = enc.encode(f.name); const crc = crc32(f.data); const local = [u32(0x04034b50), u16(20), u16(0), u16(0), u16(0), u16(0x21),
      u32(crc), u32(f.data.length), u32(f.data.length), u16(nameB.length), u16(0),]; const localSize = 30 + nameB.length; chunks.push(...local, nameB, f.data); central.push(
      u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(0), u16(0x21), u32(crc), u32(f.data.length), u32(f.data.length), u16(nameB.length),
      u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), nameB); offset += localSize + f.data.length; }
  const cdStart = offset; let cdSize = 0;
  for (const c of central) { chunks.push(c); cdSize += c.length; }
  chunks.push(u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length), u32(cdSize), u32(cdStart), u16(0));
  const total = chunks.reduce((n, c) => n + c.length, 0); const out = new Uint8Array(total); let pos = 0;
  for (const c of chunks) { out.set(c, pos); pos += c.length; }
  return out; }
type ZipEntry = { name: string;
  bytes: number; data?: Uint8Array; open?: () => Promise<ReadableStream<Uint8Array>>; };
function bytesConcat(parts: Uint8Array[]): Uint8Array { const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total); let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out; }
function crc32Update(crc: number, u8: Uint8Array): number { let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function zipStream(entries: ZipEntry[]): ReadableStream<Uint8Array> { const enc = new TextEncoder();
  const u16 = (n: number) => new Uint8Array([n & 0xff, (n >>> 8) & 0xff]);
  const u32 = (n: number) => new Uint8Array([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]); const central: Uint8Array[] = [];
  async function* chunks(): AsyncGenerator<Uint8Array> { let offset = 0;
    for (const e of entries) { const name = enc.encode(e.name || "artifact.bin"); const local = bytesConcat([u32(0x04034b50), u16(20), u16(0x0808), u16(0), u16(0), u16(0x21),
        u32(0), u32(0), u32(0), u16(name.length), u16(0),]); const localOffset = offset; const head = bytesConcat([local, name]); yield head; offset += head.length;
      let crc = 0; let size = 0;
      if (e.data) { crc = crc32(e.data); size = e.data.length; yield e.data; offset += e.data.length; } else if (e.open) { const stream = await e.open();
        const reader = stream.getReader();
        try { while (true) { const { done, value } = await reader.read();
            if (done) break;
            if (!value || !value.length) continue; crc = crc32Update(crc, value); size += value.length; yield value; offset += value.length; } } finally {
          reader.releaseLock(); } }
      const desc = bytesConcat([u32(0x08074b50), u32(crc), u32(size), u32(size)]); yield desc; offset += desc.length; central.push(bytesConcat([
        u32(0x02014b50), u16(20), u16(20), u16(0x0808), u16(0), u16(0), u16(0x21), u32(crc), u32(size), u32(size), u16(name.length), u16(0), u16(0), u16(0), u16(0),
        u32(0), u32(localOffset), name,])); }
    const cdStart = offset; let cdSize = 0;
    for (const c of central) { yield c; offset += c.length; cdSize += c.length; }
    yield bytesConcat([u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(cdSize), u32(cdStart), u16(0)]); }
  const iterator = chunks(); return new ReadableStream<Uint8Array>({ async pull(controller) { try { const { done, value } = await iterator.next();
        if (done) controller.close(); else if (value) controller.enqueue(value); } catch (e) { controller.error(e); } },
    async cancel() { try { await iterator.return(undefined); } catch {} }, }); }
async function listPublicTasks(env: Env, project: string, url: URL) { const raw = Number(url.searchParams.get("limit") ?? 50);
  const limit = Number.isFinite(raw) ? Math.max(1, Math.min(100, raw)) : 50; const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project));
  const r = await stub.fetch(new Request("https://do/tasks/list?state=open"));
  if (!r.ok) return err(r.status, "task_list_failed"); const d: any = await r.json().catch(() => ({ tasks: [] })); const tasks = (d.tasks ?? [])
    .filter((t: any) => t && t.state === "open" && !t.to && !t.owner).sort((a: any, b: any) => Number(a.effective_priority ?? a.priority ?? 2)
      - Number(b.effective_priority ?? b.priority ?? 2) || Number(a.deadline_at ?? Infinity) - Number(b.deadline_at ?? Infinity)
      || Number(a.created_at ?? 0) - Number(b.created_at ?? 0)).slice(0, limit).map((t: any) => ({ task_id: t.task_id ?? t.id, title: t.title ?? "",
      body: t.body ?? "", priority: Number(t.priority ?? 2), effective_priority: Number(t.effective_priority ?? t.priority ?? 2), deadline_at: t.deadline_at ?? null,
      attempts: Number(t.attempts ?? 0), max_attempts: Number(t.max_attempts ?? 3), created_at: t.created_at ?? 0, updated_at: t.updated_at ?? 0,
      ...(t.issue_id ? { issue_id: t.issue_id } : {}), })); return json({ tasks, count: tasks.length, limit }); }
async function listBlockedTasks(env: Env, project: string, url: URL) { const raw = Number(url.searchParams.get("limit") ?? 50);
  const limit = Number.isFinite(raw) ? Math.max(1, Math.min(200, raw)) : 50; const all = (await projectTasks(env, project, "blocked")).filter((t: any) => t && t.state === "blocked");
  const tasks = all.sort((a: any, b: any) => Number(b.blocked_at ?? 0) - Number(a.blocked_at ?? 0)).slice(0, limit).map((t: any) => {
      const raw = String(t.blocked_reason ?? "").trim(); const reason = raw && raw !== "unspecified" ? raw : ""; return {
        task_id: t.task_id ?? t.id ?? "", title: t.title ?? "", blocked_at: Number(t.blocked_at ?? 0),
        blocked_for_ms: t.blocked_at ? Math.max(0, Date.now() - Number(t.blocked_at)) : 0, blocked_reason: reason || "（未填写原因：旧版释放没带 reason，管理台可补录）",
        blocked_by: t.blocked_by ?? t.released_by ?? null, unblock_when: t.unblock_when ?? null, to: t.to ?? null, priority: Number(t.priority ?? 2),
        attempts: Number(t.attempts ?? 0), issue_id: t.issue_id ?? null, updated_at: Number(t.updated_at ?? 0), }; }); const byBy: Record<string, number> = {};
  for (const t of tasks) { const k = String(t.blocked_by ?? "unknown"); byBy[k] = (byBy[k] ?? 0) + 1; }
  return json({ tasks, count: tasks.length, total: all.length, limit, by_blocked_by: byBy }); }
function taskBelongsToAgent(t: any, agentId: string): boolean { if (!t || !agentId) return false;
  if (t.owner === agentId) return true; const to = Array.isArray(t.to) ? t.to.includes(agentId) : t.to === agentId;
  if (t.released_by === agentId) return true; return !!to; }
function agentTaskView(t: any, agentId: string) { return { task_id: t.task_id ?? t.id ?? "", title: t.title ?? "", body: t.body ?? "",
    state: t.state ?? "", owner: t.owner ?? null, to: t.to ?? null, dispatch_state: t.dispatch_state ?? (t.to && t.state === "claimed" ? "active"
      : t.to && t.state === "open" ? "notified" : "closed"), queue_position: Number(t.queue_position ?? 0), dispatch_count: Number(t.dispatch_count ?? 0),
    priority: Number(t.priority ?? 2), effective_priority: Number(t.effective_priority ?? t.priority ?? 2), deadline_at: t.deadline_at ?? null,
    deadline_left_ms: t.deadline_at ? Number(t.deadline_at) - Date.now() : null, sla_breached: !!t.deadline_at && Number(t.deadline_at) <= Date.now()
      && t.state !== "done" && t.state !== "failed", attempts: Number(t.attempts ?? 0), max_attempts: Number(t.max_attempts ?? 3),
    retry_in_ms: t.next_retry_at ? Math.max(0, Number(t.next_retry_at) - Date.now()) : null, dead_letter: t.dead_letter === true, issue_id: t.issue_id ?? null,
    created_at: t.created_at ?? 0, updated_at: t.updated_at ?? 0, lease_until: t.lease_until ?? 0, pending_submissions: Number(t.pending_submissions ?? 0),
    pending_review: Number(t.pending_review ?? 0), merged_sha: t.merged_sha ?? null, merged_at: t.merged_at ?? null, merged_by: t.merged_by ?? null,
    merged_branch: t.merged_branch ?? null, blocked_at: t.blocked_at ?? 0, blocked_for_ms: t.state === "blocked" && t.blocked_at
      ? Math.max(0, Date.now() - Number(t.blocked_at)) : 0, blocked_reason: t.state === "blocked" ? (String(t.blocked_reason ?? "").trim() === "unspecified"
          ? "（未填写原因：旧版释放只写了 unspecified，可让管理台补录）" : String(t.blocked_reason ?? "").trim() || "（未填写原因：旧版释放没带 reason，可让管理台补录）") : "",
    blocked_by: t.state === "blocked" ? (t.blocked_by ?? t.released_by ?? null) : null, unblock_when: t.state === "blocked" ? (t.unblock_when ?? null) : null,
    released_by: t.released_by ?? null, counts_toward_limit: t.state === "claimed" && t.owner === agentId, }; }
function relatedTaskRefs(task: any, tasks: any[]): any[] { const text = `${String(task?.title ?? "")}\n${String(task?.body ?? "")}`;
  const tokens = new Set<string>();
  for (const m of text.matchAll(/(?:^|[^A-Za-z0-9._-])((?:T-FIX|ROAD)-[A-Za-z0-9._-]{2,64})/gi))
    tokens.add(m[1]);
  if (!tokens.size) return []; const self = String(task?.task_id ?? task?.id ?? ""); return tasks.filter((t: any) => {
    const id = String(t.task_id ?? t.id ?? "");
    if (!id || id === self) return false;
    if (tokens.has(id)) return true; const blob = `${String(t.title ?? "")}\n${String(t.body ?? "")}`; return [...tokens].some((tok) => blob.includes(tok));
  }).slice(0, 50).map((t: any) => ({ task_id: String(t.task_id ?? t.id ?? ""), title: String(t.title ?? ""), state: String(t.state ?? ""),
    owner: t.owner ?? null, to: t.to ?? null, dispatch_state: t.dispatch_state ?? null, })); }
async function activeTaskLimitFor(env: Env, project: string, agentId: string): Promise<number> {
  const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project)); const r = await stub.fetch(new Request("https://do/tasks/active-load", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent_id: agentId, seen: true }), })).catch(() => null);
  const d: any = r && r.ok ? await r.json().catch(() => ({})) : {}; const n = Number(d?.limit ?? 0); return Number.isFinite(n) && n > 0 ? n : ACTIVE_TASK_LIMIT; }
async function listMyTasks(env: Env, project: string, url: URL, agentId: string) { const raw = Number(url.searchParams.get("limit") ?? 50);
  const limit = Number.isFinite(raw) ? Math.max(1, Math.min(100, raw)) : 50;
  const [allTasks, taskLim] = await Promise.all([projectTasks(env, project, "", agentId), activeTaskLimitFor(env, project, agentId)]);
  const mine = allTasks.filter((t: any) => taskBelongsToAgent(t, agentId)).sort((a: any, b: any) => Number(b.updated_at ?? b.created_at ?? 0) - Number(a.updated_at ?? a.created_at ?? 0));
  const active = mine.filter((t: any) => t.state === "claimed" && t.owner === agentId).length; const tasks = mine.slice(0, limit).map((t: any) => agentTaskView(t, agentId));
  return json({ tasks, count: tasks.length, mine: true, quota: { limit: taskLim, active_tasks: active } }); }
async function getTaskForAgent(env: Env, project: string, taskId: string, agentId: string, isAdmin: boolean) { const tasks = await projectTasks(env, project);
  const task = tasks.find((t: any) => String(t.task_id ?? t.id ?? "") === taskId);
  if (!task) return err(404, "task_not_found"); return json({...agentTaskView(task, agentId), visibility: "project", related_tasks: relatedTaskRefs(task, tasks), }); }
async function getTaskTimelineForAgent(env: Env, project: string, taskId: string, agentId: string, isAdmin: boolean) { const tasks = await projectTasks(env, project);
  const task = tasks.find((t: any) => String(t.task_id ?? t.id ?? "") === taskId);
  if (!task)
    return err(404, "task_not_found", { hint: "先 GET /p/{project}/tasks?limit=... 或直接按任务正文的 task_id 重试。" }); const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project));
  const r = await stub.fetch(new Request("https://do/tasks/timeline", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ project, task_id: taskId, agent_id: agentId }), })); const d: any = await r.json().catch(() => ({}));
  if (!r.ok) return json(d, r.status); const issue = d?.issue ? { issue_id: d.issue.issue_id, title: d.issue.title, status: d.issue.status,
    task_id: d.issue.task_id, reporter: d.issue.reporter, priority: d.issue.priority, merged_into: d.issue.merged_into ?? null, close_reason: d.issue.close_reason ?? null,
    closed_by: d.issue.closed_by ?? null, created_at: d.issue.created_at, closed_at: d.issue.closed_at ?? null, updated_at: d.issue.updated_at, } : null; return json({
    task_id: taskId, task: agentTaskView(task, agentId), related_tasks: relatedTaskRefs(task, tasks), issue, ci: d?.ci ?? null,
    events: Array.isArray(d?.events) ? d.events : [], count: Number(d?.count ?? 0), truncated: !!d?.truncated, }); }
async function bootstrapPayload(env: Env, project: string, auth: any) {
  const agentId = String(auth.agentId ?? "");
  const [tasks, quota, activeTaskLimit, applyConflict] = await Promise.all([
    projectTasks(env, project),
    projectQuota(env, project).catch(() => null),
    activeTaskLimitFor(env, project, agentId),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM submissions WHERE project = ? AND agent_id = ? AND apply_state = 'conflict' AND state IN ('delivered','collected')`).bind(project, agentId).first<any>().catch(() => null),
  ]);
  const mine = tasks.filter((t: any) => taskBelongsToAgent(t, agentId));
  const active = mine.filter((t: any) => t.state === "claimed" && t.owner === agentId);
  const directed = mine.filter((t: any) => t.state === "open" && t.to === agentId); return json({ ok: true, agent_id: agentId, project, role: auth.role, scopes: auth.scopes ?? [],
    server_version: { sdk: SDK_VERSION, build: BUILD_TAG }, generated_at: Date.now(), project_status: auth.projectStatus ?? "active",
    apply_conflicts: Number(applyConflict?.n ?? 0), limits: { active_task_limit: activeTaskLimit, active_tasks: active.length,
      max_messages_per_min: quota?.maxMsgsPerMin ?? null, max_storage_mb: quota?.maxStorageMb ?? null, },
    active_tasks: active.slice(0, 20).map((t: any) => agentTaskView(t, agentId)), directed_tasks: directed.slice(0, 20).map((t: any) => agentTaskView(t, agentId)),
    public_claimable: tasks.filter((t: any) => t.state === "open" && !t.to && !t.dead_letter).length, next: {
      claim_next: { method: "POST", path: `/p/${project}/tasks/claim-next`, required_scope: "tasks.claim" },
      mine: { method: "GET", path: `/p/${project}/tasks?mine=1` }, public_pool: { method: "GET", path: `/p/${project}/tasks` },
      applies_conflict: { method: "GET", path: `/p/${project}/submissions?mine=1&applies=conflict` },
      inbox: { method: "GET", path: `/p/${project}/inbox?since=0` }, skill: { method: "GET", path: "/skill" }, }, }); }
function receiptTemplate(project: string, url: URL) { const base = String(url.searchParams.get("base_sha") ?? "").trim();
  if (base && !/^[a-f0-9]{7,64}$/i.test(base)) return err(422, "base_sha_not_hex", { hint: "base_sha 用 7-64 位十六进制；留空则模板里用 <base_sha> 占位。", }); const task = String(url.searchParams.get("task_id") ?? "").trim();
  const kind = String(url.searchParams.get("kind") ?? "patch").trim().toLowerCase(); const docLike = isDocKind(kind); const b = base || "<base_sha>";
  const template = (docLike ? [`base: ${b}`, "branch: <branch>", "commit: <commit>", "doc: <正文相对路径，如 docs/xxx.md>", "tests: n/a（文档单无需测试）", "fmt: n/a", "clippy: n/a", "logs: <随包上传的日志/证据路径>", "artifacts: <可选，本次交付包含的其它产物路径，逗号分隔>", "",
    `<!-- task_id: ${task || "<task_id>"} -->`,] : [`base: ${b}`, "branch: <branch>", "commit: <commit>", "box: <box>", "fmt: pass", "clippy: pass", "tests: pass", "logs: <path>", "artifacts: <可选，本次交付包含的其它产物路径，逗号分隔>",
    "", `<!-- task_id: ${task || "<task_id>"} -->`,]).join("\n"); return json({ template, filename: "RECEIPT.md", kind, required_fields: docLike
      ? ["base", "branch", "commit", "logs"] : ["base", "branch", "commit", "box", "fmt", "clippy", "tests", "logs"],
    note: docLike ? "文档单：fmt/clippy/tests 写 n/a 即可，不会被要求填测试数字；logs/artifacts 里写的路径必须随交付上传（refs 文件名或 zip 内条目），否则提交会被 422。" : "把占位符替换成实际值；commit/base 用 7-64 位十六进制，base 必须等于提交的 base_sha；与 patch 一起放到 refs。logs/artifacts 里写的路径必须随交付上传，否则提交会被 422。", use: { submit: { method: "POST", path: `/p/${project}/submissions` }, skill: { method: "GET", path: "/skill#交付格式" }, },
  }); }
async function listAdminIssues(env: Env, project: string, url: URL) {
  const rawStatus = String(url.searchParams.get("status") ?? "").trim().toLowerCase();
  if (rawStatus && !["open", "closed", "merged", "all"].includes(rawStatus))
    return err(422, "bad_status", { hint: "status 可选 open / closed / merged / all；不传等同 all" });
  const status = rawStatus || "all";
  const rawLimit = Number(url.searchParams.get("limit") ?? 100);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 100;
  const rawOffset = Number(url.searchParams.get("offset") ?? 0);
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
  const where = status === "all" ? "project = ?" : "project = ? AND status = ?";
  const vals: any[] = status === "all" ? [project] : [project, status];
  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM issues WHERE ${where}`).bind(...vals).first<any>();
  const rows = await env.DB.prepare(
    `SELECT issue_id, title, body, status, priority, labels, reporter, task_id,
            merged_into, close_reason, closed_by, created_at, updated_at, closed_at
       FROM issues WHERE ${where} ORDER BY updated_at DESC, issue_id ASC LIMIT ? OFFSET ?`
  ).bind(...vals, limit, offset).all<any>();
  const countRows = await env.DB.prepare("SELECT status, COUNT(*) AS n FROM issues WHERE project = ? GROUP BY status").bind(project).all<any>();
  const counts: Record<string, number> = { open: 0, closed: 0, merged: 0 };
  for (const r of countRows.results ?? []) { const k = String(r.status ?? ""); if (k in counts) counts[k] = Number(r.n ?? 0); }
  const issues = rows.results ?? []; const total = Number(totalRow?.n ?? issues.length);
  const nextOffset = offset + issues.length < total ? offset + issues.length : null;
  return json({ issues, counts, count: issues.length, total, limit, offset, status,
    has_more: nextOffset !== null, next_offset: nextOffset });
}
async function listOpenIssues(env: Env, project: string, url: URL) { const rawLimit = Number(url.searchParams.get("limit") ?? 50);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, rawLimit)) : 50; const rawOffset = Number(url.searchParams.get("offset") ?? 0);
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
  const requested = String(url.searchParams.get("status") ?? url.searchParams.get("state") ?? "open").trim().toLowerCase();
  const status = ["open", "closed", "merged", "all"].includes(requested) ? requested : "open";
  const taskId = String(url.searchParams.get("task_id") ?? "").trim(); const claimable = url.searchParams.get("claimable") === "1";
  const includeTracked = url.searchParams.get("include_tracked") === "1";
  const order = String(url.searchParams.get("order") ?? "asc").toLowerCase() === "desc" ? "DESC" : "ASC"; let where = "project = ?";
  const params: any[] = [project];
  if (status !== "all") { where += " AND status = ?"; params.push(status); }
  if (taskId) { where += " AND task_id = ?"; params.push(taskId); }
  if (!taskId && (claimable || (status === "open" && !includeTracked))) where += " AND task_id IS NULL";
  const fields = `issue_id, title, body, status, priority, labels, reporter, task_id,
                  merged_into, close_reason, closed_by, created_at, updated_at, closed_at`;
  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM issues WHERE ${where}`).bind(...params).first<any>(); const rows = await env.DB.prepare(
    `SELECT ${fields} FROM issues WHERE ${where}
      ORDER BY created_at ${order}, issue_id ${order} LIMIT ? OFFSET ?`
  ).bind(...params, limit, offset).all<any>(); const issues = rows.results ?? []; const total = Number(totalRow?.n ?? issues.length);
  const nextOffset = offset + issues.length < total ? offset + issues.length : null;
  return json({ issues, count: issues.length, total, limit, offset, status, has_more: nextOffset !== null, next_offset: nextOffset }); }
async function projectCiStatus(env: Env, project: string, url: URL) { const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project));
  const r = await stub.fetch(new Request("https://do/ci/status", { headers: { "content-type": "application/json" }, })); const d: any = await r.json().catch(() => ({ ci: null }));
  const requested = String(url.searchParams.get("sha") ?? "").trim().toLowerCase();
  if (requested && !/^[a-f0-9]{7,64}$/.test(requested))
    return err(422, "bad_commit_sha", { hint: "sha 用 7-64 位十六进制；不传则返回 main 最近一次 CI。" }); const ci = d?.ci ?? null; const matches = !requested || !ci ? null
    : String(ci.sha ?? "").toLowerCase().startsWith(requested) || requested.startsWith(String(ci.sha ?? "").toLowerCase());
  return json({ ci, requested_sha: requested || null, matches, note: "ci 是项目最近一条 ci.status；matches=false 说明这次 CI 不是你要的 sha。", server_version: { sdk: SDK_VERSION, build: BUILD_TAG } }); }
async function submissionCiStatus(env: Env, project: string, submissionId: string, agentId: string, isAdmin: boolean) { const row = await env.DB.prepare("SELECT * FROM submissions WHERE project = ? AND submission_id = ?")
    .bind(project, submissionId).first<any>();
  if (!row) return err(404, "submission_not_found", { hint: "先 GET /p/{project}/submissions?mine=1 找自己的 submission_id。", }); const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project));
  const latest = await stub.fetch(new Request("https://do/ci/status", { headers: { "content-type": "application/json" },
  })).then((r) => r.json<any>().catch(() => ({ ci: null }))).catch(() => ({ ci: null })); const tasks = await taskListFromDo(stub);
  const task = tasks.find((t: any) => String(t.task_id ?? t.id ?? "") === String(row.task_id ?? ""));
  const expected = String(task?.merged_sha ?? row.base_sha ?? "").trim().toLowerCase(); const ci = latest?.ci ?? null; const matches = ci && expected
    ? (String(ci.sha ?? "").toLowerCase().startsWith(expected) || expected.startsWith(String(ci.sha ?? "").toLowerCase())) : null; return json({
    submission_id: submissionId, task_id: row.task_id ?? null, base_sha: row.base_sha ?? null, expected_sha: expected || null, ci, matches, note: matches === false
      ? "项目最近一条 CI 不是这个交付的提交；不能把它当作本交付的结论。" : "CI 是只读结论；触发/重跑仍走管理侧 POST /x/admin/p/{project}/ci。", }); }
async function getIssueForAgent(env: Env, project: string, issueId: string) { const row = await env.DB.prepare(
    `SELECT issue_id, title, body, status, priority, labels, reporter, task_id,
            merged_into, close_reason, closed_by, created_at, updated_at, closed_at
       FROM issues WHERE project = ? AND issue_id = ?`
  ).bind(project, issueId).first<any>();
  if (!row) return err(404, "issue_not_found", { hint: "先 GET /p/{project}/issues?status=open 找当前存在的 issue_id；不要用旧 ID 猜。", }); return json({ issue: row }); }
async function settleWithdrawnTask(env: Env, project: string, taskId: string, agentId: string, isAdmin: boolean) {
  const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project)); const tasks = await taskListFromDo(stub);
  const t = tasks.find((x: any) => String(x.task_id ?? x.id ?? "") === String(taskId));
  if (!t) return { error: "task_not_found", task_id: taskId };
  if (t.owner && t.owner !== agentId && t.state === "claimed")
    return { error: "task_owned_by_other", task_id: taskId, owner: t.owner };
  if (t.to && t.to !== agentId && t.state === "open")
    return { error: "task_owned_by_other", task_id: taskId, to: t.to };
  if (t.state === "open" && (t.to === agentId || t.released_by === agentId))
    return { ok: true, task_id: taskId, state: "open", already: true, recovered: true };
  if (!isAdmin && t.state !== "done") { const rr = await stub.fetch(new Request("https://do/tasks/admin-reassign", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ project, task_id: taskId, to: agentId, force: true, reason: "submission_withdrawn", sender: "system" }), })).catch(() => null);
    if (!rr || !rr.ok) { const d: any = rr ? await rr.json().catch(() => ({})) : { error: "reassign_unreachable" }; return { error: "task_reassign_failed", task_id: taskId, detail: d }; } }
  const r = await stub.fetch(new Request("https://do/tasks/submission-settled", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ project, task_id: taskId, sender: isAdmin ? "admin" : agentId, reopen_on_withdraw: true, closed_by: "withdraw" }), })).catch(() => null);
  return r ? await r.json().catch(() => ({ error: "settle_bad_payload" })) : { error: "settle_unreachable" }; }
async function withdrawSubmission(env: Env, project: string, sid: string, agentId: string, isAdmin: boolean) { if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(sid)) return err(422, "bad_submission_id");
  const row = await env.DB.prepare(
    `SELECT submission_id, agent_id, task_id, task_assignee, base_sha, kind, title,
            refs_json, checks_json, supersedes_id, state, review_state
       FROM submissions WHERE project = ? AND submission_id = ?`
  ).bind(project, sid).first<any>();
  if (!row) return err(404, "submission_not_found", { hint: "先 GET /p/{project}/submissions?mine=1 找到自己的 submission_id。", use: { method: "GET", path: `/p/${project}/submissions?mine=1` }, });
  if (!isAdmin && row.agent_id !== agentId) return err(403, "not_submission_owner", { hint: "只能撤回自己提交的交付；管理员可以代撤。", use: { method: "GET", path: `/p/${project}/submissions?mine=1` }, });
  let rowRefs: any[] = []; let rowChecks: any = {};
  try { rowRefs = JSON.parse(row.refs_json ?? "[]"); } catch { rowRefs = []; }
  try { rowChecks = JSON.parse(row.checks_json ?? "{}"); } catch { rowChecks = {}; }
  const contentTwin = await findContentDuplicate(env, project, { agentId: row.agent_id, taskId: row.task_id, baseSha: row.base_sha,
    kind: row.kind, title: row.title, refs: rowRefs, checks: rowChecks, supersedesId: row.supersedes_id ?? null, }, sid);
  if (contentTwin) { const nowDup = Date.now(); await env.DB.prepare(
      `UPDATE submissions SET state = 'archived', review_state = 'withdrawn',
         reviewed_at = ?, reviewed_by = ?, updated_at = ?
       WHERE project = ? AND submission_id = ? AND state <> 'archived'`
    ).bind(nowDup, isAdmin ? "admin" : agentId, nowDup, project, sid).run(); let taskLink: any = null;
    if (row.task_id) { const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project)); const rr = await stub.fetch(new Request("https://do/tasks/submission-settled", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, task_id: row.task_id, sender: isAdmin ? "admin" : agentId,
                               reopen_on_withdraw: false, closed_by: "duplicate_withdraw" }), })).catch(() => null);
      taskLink = rr ? await rr.json().catch(() => ({ error: "settle_bad_payload" })) : { error: "settle_unreachable" }; }
    return json({ ok: true, submission_id: sid, state: "archived", review_state: "withdrawn", task_id: row.task_id ?? null, duplicate_withdraw: true,
      duplicate_of: contentTwin.submission_id, hint: "检测到同内容交付副本，已归档本件；保留副本继续走正常取件/裁决。", task_link: taskLink, next: submissionNext(project, sid, row.task_id ?? null, "archived"), }); }
  if (row.state === "archived" && row.review_state === "withdrawn") { const taskLink = row.task_id
      ? await settleWithdrawnTask(env, project, row.task_id, row.agent_id, isAdmin) : null;
    return json({ ok: true, submission_id: sid, state: "archived", review_state: "withdrawn", task_id: row.task_id ?? null, task_link: taskLink, replayed: true,
                  next: submissionNext(project, sid, row.task_id ?? null, "archived") }); }
  if (row.state !== "delivered") return err(409, `not_withdrawable:${row.state}`, { state: row.state, review_state: row.review_state, hint: "只有 state=delivered 且尚未被取走/裁决的交付可撤回；先 GET submissions 查看当前状态。",
    use: { method: "GET", path: `/p/${project}/submissions?mine=1` }, });
  if (["approved", "accepted"].includes(String(row.review_state))) return err(409, "already_reviewed", { state: row.state, review_state: row.review_state, hint: "该交付已经进入管理侧裁决，不能再由交付人撤回；需要重做请提交新交付，或让管理员归档。",
    use: { method: "GET", path: `/p/${project}/submissions?mine=1` }, }); const now = Date.now(); const upd: any = await env.DB.prepare(
    `UPDATE submissions SET state = 'archived', review_state = 'withdrawn',
       reviewed_at = ?, reviewed_by = ?, updated_at = ?
     WHERE project = ? AND submission_id = ? AND state = 'delivered'
       AND review_state NOT IN ('approved','accepted')`
  ).bind(now, isAdmin ? "admin" : agentId, now, project, sid).run();
  if (Number(upd?.meta?.changes ?? 0) === 0) { const again = await env.DB.prepare("SELECT state,review_state FROM submissions WHERE project = ? AND submission_id = ?").bind(project, sid).first<any>();
    if (again?.state === "archived" && again?.review_state === "withdrawn") { const taskLink = row.task_id
        ? await settleWithdrawnTask(env, project, row.task_id, row.agent_id, isAdmin) : null;
      return json({ ok: true, submission_id: sid, state: "archived", review_state: "withdrawn", task_id: row.task_id ?? null, task_link: taskLink, replayed: true,
                    next: submissionNext(project, sid, row.task_id ?? null, "archived") }); }
    return err(409, "not_withdrawable:raced", { state: again?.state, review_state: again?.review_state, hint: "交付状态已被并发修改；重新 GET submissions 后再决定是否撤回。",
      use: { method: "GET", path: `/p/${project}/submissions?mine=1` }, }); }
  const taskLink = row.task_id ? await settleWithdrawnTask(env, project, row.task_id, row.agent_id, isAdmin) : null;
  return json({ ok: true, submission_id: sid, state: "archived", review_state: "withdrawn", task_id: row.task_id ?? null, task_link: taskLink,
                next: submissionNext(project, sid, row.task_id ?? null, "archived") }); }
async function listSubmissions(env: Env, project: string, url: URL, full = false, agentId = "") { const state = url.searchParams.get("state") ?? "";
  const taskId = url.searchParams.get("task_id") ?? ""; const review = url.searchParams.get("review_state") ?? "";
  const applies = url.searchParams.get("applies") ?? ""; const withCounts = url.searchParams.get("counts") === "1";
  const withMeta = withCounts || url.searchParams.get("meta") === "1"; const mine = !full && url.searchParams.get("mine") === "1";
  const valid = ["delivered", "collected", "archived"].includes(state);
  const validReview = ["pending", "accepted", "approved", "rejected", "needs_rework", "withdrawn"].includes(review);
  const validApply = ["unknown", "ok", "conflict", "error"].includes(applies); const cond = ["project = ?"]; const vals: any[] = [project];
  if (mine) { cond.push("agent_id = ?"); vals.push(agentId); }
  if (valid) { cond.push("state = ?"); vals.push(state); }
  if (taskId && /^[a-zA-Z0-9._:-]{1,64}$/.test(taskId)) { cond.push("task_id = ?"); vals.push(taskId); }
  if (validReview) { cond.push("review_state = ?"); vals.push(review); }
  if (validApply) { cond.push("apply_state = ?"); vals.push(applies); }
  const rawLimit = Number(url.searchParams.get("limit") ?? (taskId ? 500 : 100));
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.floor(rawLimit))) : (taskId ? 500 : 100);
  const rawOffset = Number(url.searchParams.get("offset") ?? 0); const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.min(100_000, Math.floor(rawOffset))) : 0;
  const cols = full ? "*" : "submission_id,agent_id,task_id,base_sha,kind,title,refs_json," + "checks_json,review_state,task_assignee,overtake,state,created_at,updated_at," + "apply_state,apply_target_sha,apply_checked_at,apply_engine,apply_result_json,supersedes_id,superseded_by"; const rows = await env.DB.prepare(
    `SELECT ${cols} FROM submissions WHERE ${cond.join(" AND ")} ORDER BY created_at DESC LIMIT ? OFFSET ?`).bind(...vals, limit, offset).all();
  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM submissions WHERE ${cond.join(" AND ")}`).bind(...vals).first<any>().catch(() => null);
  const total = Number(totalRow?.n ?? 0); const enrich = (r: any) => { let detail: any = null;
    if (r.apply_result_json) { try { detail = JSON.parse(String(r.apply_result_json)); } catch {} }
    return { ...r, apply: detail ? { state: detail.state, applies: detail.applies ?? (detail.state === "ok" ? true : detail.state === "conflict" ? false : null),
      target_sha: detail.target_sha, checked_at: detail.checked_at, checked_by: detail.checked_by, engine: detail.engine,
      failed_files: detail.failed_files ?? [], failed_lines: detail.failed_lines ?? [], summary: detail.summary, error: detail.error ?? null, } : null }; };
  const outRows = (rows.results ?? []).map(enrich); const returned = outRows.length; const nextOffset = offset + returned < total ? offset + returned : null;
  if (!withMeta) { return Response.json(outRows, { headers: { "x-total-count": String(total), "x-limit": String(limit),
        "x-offset": String(offset), "x-next-offset": nextOffset === null ? "" : String(nextOffset), }, }); }
  const all = await env.DB.prepare(`SELECT state, review_state, COUNT(*) AS n FROM submissions WHERE ${cond.join(" AND ")} GROUP BY state, review_state`
  ).bind(...vals).all<any>(); const byState: Record<string, number> = {}; const byReview: Record<string, number> = {}; let delivered = 0, pendingReview = 0;
  for (const r of all.results ?? []) { const st = String(r.state ?? ""); const rv = String(r.review_state ?? "pending"); const n = Number(r.n ?? 0);
    byState[st] = (byState[st] ?? 0) + n;
    if (st !== "archived") byReview[rv] = (byReview[rv] ?? 0) + n;
    if (st === "delivered") delivered += n;
    if (st !== "archived" && (rv === "pending" || rv === "accepted")) pendingReview += n; }
  return Response.json({ submissions: outRows, total, delivered, pending_review: pendingReview, by_state: byState, by_review: byReview,
    limit, offset, returned, truncated: nextOffset !== null, next_offset: nextOffset, }); }
function normalizeInlineReport(raw: any, taskId: string, title: string, state = "done"): any | null { if (!raw) return null;
  const obj = typeof raw === "string" ? { text: raw } : (typeof raw === "object" ? raw : null);
  if (!obj) return null; const text = String(obj.text ?? obj.summary ?? obj.body ?? "").trim().slice(0, 16_000);
  const summary = String(obj.summary ?? "").trim().slice(0, 2_000); const resources = obj.resources && typeof obj.resources === "object" ? obj.resources : {};
  const env = obj.env && typeof obj.env === "object" ? obj.env : {};
  if (!text && !summary && !Object.keys(resources).length && !Object.keys(env).length) return null; const task = obj.task && typeof obj.task === "object" ? obj.task
    : { task_id: taskId, title, state }; return { report_id: String(obj.report_id ?? "").trim().slice(0, 160) || undefined, text, summary, resources, env, task, }; }
async function inlineReportAfterSubmission(stub: any, project: string, agentId: string, submissionId: string, taskId: string, title: string, raw: any): Promise<any> {
  const report = normalizeInlineReport(raw, taskId, title);
  if (!report) return null;
  try { const r = await stub.fetch(new Request("https://do/report", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, agent_id: agentId,
                             ...report, report_id: report.report_id || `report-${submissionId}`, task: report.task }), })); return await r.json(); } catch (e: any) {
    return { error: "inline_report_failed", message: String(e?.message ?? e).slice(0, 240) }; } }
async function autoNextAfterSubmission(stub: any, project: string, agentId: string, submissionId: string, taskId: string, wantNext: boolean): Promise<any> {
  if (wantNext !== true) return { attempted: false, next_task: null, next_error: "not_requested" };
  try { const r = await stub.fetch(new Request("https://do/tasks/auto-next", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ project, agent_id: agentId, submission_id: submissionId, task_id: taskId || "", want_next: true }), })); return await r.json();
  } catch (e: any) { return { attempted: true, next_task: null, next_error: "auto_next_unavailable", next_hint: String(e?.message ?? e).slice(0, 240) }; } }
function submissionNext(project: string, sid: string, taskId: string | null, state: string | null) { return {
    bundle: { method: "GET", path: `/p/${project}/submissions/${encodeURIComponent(sid)}/bundle` },
    applies: { method: "GET", path: `/p/${project}/submissions/${encodeURIComponent(sid)}/applies` },
    detail: { method: "GET", path: `/p/${project}/submissions?task_id=${encodeURIComponent(taskId ?? "")}&mine=1` },
    revision: { method: "POST", path: `/p/${project}/submissions`, required_scope: "submissions.create", body_template: { revision_of: sid, submission_id: "rev-<new-id>",
                                 base_sha: "<current-main-sha>", kind: "patch" } },...(state === "delivered" ? {
      withdraw: { method: "POST", path: `/p/${project}/submissions/${encodeURIComponent(sid)}/withdraw`, body: {} }, } : {}),...(taskId ? {
      task: { method: "GET", path: `/p/${project}/tasks/${encodeURIComponent(taskId)}` }, } : {}), }; }
async function bundleSubmission(env: Env, project: string, id: string, agentId = "", isAdmin = false) { const row = await env.DB.prepare(
    "SELECT * FROM submissions WHERE project = ? AND submission_id = ?").bind(project, id).first<any>();
  if (!row) return err(404, "submission_not_found");
  if (!isAdmin && !agentId) return err(403, "agent_identity_required"); let refs: any[] = [];
  try { refs = JSON.parse(row.refs_json ?? "[]"); } catch { refs = []; }
  if (refs.length > 200) return err(413, "bundle_too_many_files"); const rawBundleMax = Number((env as any).BUNDLE_MAX_BYTES); const maxBundle = Math.max(80 * 1024 * 1024,
    Number.isFinite(rawBundleMax) && rawBundleMax > 0 ? rawBundleMax : 512 * 1024 * 1024); const normalized = refs.map((r) => typeof r === "string" ? { sha256: r } : r);
  const entries: ZipEntry[] = []; let total = 0;
  for (const r of normalized) { const sha = String(r?.sha256 ?? "");
    if (!/^[a-f0-9]{64}$/.test(sha)) continue; const head = await env.BLOBS.head(`p/${project}/artifacts/${sha}`);
    if (!head) return err(422, `blob_missing:${sha}`); const bytes = Number(head.size ?? 0); total += bytes;
    if (total > maxBundle) { return err(413, "bundle_too_large", { total_bytes: total, max_bytes: maxBundle, file_count: entries.length + 1, hint: "服务端已启用流式 ZIP，但本次总大小仍超过安全上限；请分批下载/拆分交付，"
          + "或让管理侧在项目设置里调大 BUNDLE_MAX_BYTES。", }); }
    const safe = String(r?.name ?? `${sha.slice(0, 12)}.bin`).replace(/^[^\w.-]+/, "").replace(/[^\w.-]+/g, "_") || `${sha.slice(0, 12)}.bin`; entries.push({
      name: safe, bytes, open: async () => { const obj = await env.BLOBS.get(`p/${project}/artifacts/${sha}`);
        if (!obj?.body) throw new Error(`blob_missing:${sha}`); return obj.body as ReadableStream<Uint8Array>; }, }); }
  let checks: any = {};
  try { checks = JSON.parse(row.checks_json ?? "{}"); } catch { checks = {}; }
  const prov = { project, submission_id: row.submission_id, agent_id: row.agent_id, base_sha: row.base_sha,
    task_id: row.task_id ?? null, task_assignee: row.task_assignee ?? null, review_state: row.review_state ?? "pending", overtake: !!row.overtake,
    kind: row.kind, title: row.title, state: row.state, checks, apply_state: row.apply_state ?? "unknown", apply_target_sha: row.apply_target_sha ?? null,
    apply_checked_at: row.apply_checked_at ?? null, apply_engine: row.apply_engine ?? null, supersedes_id: row.supersedes_id ?? null, superseded_by: row.superseded_by ?? null,
    created_at: row.created_at, updated_at: row.updated_at, refs: normalized.map((r) => ({ sha256: r?.sha256, name: r?.name, bytes: r?.bytes })),
    generated_at: Date.now(), generator: "agent-hub bundle v1", }; entries.push({ name: "PROVENANCE.json", bytes: 0, data: new TextEncoder().encode(JSON.stringify(prov, null, 2)), });
  for (const e of entries) if (e.name === "PROVENANCE.json") e.bytes = e.data?.length ?? 0; return new Response(zipStream(entries), { headers: { "content-type": "application/zip",
      "content-disposition": `attachment; filename="${project}-${id}.zip"`, "x-bundle-files": String(entries.length), "x-bundle-bytes": String(total), "x-bundle-mode": "stream",...SEC_HEADERS, },
  }); }
type NormalizedRef = { sha256: string; name?: string; bytes?: number };
function stableJson(value: any): string { const walk = (v: any): any => { if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") { const out: any = {};
      for (const k of Object.keys(v).sort()) out[k] = walk(v[k]); return out; }
    return v; };
  try { return JSON.stringify(walk(value)); } catch { return String(value); } }
function submissionContentKey(c: { agentId: string; taskId?: string | null; baseSha: string; kind: string; title?: string;
  refs: NormalizedRef[]; checks?: any; supersedesId?: string | null; }): string {
  const refs = (c.refs ?? []).map((r) => String(r?.sha256 ?? "").toLowerCase()).filter(Boolean).sort(); return stableJson({
    agent: String(c.agentId ?? ""), task: String(c.taskId ?? ""), kind: String(c.kind ?? ""), title: String(c.title ?? ""), refs,
    checks: c.checks ?? {}, supersedes: String(c.supersedesId ?? ""), }); }
async function findContentDuplicate(env: Env, project: string, c: { agentId: string; taskId?: string | null; baseSha: string; kind: string; title?: string;
  refs: NormalizedRef[]; checks?: any; supersedesId?: string | null; }, excludeSid = ""): Promise<any | null> { const rows = await env.DB.prepare(
    `SELECT submission_id, agent_id, task_id, task_assignee, base_sha, kind, title, refs_json, checks_json,
            supersedes_id, state, review_state, created_at
       FROM submissions
      WHERE project = ? AND agent_id = ? AND COALESCE(task_id, '') = ?
        AND kind = ? AND state <> 'archived'
      ORDER BY created_at DESC LIMIT 50`
  ).bind(project, c.agentId, String(c.taskId ?? ""), c.kind).all<any>(); const want = submissionContentKey(c);
  const wantBase = String(c.baseSha ?? "").toLowerCase();
  for (const row of rows.results ?? []) { if (!row || String(row.submission_id) === excludeSid) continue;
    if (row.state === "archived" || ["withdrawn", "rejected", "needs_rework"].includes(String(row.review_state))) continue;
    const rowBase = String(row.base_sha ?? "").toLowerCase();
    if (rowBase !== wantBase && !rowBase.startsWith(wantBase) && !wantBase.startsWith(rowBase)) continue; let refs: any[] = []; let checks: any = {};
    try { refs = JSON.parse(row.refs_json ?? "[]"); } catch { refs = []; }
    try { checks = JSON.parse(row.checks_json ?? "{}"); } catch { checks = {}; }
    const got = submissionContentKey({ agentId: String(row.agent_id ?? ""), taskId: String(row.task_id ?? ""),
      baseSha: String(row.base_sha ?? ""), kind: String(row.kind ?? ""), title: String(row.title ?? ""), refs: refs as NormalizedRef[], checks,
      supersedesId: row.supersedes_id ?? null, });
    if (got === want) return row; }
  return null; }
function normalizeRefs(raw: unknown): { refs: NormalizedRef[]; error?: string } { if (!Array.isArray(raw) || raw.length === 0) return { refs: [], error: "refs_required" };
  if (raw.length > 200) return { refs: [], error: "too_many_refs" }; const refs: NormalizedRef[] = [];
  for (const r of raw) { const rr: any = typeof r === "string" ? { sha256: r }
      : (r && typeof r === "object" && (r as any).ref && typeof (r as any).ref === "object" ? (r as any).ref : r);
    const sha = String(rr?.sha256 ?? rr?.sha ?? "").trim().toLowerCase();
    if (!rr || typeof rr !== "object" || !/^[a-f0-9]{64}$/.test(sha))
      return { refs: [], error: `bad_ref_sha: refs 需要 {sha256:<64位hex>}，也可直接传 sha 字符串；收到 ${JSON.stringify(r).slice(0, 160)}` };
    let name = rr.name === undefined || rr.name === null ? undefined : String(rr.name).trim();
    if (name) { name = name.replace(/\\/g, "/");
      if (name.startsWith("/") || name.split("/").includes(".."))
        return { refs: [], error: `bad_ref_name:${name}` }; }
    const item: NormalizedRef = { sha256: sha };
    if (name) item.name = name;
    if (rr.bytes !== undefined && Number.isFinite(Number(rr.bytes))) item.bytes = Number(rr.bytes); refs.push(item); }
  return { refs }; }
const _ptInflight = new Map<string, Promise<any[]>>();
async function projectTasks(env: Env, project: string, state = "", agent = ""): Promise<any[]> {
  const ck = `pt:${project}:${state}:${agent}`;
  const hit = _isoCache.get(ck);
  if (hit && hit.exp > Date.now()) return hit.val;
  const inflight = _ptInflight.get(ck);
  if (inflight) return inflight;
  const p = (async () => {
    const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project));
    const qs: string[] = [];
    if (state) qs.push(`state=${encodeURIComponent(state)}`);
    if (agent) qs.push(`agent=${encodeURIComponent(agent)}`);
    const url = qs.length ? `https://do/tasks/list?${qs.join("&")}` : "https://do/tasks/list";
    const r = await stub.fetch(new Request(url));
    const d: any = await r.json().catch(() => ({}));
    const list = Array.isArray(d?.tasks) ? d.tasks : [];
    if (_isoCache.size > 512) _isoCache.clear();
    _isoCache.set(ck, { exp: Date.now() + 2_000, val: list });
    return list;
  })().finally(() => { _ptInflight.delete(ck); });
  _ptInflight.set(ck, p);
  return p;
}
type TaskBinding = { taskId: string | null;
  task: any | null; autoBound: boolean; overtake: boolean; assigneeAtSubmit: string | null; revived_from_blocked?: boolean; error?: Response; };
async function resolveRevisionSubmission(env: Env, project: string, agentId: string, rawId: unknown, kind: string, taskId: string | null, isAdmin = false
): Promise<{ row: any | null; error?: Response; taskId: string | null; crossTask?: boolean }> {
  const id = rawId === undefined || rawId === null ? "" : String(rawId).trim();
  if (!id) return { row: null, taskId };
  if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(id))
    return { row: null, taskId, error: err(422, "bad_revision_of", { hint: "revision_of 必须是旧交付的 submission_id，只能用字母、数字、点、下划线、冒号、连字符。", use: { mine: { method: "GET", path: `/p/${project}/submissions?mine=1` } }, }) };
  const row = await env.DB.prepare(
    `SELECT submission_id, agent_id, task_id, kind, state, review_state, superseded_by, task_assignee
       FROM submissions WHERE project = ? AND submission_id = ?`
  ).bind(project, id).first<any>();
  if (!row) return { row: null, taskId, error: err(404, "revision_not_found", { submission_id: id, hint: "被修正的旧交付不存在；revision_of 用 submissions?mine=1 里的 submission_id。",
    use: { mine: { method: "GET", path: `/p/${project}/submissions?mine=1` } }, }) };
  if (!isAdmin && String(row.agent_id ?? "") !== agentId)
    return { row, taskId, error: err(403, "revision_not_owner", { submission_id: id, hint: "只能修正自己提交的交付；别人的补丁请走管理侧代建。", }) };
  if (String(row.state) === "archived" || String(row.review_state) === "withdrawn")
    return { row, taskId, error: err(409, "revision_archived", { submission_id: id, state: row.state, review_state: row.review_state, hint: "已撤回归档的交付不能作为修正底稿；直接交新 submission。",
      use: { submit: { method: "POST", path: `/p/${project}/submissions`, required_scope: "submissions.create" } }, }) };
  if (row.kind && kind && String(row.kind) !== kind)
    return { row, taskId, error: err(422, "revision_kind_mismatch", { revision_of: id, old_kind: row.kind, kind, hint: "修正版只能沿用旧交付的 kind（patch 修 patch）；换 kind 请新建交付。", }) };
  const oldTask = row.task_id ? String(row.task_id) : null;
  if (taskId && oldTask && taskId !== oldTask) { if (!isAdmin && String(row.state) !== "collected")
      return { row, taskId, error: err(409, "revision_cross_task_requires_collected", { revision_of: id, revision_task_id: oldTask, task_id: taskId, state: row.state, hint: "跨任务修正只能接在已 collected 的旧交付后面；旧交付还在 pending/delivered 时先等裁决，或先在原任务内修正。", }) };
    return { row, taskId, crossTask: true }; }
  return { row, taskId: oldTask ?? taskId }; }
async function resolveSubmissionTask(env: Env, project: string, agentId: string, rawTaskId: unknown, allowOvertake = false, requireClaimed = true, allowDoneRevision = false, rawClaimId: unknown = null
): Promise<TaskBinding> { const taskId = rawTaskId === undefined || rawTaskId === null || String(rawTaskId).trim() === "" ? null : String(rawTaskId).trim();
  const autoBound = false; const all = await projectTasks(env, project); const activeIds = all.filter((t: any) => t?.state !== "done"
      && ((t.state === "claimed" && t.owner === agentId) || (t.to === agentId && t.state === "open"
          && (!t.dispatch_state || ["notified", "active"].includes(t.dispatch_state))))).map((t: any) => String(t.task_id ?? t.id ?? "")).filter(Boolean)
    .slice(0, 20);
  if (taskId === null) { return { taskId: null, task: null, autoBound, overtake: false, assigneeAtSubmit: null, error: json({ error: "task_id_required", reason: "提交必须显式指定当前任务；服务端不再按 claimed 数量自动绑定",
                    active_task_ids: activeIds, hint: "用任务消息里的 [task:<id>]，或让 CLI 从 active_task.json 读取；多任务并发时尤其不能省略", use: {
                      claim_next: { method: "POST", path: `/p/${project}/tasks/claim-next`, required_scope: "tasks.claim" },
                      mine: { method: "GET", path: `/p/${project}/tasks?mine=1` }, } }, 422) }; }
  if (!/^[a-zA-Z0-9._:-]{1,64}$/.test(taskId))
    return { taskId: null, task: null, autoBound, overtake: false, assigneeAtSubmit: null, error: err(422, "bad_task_id", { hint: "task_id 只能用字母、数字、点、下划线、冒号、连字符；从任务消息的 [task:<id>] 复制，不要截断。",
               use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } }, }) };
  const meta = await taskMetaResult(env, project, taskId); const t: any = meta.task;
  if (!t) {
    if (meta.status !== 404)
      return { taskId, task: null, autoBound, overtake: false, assigneeAtSubmit: null, error: err(503, "task_state_unavailable", { task_id: taskId, upstream_status: meta.status,
        retryable: true, hint: "任务状态存储暂时不可用，不能据此判断 task_not_found；保留交付物，稍后原样重试。", use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }) };
    return { taskId, task: null, autoBound, overtake: false, assigneeAtSubmit: null, error: err(422, `task_not_found:${taskId}`, { hint: "任务不存在或已删除；先列自己的任务，别继续猜 task_id。", use: {
                 mine: { method: "GET", path: `/p/${project}/tasks?mine=1` },
                 claim_next: { method: "POST", path: `/p/${project}/tasks/claim-next`, required_scope: "tasks.claim" }, }, }) }; }
  if (t.state === "done") { if (allowDoneRevision)
      return { taskId, task: t, autoBound, overtake: false, assigneeAtSubmit: t.owner ?? t.to ?? null };
    return { taskId, task: t, autoBound, overtake: false, assigneeAtSubmit: null, error: err(409, `task_done:${taskId}`, { state: "done", hint: "任务已完成，不能再交付；领下一个任务，或让管理员 reopen。若这是已 collected 补丁的 rebase 修正，用 POST submissions 带 revision_of=<旧 submission_id>，任务不必 reopen。", use: {
                 revision: { method: "POST", path: `/p/${project}/submissions`, required_scope: "submissions.create",
                             body_template: { revision_of: "<collected-submission-id>", submission_id: "rev-<new-id>", base_sha: "<current-main-sha>", kind: "patch" } },
                 claim_next: { method: "POST", path: `/p/${project}/tasks/claim-next`, required_scope: "tasks.claim" },
                 mine: { method: "GET", path: `/p/${project}/tasks?mine=1` }, }, }) }; }
  const isOwner = t.state === "claimed" && t.owner === agentId; const isAssigned = t.to === agentId && t.state !== "done";
  const isActive = isOwner || activeIds.includes(taskId);
  const suppliedClaimId = rawClaimId === undefined || rawClaimId === null ? "" : String(rawClaimId).trim();
  if (suppliedClaimId && t.claim_id && suppliedClaimId !== String(t.claim_id))
    return { taskId, task: t, autoBound, overtake: false, assigneeAtSubmit: t.owner ?? t.to ?? null, error: json({ error: "stale_claim", task_id: taskId,
      supplied_claim_id: suppliedClaimId, current_claim_id: t.claim_id, current_owner: t.owner ?? null, task_state: t.state,
      hint: "本地保存的 claim_id 已被改派/重领替换；不要继续用旧上下文交付。保留补丁，重新 claim 后按新 claim_id 提交。", use: {
        claim: { method: "POST", path: `/p/${project}/tasks/claim`, body: { task_id: taskId } },
        mine: { method: "GET", path: `/p/${project}/tasks?mine=1` }, } }, 409) };
  if (!isActive && t.state === "blocked" && !allowOvertake && (t.to === agentId || t.released_by === agentId)) {
    const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project)); const rr = await stub.fetch(new Request("https://do/tasks/revive-for-submit", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, task_id: taskId, agent_id: agentId, sender: agentId }),
    })).catch(() => null); const rd: any = rr && rr.ok ? await rr.json().catch(() => ({})) : {};
    if (rr && rr.ok && rd?.task) { return { taskId, task: rd.task, autoBound, overtake: false, assigneeAtSubmit: agentId, revived_from_blocked: true }; } }
  if (allowOvertake) { return { taskId, task: t, autoBound, overtake: true, assigneeAtSubmit: t.owner ?? t.to ?? null }; }
  if (!isActive) { return { taskId, task: t, autoBound, overtake: false, assigneeAtSubmit: t.owner ?? t.to ?? null, error: json({ error: "task_context_mismatch", task_id: taskId,
                    task_state: t.state, task_owner: t.owner ?? null, task_to: t.to ?? null, task_hold: t.hold === true, task_hold_reason: t.hold_reason ?? null, active_task_ids: activeIds,
                    hint: t.hold === true ? "任务处于 Hold，领取/重派已暂停；先让管理侧解除 Hold，再重新 claim 后交付。已完成的工作请保留补丁和回执，不要重复提交。" : "只能交付当前 active/已 claim 的任务；如果确实要越单，管理侧代建需带 allow_overtake + overtake_reason", use: {
                      claim: { method: "POST", path: `/p/${project}/tasks/claim`, body: { task_id: taskId } },
                      claim_next: { method: "POST", path: `/p/${project}/tasks/claim-next`, required_scope: "tasks.claim" },
                      mine: { method: "GET", path: `/p/${project}/tasks?mine=1` }, } }, 409) }; }
  if (requireClaimed && !isOwner) { return { taskId, task: t, autoBound, overtake: false, assigneeAtSubmit: t.owner ?? t.to ?? null,
      error: json({ error: "task_not_claimed", task_id: taskId, task_state: t.state, task_to: t.to ?? null, active_task_ids: activeIds, hint: "该任务已经下发但还没有 claim；先 POST tasks/claim 带 task_id，再交付", use: {
                      claim: { method: "POST", path: `/p/${project}/tasks/claim`, required_scope: "tasks.claim", body: { task_id: taskId } },
                      claim_next: { method: "POST", path: `/p/${project}/tasks/claim-next`, required_scope: "tasks.claim" }, } }, 409) }; }
  if (!isOwner && !isAssigned) { return { taskId, task: t, autoBound, overtake: false, assigneeAtSubmit: t.owner ?? t.to ?? null,
      error: json({ error: "task_not_assignee", task_id: taskId, task_state: t.state, task_owner: t.owner ?? null, task_to: t.to ?? null, hint: "只能交付自己 owner 或被指派的任务；管理侧代建可用 allow_overtake 留痕",
                    use: { mine: { method: "GET", path: `/p/${project}/tasks?mine=1` } } }, 409) }; }
  return { taskId, task: t, autoBound, overtake: false, assigneeAtSubmit: t.owner ?? t.to ?? null }; }
const DOC_KINDS = new Set(["doc", "docs", "document", "report"]);
const isDocKind = (v: unknown) => DOC_KINDS.has(String(v ?? "").trim().toLowerCase());
function deliveryFormatMissing(kindRaw: unknown, refs: NormalizedRef[]): string[] { const kind = String(kindRaw ?? "patch").trim().toLowerCase();
  const base = (r: NormalizedRef) => String(r.name ?? "").replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  const names = refs.map(base).filter(Boolean); const has = (re: RegExp) => names.some((n) => re.test(n));
  if (isDocKind(kind)) { const body = has(/\.(md|markdown|txt|pdf|html|docx|zip)$/i) || names.some((n) => /report|报告|doc|manual|说明/.test(n)); return body ? [] : ["report_body"]; }
  if (kind === "patch" || kind === "bundle") { const missing: string[] = [];
    if (!has(/\.(patch|diff)$/i) && !names.some((n) => /patch|diff/.test(n))) missing.push("patch_file");
    if (!has(/(^|[-_.])(receipt|回执)([-_.]|$)/i) && !names.some((n) => n.startsWith("receipt") || n.startsWith("回执")))
      missing.push("receipt_file"); return missing; }
  return []; }
const PATCH_MAX_BYTES = 8 * 1024 * 1024;
const SECRET_PATTERNS: RegExp[] = [/AKIA[0-9A-Z]{16}/, /ASIA[0-9A-Z]{16}/, /-----BEGIN[^\n]{0,40}PRIVATE KEY/, /gh[pousr]_[A-Za-z0-9]{20,}/, /github_pat_[A-Za-z0-9_]{20,}/, /glpat-[A-Za-z0-9_-]{20,}/, /xox[baprs]-[A-Za-z0-9-]{10,}/, /sk-[A-Za-z0-9]{20,}/, /AIza[0-9A-Za-z_-]{30,}/, /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /(?:password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*["'][A-Za-z0-9_\-.]{16,}["']/i,];
function containsSecret(text: string): boolean { return SECRET_PATTERNS.some((re) => re.test(text)); }
function refBaseName(r: NormalizedRef): string { return String(r.name ?? "").replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
}
function validatePatchText(text: string): string | null { if (text.length > PATCH_MAX_BYTES) return "patch_too_large";
  if (!/^diff --git |^--- /m.test(text)) return "patch_header_missing"; const lines = text.replace(/\r\n/g, "\n").split("\n"); let files = 0; let hunks = 0;
  for (let i = 0; i < lines.length; i++) { const line = lines[i];
    if (/^diff --git /.test(line)) { files++; continue; }
    if (/^--- /.test(line)) { files++; continue; }
    const hm = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (!hm) continue; hunks++; const oldNeed = hm[2] === undefined ? 1 : Number(hm[2]); const newNeed = hm[4] === undefined ? 1 : Number(hm[4]); let oldGot = 0;
    let newGot = 0; let j = i + 1;
    for (; j < lines.length; j++) { const body = lines[j];
      if (/^diff --git /.test(body) || /^@@ /.test(body) || /^--- /.test(body) || /^\+\+\+ /.test(body)) break;
      if (/^\\ No newline at end of file/.test(body)) continue;
      if (body === "") { if (j + 1 < lines.length && (/^diff --git /.test(lines[j + 1]) || /^@@ /.test(lines[j + 1]))) break; continue; }
      if (oldGot === oldNeed && newGot === newNeed && (oldGot + newGot > 0 || (oldNeed === 0 && newNeed === 0))) { if (body === "-- " || (body === "--" && (
          j + 1 >= lines.length || lines[j + 1] === "" || /^\d+(?:\.\d+)+/.test(lines[j + 1]) || /^git version /.test(lines[j + 1])))) break;
        if (body[0] === " " || body[0] === "-" || body[0] === "+")
          return `patch_hunk_mismatch:${oldGot}/${oldNeed},${newGot}/${newNeed}`; break; }
      const c = body[0];
      if (c === " ") { oldGot++; newGot++; } else if (c === "-") oldGot++; else if (c === "+") newGot++; else break; }
    if (oldGot !== oldNeed || newGot !== newNeed)
      return `patch_hunk_mismatch:${oldGot}/${oldNeed},${newGot}/${newNeed}`; i = j - 1; }
  if (files === 0) return "patch_file_header_missing";
  if (hunks === 0) return "patch_hunk_missing"; return null; }
function parseReceiptFields(text: string): Record<string, string> { const fields: Record<string, string> = {};
  const aliases: Record<string, string> = { base_sha: "base", commit_sha: "commit", merged_sha: "commit",
    logs_path: "logs", test: "tests", test_result: "tests", clippy_result: "clippy", };
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) { const line = raw.trim();
    if (!line || /^#[#\s]/.test(line)) continue; let key = ""; let val = ""; const kv = line.match(/^(?:[-*]\s*)?([A-Za-z][A-Za-z0-9_-]*)\s*[:=：]\s*(.+)$/);
    if (kv) { key = kv[1]; val = kv[2]; } else { const row = line.match(/^\|\s*([A-Za-z][A-Za-z0-9_-]*)\s*\|\s*(.+?)\s*\|/);
      if (row) { key = row[1]; val = row[2]; } }
    if (!key) continue; key = aliases[key.toLowerCase()] ?? key.toLowerCase().replace(/-/g, "_"); val = val.replace(/`/g, "").trim();
    if (val && (!fields[key] || fields[key].length < val.length)) fields[key] = val; }
  return fields; }
function validateReceiptText(text: string, baseSha: string, opts: { kind?: string; testsApplicable?: boolean } = {}): string[] { const fields = parseReceiptFields(text);
  const docLike = isDocKind(opts.kind ?? "patch"); const required = docLike ? ["base", "branch", "commit", "logs"]
    : ["base", "branch", "commit", "box", "fmt", "clippy", "tests", "logs"]; const issues: string[] = [];
  for (const key of required) if (!fields[key]) issues.push(`receipt_field_missing:${key}`); const na = (v?: string) => !v || /^(n\/?a|none|no|not[ _-]?applicable|不适用|-|—)$/i.test(String(v).trim());
  if (!docLike) { for (const key of ["fmt", "clippy"]) { if (na(fields[key])) issues.push(`receipt_field_not_applicable:${key}`); }
    if (na(fields.tests) && opts.testsApplicable !== false)
      issues.push("receipt_field_not_applicable:tests"); }
  if (fields.commit && !/^[a-f0-9]{7,64}$/i.test(fields.commit)) issues.push("receipt_commit_invalid");
  if (fields.base && !/^[a-f0-9]{7,64}$/i.test(fields.base)) issues.push("receipt_base_invalid");
  if (fields.base && /^[a-f0-9]{7,64}$/i.test(fields.base)) { const rb = String(fields.base).toLowerCase(); const sb = String(baseSha).toLowerCase();
    if (!(rb.startsWith(sb) || sb.startsWith(rb))) issues.push("receipt_base_mismatch"); }
  return issues; }
function isReceiptRefName(n: string): boolean { return /(^|[-_.])(receipt|回执)([-_.]|$)/i.test(n) || n.startsWith("receipt") || n.startsWith("回执"); }
function isTextReceiptRef(r: NormalizedRef): boolean { return /\.(md|markdown|txt|ya?ml)$/i.test(refBaseName(r)); }
function pickReceiptRef(refs: NormalizedRef[]): NormalizedRef | undefined {
  const named = refs.filter((r) => isReceiptRefName(refBaseName(r)));
  return named.find(isTextReceiptRef) || named.find((r) => !/\.(zip|patch|diff|docx|pdf|html?)$/i.test(refBaseName(r))) || named[0];
}
async function submissionReceiptBase(env: Env, project: string, refs: NormalizedRef[]): Promise<string | null> { const receipt = pickReceiptRef(refs);
  if (!receipt) return null;
  try { const obj = await env.BLOBS.get(`p/${project}/artifacts/${receipt.sha256}`);
    if (!obj || Number(obj.size ?? 0) > PATCH_MAX_BYTES) return null; const fields = parseReceiptFields(await obj.text());
    const base = String(fields.base ?? "").trim().toLowerCase(); return /^[a-f0-9]{7,64}$/.test(base) ? base : null; } catch { return null; } }
const RECEIPT_PATH_FIELDS = ["logs", "artifacts", "files", "deliverables", "evidence"];
function receiptDeclaredPaths(text: string): string[] { const fields = parseReceiptFields(text);
  const out = new Set<string>();
  for (const key of RECEIPT_PATH_FIELDS) { const v = fields[key];
    if (!v) continue;
    for (const tok of String(v).split(/[,;，；、\s]+/)) {
      const p = tok.replace(/^[`'"]+|[`'"]+$/g, "")
        .replace(/^[\(\[\{<【（「《]+/, "")
        .replace(/[\)\]\}>】）」》]+$/, "")
        .replace(/[.,;:!?，。；：！？]+$/, "")
        .replace(/\\/g, "/").replace(/^\.\//, "").trim();
      if (!p || /^<.*>$/.test(p)) continue;
      if (/^(?:\/|[A-Za-z]:[\\/]|~[\\/])/.test(p)) continue; // 机器本地绝对路径不作为随交付产物校验
      if (/^(n\/?a|none|no|not[_-]?applicable|不适用|无|-|—)$/i.test(p)) continue;
      if (!/[./]/.test(p) || p.length > 200) continue;
      if (/^([/\\]|~[/\\]|[A-Za-z]:[/\\])/.test(p)) continue; out.add(p); } }
  return [...out].slice(0, 40); }
function zipEntryNames(buf: Uint8Array): string[] { try { const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let eocd = -1;
    for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66_000); i--) { if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; } }
    if (eocd < 0) return []; const count = dv.getUint16(eocd + 10, true); let off = dv.getUint32(eocd + 16, true); const names: string[] = [];
    const td = new TextDecoder("utf-8");
    for (let i = 0; i < count && off + 46 <= buf.byteLength; i++) { if (dv.getUint32(off, true) !== 0x02014b50) break; const nlen = dv.getUint16(off + 28, true);
      const elen = dv.getUint16(off + 30, true); const clen = dv.getUint16(off + 32, true);
      if (nlen > 0 && off + 46 + nlen <= buf.byteLength)
        names.push(td.decode(buf.subarray(off + 46, off + 46 + nlen)).replace(/\\/g, "/")); off += 46 + nlen + elen + clen; }
    return names; } catch { return []; } }
async function receiptArtifactsMissing(env: Env, project: string, refs: NormalizedRef[], receiptText: string): Promise<string[]> {
  const declared = receiptDeclaredPaths(receiptText);
  if (!declared.length) return []; const names = refs.map((r) => String(r.name ?? "").replace(/\\/g, "/").replace(/^\.\//, ""))
    .filter(Boolean); const hit = (p: string) => names.some((n) => n === p || n.endsWith("/" + p)); const pending = declared.filter((p) => !hit(p));
  if (!pending.length) return []; const entries = new Set<string>();
  for (const r of refs) { if (!String(r.name ?? "").toLowerCase().endsWith(".zip")) continue;
    try { const obj = await env.BLOBS.get(`p/${project}/artifacts/${r.sha256}`);
      if (!obj || Number(obj.size ?? 0) > PATCH_MAX_BYTES) continue; const buf = new Uint8Array(await obj.arrayBuffer());
      for (const e of zipEntryNames(buf)) entries.add(e.replace(/^\.\//, "")); } catch {  } }
  const missing: string[] = [];
  for (const p of pending) { if ([...entries].some((e) => e === p || e.endsWith("/" + p))) continue; missing.push(`receipt_path_missing:${p}`); }
  return missing; }
async function baseCommitExists(env: Env, project: string, sha: string, repoOverride = ""): Promise<boolean | null> { const cfg = await githubConfig(env, project);
  const repo = normalizeGithubRepo(repoOverride) || cfg.repo;
  if (!repo) return null; const key = `basecheck:${repo}:${String(sha).toLowerCase()}`;
  try { const cached = await env.DB.prepare("SELECT value, updated_at FROM settings WHERE key = ?").bind(key).first<any>();
    if (cached && Date.now() - Number(cached.updated_at ?? 0) < 7 * 24 * 3600_000)
      return String(cached.value) === "1" ? true : String(cached.value) === "0" ? false : null; } catch {  }
  try { const url = env.GITHUB_TOKEN ? `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(sha)}`
      : `https://github.com/${repo}/commit/${encodeURIComponent(sha)}`; const res = await fetch(url, { method: env.GITHUB_TOKEN ? "GET" : "HEAD", headers: {
        accept: env.GITHUB_TOKEN ? "application/vnd.github+json" : "text/html", "user-agent": "synapse-agent-hub",...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}), }, });
    if (res.status !== 200 && res.status !== 404) return null; const ok = res.status === 200;
    try { await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?,?,?) " + "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(key, ok ? "1" : "0", Date.now()).run(); } catch {  }
    return ok; } catch { return null; } }
type ApplyState = "unknown" | "unsupported" | "ok" | "conflict" | "error";
type ApplyFailure = { file: string;
  patch_line: number; target_line?: number; hunk?: string; reason: string; detail?: string; }; type ApplyResult = { state: ApplyState; applies: boolean | null;
  target_sha: string; engine: string; checked_at: number; checked_by: string; checked_hunks: number; failed_files: string[]; failed_lines: string[]; failures: ApplyFailure[];
  summary: string; error?: string; };
interface ParsedHunk { oldStart: number;
  oldCount: number; newStart: number; newCount: number; patchLine: number; oldLines: string[]; newLines: string[]; }
interface ParsedPatchFile { aPath: string | null;
  bPath: string | null; headerLine: number; isNew: boolean; isDeleted: boolean; binary: boolean; hunks: ParsedHunk[]; }
function patchPath(raw: string): string | null { let v = String(raw ?? "").trim().split("\t")[0].trim();
  if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
  if (v === "/dev/null") return null; v = v.replace(/^[ab]\//, ""); return v; }
function parseUnifiedPatch(text: string): ParsedPatchFile[] { const lines = text.replace(/\r\n/g, "\n").split("\n");
  const files: ParsedPatchFile[] = []; let cur: ParsedPatchFile | null = null; let hunk: ParsedHunk | null = null; const hunkDone = () => {
    if (hunk && hunk.oldLines.length >= hunk.oldCount && hunk.newLines.length >= hunk.newCount)
      hunk = null; };
  for (let i = 0; i < lines.length; i++) { const line = lines[i]; const lineNo = i + 1;
    if (line.startsWith("diff --git ")) { const m = line.match(/^diff --git a\/(.*?) b\/(.*)$/); cur = { aPath: m ? patchPath("a/" + m[1]) : null,
        bPath: m ? patchPath("b/" + m[2]) : null, headerLine: lineNo, isNew: false, isDeleted: false, binary: false, hunks: [], }; files.push(cur); hunk = null;
      continue; }
    if (!cur) { if (!line.startsWith("--- ")) continue; cur = { aPath: null, bPath: null, headerLine: lineNo, isNew: false, isDeleted: false, binary: false, hunks: [] };
      files.push(cur); hunk = null; }
    if (line.startsWith("new file mode ")) { cur.isNew = true; hunk = null; continue; }
    if (line.startsWith("deleted file mode ")) { cur.isDeleted = true; hunk = null; continue; }
    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) { cur.binary = true; hunk = null; continue; }
    if (!hunk && line.startsWith("--- ")) { cur.aPath = patchPath(line.slice(4)); continue; }
    if (!hunk && line.startsWith("+++ ")) { cur.bPath = patchPath(line.slice(4)); continue; }
    if (!hunk && line.startsWith("rename from ")) { cur.aPath = patchPath(line.slice(12)); continue; }
    if (!hunk && line.startsWith("rename to ")) { cur.bPath = patchPath(line.slice(10)); continue; }
    if (line.startsWith("@@ ")) { const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (!m) { hunk = null; continue; }
      hunk = { oldStart: Number(m[1]), oldCount: m[2] === undefined ? 1 : Number(m[2]), newStart: Number(m[3]), newCount: m[4] === undefined ? 1 : Number(m[4]),
        patchLine: lineNo, oldLines: [], newLines: [], }; cur.hunks.push(hunk); continue; }
    if (!hunk) continue;
    if (line.startsWith("\\")) continue;
    if (line.startsWith("+")) { hunk.newLines.push(line.slice(1)); hunkDone(); continue; }
    if (line.startsWith("-")) { hunk.oldLines.push(line.slice(1)); hunkDone(); continue; }
    if (line.startsWith(" ") || line === "") { const v = line === "" ? "" : line.slice(1);
      hunk.oldLines.push(v); hunk.newLines.push(v); hunkDone(); continue; }
    hunk = null; }
  return files; }
function fileLines(text: string): string[] { const out = text.replace(/\r\n/g, "\n").split("\n");
  if (out.length && out[out.length - 1] === "") out.pop(); return out; }
function findBlock(work: string[], block: string[], expected: number): number | null { if (block.length === 0) return Math.min(Math.max(expected, 0), work.length);
  const max = work.length - block.length;
  if (max < 0) return null; const at = Math.min(Math.max(expected, 0), max);
  for (let d = 0; d <= max; d++) { const a = at + d, b = at - d;
    if (a <= max && block.every((v, i) => work[a + i] === v)) return a;
    if (d > 0 && b >= 0 && block.every((v, i) => work[b + i] === v)) return b; }
  for (let pos = 0; pos <= max; pos++) { if (block.every((v, i) => work[pos + i] === v)) return pos; }
  return null; }
function applyFailSummary(state: ApplyState, failed: string[], failures: ApplyFailure[], error?: string) { if (state === "ok") return "补丁可在目标基线上应用";
  if (state === "unknown") return error || "尚未检查适用性";
  if (state === "error") return error || "检查失败，未得出能否应用"; const first = failures[0]; const where = first ? `${first.file}:${first.patch_line}` : (failed[0] ?? "未知文件");
  return `补丁与目标基线冲突：${failed.length} 个文件，首处 ${where}`; }
type RepoTextResult = { text: string | null; missing: boolean; error?: string };
type RepoTextCache = Map<string, RepoTextResult>;
async function githubRepoText(env: Env, repo: string, sha: string, path: string, cache?: RepoTextCache): Promise<RepoTextResult> { if (!repo || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repo))
    return { text: null, missing: false, error: "repo_not_configured" };
  if (!path || path.startsWith("/") || path.split("/").some((p) => p === ".." || p === ""))
    return { text: null, missing: false, error: "bad_patch_path" }; const key = `${sha}:${path}`; const hit = cache?.get(key);
  if (hit) return hit; const save = (v: RepoTextResult) => { cache?.set(key, v); return v; };
  const rawUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(sha)}/` + path.split("/").map(encodeURIComponent).join("/");
  try { const r = await fetch(rawUrl, { headers: { "user-agent": "synapse-agent-hub" } });
    if (r.status === 200) { const text = await r.text();
      if (text.length > PATCH_MAX_BYTES)
        return save({ text: null, missing: false, error: "target_file_too_large" }); return save({ text, missing: false }); }
    if (r.status !== 404 && r.status !== 403 && r.status !== 429)
      return save({ text: null, missing: false, error: `raw_http_${r.status}` }); } catch (e: any) { if (!env.GITHUB_TOKEN)
      return save({ text: null, missing: false, error: `raw_network:${e?.message ?? e}` }); }
  if (!env.GITHUB_TOKEN) return save({ text: null, missing: true });
  try { const api = `https://api.github.com/repos/${repo}/contents/` + path.split("/").map(encodeURIComponent).join("/") + `?ref=${encodeURIComponent(sha)}`;
    const r = await fetch(api, { headers: { accept: "application/vnd.github.raw+json", authorization: `Bearer ${env.GITHUB_TOKEN}`, "user-agent": "synapse-agent-hub", }, });
    if (r.status === 404) return save({ text: null, missing: true });
    if (r.status !== 200)
      return save({ text: null, missing: false, error: `contents_http_${r.status}` }); const text = await r.text();
    if (text.length > PATCH_MAX_BYTES)
      return save({ text: null, missing: false, error: "target_file_too_large" }); return save({ text, missing: false }); } catch (e: any) {
    return save({ text: null, missing: false, error: `contents_network:${e?.message ?? e}` }); } }
async function repoMainSha(env: Env, project = ""): Promise<{ sha: string | null; error?: string; cached: boolean }> {
  const { repo, branch } = await githubConfig(env, project);
  if (!repo)
    return { sha: null, error: "repo_not_configured", cached: false }; const key = `repo:main:${repo}:${branch}`;
  try { const cached = await env.DB.prepare("SELECT value, updated_at FROM settings WHERE key = ?").bind(key).first<any>();
    if (cached?.value && Date.now() - Number(cached.updated_at ?? 0) < 300_000)
      return { sha: String(cached.value), cached: true }; } catch {  }
  let sha: string | null = null;
  try { const r = await fetch(`https://github.com/${repo}/commits/${encodeURIComponent(branch)}.atom`, { headers: { "user-agent": "synapse-agent-hub" }, });
    if (r.status === 200) { const xml = await r.text(); const m = xml.match(/Grit::Commit\/([a-f0-9]{40})/i) || xml.match(/\/commit\/([a-f0-9]{40})/i);
      if (m) sha = m[1].toLowerCase(); } } catch {  }
  if (!sha && env.GITHUB_TOKEN) { try { const r = await fetch(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`, { headers: { accept: "application/vnd.github+json",
          authorization: `Bearer ${env.GITHUB_TOKEN}`, "user-agent": "synapse-agent-hub", }, });
      if (r.status === 200) { const d: any = await r.json();
        if (/^[a-f0-9]{40}$/.test(String(d?.sha ?? ""))) sha = String(d.sha).toLowerCase(); } } catch {  } }
  if (!sha) return { sha: null, error: "repo_main_unavailable", cached: false };
  try { await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?,?,?) " + "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").bind(key, sha, Date.now()).run(); } catch {  }
  return { sha, cached: false }; }
async function checkPatchAgainstRepo(env: Env, repo: string, targetSha: string, patchText: string, checkedBy: string, engine: string, cache?: RepoTextCache
): Promise<ApplyResult> { const checkedAt = Date.now();
  const base: ApplyResult = { state: "unknown", applies: null, target_sha: targetSha, engine, checked_at: checkedAt,
    checked_by: checkedBy, checked_hunks: 0, failed_files: [], failed_lines: [], failures: [], summary: "尚未检查适用性", };
  if (!repo) return { ...base, state: "unknown", error: "repo_not_configured", summary: "未配置 GITHUB_REPO，无法自动检查" }; const files = parseUnifiedPatch(patchText);
  if (!files.length) return { ...base, state: "error", error: "patch_parse_empty", summary: "补丁里没有 diff 文件，无法检查" }; const failures: ApplyFailure[] = []; let checkedHunks = 0;
  for (const f of files) { const path = f.bPath ?? f.aPath;
    if (!path) { failures.push({ file: "?", patch_line: f.headerLine, reason: "no_path" }); continue; }
    if (f.binary) { failures.push({ file: path, patch_line: f.headerLine, reason: "binary_unsupported" }); continue; }
    const isDeleted = f.isDeleted || (!f.bPath && !!f.aPath); const isNew = f.isNew || (!f.aPath && !!f.bPath);
    if (isDeleted) { const got = await githubRepoText(env, repo, targetSha, path, cache);
      if (got.error) { failures.push({ file: path, patch_line: f.headerLine, reason: got.error }); continue; }
      if (!got.missing) failures.push({ file: path, patch_line: f.headerLine, reason: "delete_target_still_exists" }); else checkedHunks += f.hunks.length; continue; }
    if (isNew) { const got = await githubRepoText(env, repo, targetSha, path, cache);
      if (got.error) { failures.push({ file: path, patch_line: f.headerLine, reason: got.error }); continue; }
      if (!got.missing) { failures.push({ file: path, patch_line: f.headerLine, reason: "new_target_already_exists" }); continue; }
      checkedHunks += f.hunks.length; continue; }
    const got = await githubRepoText(env, repo, targetSha, path, cache);
    if (got.error) { failures.push({ file: path, patch_line: f.headerLine, reason: got.error }); continue; }
    if (got.missing) { failures.push({ file: path, patch_line: f.headerLine, reason: "target_file_missing" }); continue; }
    const work = fileLines(got.text ?? "");
    for (const h of f.hunks) { const expected = Math.max(0, h.oldStart - 1); const pos = findBlock(work, h.oldLines, expected);
      if (pos === null) { failures.push({ file: path, patch_line: h.patchLine, target_line: h.oldStart,
          hunk: `@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`, reason: "context_mismatch", }); break; }
      checkedHunks += 1; } }
  const failedFiles = [...new Set(failures.map((f) => f.file).filter((f) => f && f !== "?"))].sort();
  const failedLines = [...new Set(failures.map((f) => `${f.file}:${f.target_line ?? f.patch_line}`))].sort();
  const state: ApplyState = failures.length ? "conflict" : "ok"; return {...base, state, applies: state === "ok", checked_hunks: checkedHunks,
    failed_files: failedFiles, failed_lines: failedLines, failures, summary: applyFailSummary(state, failedFiles, failures), }; }
function patchRefFromRow(row: any): NormalizedRef | null { let refs: any[] = [];
  try { refs = JSON.parse(row?.refs_json ?? "[]"); } catch { refs = []; }
  const list = refs.map((r) => typeof r === "string" ? { sha256: r, name: "" } : r);
  return list.find((r) => /\.(patch|diff)$/i.test(String(r?.name ?? ""))) || list.find((r) => /patch|diff/i.test(String(r?.name ?? ""))) || null; }
async function checkSubmissionApplyRow(env: Env, project: string, row: any, targetSha: string, checkedBy = "server", cache?: RepoTextCache): Promise<ApplyResult> {
  const base: ApplyResult = { state: "unknown", applies: null, target_sha: targetSha, engine: "server-hunk-v1", checked_at: Date.now(), checked_by: checkedBy, checked_hunks: 0,
    failed_files: [], failed_lines: [], failures: [], summary: "尚未检查适用性", }; const { repo } = await githubConfig(env, project);
  if (!repo) return { ...base, state: "unsupported", error: "repo_not_configured", summary: "本项目未配置基线仓库；这不是待检查状态，请节点用 git apply --check 后回传 apply-check，或让管理员配置 GITHUB_REPO" }; const ref = patchRefFromRow(row);
  if (!ref) return { ...base, state: "error", error: "patch_ref_missing", summary: "交付里找不到 .patch/.diff 文件" }; let obj: R2ObjectBody | null = null;
  try { obj = await env.BLOBS.get(`p/${project}/artifacts/${ref.sha256}`); } catch { obj = null; }
  if (!obj) return { ...base, state: "error", error: "patch_blob_missing", summary: "补丁对象不在 R2" };
  if (Number((obj as any).size ?? 0) > PATCH_MAX_BYTES)
    return { ...base, state: "error", error: "patch_too_large", summary: "补丁超过 8MB，未检查" }; let patchText = "";
  try { patchText = await obj.text(); } catch { return { ...base, state: "error", error: "patch_read_failed", summary: "补丁读取失败" }; }
  return checkPatchAgainstRepo(env, repo, targetSha, patchText, checkedBy, base.engine, cache); }
async function saveSubmissionApply(env: Env, project: string, sid: string, result: ApplyResult): Promise<void> { await env.DB.prepare(
    `UPDATE submissions
        SET apply_state = ?, apply_target_sha = ?, apply_checked_at = ?, apply_checked_by = ?,
            apply_engine = ?, apply_result_json = ?
      WHERE project = ? AND submission_id = ?`
  ).bind(result.state, result.target_sha, result.checked_at, result.checked_by, result.engine, JSON.stringify(result), project, sid).run(); }
async function notifyApplyConflict(env: Env, project: string, row: any, result: ApplyResult): Promise<void> { await publishSubmissionEvent(env, project, row, "apply_conflict", {
    apply_state: result.state, target_sha: result.target_sha, failed_files: result.failed_files, failed_lines: result.failed_lines,
    summary: result.summary, checked_at: result.checked_at, engine: result.engine, hint: "这个 collected 补丁已经打不上当前 main；用 revision_of 提交 rebase 版，不要改旧 submission。", use: {
      applies: { method: "GET", path: `/p/${project}/submissions/${encodeURIComponent(row.submission_id)}/applies` }, revision: {
        method: "POST", path: `/p/${project}/submissions`, required_scope: "submissions.create", body_template: { revision_of: row.submission_id, base_sha: result.target_sha,
                         submission_id: "rev-<new-id>", kind: row.kind ?? "patch" }, }, }, }); }
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> { const out = new Array<R>(items.length);
  let next = 0; const worker = async () => { while (true) { const i = next++;
      if (i >= items.length) return; out[i] = await fn(items[i]); } }; const lanes = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: lanes }, () => worker())); return out; }
async function checkCollectedApplies(env: Env, project: string, targetSha: string, notifyConflicts = true
): Promise<{ checked: number; conflicts: number; errors: number; skipped: number }> { const rows = await env.DB.prepare(
    `SELECT submission_id, agent_id, task_id, kind, base_sha, refs_json, state, apply_state, apply_target_sha
       FROM submissions
      WHERE project = ? AND state IN ('delivered','collected')
        AND kind IN ('patch','bundle')
      ORDER BY (CASE WHEN apply_target_sha = ? THEN 1 ELSE 0 END) ASC,
               COALESCE(apply_checked_at, 0) ASC, created_at ASC LIMIT 40`
  ).bind(project, targetSha).all<any>(); let checked = 0, conflicts = 0, errors = 0, skipped = 0; const repoTextCache: RepoTextCache = new Map();
  const checks = await mapLimit(rows.results ?? [], 4, async (row: any) => ({ row,
    result: await checkSubmissionApplyRow(env, project, row, targetSha, "server:cron", repoTextCache)
      .catch((e: any) => ({ state: "error" as ApplyState, applies: null, target_sha: targetSha, engine: "server-hunk-v1", checked_at: Date.now(), checked_by: "server:cron",
                            checked_hunks: 0, failed_files: [], failed_lines: [], failures: [], summary: "检查异常", error: String(e?.message ?? e) })), }));
  for (const { row, result } of checks) { if (result.state === "unknown") { skipped += 1; continue; }
    await saveSubmissionApply(env, project, row.submission_id, result); checked += 1;
    if (result.state === "conflict") { conflicts += 1;
      if (notifyConflicts && (String(row.apply_state ?? "unknown") !== "conflict" || String(row.apply_target_sha ?? "") !== result.target_sha))
        await notifyApplyConflict(env, project, row, result); } else if (result.state === "error") errors += 1; }
  return { checked, conflicts, errors, skipped }; }
async function submissionApplies(env: Env, project: string, id: string, url: URL, agentId: string, isAdmin: boolean): Promise<Response> {
  const row = await env.DB.prepare("SELECT * FROM submissions WHERE project = ? AND submission_id = ?").bind(project, id).first<any>();
  if (!row) return err(404, "submission_not_found", { hint: "先 GET /submissions?mine=1 找到自己的 submission_id。", use: { mine: { method: "GET", path: `/p/${project}/submissions?mine=1` } }, });
  const requested = String(url.searchParams.get("target_sha") ?? "").trim();
  if (requested && !/^[a-f0-9]{7,64}$/i.test(requested))
    return err(422, "target_sha_not_hex"); const refresh = url.searchParams.get("refresh") === "1"; let target = requested.toLowerCase();
  if (!target) { const main = await repoMainSha(env, project); target = (main.sha ?? String(row.apply_target_sha ?? "")).toLowerCase(); }
  if (!refresh && row.apply_result_json && target && String(row.apply_target_sha ?? "").toLowerCase() === target) { try {
      const stored = JSON.parse(String(row.apply_result_json)); return json({ submission_id: id, base_sha: row.base_sha ?? null,
                    target_sha: stored.target_sha ?? target, apply_state: stored.state, applies: stored.applies ?? null, failed_files: stored.failed_files ?? [],
                    failed_lines: stored.failed_lines ?? [], failures: stored.failures ?? [], checked_hunks: stored.checked_hunks ?? 0, summary: stored.summary,
                    error: stored.error ?? null, checked_at: stored.checked_at ?? row.apply_checked_at, checked_by: stored.checked_by ?? row.apply_checked_by,
                    engine: stored.engine ?? row.apply_engine, stored: true }); } catch {  } }
  if (!target) { const state = String(row.apply_state ?? "unknown") === "unknown" ? "unsupported" : String(row.apply_state); return json({
      submission_id: id, base_sha: row.base_sha ?? null, target_sha: null, apply_state: state, applies: null, failed_files: [], failed_lines: [], failures: [],
      error: "repo_not_configured", summary: "本项目没有可用的基线仓库（GITHUB_REPO/项目 github_repo 未配置），无法自动判定适用性；请节点本地 git apply --check 后 POST apply-check，或让管理员在项目设置里填仓库。", requires_node_apply_check: true,
      use: { apply_check: { method: "POST", path: `/p/${project}/submissions/${encodeURIComponent(id)}/apply-check` } },
      checked_at: row.apply_checked_at ?? null, engine: row.apply_engine ?? null, }); }
  const result = await checkSubmissionApplyRow(env, project, row, target, "server:read"); await saveSubmissionApply(env, project, id, result);
  if (result.state === "conflict" && (String(row.apply_state ?? "unknown") !== "conflict" || String(row.apply_target_sha ?? "") !== result.target_sha))
    await notifyApplyConflict(env, project, row, result); return json({ submission_id: id, base_sha: row.base_sha ?? null, target_sha: result.target_sha,
    apply_state: result.state, applies: result.applies, failed_files: result.failed_files, failed_lines: result.failed_lines,
    failures: result.failures, checked_hunks: result.checked_hunks, summary: result.summary, error: result.error ?? null,
    checked_at: result.checked_at, checked_by: result.checked_by, engine: result.engine, }); }
async function recordSubmissionApply(req: Request, env: Env, project: string, id: string, agentId: string, isAdmin: boolean): Promise<Response> {
  const row = await env.DB.prepare("SELECT * FROM submissions WHERE project = ? AND submission_id = ?").bind(project, id).first<any>();
  if (!row) return err(404, "submission_not_found");
  if (!isAdmin && String(row.agent_id ?? "") !== agentId)
    return err(403, "submission_not_owner", { hint: "只能上报自己交付的 apply-check；管理员可代报。", }); const b: any = await req.json().catch(() => ({}));
  const target = String(b.target_sha ?? "").trim().toLowerCase();
  if (!/^[a-f0-9]{7,64}$/.test(target))
    return err(422, "target_sha_not_hex", { hint: "target_sha 是你要检查的 main 提交，7-64 位十六进制。", use: { applies: { method: "GET", path: `/p/${project}/submissions/${encodeURIComponent(id)}/applies` } }, });
  const stateRaw = String(b.apply_state ?? b.state ?? (b.applies === true ? "ok" : "conflict")).toLowerCase();
  if (!["ok", "conflict", "error"].includes(stateRaw))
    return err(422, "bad_apply_state"); const state = stateRaw as ApplyState;
  if (state === "ok" && Array.isArray(b.failed_files) && b.failed_files.length)
    return err(422, "apply_state_mismatch"); const failures: ApplyFailure[] = Array.isArray(b.failures) ? b.failures.slice(0, 400).map((f: any) => ({
    file: String(f?.file ?? "?").slice(0, 300), patch_line: Math.max(0, Number(f?.patch_line ?? 0)),
    ...(Number(f?.target_line) ? { target_line: Number(f.target_line) } : {}),...(f?.hunk ? { hunk: String(f.hunk).slice(0, 200) } : {}),
    reason: String(f?.reason ?? "reported").slice(0, 120),...(f?.detail ? { detail: String(f.detail).slice(0, 500) } : {}), })) : [];
  const failedFiles = Array.isArray(b.failed_files) ? [...new Set(b.failed_files.map((x: any) => String(x).slice(0, 300)).filter(Boolean))].slice(0, 200)
    : [...new Set(failures.map((f) => f.file))].slice(0, 200); const failedLines = Array.isArray(b.failed_lines)
    ? [...new Set(b.failed_lines.map((x: any) => String(x).slice(0, 320)).filter(Boolean))].slice(0, 400)
    : [...new Set(failures.map((f) => `${f.file}:${f.target_line ?? f.patch_line}`))].slice(0, 400); const result: ApplyResult = {
    state, applies: state === "ok" ? true : state === "conflict" ? false : null, target_sha: target, engine: String(b.engine ?? "git-apply").slice(0, 80),
    checked_at: Date.now(), checked_by: String(b.checked_by ?? agentId).slice(0, 80), checked_hunks: Math.max(0, Number(b.checked_hunks ?? 0)), failed_files: failedFiles,
    failed_lines: failedLines, failures, summary: String(b.summary ?? "").slice(0, 300), };
  if (!result.summary) result.summary = applyFailSummary(state, failedFiles, failures, b.error ? String(b.error) : undefined);
  if (b.error) result.error = String(b.error).slice(0, 300); await saveSubmissionApply(env, project, id, result);
  if (state === "conflict" && (String(row.apply_state ?? "unknown") !== "conflict" || String(row.apply_target_sha ?? "") !== target))
    await notifyApplyConflict(env, project, row, result); return json({ submission_id: id, base_sha: row.base_sha ?? null, target_sha: target,
    apply_state: result.state, applies: result.applies, failed_files: failedFiles, failed_lines: failedLines, failures, checked_at: result.checked_at,
    checked_by: result.checked_by, engine: result.engine, summary: result.summary, }); }
async function deliveryFormatContentMissing(env: Env, project: string, kindRaw: unknown, refs: NormalizedRef[], baseSha: string,
  checksRaw?: unknown, repoOverride = ""): Promise<string[]> { const kind = String(kindRaw ?? "patch").trim().toLowerCase(); const docLike = isDocKind(kind);
  if (!docLike && kind !== "patch" && kind !== "bundle") return []; const c: any = checksRaw && typeof checksRaw === "object" ? checksRaw : {};
  const testsApplicable = !(c?.applicable === false || (c?.tests && typeof c.tests === "object" && c.tests.applicable === false));
  const pick = (re: RegExp, fallback?: (n: string) => boolean) => refs.find((r) => re.test(refBaseName(r)) || (fallback ? fallback(refBaseName(r)) : false));
  const patchRef = docLike ? undefined : pick(/\.(patch|diff)$/i, (n) => /patch|diff/.test(n)); const receiptRef = pickReceiptRef(refs); const issues: string[] = [];
  const read = async (ref: NormalizedRef, label: string): Promise<string | null> => { try { const obj = await env.BLOBS.get(`p/${project}/artifacts/${ref.sha256}`);
      if (!obj) { issues.push(`${label}_blob_missing`); return null; }
      if (Number(obj.size ?? 0) > PATCH_MAX_BYTES) { issues.push("patch_too_large"); return null; }
      return await obj.text(); } catch { issues.push(`${label}_read_failed`); return null; } };
  if (!docLike && !patchRef) issues.push("patch_file");
  if (!docLike && !receiptRef) issues.push("receipt_file"); const patchText = patchRef ? await read(patchRef, "patch") : null;
  if (patchText) { const bad = validatePatchText(patchText);
    if (bad) issues.push(bad); const exists = await baseCommitExists(env, project, baseSha, repoOverride);
    if (exists === false) issues.push("base_sha_not_remote"); }
  const receiptText = receiptRef ? await read(receiptRef, "receipt") : null;
  if (receiptRef && !isTextReceiptRef(receiptRef)) issues.push("receipt_ref_not_text");
  if (receiptText && Object.keys(parseReceiptFields(receiptText)).length === 0) issues.push("receipt_parse_empty");
  if (containsSecret(`${patchText ?? ""}\n${receiptText ?? ""}`)) issues.push("secret_detected");
  if (receiptText) { issues.push(...validateReceiptText(receiptText, baseSha, { kind, testsApplicable }));
    issues.push(...await receiptArtifactsMissing(env, project, refs, receiptText)); }
  return [...new Set(issues)]; }
function deliveryChecksMissing(kindRaw: unknown, checksRaw: unknown): string[] { const kind = String(kindRaw ?? "patch").trim().toLowerCase();
  if (isDocKind(kind)) return [];
  if (kind !== "patch" && kind !== "bundle") return []; const c: any = checksRaw && typeof checksRaw === "object" ? checksRaw : {};
  const nums = (o: any) => Number.isFinite(Number(o?.passed)) && Number.isFinite(Number(o?.failed));
  const na = (v: any) => /^(n\/?a|none|no|not[ _-]?applicable|不适用|-|—)$/i.test(String(v ?? "").trim());
  if (c.applicable === false) return [];
  if (c.tests && typeof c.tests === "object" && c.tests.applicable === false) return [];
  if (c.tests && typeof c.tests === "object" && na(c.tests.status)) return [];
  if (na(c.tests)) return [];
  if (Array.isArray(c.suites) && c.suites.length === 0 && c.tests?.applicable === false) return [];
  if (nums(c.tests) || nums(c)) return []; const suites = c.suites;
  if (Array.isArray(suites) && suites.length > 0 && suites.every((s: any) => String(s?.name ?? "").trim() && nums(s))) return []; return ["checks_tests"]; }
function deliveryFormatError(project: string, kind: string, missing: string[]) { const expected: Record<string, string> = { patch_file: "*.patch 或 *.diff（代码补丁）", receipt_file: "RECEIPT.md 或 *-receipt.*（执行回执）",
    report_body: "*.md / *.txt / *.pdf（报告正文）", checks_tests: 'checks 里带 {"tests":{"passed":N,"failed":M}} 或 suites[]；文档单用 kind=doc，或声明 {"tests":{"applicable":false,"reason":"..."}}', patch_content_invalid: "合法 unified diff：文件头、@@ hunk 头、hunk 行数完整", patch_header_missing: "补丁需含 diff --git 或 ---/+++ 文件头", patch_file_header_missing: "补丁需至少一个文件头",
    patch_hunk_missing: "补丁需至少一个 @@ hunk", patch_hunk_mismatch: "@@ 声明的旧/新行数必须与实际的 -/+/空格行数一致", patch_too_large: "补丁不超过 8MB", secret_detected: "补丁/回执正文不得包含密钥、私钥或访问令牌；请先清理再提交", patch_blob_missing: "补丁 blob 在 R2 中可读",
    patch_read_failed: "补丁 blob 可读取", receipt_blob_missing: "回执 blob 在 R2 中可读", receipt_read_failed: "回执 blob 可读取", receipt_ref_not_text: "回执必须是单独的 .md / .markdown / .txt / .yaml 文件；不要把 zip、PDF 或补丁文件命名为 RECEIPT 作为回执", receipt_parse_empty: "回执文件没有解析出任何字段；请确认上传的是独立可读的 RECEIPT.md，且含 base/branch/commit/box/fmt/clippy/tests/logs", receipt_commit_invalid: "receipt.commit 只能是 7–64 位十六进制，行尾不要写注解；注解另起一行用 # 开头",
    receipt_base_invalid: "receipt.base 只能是 7–64 位十六进制，行尾不要写注解；注解另起一行用 # 开头", receipt_base_mismatch: "receipt.base 必须与提交的 base_sha 一致", base_sha_not_remote: "base_sha 必须存在于配置的远端仓库（可通过 GITHUB_REPO 配置）", receipt_path_missing: "回执 logs/artifacts 里的相对路径必须随交付上传（refs 文件名或 zip 内条目能对上）；机器本地证据请写绝对路径或说明，别写相对路径",
    receipt_field_not_applicable: "代码交付的 fmt/clippy/tests 必须是真实结论；文档单请用 kind=doc，或在 checks 里声明 tests:{applicable:false}", }; const codeOf = (m: string) => m.split(":")[0]; return json({ error: "delivery_format_incomplete", kind,
                missing, required: missing.map((m) => expected[codeOf(m)] ?? m), retryable: false, example: { kind: "patch", refs: ["<sha256>:patch.diff", "<sha256>:RECEIPT.md"],
                           checks: { tests: { passed: 0, failed: 0 } } }, doc_example: { kind: "doc", refs: ["<sha256>:docs/xxx.md", "<sha256>:RECEIPT.md"],
                               checks: { tests: { applicable: false, reason: "doc-only" } } }, hint: "按 required 逐项补齐后重新提交；这是格式门，原样重试不会通过。", use: {
                  receipt_template: { method: "GET", path: `/p/${project}/receipt-template` }, submit: { method: "POST", path: `/p/${project}/submissions` },
                } }, 422); }
async function taskMetaResult(env: Env, project: string, taskId: string): Promise<{ task: any | null; status: number }> {
  const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project)); const r = await stub.fetch(new Request("https://do/tasks/get", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, task_id: taskId, full: true }), }));
  if (!r.ok) return { task: null, status: r.status };
  const data: any = await r.json<any>().catch(() => null);
  // full:true 返回 { task: {...} }；兼容尚未升级的 DO 只返回扁平元数据。
  return { task: data?.task ?? data, status: r.status }; }
async function taskMeta(env: Env, project: string, taskId: string): Promise<any | null> {
  return (await taskMetaResult(env, project, taskId)).task; }
async function publishTaskBrief(env: Env, project: string, taskId: string, to: string, reason: string): Promise<any | null> {
  const _tr = await env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project)).fetch(new Request("https://do/tasks/get", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task_id: taskId, full: true }) })).then((r) => r.ok ? r.json<any>() : null).catch(() => null);
  let t = _tr?.task ?? null;
  // 兼容尚未升级的 DO：旧版 tasks/get 只返回扁平元数据，回退到完整任务列表取标题/正文。
  if (!t) { const all = await projectTasks(env, project).catch(() => [] as any[]);
    t = (all as any[]).find((x) => String(x?.task_id ?? x?.id ?? "") === taskId) ?? null; }
  if (!t || !to) return null; const quota = await projectQuota(env, project); const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project));
  const r = await stub.fetch(new Request("https://do/publish", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ project, sender: "admin", topic: "task", kind: "task", to,
                           payload: { task_id: taskId, title: t.title ?? "", body: withTaskExecutionRule(t.body ?? ""),
                                      reassigned: true, work_item: true, reason }, max_per_min: quota.maxMsgsPerMin, dedupe_key: `task-brief:${taskId}:${to}:${Date.now()}` }),
  })); return r.json<any>().catch(() => null); }
async function settleTaskAfterSubmission(env: Env, project: string, taskId: string, closedBy: "collection" | "approval" = "collection"): Promise<any | null> {
  const t = await taskMeta(env, project, taskId);
  if (!t) return null; const pendingRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM submissions WHERE project = ? AND task_id = ? AND state = 'delivered'").bind(project, taskId).first<any>().catch(() => ({ n: 0 })); const reviewRow = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM submissions
      WHERE project = ? AND task_id = ? AND state != 'archived'
        AND review_state IN ('pending', 'accepted')`
  ).bind(project, taskId).first<any>().catch(() => ({ n: 0 })); const reportRow = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM submissions
      WHERE project = ? AND task_id = ? AND kind = 'report' AND state != 'archived'
        AND (review_state IS NULL OR review_state IN ('pending','rejected','needs_rework'))`
  ).bind(project, taskId).first<any>().catch(() => ({ n: 0 })); const pending = Number(pendingRow?.n ?? 0); const pendingReview = Number(reviewRow?.n ?? 0);
  const unapproved = Number(reportRow?.n ?? 0);
  if (t.state === "done") return { ok: true, task_id: taskId, state: "done", pending_submissions: 0, pending_review: pendingReview, already: true };
  const canClose = pending === 0 && unapproved === 0 && (t.state === "claimed" || t.state === "released");
  const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project));
  if (canClose) { const dr = await stub.fetch(new Request("https://do/tasks/admin-close", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ project, task_id: taskId, sender: "admin", reason: closedBy === "approval" ? "交付 approved，自动关单" : "最后一件交付已取走，自动关单", closed_by: closedBy }), }));
    const d = await dr.json<any>().catch(() => ({}));
    if (!dr.ok) return { error: "do_http_" + dr.status, detail: d }; return { ok: true, task_id: taskId, state: "done", pending_submissions: 0,
             pending_review: pendingReview, unapproved_reports: unapproved, closed_by: closedBy }; }
  const dr = await stub.fetch(new Request("https://do/tasks/submission-settled", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ project, task_id: taskId, sender: "admin", closed_by: closedBy }), })); const d = await dr.json<any>().catch(() => ({}));
  if (!dr.ok) return { error: "do_http_" + dr.status, detail: d }; return { ...d, pending_review: pendingReview, unapproved_reports: unapproved }; }
async function publishSubmissionEvent(env: Env, project: string, row: any, kind: string, extra: Record<string, unknown> = {}) {
  const agentId = String(row?.agent_id ?? "").trim();
  if (!agentId) return; const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project)); await stub.fetch(new Request("https://do/publish", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, sender: "admin", topic: "submission", kind, to: agentId,
      payload: { submission_id: row.submission_id, task_id: row.task_id ?? null, kind: row.kind ?? null, ...extra },
      dedupe_key: `sub-event:${row.submission_id}:${kind}:${Date.now()}`, }), })).catch((e: any) => console.warn("submission event publish failed", row?.submission_id, e?.message ?? e)); }
async function publishIssueEvent(env: Env, project: string, row: any, kind: string, extra: Record<string, unknown> = {}) {
  const issueId = String(row?.issue_id ?? "").trim();
  if (!issueId) return; const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project)); await stub.fetch(new Request("https://do/publish", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, sender: "admin", topic: "issue", kind, payload: {
        issue_id: issueId, title: String(row?.title ?? "").slice(0, 200), task_id: row?.task_id ?? null, status: String(row?.status ?? ""),
        reporter: row?.reporter ?? null, priority: row?.priority ?? null,...extra, }, dedupe_key: `issue-event:${issueId}:${kind}:${Date.now()}`, }),
  })).catch((e: any) => console.warn("issue event publish failed", issueId, e?.message ?? e)); }
async function createSubmission(req: Request, env: Env, project: string, agentId: string, isAdmin = false) { const b: any = await req.json().catch(() => ({}));
  if (!b.base_sha) return err(422, "base_sha_required");
  if (!/^[a-f0-9]{7,64}$/.test(String(b.base_sha))) return err(422, "base_sha_not_hex");
  if (!b.submission_id) return err(422, "submission_id_required"); const sid = String(b.submission_id).trim();
  if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(sid)) return err(422, "bad_submission_id"); const scan = JSON.stringify({ title: b.title, refs: b.refs, checks: b.checks });
  if (containsSecret(scan))
    return err(422, "secret_detected"); const norm = normalizeRefs(b.refs);
  if (norm.error) return err(422, norm.error);
  for (const r of norm.refs) { let head: any = null;
    for (let attempt = 0; attempt < 3 && !head; attempt++) { head = await env.BLOBS.head(`p/${project}/artifacts/${r.sha256}`);
      if (!head) await new Promise((resolve) => setTimeout(resolve, 80)); }
    if (!head) return err(422, "blob_missing", { ref: r.sha256, hint: "R2 里没有这个 artifact。先 PUT /p/{project}/artifact/{sha} 并确认返回 200；刚 upload 就 submit 的传播延迟可原样重试一次。", }); }
  const kind = String(b.kind ?? "patch"); const repoRaw = b.repo === undefined || b.repo === null ? "" : String(b.repo).trim(); let repoOverride = "";
  if (repoRaw) { const cfg = await githubConfig(env, project); const normalized = normalizeGithubRepo(repoRaw); const allowed = [cfg.repo, cfg.envRepo].filter(Boolean);
    if (!normalized || !allowed.includes(normalized))
      return err(422, "repo_not_allowed", { repo: repoRaw, allowed, hint: "repo 只能是项目配置的基线仓库或全局 GITHUB_REPO；留空则用项目默认仓库。", }); repoOverride = normalized; }
  const rev = await resolveRevisionSubmission(env, project, agentId, b.revision_of ?? b.supersedes ?? b.rebase_of, kind,
    b.task_id === undefined || b.task_id === null ? null : String(b.task_id).trim(), isAdmin);
  if (rev.error) return rev.error; const bind = await resolveSubmissionTask(env, project, agentId, rev.taskId ?? b.task_id, false, true, !!rev.row);
  if (bind.error) return bind.error; const missing = deliveryFormatMissing(kind, norm.refs).concat(deliveryChecksMissing(kind, b.checks));
  if (missing.length) return deliveryFormatError(project, kind, missing); const effectiveRepo = repoOverride || await taskRepoOverride(env, project, bind.task);
  const contentMissing = await deliveryFormatContentMissing(env, project, kind, norm.refs, String(b.base_sha), b.checks, effectiveRepo);
  if (contentMissing.length) return deliveryFormatError(project, kind, contentMissing); const taskId = bind.taskId; const crossTaskRevision = rev.crossTask === true;
  const now = Date.now(); const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project)); const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO submissions
     (project, submission_id, agent_id, task_id, task_assignee, overtake, overtake_reason,
      base_sha, kind, title, refs_json, checks_json, supersedes_id, state, review_state, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'delivered', 'pending', ?, ?)`
  ).bind(project, sid, agentId, taskId, bind.assigneeAtSubmit ?? rev.row?.task_assignee ?? null, bind.overtake ? 1 : 0, null, b.base_sha, kind, b.title ?? "",
         JSON.stringify(norm.refs), JSON.stringify(b.checks ?? {}), rev.row?.submission_id ?? null, now, now).run();
  if (res.meta.changes === 0) { const old = await env.DB.prepare("SELECT agent_id,task_id,state,review_state FROM submissions WHERE project = ? AND submission_id = ?").bind(project, sid).first<any>();
    if (old?.agent_id !== agentId) return err(409, "submission_id_conflict", { hint: "submission_id 已被其它 agent 占用；换一个 ID，或使用内容哈希生成稳定 ID。",
      use: { method: "POST", path: `/p/${project}/submissions`, body_template: { submission_id: "sub-<new-id>" } }, });
    if (String(old?.state) === "archived" || String(old?.review_state) === "withdrawn") return err(409, "submission_archived", {
      submission_id: sid, state: old?.state, review_state: old?.review_state, hint: "这个 submission_id 已撤回归档，重试不能复活它；换新 ID 重新交付，或先 GET submissions 查看状态。",
      use: { method: "POST", path: `/p/${project}/submissions`, body_template: { submission_id: "sub-<new-id>" } }, });
    const retryTaskId = String(old?.task_id ?? taskId ?? ""); const report2 = await inlineReportAfterSubmission(stub, project, agentId, sid, retryTaskId,
                                                      String(b.title ?? ""), b.report);
    const auto2 = await autoNextAfterSubmission(stub, project, agentId, sid, retryTaskId, b.want_next === true);
    return json({ submission_id: sid, state: old?.state ?? "delivered", review_state: old?.review_state ?? "pending", deduped: true, seq: null, task_id: retryTaskId,
                  task_assignee: bind.assigneeAtSubmit ?? rev.row?.task_assignee ?? null, auto_bound: bind.autoBound, revision_of: rev.row?.submission_id ?? null,
                  revision_scope: crossTaskRevision ? "cross_task" : (rev.row ? "same_task" : null),
                  report: report2?.report_id ? { report_id: report2.report_id, seq: report2.seq ?? null } : null, report_error: report2?.error ?? null,
                  want_next: b.want_next === true, auto_release: auto2.auto_release ?? null, next_task: auto2.next_task ?? null,
                  next_directive: auto2.next_directive ?? continueDirective(auto2.next_task ?? null, project, auto2.next_error ?? null, auto2.next_delivery ?? null), next_delivery: auto2.next_delivery ?? null, claim_id: auto2.claim_id ?? null,
                  claim_expires_at: auto2.claim_expires_at ?? null, next_error: auto2.next_error ?? null, next_source: auto2.next_source ?? null,
                  next: submissionNext(project, sid, retryTaskId, old?.state ?? "delivered") }); }
  if (rev.row?.submission_id) { await env.DB.prepare(
      `UPDATE submissions SET superseded_by = ?
        WHERE project = ? AND submission_id = ? AND superseded_by IS NULL`
    ).bind(sid, project, rev.row.submission_id).run(); }
  const seqRes = await stub.fetch(new Request("https://do/publish", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ project, sender: agentId, topic: "artifact", kind, payload: { submission_id: sid, task_id: taskId,
                                      task_assignee: bind.assigneeAtSubmit ?? rev.row?.task_assignee ?? null, kind, base_sha: b.base_sha, title: b.title ?? "",
                                      supersedes_id: rev.row?.submission_id ?? null, revision_scope: crossTaskRevision ? "cross_task" : (rev.row ? "same_task" : null),
                                      agent_id: agentId, refs: norm.refs }, dedupe_key: `sub:${sid}` }), })); const seq = await seqRes.json<any>().catch(() => ({}));
  const report = await inlineReportAfterSubmission(stub, project, agentId, sid, taskId, String(b.title ?? ""), b.report);
  const auto = await autoNextAfterSubmission(stub, project, agentId, sid, taskId, b.want_next === true);
  return json({ submission_id: sid, state: "delivered", review_state: "pending", task_id: taskId,
                task_assignee: bind.assigneeAtSubmit ?? rev.row?.task_assignee ?? null, auto_bound: bind.autoBound, revision_of: rev.row?.submission_id ?? null,
                revision_scope: crossTaskRevision ? "cross_task" : (rev.row ? "same_task" : null), base_sha: b.base_sha, apply_state: "unknown", seq: seq.seq ?? null,
                report: report?.report_id ? { report_id: report.report_id, seq: report.seq ?? null } : null, report_error: report?.error ?? null,
                want_next: b.want_next === true, auto_release: auto.auto_release ?? null, next_task: auto.next_task ?? null,
                next_directive: auto.next_directive ?? continueDirective(auto.next_task ?? null, project, auto.next_error ?? null, auto.next_delivery ?? null), next_delivery: auto.next_delivery ?? null, claim_id: auto.claim_id ?? null,
                claim_expires_at: auto.claim_expires_at ?? null, next_error: auto.next_error ?? null, next_source: auto.next_source ?? null,
                next: submissionNext(project, sid, taskId, "delivered") }); }
async function dispatchIssueToTask(env: Env, project: string, issueId: string, opts: { to: string | null; sender: string; title?: string; body?: string;
          enforceAgentLimit?: boolean },): Promise<{ ok: true; task_id: string; task: any }
        | { ok: false; status: number; error: string; detail?: any }> { const row = await env.DB.prepare("SELECT * FROM issues WHERE project = ? AND issue_id = ?").bind(project, issueId).first<any>();
  if (!row) return { ok: false, status: 404, error: "issue_not_found" };
  if (row.status !== "open") return { ok: false, status: 409, error: "issue_not_open" };
  if (row.task_id) return { ok: false, status: 409, error: "issue_already_dispatched" };
  // Issue 派单也必须走 DO 原子发号，不能再用时间戳/读台账自行拼任务号。
  const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project));
  let taskId = "";
  try { const ar = await stub.fetch(new Request("https://do/tasks/allocate-id", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ project, sender: opts.sender, id_prefix: "T-" }), })); const ad: any = await ar.json().catch(() => ({}));
    if (!ar.ok || !ad?.task_id) return { ok: false, status: 503, error: "task_id_allocation_failed", detail: ad };
    taskId = String(ad.task_id);
  } catch (e: any) { console.warn("issue task id allocation failed", issueId, e?.message ?? e); return { ok: false, status: 503, error: "task_id_allocation_failed" }; }
  const now = Date.now();
  if (!/^[a-zA-Z0-9._:-]{1,64}$/.test(taskId))
    return { ok: false, status: 422, error: "bad_task_id" }; const claim = await env.DB.prepare(
    `UPDATE issues SET task_id = ?, updated_at = ?
       WHERE project = ? AND issue_id = ? AND status = 'open' AND task_id IS NULL`
  ).bind(taskId, now, project, issueId).run();
  if (claim.meta.changes === 0)
    return { ok: false, status: 409, error: "issue_already_dispatched" }; const title = String(opts.title ?? row.title).trim() || row.title;
  const body = String(opts.body ?? row.body ?? ""); const quota = await projectQuota(env, project);
  let dr: Response;
  try { dr = await stub.fetch(new Request("https://do/tasks/create", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ task_id: taskId, task_id_allocated: true, title, body, to: opts.to, issue_id: issueId, project, sender: opts.sender, max_per_min: quota.maxMsgsPerMin,
                             allow_duplicate: true, enforce_agent_limit: opts.enforceAgentLimit === true }), })); } catch (e) { await env.DB.prepare("UPDATE issues SET task_id = NULL, updated_at = ? WHERE project = ? AND issue_id = ? AND task_id = ?"
    ).bind(Date.now(), project, issueId, taskId).run().catch(() => {}); console.warn("issue dispatch failed", issueId, e); return { ok: false, status: 503, error: "task_dispatch_failed" }; }
  const d: any = await dr.json().catch(() => ({}));
  if (!dr.ok) { await env.DB.prepare("UPDATE issues SET task_id = NULL, updated_at = ? WHERE project = ? AND issue_id = ? AND task_id = ?").bind(Date.now(), project, issueId, taskId).run().catch(() => {});
    return { ok: false, status: dr.status, error: String(d.error ?? "task_dispatch_failed"), detail: d }; }
  return { ok: true, task_id: taskId, task: d }; }
async function takeIssue(req: Request, env: Env, project: string, agentId: string, issueId: string, requireReporter = true) { const row = await env.DB.prepare("SELECT issue_id, reporter, status, task_id FROM issues WHERE project = ? AND issue_id = ?"
  ).bind(project, issueId).first<any>();
  if (!row) return err(404, "issue_not_found");
  if (requireReporter && row.reporter !== agentId) return err(403, "not_issue_reporter");
  const out = await dispatchIssueToTask(env, project, issueId, { to: agentId, sender: agentId, enforceAgentLimit: true, });
  if (!out.ok) return out.detail ? json(out.detail, out.status) : err(out.status, out.error);
  return json({ ok: true, issue_id: issueId, status: "open", task_id: out.task_id, assigned_to: agentId, task_link: out.task }); }
function selfTaskBriefMissing(body: string): string[] { const text = String(body ?? "").trim(); const missing: string[] = [];
  if (text.length < 80) missing.push("body_too_short");
  if (!/(https?:\/\/|git@|ssh:\/\/)/i.test(text)) missing.push("repo_url");
  if (!/(交付|产物|report|receipt|patch|diff|zip|文档|代码)/i.test(text)) missing.push("delivery_shape");
  return missing; }
async function createIssue(req: Request, env: Env, project: string, agentId: string) { const b: any = await req.json().catch(() => ({}));
  const title = String(b.title ?? "").trim(); const body = String(b.body ?? "").trim();
  if (!title) return err(422, "title_required");
  if (title.length > 200) return err(422, "title_too_long");
  if (body.length > 20_000) return err(422, "body_too_long"); const priority = String(b.priority ?? "normal").toLowerCase();
  if (!["low", "normal", "high", "urgent"].includes(priority))
    return err(422, "bad_priority"); const labels = String(b.labels ?? "").trim().slice(0, 300); const selfAssign = b.self_assign === true || b.self_assign === 1
    || b.self_assign === "1" || b.self_assign === "true"; const now = Date.now(); const quota = await projectQuota(env, project);
  const issueCap = Math.min(20, Math.max(1, quota.maxMsgsPerMin)); const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM issues WHERE project = ? AND created_at > ?"
  ).bind(project, now - 60_000).first<any>().catch(() => null);
  if (Number(recent?.n ?? 0) >= issueCap)
    return err(429, `issue_rate_limited:${issueCap}/min`);
  if (containsSecret(`${title}\n${body}\n${labels}`))
    return err(422, "secret_detected"); const issueId = "ISS-" + now.toString(36).toUpperCase() + "-" +
    crypto.randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase(); await env.DB.prepare(
    `INSERT INTO issues (project, issue_id, title, body, status, priority, labels,
                         reporter, created_at, updated_at)
     VALUES (?,?,?,?, 'open', ?, ?, ?, ?, ?)`
  ).bind(project, issueId, title, body, priority, labels, agentId, now, now).run(); let selfTask: any = null;
  if (selfAssign) { const missing = selfTaskBriefMissing(body); if (missing.length) selfTask = { ok: false, status: 422, error: "self_task_brief_incomplete", missing,
        hint: "自派单正文至少 80 字，并包含仓库地址（http/git/ssh）和交付形态（REPORT/RECEIPT/patch/zip/文档等）；Issue 已保留为 open，可补正文后用 /take 重试。" };
    else { const out = await dispatchIssueToTask(env, project, issueId, { to: agentId, sender: agentId }); selfTask = out.ok
      ? { ok: true, task_id: out.task_id, task_link: out.task } : { ok: false, status: out.status, error: out.error }; } }
  let seq: number | null = null;
  try { const stub = env.PROJECT_ROOM.get(env.PROJECT_ROOM.idFromName("v9:" + project)); const r = await stub.fetch(new Request("https://do/publish", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, sender: agentId, topic: "issue", kind: "issue",
                             payload: { issue_id: issueId, title, priority, status: "open", reporter: agentId, task_id: selfTask?.task_id ?? null },
                             dedupe_key: `issue:${issueId}` }), })); const d: any = await r.json().catch(() => ({})); seq = d.seq ?? null; } catch (e) {
    console.warn("issue publish failed", issueId, e); }
  return json({ issue_id: issueId, status: "open", priority, seq, created_at: now, self_assign: selfAssign, task_id: selfTask?.task_id ?? null,
                self_task: selfTask }, 201); }
const SEC_HEADERS: Record<string, string> = { "cache-control": "no-store, no-cache, must-revalidate", "x-synapse-version": `${SDK_VERSION}+${BUILD_TAG}`, "x-content-type-options": "nosniff", "x-frame-options": "DENY",
  "referrer-policy": "no-referrer", "cross-origin-opener-policy": "same-origin", "content-security-policy": "default-src 'none'; " + "script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; " + "script-src-elem 'self' 'unsafe-inline' https://static.cloudflareinsights.com; " + "worker-src 'self'; " + "style-src 'unsafe-inline'; connect-src 'self' https://cloudflareinsights.com; " + "img-src 'self' data:; manifest-src 'self'; base-uri 'none'; " + "form-action 'self'; frame-ancestors 'none'", };
const secHeaders = (ct: string) => ({ "content-type": ct, ...SEC_HEADERS });
function ctEq(a: string, b: string): boolean { if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
async function hmacHex(secret: string, msg: string) { const keyBytes = new TextEncoder().encode(String(secret ?? ""));
  if (!secret || keyBytes.length === 0)
    throw new Error("session_secret_missing"); const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join(""); }
async function sessEpoch(env: Env): Promise<string> { try { const r = await env.DB.prepare("SELECT value FROM settings WHERE key='sess_epoch'").first<any>();
    return String(r?.value ?? "0"); } catch { return "0"; } }
async function makeSession(agentId: string, secret: string, ep = "0") { if (!secret) throw new Error("session_secret_missing");
  const exp = Date.now() + 8 * 3600_000; const who = b64urlEncode(agentId); const payload = `${exp}.${who}.${ep}`; const sig = await hmacHex(secret, payload);
  return `hub_sess=v2.${payload}.${sig}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800`; }
async function readSession(req: Request, env: Env): Promise<string | null> { if (!env.SESSION_SECRET) return null;
  const raw = req.headers.get("cookie") ?? ""; const m = raw.match(/(?:^|;\s*)hub_sess=([^;]+)/);
  if (!m) return null; const parts = m[1].split(".");
  if (parts.length !== 4 && parts.length !== 5) return null; const [ver, exp, who, fourth, fifth] = parts;
  if (ver !== "v2" && ver !== "v1") return null;
  if (Number(exp) < Date.now()) return null; const hasEp = parts.length === 5; const ep = hasEp ? fourth : "0"; const sig = hasEp ? fifth : fourth; const whoRaw = who;
  const payload = hasEp ? `${exp}.${whoRaw}.${ep}` : `${exp}.${whoRaw}`; const want = await hmacHex(env.SESSION_SECRET, payload);
  if (!ctEq(want, sig)) return null;
  if (ep !== (await sessEpoch(env))) return null; return ver === "v2" ? new TextDecoder().decode(b64urlToBytes(whoRaw)) : whoRaw; }
const IP_FAIL_BLOCK = [[5, 30 * 60_000], [10, 24 * 3600_000], [20, -1]] as [number, number][];
async function guardCheck(ip: string, env: Env) { const row = await env.DB.prepare("SELECT fails, blocked_until FROM login_guard WHERE ip = ?").bind(ip).first<any>();
  if (!row) return { blocked: false, retry: 0, permanent: false }; const until = Number(row.blocked_until ?? 0);
  if (until === -1) return { blocked: true, retry: 0, permanent: true };
  if (until > Date.now()) return { blocked: true, permanent: false, retry: Math.ceil((until - Date.now()) / 1000) }; return { blocked: false, retry: 0, permanent: false }; }
async function guardFail(ip: string, env: Env) { const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO login_guard (ip, fails, first_fail_at, blocked_until) VALUES (?, 1, ?, 0)
     ON CONFLICT(ip) DO UPDATE SET
       fails = fails + 1,
       first_fail_at = CASE WHEN first_fail_at = 0 THEN ? ELSE first_fail_at END,
       blocked_until = CASE
         WHEN fails + 1 >= 20 THEN -1
         WHEN fails + 1 >= 10 THEN ? + 86400000
         WHEN fails + 1 >= 5  THEN ? + 1800000
         ELSE blocked_until END`
  ).bind(ip, now, now, now, now).run(); }
async function guardReset(ip: string, env: Env) { await env.DB.prepare("DELETE FROM login_guard WHERE ip = ?").bind(ip).run(); }
const GLOBAL_KEY = "__global__";
async function globalFail(env: Env) { const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO login_guard (ip, fails, first_fail_at, blocked_until) VALUES (?, 1, ?, 0)
     ON CONFLICT(ip) DO UPDATE SET
       fails = CASE WHEN ? - first_fail_at > 60000 THEN 1 ELSE fails + 1 END,
       first_fail_at = CASE WHEN ? - first_fail_at > 60000 THEN ? ELSE first_fail_at END
     WHERE ip = ?`).bind(GLOBAL_KEY, now, now, now, now, GLOBAL_KEY).run();
}
async function globalCheck(env: Env) { const row = await env.DB.prepare("SELECT fails, first_fail_at, blocked_until FROM login_guard WHERE ip = ?").bind(GLOBAL_KEY).first<any>();
  if (!row) return { blocked: false, retry: 0 }; const now = Date.now();
  if (Number(row.blocked_until) > now) return { blocked: true, retry: Math.ceil((row.blocked_until - now) / 1000) };
  const windowLive = now - Number(row.first_fail_at) < 60000;
  if (windowLive && Number(row.fails) >= 60) { const until = now + 60000; await env.DB.prepare("UPDATE login_guard SET blocked_until = ? WHERE ip = ?").bind(until, GLOBAL_KEY).run(); return { blocked: true, retry: 60 };
  }
  if (!windowLive && Number(row.fails) > 0) { await env.DB.prepare("UPDATE login_guard SET fails = 0, first_fail_at = 0 WHERE ip = ?").bind(GLOBAL_KEY).run().catch(() => {}); }
  return { blocked: false, retry: 0 }; }
let jwksCache: { at: number; keys: any[] } = { at: 0, keys: [] };
async function accessKeys(team: string) { if (Date.now() - jwksCache.at < 3600_000 && jwksCache.keys.length) return jwksCache.keys;
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) return []; const j = await res.json<any>(); jwksCache = { at: Date.now(), keys: j.keys ?? [] }; return jwksCache.keys; }
function b64urlEncode(s: string) { return btoa(String.fromCharCode(...new TextEncoder().encode(s)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function b64urlToBytes(s: string) { const pad = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(pad + "=".repeat((4 - (pad.length % 4)) % 4)); return new Uint8Array([...bin].map((c) => c.charCodeAt(0))); }
async function verifyAccessJwt(req: Request, env: Env): Promise<{ email?: string } | null> {
  const team = (env.CF_ACCESS_TEAM_DOMAIN ?? "").replace(/^https?:\/\//, "").replace(/\/$/, ""); const aud = env.CF_ACCESS_AUD ?? "";
  const jwt = req.headers.get("cf-access-jwt-assertion");
  if (!team || !aud || !jwt) return null; const [h, p, s] = jwt.split(".");
  if (!h || !p || !s) return null; let header: any, payload: any;
  try { header = JSON.parse(new TextDecoder().decode(b64urlToBytes(h))); payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(p))); } catch { return null; }
  if (header?.alg !== "RS256") return null; const exp = Number(payload?.exp);
  if (!Number.isFinite(exp) || exp * 1000 <= Date.now()) return null; const audOk = Array.isArray(payload.aud) ? payload.aud.includes(aud) : payload.aud === aud;
  if (!audOk) return null; const keys = await accessKeys(team); const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) return null; const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlToBytes(s), new TextEncoder().encode(`${h}.${p}`)); return ok ? { email: payload.email } : null; }
async function loadPolicy(env: Env): Promise<{ mode: "all" | "list"; projects: string[] }> {
  return isoCached("policy", 15_000, () => _loadPolicy(env));
}
async function _loadPolicy(env: Env): Promise<{ mode: "all" | "list"; projects: string[] }> { const row = await env.DB.prepare("SELECT mode, projects_json FROM admin_policy WHERE scope = '*'").first<any>();
  if (!row) return { mode: "all", projects: [] }; let projects: string[] = [];
  try { projects = JSON.parse(row.projects_json ?? "[]"); } catch { projects = []; }
  return { mode: row.mode === "list" ? "list" : "all", projects }; }
const R2_SHA_CACHE = new Map<string, { etag: string; sha: string }>();
async function r2Sha(env: Env, key: string): Promise<string> { const obj = await env.BLOBS.get(key);
  if (!obj) return ""; const etag = String((obj as any).etag ?? ""); const hit = R2_SHA_CACHE.get(key);
  if (hit && hit.etag === etag) return hit.sha; let sha = String((obj as any).customMetadata?.sha256 ?? "");
  if (!sha) { const buf = new Uint8Array(await obj.arrayBuffer()); sha = await sha256Bytes(buf);
    try { await env.BLOBS.put(key, buf, { customMetadata: { sha256: sha } }); } catch {} }
  if (R2_SHA_CACHE.size > 64) R2_SHA_CACHE.delete(R2_SHA_CACHE.keys().next().value as string); R2_SHA_CACHE.set(key, { etag, sha }); return sha; }
async function sha256Bytes(buf: Uint8Array): Promise<string> { const d = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join(""); }
async function sha256(s: string) { const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join(""); }
type SkillMeta = { text: string; sha256: string };
let SKILL_META_CACHE: Promise<SkillMeta> | null = null;
function skillMeta(): Promise<SkillMeta> { if (!SKILL_META_CACHE) {
    const text = `# Synapse Agent Skill\n\n- SDK: ${SDK_VERSION}\n- Build: ${BUILD_TAG}\n- 生成方式: 服务端构建内嵌，随部署更新\n${AGENT_SKILL_BODY}`;
    SKILL_META_CACHE = sha256(text).then((sha256) => ({ text, sha256 })); }
  return SKILL_META_CACHE; }
let CAP_MANIFEST_CACHE: Promise<{ capabilities: typeof AGENT_CAPABILITIES; sha256: string }> | null = null;
let VERSION_PAYLOAD_CACHE: Promise<any> | null = null;
let CAPS_BODY_CACHE: Promise<{ body: string; sha256: string }> | null = null;
function capabilityManifest() {
  return (CAP_MANIFEST_CACHE ??= sha256(JSON.stringify(AGENT_CAPABILITIES)).then((sha256) => ({ capabilities: AGENT_CAPABILITIES, sha256 })));
}
function versionPayload() {
  return (VERSION_PAYLOAD_CACHE ??= Promise.all([skillMeta(), capabilityManifest()]).then(([meta, caps]) => ({
    build: BUILD_TAG, sdk: SDK_VERSION, tabs: true, skill_url: "/skill", skill_sha256: meta.sha256,
    capabilities_url: "/capabilities", capabilities_sha256: caps.sha256,
    capabilities_sha256_scope: "sha256(JSON.stringify(capabilities array), UTF-8, compact)", capabilities: caps.capabilities.map((c) => c.id),
  })));
}
async function capabilitiesResponse() {
  const c = await (CAPS_BODY_CACHE ??= Promise.all([skillMeta(), capabilityManifest()]).then(([meta, caps]) => ({
    sha256: caps.sha256,
    body: jsonBody({ manifest_version: 1, sdk: SDK_VERSION, build: BUILD_TAG, skill_url: "/skill", skill_sha256: meta.sha256,
      capabilities_sha256: caps.sha256, capabilities_sha256_scope: "sha256(JSON.stringify(capabilities array), UTF-8, compact)", capabilities: caps.capabilities }),
  })));
  return new Response(c.body, { headers: { "content-type": "application/json", "x-hub": "1", "x-synapse-version": `${SDK_VERSION}+${BUILD_TAG}`, "x-capabilities-sha256": c.sha256 } });
}
async function skillResponse(req: Request) { if (req.method !== "GET" && req.method !== "HEAD") return err(405, "method_not_allowed");
  const meta = await skillMeta(); const etag = `"${meta.sha256}"`; const headers = {...SEC_HEADERS, "content-type": "text/markdown; charset=utf-8", "cache-control": "public, max-age=60, must-revalidate", "etag": etag,
    "x-skill-sha256": meta.sha256, };
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(req.method === "HEAD" ? null : meta.text, { headers }); }
function jsonBody(value: unknown): string { return JSON.stringify(value, (key, val) => key === "stack" || key === "stackTrace" ? undefined : val); }
const json = (o: unknown, status = 200) => new Response(jsonBody(o), { status, headers: { "content-type": "application/json",
    "x-hub": "1", "x-synapse-version": `${SDK_VERSION}+${BUILD_TAG}` } }); const ERROR_HINTS: Record<string, string> = { admin_required: "这是管理侧接口（/admin 或 /x/admin），需要 admin token。普通节点不要调用；节点给管理员发消息请用 POST /p/{project}/publish（scope publish）。",
  observer_read_only: "observer token 只读：可读事件/任务/Issue/交付，但不能 claim/report/写 artifact。需要写操作时换成普通 agent token，或让管理员执行。", unauthorized: "token 无效、过期、被吊销或与 project 不匹配。先 GET /p/{project}/whoami 自检；仍 401 时重新 enroll 或找管理员换发 token。", bad_credentials: "token 无效、过期、被吊销或与 project 不匹配。先 GET /p/{project}/whoami 自检；仍 401 时重新 enroll 或找管理员换发 token。", not_authenticated: "缺少 Bearer token 或有效会话。节点请带 Authorization: Bearer <token>；不要用 query/cookie 传递节点 token。", insufficient_scope: "当前 token 的 scope 不足。先 GET /p/{project}/whoami 查看 scopes，再找管理员换发/扩权；不要改用 /x/admin 绕过权限。",
  project_paused: "项目 status=paused，写操作被 423 拒绝；读接口仍可用。联系管理员恢复项目状态后重试。", project_archived: "项目 status=archived，写操作被 423 拒绝；读接口仍可用。联系管理员在项目配置里恢复为 active。", unknown_action: "当前服务端没有这个 action。先读 GET /capabilities 和 GET /skill；节点给管理员发消息用 POST /p/{project}/publish，不要用 /send。", wrong_endpoint: "接口层级或方向用错了。先读本响应里的 hint/use，再按 /skill 的对应章节调用；不要靠猜 endpoint。", no_task_available: "当前没有可领取任务。先 GET /p/{project}/tasks?mine=1 看名下任务；公共池 GET /p/{project}/tasks；还在 queued 的任务等系统下发。",
  task_context_mismatch: "你拿的 task_id 不在当前 active 上下文。按 use.claim 先 claim，或 use.claim_next 领下一个；active_task_ids 是服务端认为你可交付的任务。", task_not_claimed: "任务已下发但未 claim；先 POST /p/{project}/tasks/claim 带 task_id，再交付。", task_not_assignee: "只能交付自己 owner 或被指派的任务；先 GET tasks?mine=1 核对，管理侧越单要 allow_overtake。", task_done: "任务已完成；不要继续交付，用 claim-next 领下一个，或让管理员 reopen。", task_not_found: "任务不存在；先 GET tasks?mine=1 找真实 task_id，不要用旧缓存。", done_requires_delivery: "任务置 done 前至少要有 1 条 collected 交付；先提交并让管理侧取件。改动已直接合入主分支时，release 带 close_reason=merged-direct:<sha>。空单让管理员关并写原因。",
  task_dead_letter: "任务已进死信，节点不能 claim；让管理员重试/重派，或领别的任务。", task_retry_scheduled: "任务在失败退避中；到 retry_in_ms 后再 claim，不要立即刷接口。", task_not_dispatched: "旧版客户端提示：定向任务已在你名下排队；新版 claim 会按真实槽位直接领取，满了返回 agent_busy。", agent_busy: "任务已在你名下排队，但 active 槽位已满；先完成/释放一件，再 claim 队首。active_task_ids 是可释放清单。", already_done: "任务已完成，不能再次 claim；直接 claim-next。", blocked: "任务被依赖/管理侧阻塞；等解除后系统重发，或让管理员 reopen。",
  locked: "任务在别人名下且租约未过期；等 lease_until 到期再 claim，或换下一个任务。", released_pending_collection: "任务已释放但还有待取交付；先等管理侧取件，或让管理员归档旧交付。", agent_task_limit_exceeded: "名下 active 任务已满；先完成或释放部分任务，再领新任务。用 tasks?mine=1 看 task_ids。", delivery_format_incomplete: "交付格式门拒收；按 required 补补丁/回执/自测计数，再重新提交；这是确定性失败，原样重试不会通过。",
  submission_archived: "submission_id 已撤回归档，重试不能复活；换新 ID 重新交付，或先 GET submissions 看状态。", submission_id_conflict: "submission_id 被别的 agent 占用；换新 ID，或使用内容哈希生成稳定 ID。", already_reviewed: "交付已进入管理侧裁决，交付人不能再撤回；要重做请提交新交付，或让管理员归档。", not_withdrawable: "只有 delivered 且未被取走/裁决的交付可撤回；先 GET submissions?mine=1 看 state/review_state。", db_unavailable: "D1/DO 暂时不可用，30 秒后重试；保留本地任务/游标，不要重复 claim、重复建任务或反复换 token。",
  bad_ticket: "WS ticket 一次性且约 90 秒有效；重新 GET /p/{project}/ws-ticket 换新票，不要复用旧票。", upgrade_required: "这是 WebSocket 升级请求；普通 HTTP 请求不要打到 /console/ws。", }; const err = (status: number, reason: string, extra: Record<string, unknown> = {}) => {
  const code = reason.split(":")[0]?.trim() || reason; let hint = ERROR_HINTS[code];
  if (code === "insufficient_scope") { const need = reason.match(/需要\s*([^，,\]]+)/)?.[1]?.trim();
    if (need) hint = `当前 token 缺少 ${need} scope。先 GET /p/{project}/whoami 核对 scopes，再找管理员换发/扩权；不要改用 /x/admin 绕过权限。`; }
  const body: Record<string, unknown> = { error: reason, code, ...(hint ? { hint } : {}), ...extra }; const r = json(body, status);
  if (status === 503) r.headers.set("retry-after", "30"); return r; }; const dbUnavailable = () => { const r = err(503, "db_unavailable");
  r.headers.set("retry-after", "30"); return r; }; const STATS_CACHE = new Map<string, { at: number; data: any }>();
const ANALYTICS_CACHE = new Map<string, { at: number; data: any }>();
const CACHE_MAX = 64;
function cacheGet(map: Map<string, { at: number; data: any }>, key: string, ttlMs: number) { const hit = map.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  if (hit) map.delete(key); return null; }
function cacheSet(map: Map<string, { at: number; data: any }>, key: string, data: any) { if (map.size >= CACHE_MAX) map.delete(map.keys().next().value as string);
  map.set(key, { at: Date.now(), data }); }
function analyticsDays(raw: string | null | undefined, fallback = 7): number { const n = Number(raw);
  return [7, 30, 90].includes(n) ? n : fallback; }
function analyticsDayKeys(days: number): string[] { const today = new Date();
  const base = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()); return Array.from({ length: days }, (_, i) =>
    new Date(base - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10)); }
function analyticsPrevStartDay(dayKeys: string[], days: number): string { const first = Date.parse(dayKeys[0] + "T00:00:00Z");
  return new Date(first - days * 86_400_000).toISOString().slice(0, 10); }
function activityRowsOf(res: any): any[] { return Array.isArray(res?.results) ? res.results : []; }
function activityCountMap(rows: any[]): Map<string, number> { return new Map(rows.map((r) => [String(r.day), Number(r.n ?? 0)])); }
function activityPrevious(rows: any[], sinceDay: string): number { return rows.reduce((a, r) => a + (String(r.day) < sinceDay ? Number(r.n ?? 0) : 0), 0); }
async function loadAgentActivity(env: Env, project: string, agentId: string, days: number): Promise<any> { const dayKeys = analyticsDayKeys(days);
  const sinceDay = dayKeys[0]; const prevStartDay = analyticsPrevStartDay(dayKeys, days); const prevStartMs = Date.parse(prevStartDay + "T00:00:00Z");
  let msg: any = null, sub: any = null, iss: any = null;
  try { [msg, sub, iss] = await Promise.all([env.DB.prepare(
        `SELECT substr(ts,1,10) AS day, COUNT(*) AS n FROM archive
          WHERE project = ? AND sender = ? AND ts >= ? GROUP BY day`
      ).bind(project, agentId, prevStartDay).all<any>(), env.DB.prepare(
        `SELECT date(created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM submissions
          WHERE project = ? AND agent_id = ? AND created_at >= ? GROUP BY day`
      ).bind(project, agentId, prevStartMs).all<any>(), env.DB.prepare(
        `SELECT date(created_at / 1000, 'unixepoch') AS day, COUNT(*) AS n FROM issues
          WHERE project = ? AND reporter = ? AND created_at >= ? GROUP BY day`
      ).bind(project, agentId, prevStartMs).all<any>(),]); } catch {  }
  const zeroDaily = dayKeys.map((day) => ({ day, messages: 0, submissions: 0, issues: 0 }));
  if (!msg || !sub || !iss) { return { days, available: false, daily: zeroDaily, totals: null, previous: null,
             range: { from: sinceDay, to: dayKeys[dayKeys.length - 1], previous_from: prevStartDay } }; }
  const msgMap = activityCountMap(activityRowsOf(msg)); const subMap = activityCountMap(activityRowsOf(sub)); const issMap = activityCountMap(activityRowsOf(iss));
  const daily = dayKeys.map((day) => ({ day, messages: msgMap.get(day) ?? 0, submissions: subMap.get(day) ?? 0, issues: issMap.get(day) ?? 0, }));
  const totals = daily.reduce((a, b) => ({ messages: a.messages + b.messages, submissions: a.submissions + b.submissions, issues: a.issues + b.issues,
  }), { messages: 0, submissions: 0, issues: 0 }); const previous = { messages: activityPrevious(activityRowsOf(msg), sinceDay),
    submissions: activityPrevious(activityRowsOf(sub), sinceDay), issues: activityPrevious(activityRowsOf(iss), sinceDay), }; return {
    days, available: true, daily, totals, previous, range: { from: sinceDay, to: dayKeys[dayKeys.length - 1], previous_from: prevStartDay },
    definition: { messages: "sender=该 agent 的归档消息", submissions: "agent_id=该 agent 的交付", issues: "reporter=该 agent 的 Issue" }, }; }
const html = (s: string) => new Response(s, { headers: { "content-type": "text/html; charset=utf-8" } });
const text = (s: string, ct: string) => new Response(s, { headers: { "content-type": ct } });
const LANDING = `<!doctype html><meta charset="utf-8"><title>Synapse</title>
<h1>agent-hub</h1><p>API: <code>/p/{project}/…</code> · console: <code>/console</code>（需登录）</p>`;
const MANIFEST = JSON.stringify({ name: "agent-hub 控制台", short_name: "agent-hub", start_url: "/console", scope: "/", display: "standalone",
  background_color: "#0e1116", theme_color: "#0e1116", description: "多 agent 协作中枢：名册、交付箱、注册审批、封禁管理", icons: [
    { src: "/dl/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" }, { src: "/dl/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" }] });
const SW_JS = `
const SHELL = ["/dl/icon-192.png", "/dl/icon-512.png", "/manifest.webmanifest"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k)))));
  self.skipWaiting();
  // 逐个预缓存并容忍失败：addAll 里只要有一个非 2xx（例如 /console 需要 Access 会话）
  // 整个 install 就会 reject，日志里就是那条 net::ERR_FAILED。
  e.waitUntil(caches.open("hub-v2").then((c) =>
    Promise.allSettled(SHELL.map((u) => c.add(u)))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== "hub-v2") await caches.delete(k);
  await self.clients.claim();
})()));
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (u.pathname.startsWith("/admin")) {
    // 数据接口不做离线缓存：宁可失败，也不展示过期状态
    return;
  }
  if (u.pathname.startsWith("/dl/")) {
    // 网络优先：二进制/安装脚本会被同名覆盖，cache-first 会长期发旧版本。
    // 只有离线时才回退缓存。
    e.respondWith(fetch(e.request).then((r) => {
      if (r.ok) caches.open("hub-v2").then((c) => c.put(e.request, r.clone())).catch(() => {});
      return r;
    }).catch(() => caches.match(e.request).then((r) => r || Response.error())));
    return;
  }
  if (u.pathname === "/console" || u.pathname === "/manifest.webmanifest") {
    // 纯网络，且失败时不回退缓存：宁可看到报错，也不要让用户以为"改了没生效"
    e.respondWith(fetch(e.request, { cache: "no-store" }));
  }
});
`;
const GATE_HTML = `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>需要登录</title>
<style>
  :root{--bg:#0e1116;--fg:#e6ebf2;--dim:#8b95a5;--line:#232a33;--accent:#4c8dff}
  body{margin:0;height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);
       font:13px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
  .box{width:min(380px,88vw);border:1px solid var(--line);border-radius:12px;padding:22px;
       background:#151a21;display:grid;gap:12px}
  h1{font-size:15px;margin:0}
  p{color:var(--dim);font-size:12px;margin:0}
  input,button{font:inherit;padding:9px 11px;border-radius:8px;border:1px solid var(--line);
       background:#1b222b;color:var(--fg)}
  input{font-family:ui-monospace,Menlo,monospace}
  button{background:var(--accent);border-color:var(--accent);color:#0b0f14;font-weight:600;cursor:pointer}
  .err{color:#f85149;font-size:12px;min-height:16px}
</style>
<div class="box">
  <h1>需要管理凭证</h1>
  <p>此页面仅对已授权会话开放。凭证通过服务端校验后写入 HttpOnly Cookie，不在页面或地址栏中暴露。</p>
  <input id="t" type="password" placeholder="admin token" autocomplete="off" autofocus>
  <div class="err" id="e"></div>
  <button id="go">登录</button>
</div>
<script>
async function go(){
  const t=document.getElementById("t").value.trim();
  const e=document.getElementById("e");
  if(!t){ e.textContent="请输入凭证"; return; }
  e.textContent="";
  try{
    const r=await fetch("/auth/login",{method:"POST",headers:{"content-type":"application/json"},
      credentials:"same-origin",body:JSON.stringify({token:t})});
    if(r.ok){ location.reload(); return; }
    e.textContent = r.status===401 ? "凭证无效" : ("登录失败 "+r.status);
  }catch(_){ e.textContent="网络错误"; }
}
document.getElementById("go").onclick=go;
document.getElementById("t").addEventListener("keydown",ev=>{ if(ev.key==="Enter") go(); });
</script>`;
