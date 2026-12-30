use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::sync::{Arc, Mutex};
use std::sync::mpsc;
use std::sync::atomic::{AtomicBool, AtomicI8, AtomicU64, AtomicUsize, Ordering};
mod profile;
mod winmsg;
mod herdr;
mod terminal;
mod tmux;
mod localbus;
mod ops;
use std::io::{Write, Read};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use ureq::Agent;
use tungstenite::{connect, Message};
use tungstenite::client_tls_with_config;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::OnceLock;
use sha2::{Digest, Sha256};
const WS_RETRY_AFTER_POLL: u64 = 120;
struct Cfg { cmd: String, endpoint: String, project: String, token: String, agent_id: String, role: String, dir: PathBuf, heartbeat_s: u64, exec_cmd: Option<String>,
    event_cmd: Option<String>, window_app: String, window_conversation: String, window_forward: bool, tmux_target: String, tmux_forward: bool,
    sources: HashMap<String, String>, tmux_verify: bool, }
fn cfg_truthy(v: &str) -> bool { matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "on" | "yes") }
fn cfg_falsey(v: &str) -> bool { matches!(v.to_ascii_lowercase().as_str(), "0" | "false" | "off" | "no") }
static REMOTE_AUTO: AtomicI8 = AtomicI8::new(-1);
static REMOTE_DEBUG: AtomicBool = AtomicBool::new(false);
static REMOTE_HB_S: AtomicU64 = AtomicU64::new(0);
static REMOTE_REV: AtomicU64 = AtomicU64::new(0);
static REMOTE_APPLIED_MS: AtomicU64 = AtomicU64::new(0);
static DELIVERY_LAST_ATTEMPT_MS: AtomicU64 = AtomicU64::new(0);
static DELIVERY_LAST_OK_MS: AtomicU64 = AtomicU64::new(0);
static DELIVERY_INFLIGHT_SINCE_MS: AtomicU64 = AtomicU64::new(0);
static DELIVERY_FAILS: AtomicU64 = AtomicU64::new(0);
static DELIVERY_LAST_ERROR: OnceLock<Mutex<String>> = OnceLock::new();
fn delivery_attempt() { let now = now_ms() as u64;
    DELIVERY_LAST_ATTEMPT_MS.store(now, Ordering::Relaxed); DELIVERY_INFLIGHT_SINCE_MS.store(now, Ordering::Relaxed); }
fn delivery_result(ok: bool, error: Option<String>) { DELIVERY_INFLIGHT_SINCE_MS.store(0, Ordering::Relaxed);
    if ok { DELIVERY_LAST_OK_MS.store(now_ms() as u64, Ordering::Relaxed); DELIVERY_FAILS.store(0, Ordering::Relaxed);
        if let Ok(mut g) = DELIVERY_LAST_ERROR.get_or_init(|| Mutex::new(String::new())).lock() { g.clear(); } } else { DELIVERY_FAILS.fetch_add(1, Ordering::Relaxed);
        if let Some(e) = error { if let Ok(mut g) = DELIVERY_LAST_ERROR.get_or_init(|| Mutex::new(String::new())).lock() { *g = e.chars().take(300).collect(); }
            record_client_error("delivery", "surface delivery failed", Some(e)); } } }
fn delivery_health_payload() -> Value { let last_attempt = DELIVERY_LAST_ATTEMPT_MS.load(Ordering::Relaxed);
    let last_ok = DELIVERY_LAST_OK_MS.load(Ordering::Relaxed); let fails = DELIVERY_FAILS.load(Ordering::Relaxed);
    let last_error = DELIVERY_LAST_ERROR.get_or_init(|| Mutex::new(String::new())).lock().map(|g| g.clone()).unwrap_or_default(); json!({ "last_attempt_ms": last_attempt,
        "last_ok_ms": last_ok, "last_error": last_error, "consecutive_failures": fails, "retry_tracked": SURFACE_RETRY_TRACKED.load(Ordering::Relaxed),
        "retry_halted": SURFACE_RETRY_HALTED.load(Ordering::Relaxed), }) }
fn current_delivery_error() -> String { DELIVERY_LAST_ERROR.get_or_init(|| Mutex::new(String::new())).lock().map(|g| g.clone()).unwrap_or_default() }
const SURFACE_RETRY_BASE_MS: u64 = 5_000;
const SURFACE_RETRY_MAX_DELAY_MS: u64 = 300_000;
const SURFACE_RETRY_MAX_ATTEMPTS: u32 = 8;
const SURFACE_RETRY_FILE: &str = "surface-retry.json";
static SURFACE_RETRY_HALTED: AtomicU64 = AtomicU64::new(0);
static SURFACE_RETRY_TRACKED: AtomicU64 = AtomicU64::new(0);
fn short_err(s: &str) -> String { let line = s.lines().next().unwrap_or("").trim();
    line.chars().take(200).collect() }
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct SurfaceRetryEntry { attempts: u32, next_at_ms: u64, halted: bool, last_error: String, halted_at_ms: u64, }
#[derive(Debug, Default)]
struct SurfaceRetryBook { dir: PathBuf, entries: HashMap<u64, SurfaceRetryEntry>, announced: HashMap<u64, bool>, }
impl SurfaceRetryBook {
    fn parse_entries(v: &Value) -> HashMap<u64, SurfaceRetryEntry> { let mut out = HashMap::new();
        if let Some(map) = v["entries"].as_object() { for (k, e) in map { let Ok(seq) = k.parse::<u64>() else { continue }; out.insert(seq, SurfaceRetryEntry {
                    attempts: e["attempts"].as_u64().unwrap_or(0) as u32, next_at_ms: e["next_at_ms"].as_u64().unwrap_or(0), halted: e["halted"].as_bool().unwrap_or(false),
                    last_error: e["last_error"].as_str().unwrap_or("").to_string(), halted_at_ms: e["halted_at_ms"].as_u64().unwrap_or(0), }); } }
        out }
    fn load(dir: &Path) -> Self { let mut book = SurfaceRetryBook { dir: dir.to_path_buf(), entries: HashMap::new(), announced: HashMap::new(), };
        let path = dir.join(SURFACE_RETRY_FILE);
        if let Ok(raw) = fs::read_to_string(&path) { if let Ok(v) = serde_json::from_str::<Value>(&raw) { book.entries = Self::parse_entries(&v); } else {
                eprintln!("[retry] {} 解析失败，按无记录处理", path.display()); } }
        for (seq, e) in book.entries.clone() { if e.halted {
                eprintln!("[retry] seq={seq} 上次已停住（连续 {} 次失败）：{}；WAL 保留、未 ACK，\
需人工 `synapse-agent retry-reset --seq {seq}` 或修好窗口后重试",
                          e.attempts, short_err(&e.last_error)); } }
        book.publish_counts(); book }
    fn reload_if_changed(&mut self) { let path = self.dir.join(SURFACE_RETRY_FILE); let Ok(raw) = fs::read_to_string(&path) else { if !self.entries.is_empty() {
                self.entries.clear(); self.announced.clear(); self.publish_counts(); }
            return; }; let Ok(v) = serde_json::from_str::<Value>(&raw) else { eprintln!("[retry] {} 解析失败，保留内存账本", path.display()); return; }; let entries = Self::parse_entries(&v);
        if entries != self.entries { self.entries = entries; self.announced.clear(); self.publish_counts(); } }
    fn save(&mut self) { let mut map = serde_json::Map::new();
        for (seq, e) in &self.entries { map.insert(seq.to_string(), json!({ "attempts": e.attempts, "next_at_ms": e.next_at_ms, "halted": e.halted, "last_error": e.last_error,
                "halted_at_ms": e.halted_at_ms, })); }
        let payload = json!({"updated_at": now_ms() as u64, "entries": map}); let path = self.dir.join(SURFACE_RETRY_FILE);
        if let Err(e) = write_private_json(&path, &payload) { eprintln!("[retry] 写 {} 失败：{e}", path.display()); }
        self.publish_counts(); }
    fn publish_counts(&self) { let halted = self.entries.values().filter(|e| e.halted).count() as u64; SURFACE_RETRY_HALTED.store(halted, Ordering::Relaxed);
        SURFACE_RETRY_TRACKED.store(self.entries.len() as u64, Ordering::Relaxed); }
    fn delay_ms(attempts: u32) -> u64 { let shift = attempts.max(1).saturating_sub(1).min(16); SURFACE_RETRY_BASE_MS.saturating_mul(1u64 << shift)
            .min(SURFACE_RETRY_MAX_DELAY_MS) }
    fn due(&mut self, seq: u64, now: u64) -> bool { self.reload_if_changed(); let Some(e) = self.entries.get(&seq).cloned() else { return true };
        if e.halted { if self.announced.insert(seq, true).is_none() { eprintln!("[retry] seq={seq} 已停住，跳过自动重试（保留 WAL、未 ACK）：{}", short_err(&e.last_error)); }
            return false; }
        now >= e.next_at_ms }
    fn on_failure(&mut self, seq: u64, err: &str, now: u64) { let e = self.entries.entry(seq).or_default(); e.attempts = e.attempts.saturating_add(1);
        e.last_error = err.chars().take(300).collect(); let attempts = e.attempts;
        if attempts >= SURFACE_RETRY_MAX_ATTEMPTS { e.halted = true; e.halted_at_ms = now; e.next_at_ms = 0;
            eprintln!("[retry] seq={seq} 连续投递失败 {attempts} 次，停止自动重试：\
WAL 保留且未 ACK，等人工恢复（`synapse-agent retry-reset --seq {seq}`）；最后错误：{}",
                      short_err(err)); record_client_error("delivery", "surface retry halted", Some(format!("seq={seq} attempts={attempts} err={}", short_err(err)))); } else { let delay = Self::delay_ms(attempts);
            e.next_at_ms = now.saturating_add(delay); eprintln!("[retry] seq={seq} 第 {attempts} 次投递失败，{}s 后重试：{}", delay / 1000, short_err(err)); }
        self.save(); }
    fn on_success(&mut self, seq: u64) { if self.entries.remove(&seq).is_some() { self.announced.remove(&seq); self.save(); } }
    fn reset(&mut self, seq: Option<u64>) -> usize { let n = match seq { Some(s) => usize::from(self.entries.remove(&s).is_some()),
            None => { let n = self.entries.len(); self.entries.clear(); n } }; self.announced.clear(); self.save(); n }
    fn summary(&self) -> Value { let mut halted: Vec<Value> = self.entries.iter().filter(|(_, e)| e.halted).map(|(seq, e)| json!({ "seq": seq, "attempts": e.attempts,
                "halted_at_ms": e.halted_at_ms, "last_error": e.last_error, })).collect(); halted.sort_by_key(|v| v["seq"].as_u64().unwrap_or(0));
        json!({ "tracked": self.entries.len(), "halted": halted }) } }
fn remote_auto_state() -> &'static str { match REMOTE_AUTO.load(Ordering::Relaxed) { 1 => "on", 0 => "off", _ => "inherit", } }
fn remote_debug_enabled() -> bool { REMOTE_DEBUG.load(Ordering::Relaxed) }
fn runtime_heartbeat_s(cfg: &Cfg) -> u64 { let remote = REMOTE_HB_S.load(Ordering::Relaxed);
    if (15..=300).contains(&remote) { remote } else { cfg.heartbeat_s.max(1) } }
fn local_surfaces(cfg: &Cfg) -> (bool, bool) { (cfg.window_forward, cfg.tmux_forward) }
fn effective_surfaces(cfg: &Cfg) -> (bool, bool) { match REMOTE_AUTO.load(Ordering::Relaxed) { 1 => { let window = cfg.window_forward || !cfg.window_app.trim().is_empty();
            let tmux = !window && (cfg.tmux_forward || !cfg.tmux_target.trim().is_empty()); (window, tmux) }
        0 => (false, false), _ => local_surfaces(cfg), } }
fn effective_surface_forward(cfg: &Cfg) -> bool { let (w, t) = effective_surfaces(cfg);
    w || t }
fn apply_remote_control(control: &Value) { let prev_rev = REMOTE_REV.load(Ordering::Relaxed);
    let prev_state = remote_auto_state().to_string(); let prev_debug = remote_debug_enabled();
    if control.is_null() || !control.is_object() { let had_control = prev_rev > 0 || prev_state != "inherit" || prev_debug; REMOTE_AUTO.store(-1, Ordering::Relaxed);
        REMOTE_DEBUG.store(false, Ordering::Relaxed); REMOTE_HB_S.store(0, Ordering::Relaxed); REMOTE_REV.store(0, Ordering::Relaxed);
        if had_control { REMOTE_APPLIED_MS.store(now_ms() as u64, Ordering::Relaxed); diag_log("info", "remote control cleared; follow local config"); }
        return; }
    let rev = control["rev"].as_u64().unwrap_or(0);
    if rev > 0 && rev < prev_rev { return; }
    let auto = match control["auto_forward"].as_str().unwrap_or("inherit") { "on" => 1, "off" => 0, _ => -1, }; let debug = control["debug"].as_bool().unwrap_or(false);
    let hb = control["heartbeat_s"].as_u64().unwrap_or(0); REMOTE_AUTO.store(auto, Ordering::Relaxed); REMOTE_DEBUG.store(debug, Ordering::Relaxed);
    REMOTE_HB_S.store(if (15..=300).contains(&hb) { hb } else { 0 }, Ordering::Relaxed); REMOTE_REV.store(rev, Ordering::Relaxed); let next_state = remote_auto_state();
    if prev_state != next_state || prev_debug != debug || rev != prev_rev { REMOTE_APPLIED_MS.store(now_ms() as u64, Ordering::Relaxed); diag_log("info", format!("remote control applied rev={rev} auto={next_state} debug={debug}"));
    } }
fn resolve_target(app: &str, title: &str, default_app: &str) -> Result<winmsg::WindowInfo, String> { if !app.is_empty() || !title.is_empty() {
        return winmsg::resolve_window(app, title); }
    if !default_app.is_empty() { return winmsg::find_app_window(default_app); }
    let env_app = std::env::var("SYNAPSE_WINDOW_APP").unwrap_or_default();
    if !env_app.is_empty() { return winmsg::find_app_window(&env_app); }
    Err("未指定目标窗口：请用 --app <应用名>（如 豆包），或先运行 win-config --app 豆包 设置默认目标".into()) }
fn command_requires_project(cmd: &str) -> bool { !matches!(cmd, "autostart" | "service" | "disk" | "disk-clean" | "restore" | "restore-config" |
        "retry-reset" | "upgrade" | "tmux-config" | "tui-config" | "herdr-config" | "tmux-list" | "herdr-list" | "tmux-send" | "herdr-send" | "win-config" | "win-list" | "win-raise" | "uia-dump" | "win-probe" | "uia-text" |
        "win-send" | "win-read" | "bus-serve" | "bus-send") }
impl Cfg {
    fn surface_forward(&self) -> bool { effective_surface_forward(self) }
    fn is_admin_surface(&self) -> bool { self.role.eq_ignore_ascii_case("admin") }
    fn clone_lite(&self) -> Cfg { Cfg { cmd: self.cmd.clone(), endpoint: self.endpoint.clone(), project: self.project.clone(),
            token: self.token.clone(), agent_id: self.agent_id.clone(), role: self.role.clone(), dir: self.dir.clone(),
            heartbeat_s: self.heartbeat_s, exec_cmd: self.exec_cmd.clone(), event_cmd: self.event_cmd.clone(),
            window_app: self.window_app.clone(), window_conversation: self.window_conversation.clone(), window_forward: self.window_forward,
            tmux_target: self.tmux_target.clone(), tmux_forward: self.tmux_forward, tmux_verify: self.tmux_verify, sources: self.sources.clone(), } }
fn parse_cli_argv(argv: Vec<String>) -> (String, HashMap<String, String>) { let mut map: HashMap<String, String> = HashMap::new();
    let mut cmd = String::new(); let mut i = 0;
    while i < argv.len() { let a = &argv[i];
        if a == "--config-dir" { if i + 1 < argv.len() && !argv[i + 1].starts_with("--") { map.insert("config-dir".into(), argv[i + 1].clone()); i += 2; continue; }
            i += 1; continue; }
        if let Some(v) = a.strip_prefix("--config-dir=") { map.insert("config-dir".into(), v.to_string()); i += 1; continue; }
        if a.starts_with("--") { let key = a.trim_start_matches("--").to_string();
            if i + 1 < argv.len() && !argv[i + 1].starts_with("--") { map.insert(key, argv[i + 1].clone()); i += 2; } else { map.insert(key, "1".into()); i += 1; }
            continue; }
        cmd = a.clone(); i += 1; break; }
    if cmd.is_empty() { cmd = "run".into(); }
    while i < argv.len() { let a = &argv[i];
        if a == "--config-dir" { if i + 1 < argv.len() && !argv[i + 1].starts_with("--") { map.insert("config-dir".into(), argv[i + 1].clone()); i += 2; continue; }
            i += 1; continue; }
        if let Some(v) = a.strip_prefix("--config-dir=") { map.insert("config-dir".into(), v.to_string()); i += 1; continue; }
        if a.starts_with("--") { let key = a.trim_start_matches("--").to_string();
            if i + 1 < argv.len() && !argv[i + 1].starts_with("--") { map.insert(key, argv[i + 1].clone()); i += 2; } else { map.insert(key, "1".into()); i += 1; }
            continue; }
        i += 1; }
    (cmd, map) }
    fn from_args() -> Cfg { Self::from_argv(std::env::args().skip(1).collect()) }
    fn from_argv(argv: Vec<String>) -> Cfg { let (cmd, mut map) = Self::parse_cli_argv(argv); let dir = dirs_config(map.get("config-dir").map(|s| s.as_str()));
        let saved: Value = fs::read_to_string(dir.join("config.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_else(|| json!({}));
        let endpoint = map.get("endpoint").cloned().or_else(|| saved["endpoint"].as_str().map(|s| s.to_string()))
            .or_else(|| std::env::var("SYNAPSE_ENDPOINT").ok().filter(|s| !s.trim().is_empty())).or_else(|| std::env::var("YANSHI_ENDPOINT").ok().filter(|s| !s.trim().is_empty()))
            .unwrap_or_else(|| "http://127.0.0.1:8787".into()); let project = map.get("project").cloned().or_else(|| saved["project"].as_str().map(|s| s.to_string()))
            .or_else(|| std::env::var("SYNAPSE_PROJECT").ok().filter(|s| !s.trim().is_empty())).or_else(|| std::env::var("YANSHI_PROJECT").ok().filter(|s| !s.trim().is_empty()))
            .unwrap_or_default(); let token = map.get("token").cloned().or_else(|| saved["token"].as_str().map(|s| s.to_string()))
            .or_else(|| std::env::var("SYNAPSE_TOKEN").ok().filter(|s| !s.trim().is_empty())).or_else(|| std::env::var("YANSHI_TOKEN").ok().filter(|s| !s.trim().is_empty()))
            .unwrap_or_default(); let agent_id = map.get("agent").cloned().or_else(|| saved["agent_id"].as_str().map(|s| s.to_string())).unwrap_or_else(|| "rust-agent".into());
        let role = map.get("role").cloned().or_else(|| saved["role"].as_str().map(|s| s.to_string())).or_else(|| std::env::var("SYNAPSE_AGENT_ROLE").ok())
            .map(|s| s.trim().to_ascii_lowercase()).filter(|s| matches!(s.as_str(), "agent" | "admin" | "observer")).unwrap_or_else(|| "agent".into());
        let heartbeat_s = map.get("heartbeat").and_then(|s| s.parse().ok()).or_else(|| saved["heartbeat_s"].as_u64()).unwrap_or(120); let window_app = map.get("app").cloned()
            .or_else(|| saved["window_app"].as_str().map(|s| s.to_string())).unwrap_or_default(); let window_conversation = map.get("conversation").cloned()
            .or_else(|| map.get("window-conversation").cloned()).or_else(|| saved["window_conversation"].as_str().map(|s| s.to_string())).or_else(|| std::env::var("SYNAPSE_WINDOW_CONVERSATION").ok())
            .filter(|s| !s.trim().is_empty()).unwrap_or_default(); let window_forward = map.get("window").map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .or_else(|| saved["window_forward"].as_bool()).or_else(|| std::env::var("SYNAPSE_WINDOW_FORWARD").ok().map(|v| v == "1" || v.eq_ignore_ascii_case("true"))).unwrap_or(false);
        let backend_arg = map.get("backend").cloned().or_else(|| map.get("terminal-backend").cloned());
        if cmd == "herdr-config" || cmd == "herdr-list" || cmd == "herdr-send" { terminal::set_backend_override("herdr"); }
        else if cmd == "tmux-config" || cmd == "tmux-list" || cmd == "tmux-send" { terminal::set_backend_override("tmux"); }
        else if map.contains_key("herdr") { terminal::set_backend_override("herdr"); }
        else if map.contains_key("tmux") { terminal::set_backend_override("tmux"); }
        else if let Some(v) = backend_arg.as_deref() { terminal::set_backend_override(v); }
        let tmux_arg = map.get("tmux").cloned().or_else(|| map.get("herdr").cloned()).or_else(|| map.get("tmux-target").cloned()); let tmux_target = match tmux_arg.as_deref() {
            Some(v) if !v.is_empty() && !cfg_truthy(v) && !cfg_falsey(v) => v.to_string(), _ => std::env::var("SYNAPSE_TMUX_TARGET").ok().filter(|s| !s.is_empty())
                .or_else(|| saved["tmux_target"].as_str().map(|s| s.to_string())).unwrap_or_default(), }; let tmux_forward = match tmux_arg.as_deref() {
            Some(v) if cfg_truthy(v) => true, Some(v) if cfg_falsey(v) => false, Some(v) if !v.is_empty() => true,
            _ => std::env::var("SYNAPSE_TMUX_FORWARD").ok().filter(|s| !s.is_empty()).map(|v| cfg_truthy(&v)).or_else(|| saved["tmux_forward"].as_bool()).unwrap_or(false), };
        let tmux_verify = map.get("tmux-verify").map(|v| cfg_truthy(v)).or_else(|| std::env::var("SYNAPSE_TMUX_VERIFY").ok().filter(|s| !s.is_empty()).map(|v| cfg_truthy(&v)))
            .or_else(|| saved["tmux_verify"].as_bool()).unwrap_or(true); let mut sources: HashMap<String, String> = HashMap::new();
        let mut src = |key: &str, cli: bool, config: bool, env: bool| { let v = if cli { "cli" } else if env { "env" } else if config { "config" } else { "default" };
            sources.insert(key.to_string(), v.to_string()); }; src("cmd", true, false, false); src("config_dir", map.contains_key("config-dir"), false,
            std::env::var("SYNAPSE_AGENT_DIR").ok().filter(|s| !s.trim().is_empty()).is_some()); src("endpoint", map.contains_key("endpoint"), saved.get("endpoint").is_some(),
            std::env::var("SYNAPSE_ENDPOINT").ok().or_else(|| std::env::var("YANSHI_ENDPOINT").ok()).is_some()); src("project", map.contains_key("project"), saved.get("project").is_some(),
            std::env::var("SYNAPSE_PROJECT").ok().or_else(|| std::env::var("YANSHI_PROJECT").ok()).is_some()); src("token", map.contains_key("token"), saved.get("token").is_some(),
            std::env::var("SYNAPSE_TOKEN").ok().or_else(|| std::env::var("YANSHI_TOKEN").ok()).is_some());
        src("agent_id", map.contains_key("agent"), saved.get("agent_id").is_some(), false); src("role", map.contains_key("role"), saved.get("role").is_some(),
            std::env::var("SYNAPSE_AGENT_ROLE").ok().is_some()); src("heartbeat_s", map.contains_key("heartbeat"), saved.get("heartbeat_s").is_some(), false);
        src("window_app", map.contains_key("app"), saved.get("window_app").is_some(), false); src("window_conversation", map.contains_key("conversation") || map.contains_key("window-conversation"),
            saved.get("window_conversation").is_some(), std::env::var("SYNAPSE_WINDOW_CONVERSATION").ok().is_some()); src("window_forward", map.contains_key("window"), saved.get("window_forward").is_some(),
            std::env::var("SYNAPSE_WINDOW_FORWARD").ok().is_some()); src("tmux_target", tmux_arg.as_deref().map(|v| !cfg_truthy(v) && !cfg_falsey(v)).unwrap_or(false),
            saved.get("tmux_target").is_some(), std::env::var("SYNAPSE_TMUX_TARGET").ok().filter(|s| !s.is_empty()).is_some());
        src("tmux_forward", tmux_arg.is_some(), saved.get("tmux_forward").is_some(), std::env::var("SYNAPSE_TMUX_FORWARD").ok().filter(|s| !s.is_empty()).is_some());
        src("tmux_verify", map.contains_key("tmux-verify"), saved.get("tmux_verify").is_some(), std::env::var("SYNAPSE_TMUX_VERIFY").ok().filter(|s| !s.is_empty()).is_some());
        src("exec", map.contains_key("exec"), false, false); src("event_cmd", map.contains_key("event-cmd"), saved.get("event_cmd").is_some(),
            std::env::var("SYNAPSE_EVENT_CMD").ok().filter(|s| !s.trim().is_empty()).is_some() || std::env::var("YANSHI_EVENT_CMD").ok().filter(|s| !s.trim().is_empty()).is_some());
        Cfg { cmd, endpoint, project, token, agent_id, role, exec_cmd: map.get("exec").cloned(), event_cmd: map.get("event-cmd").cloned().filter(|s| !s.trim().is_empty())
                .or_else(|| saved["event_cmd"].as_str().map(|s| s.to_string()).filter(|s| !s.trim().is_empty())).or_else(|| std::env::var("SYNAPSE_EVENT_CMD").ok()
                  .filter(|s| !s.trim().is_empty())).or_else(|| std::env::var("YANSHI_EVENT_CMD").ok().filter(|s| !s.trim().is_empty())),
              heartbeat_s, dir, window_app, window_conversation, window_forward, tmux_target, tmux_forward, tmux_verify, sources } } }
fn resolve_state_dir(cli_dir: Option<&str>, env_dir: Option<&str>, home: &str) -> PathBuf { if let Some(d) = cli_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(d); }
    if let Some(d) = env_dir.map(str::trim).filter(|s| !s.is_empty()) { return PathBuf::from(d); }
    let n = PathBuf::from(home).join(".synapse-agent");
    if !n.exists() && PathBuf::from(home).join(".yanshi-agent").exists() { PathBuf::from(home).join(".yanshi-agent") } else { n } }
fn dirs_config(cli_dir: Option<&str>) -> PathBuf { let home = std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).unwrap_or_default();
    resolve_state_dir(cli_dir, std::env::var("SYNAPSE_AGENT_DIR").ok().as_deref(), &home,) }
fn read_text_file(path: &str) -> Result<String, String> { let bytes = fs::read(path).map_err(|e| format!("读取文件 {path} 失败：{e}"))?;
    let mut s = String::from_utf8(bytes).map_err(|e| format!("文件 {path} 不是有效 UTF-8：{e}"))?;
    if s.starts_with('\u{feff}') { s = s.trim_start_matches('\u{feff}').to_string(); }
    Ok(s) }
fn read_text_stdin() -> Result<String, String> { let mut s = String::new();
    std::io::stdin().read_to_string(&mut s).map_err(|e| format!("读 stdin 失败：{e}"))?;
    if s.starts_with('\u{feff}') { s = s.trim_start_matches('\u{feff}').to_string(); }
    Ok(s) }
fn resolve_send_text(args: &HashMap<String, String>, flags: &std::collections::HashSet<String>,) -> String { if let Some(t) = args.get("text") {
        if !t.is_empty() { return t.clone(); } }
    if let Some(p) = args.get("file") { match read_text_file(p) { Ok(s) => return s, Err(e) => { eprintln!("{e}"); std::process::exit(2); } } }
    if flags.contains("stdin") { match read_text_stdin() { Ok(s) => return s, Err(e) => { eprintln!("{e}"); std::process::exit(2); } } }
    String::new() }
fn now_ms() -> u128 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() }
fn load1() -> Option<f64> { fs::read_to_string("/proc/loadavg").ok()?.split(' ').next()?.parse().ok() }
const MIB: u64 = 1024 * 1024;
const GIB: f64 = 1024.0 * 1024.0 * 1024.0;
#[derive(Clone)]
struct CgCpuPrev { key: String, usage_usec: u64, wall_ms: u128, }
#[derive(Clone, Copy)]
struct HostCpuPrev { total: u64, idle: u64, }
static CG_CPU_PREV: Mutex<Option<CgCpuPrev>> = Mutex::new(None);
static HOST_CPU_PREV: Mutex<Option<HostCpuPrev>> = Mutex::new(None);
fn read_num_file(path: &Path) -> Option<u64> { fs::read_to_string(path).ok()?.trim().parse::<u64>().ok() }
fn cgroup_mem_mb(host_total_mb: u64, bytes: u64) -> Option<u64> { if bytes == 0 || bytes >= (1u64 << 60) { return None; }
    let mb = bytes / MIB;
    if mb > 0 && mb < host_total_mb { Some(mb) } else { None } }
fn cgroup_rel(controller: &str) -> String { let txt = fs::read_to_string("/proc/self/cgroup").unwrap_or_default();
    for line in txt.lines() { let parts: Vec<&str> = line.splitn(3, ':').collect();
        if parts.len() != 3 { continue; }
        let ctr = parts[1]; let hit = if controller.is_empty() { ctr.is_empty() } else { ctr.split(',').any(|x| x == controller) };
        if hit { return parts[2].trim_start_matches('/').to_string(); } }
    String::new() }
fn cg_path_v2(name: &str) -> Option<PathBuf> { let base = Path::new("/sys/fs/cgroup");
    let rel = cgroup_rel("");
    for p in [base.join(&rel).join(name), base.join(name)] { if p.exists() { return Some(p); } }
    None }
fn cg_path_v1(controller: &str, name: &str) -> Option<PathBuf> { let rel = cgroup_rel(controller);
    let roots: &[&str] = if controller == "memory" { &["/sys/fs/cgroup/memory"] } else { &["/sys/fs/cgroup/cpu,cpuacct", "/sys/fs/cgroup/cpu", "/sys/fs/cgroup/cpuacct", "/sys/fs/cgroup/cpuset", "/sys/fs/cgroup"] };
    for root in roots { let base = Path::new(root);
        for p in [base.join(&rel).join(name), base.join(name)] { if p.exists() { return Some(p); } } }
    None }
fn mem_mb() -> Option<(u64, u64, u64, &'static str)> { let txt = fs::read_to_string("/proc/meminfo").ok()?;
    let total_kb = txt.lines().find(|l| l.starts_with("MemTotal:"))?.split_whitespace().nth(1)?.parse::<u64>().ok()?;
    let avail_kb = txt.lines().find(|l| l.starts_with("MemAvailable:")).or_else(|| txt.lines().find(|l| l.starts_with("MemFree:")))
        .and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0); let host_total_mb = total_kb / 1024; let mut total_mb = host_total_mb;
    let mut scope = "host";
    if let Some(p) = cg_path_v2("memory.max") { if let Ok(raw) = fs::read_to_string(&p) { if let Ok(bytes) = raw.trim().parse::<u64>() {
                if let Some(mb) = cgroup_mem_mb(host_total_mb, bytes) { total_mb = mb; scope = "cgroup2"; } } } }
    if scope == "host" { if let Some(limit) = cg_path_v1("memory", "memory.limit_in_bytes").and_then(|p| read_num_file(&p)) { if let Some(mb) = cgroup_mem_mb(host_total_mb, limit) {
                total_mb = mb; scope = "cgroup1"; } } }
    let used_mb = if scope == "cgroup2" { cg_path_v2("memory.current").and_then(|p| read_num_file(&p)).map(|b| b / MIB).unwrap_or_else(|| total_kb.saturating_sub(avail_kb) / 1024)
    } else if scope == "cgroup1" { cg_path_v1("memory", "memory.usage_in_bytes").and_then(|p| read_num_file(&p))
            .map(|b| b / MIB).unwrap_or_else(|| total_kb.saturating_sub(avail_kb) / 1024) } else { total_kb.saturating_sub(avail_kb) / 1024 };
    Some((used_mb.min(total_mb), total_mb, host_total_mb, scope)) }
fn host_cpu_count() -> u64 { fs::read_to_string("/proc/stat").ok().map(|txt| { txt.lines().filter(|l| {
            l.starts_with("cpu") && l.as_bytes().get(3).map(|b| b.is_ascii_digit()).unwrap_or(false) }).count() as u64 }).filter(|n| *n > 0).unwrap_or(1) }
fn count_cpu_list(raw: &str) -> Option<f64> { let mut n = 0u64;
    for part in raw.trim().split(',') { let part = part.trim();
        if part.is_empty() { continue; }
        if let Some((a, b)) = part.split_once('-') { let a = a.trim().parse::<u64>().ok()?; let b = b.trim().parse::<u64>().ok()?;
            if b >= a { n += b - a + 1; } } else { part.parse::<u64>().ok()?; n += 1; } }
    if n > 0 { Some(n as f64) } else { None } }
fn affinity_count() -> Option<f64> { let txt = fs::read_to_string("/proc/self/status").ok()?;
    let raw = txt.lines().find(|l| l.starts_with("Cpus_allowed_list:"))?.split_once(':')?.1.trim(); count_cpu_list(raw) }
fn quota_cores(raw: &str) -> Option<f64> { let mut it = raw.split_whitespace();
    let quota = it.next()?; let period = it.next()?.parse::<f64>().ok()?;
    if quota == "max" || period <= 0.0 { return None; }
    let q = quota.parse::<f64>().ok()?;
    if q <= 0.0 { None } else { Some(q / period) } }
fn proc_stat() -> Option<(u64, u64)> { let txt = fs::read_to_string("/proc/stat").ok()?;
    let line = txt.lines().next()?; let nums: Vec<u64> = line.split_whitespace().skip(1).filter_map(|x| x.parse().ok()).collect();
    if nums.len() < 4 { return None; }
    Some((nums.iter().sum(), nums[3] + nums.get(4).copied().unwrap_or(0))) }
fn cpu_report() -> (Option<u8>, f64, u64, &'static str) { let host = host_cpu_count() as f64;
    let aff = affinity_count(); let cg2_dir = cg_path_v2("cpu.max").or_else(|| cg_path_v2("cpu.stat")).and_then(|p| p.parent().map(|x| x.to_path_buf()));
    let cg1_cpu = cg_path_v1("cpu", "cpu.cfs_quota_us"); let cg1_acct = cg_path_v1("cpuacct", "cpuacct.usage"); let mut limits: Vec<f64> = Vec::new(); let mut scope = "host";
    if let Some(dir) = &cg2_dir { if let Ok(raw) = fs::read_to_string(dir.join("cpu.max")) { if let Some(q) = quota_cores(&raw) { limits.push(q); scope = "cgroup2"; } }
        if let Ok(raw) = fs::read_to_string(dir.join("cpuset.cpus.effective")) { if let Some(n) = count_cpu_list(&raw) { limits.push(n); scope = "cgroup2"; } }
    } else if let Some(p) = &cg1_cpu { if let Some(q) = read_num_file(p).map(|v| v as f64) { let period = cg_path_v1("cpu", "cpu.cfs_period_us").and_then(|x| read_num_file(&x))
                .unwrap_or(100_000) as f64;
            if q > 0.0 && period > 0.0 { limits.push(q / period); scope = "cgroup1"; } }
        if let Some(raw) = cg_path_v1("cpuset", "cpuset.cpus").and_then(|x| fs::read_to_string(x).ok()) {
            if let Some(n) = count_cpu_list(&raw) { limits.push(n); scope = "cgroup1"; } } }
    if let Some(n) = aff { limits.push(n); }
    let cores = limits.into_iter().filter(|n| *n > 0.0).fold(host, f64::min); let cores = (cores.max(0.1) * 100.0).round() / 100.0;
    if cores >= host - 0.01 { scope = "host"; } else if scope == "host" { scope = "affinity"; }
    let mut pct: Option<u8> = None; let mut cg_key = String::new(); let mut cg_usage: Option<u64> = None;
    if let Some(dir) = &cg2_dir { if let Ok(txt) = fs::read_to_string(dir.join("cpu.stat")) { if let Some(v) = txt.lines().find(|l| l.starts_with("usage_usec "))
                .and_then(|l| l.split_whitespace().nth(1)).and_then(|x| x.parse::<u64>().ok()) { cg_key = format!("cgroup2:{}", dir.display()); cg_usage = Some(v); } } }
    if cg_usage.is_none() { if let Some(p) = &cg1_acct { if let Some(v) = read_num_file(p) { cg_key = format!("cgroup1:{}", p.display()); cg_usage = Some(v / 1000); } } }
    if (scope == "cgroup2" || scope == "cgroup1") && cg_usage.is_some() { let usage = cg_usage.unwrap(); let now = now_ms();
        if let Ok(mut guard) = CG_CPU_PREV.lock() { if let Some(prev) = guard.as_ref() { if prev.key == cg_key && now > prev.wall_ms {
                    let cap = (now - prev.wall_ms) as f64 * 1000.0 * cores;
                    if cap > 0.0 { let used = usage.saturating_sub(prev.usage_usec) as f64; pct = Some((used / cap * 100.0).clamp(0.0, 100.0).round() as u8); } } }
            *guard = Some(CgCpuPrev { key: cg_key.clone(), usage_usec: usage, wall_ms: now }); } } else if scope == "host" { if let Some((total, idle)) = proc_stat() {
            if let Ok(mut guard) = HOST_CPU_PREV.lock() { if let Some(prev) = *guard { if total > prev.total { let dt = (total - prev.total) as f64;
                        let di = idle.saturating_sub(prev.idle) as f64; pct = Some((100.0 * (1.0 - di / dt)).clamp(0.0, 100.0).round() as u8); } }
                *guard = Some(HostCpuPrev { total, idle }); } } }
    (pct, cores, host as u64, scope) }
fn decode_mount(raw: &str) -> String { raw.replace("\\040", " ").replace("\\011", "\t").replace("\\134", "\\") }
fn real_mount(device: &str, fstype: &str) -> bool { if matches!(fstype, "proc" | "sysfs" | "devtmpfs" | "devpts" | "tmpfs" | "cgroup" | "cgroup2"
        | "mqueue" | "debugfs" | "tracefs" | "securityfs" | "pstore" | "bpf" | "configfs"
        | "fusectl" | "autofs" | "hugetlbfs" | "ramfs" | "squashfs" | "nsfs" | "rpc_pipefs"
        | "selinuxfs" | "efivarfs") { return false; }
    device.starts_with("/dev/") || matches!(fstype, "overlay" | "zfs" | "btrfs") }
#[cfg(unix)]
fn disk_usage(path: &str) -> Option<(u64, u64, u64)> {
    use std::ffi::CString; let c = CString::new(path.as_bytes()).ok()?; let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c.as_ptr(), &mut st) };
    if rc != 0 { return None; }
    let fr = if st.f_frsize > 0 { st.f_frsize as u64 } else { st.f_bsize as u64 }; let total = (st.f_blocks as u64).saturating_mul(fr);
    let free = (st.f_bavail as u64).saturating_mul(fr); let used = total.saturating_sub((st.f_bfree as u64).saturating_mul(fr));
    if total == 0 { None } else { Some((total, free, used)) } }
#[cfg(not(unix))]
fn disk_usage(_path: &str) -> Option<(u64, u64, u64)> { None }
fn disk() -> Value {
    #[cfg(not(target_os = "linux"))]
    { return json!([]); }
    #[cfg(target_os = "linux")]
    { let txt = match fs::read_to_string("/proc/mounts") { Ok(t) => t, Err(_) => return json!([]) }; let mut rows: Vec<Value> = Vec::new();
        let mut seen: HashMap<String, usize> = HashMap::new();
        for line in txt.lines() { let f: Vec<&str> = line.split_whitespace().collect();
            if f.len() < 3 { continue; }
            let device = decode_mount(f[0]); let mount = decode_mount(f[1]); let fstype = f[2];
            if !real_mount(&device, fstype) { continue; }
            let (total, free, used) = match disk_usage(&mount) { Some(x) => x, None => continue };
            let pct = if used + free > 0 { (used as f64 / (used + free) as f64 * 100.0).round() as u64 } else { 0 };
            let key = if fstype == "overlay" { format!("overlay:{mount}") } else { device.clone() }; let row = json!({ "mount": mount, "device": device, "fstype": fstype,
                "total_gb": ((total as f64 / GIB) * 10.0).round() / 10.0, "free_gb": ((free as f64 / GIB) * 10.0).round() / 10.0,
                "used_gb": ((used as f64 / GIB) * 10.0).round() / 10.0, "used_pct": pct.min(100), "primary": false });
            if let Some(idx) = seen.get(&key).copied() { if mount == "/" && rows[idx]["mount"].as_str() != Some("/") { rows[idx] = row; }
                continue; }
            seen.insert(key, rows.len()); rows.push(row); }
        rows.sort_by_key(|v| { let root = if v["mount"].as_str() == Some("/") { 0 } else { 1 }; (root, v["mount"].as_str().unwrap_or("").to_string()) });
        for (i, row) in rows.iter_mut().enumerate() { row["primary"] = json!(i == 0); }
        json!(rows) } }
fn collect_load() -> Value { let mut load = json!({});
    if let Some(l) = load1() { load["load1"] = json!(l); }
    let (cpu_pct, cores, host_cores, cpu_scope) = cpu_report(); load["cores"] = json!(cores); load["cpu_host_cores"] = json!(host_cores); load["cpu_scope"] = json!(cpu_scope);
    if let Some(p) = cpu_pct { load["cpu_pct"] = json!(p); }
    if let Some((used, total, host_total, scope)) = mem_mb() { load["mem_used_mb"] = json!(used); load["mem_total_mb"] = json!(total); load["mem_host_total_mb"] = json!(host_total);
        load["mem_scope"] = json!(scope); load["mem_pct"] = json!(if total > 0 { (used * 100 / total).min(100) } else { 0 }); } else { load["degraded"] = json!(true); }
    let disks = disk();
    if disks.as_array().map(|x| x.is_empty()).unwrap_or(true) { load["degraded"] = json!(true); }
    load["disk"] = disks; load }
fn git_head() -> Option<String> { if let Ok(head) = fs::read_to_string(".git/HEAD") { let h = head.trim();
        let sha = if let Some(ref_path) = h.strip_prefix("ref:") { fs::read_to_string(format!(".git/{}", ref_path.trim())).ok()
        } else if h.len() >= 7 && h.bytes().all(|b| b.is_ascii_hexdigit()) { Some(h.to_string()) } else { None };
        if let Some(s) = sha { let t = s.trim();
            if t.len() >= 7 { return Some(t[..7].to_string()); } } }
    let o = std::process::Command::new("git").args(["rev-parse", "--short", "HEAD"]).output().ok()?; Some(String::from_utf8_lossy(&o.stdout).trim().to_string()) }
fn epoch_get(dir: &PathBuf) -> String { fs::read_to_string(dir.join("epoch.txt")).unwrap_or_default() }
fn epoch_set(dir: &PathBuf, ep: &str) { let _ = fs::write(dir.join("epoch.tmp"), ep);
    let _ = fs::rename(dir.join("epoch.tmp"), dir.join("epoch.txt")); }
fn event_cursor_get(dir: &PathBuf) -> u64 { fs::read_to_string(dir.join("event_cursor.txt")).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0) }
fn event_cursor_set(dir: &PathBuf, seq: u64) { let _ = fs::write(dir.join("event_cursor.tmp"), seq.to_string());
    let _ = fs::rename(dir.join("event_cursor.tmp"), dir.join("event_cursor.txt")); }
fn event_epoch_get(dir: &PathBuf) -> String { fs::read_to_string(dir.join("event_epoch.txt")).unwrap_or_default() }
fn event_epoch_set(dir: &PathBuf, ep: &str) { let _ = fs::write(dir.join("event_epoch.tmp"), ep);
    let _ = fs::rename(dir.join("event_epoch.tmp"), dir.join("event_epoch.txt")); }
fn deliver_client_event(cfg: &Cfg, event: &Value) { if event.is_null() { return; }
    event_closes_active(cfg, event); let seq = event["seq"].as_u64().unwrap_or(0);
    if seq > 0 && seq > event_cursor_get(&cfg.dir) { event_cursor_set(&cfg.dir, seq); }
    let line = serde_json::to_string(event).unwrap_or_default(); let mut event_opts = fs::OpenOptions::new(); event_opts.create(true).append(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; event_opts.mode(0o600); }
    if let Ok(mut f) = event_opts.open(cfg.dir.join("events.jsonl")) {
        #[cfg(unix)]
        { use std::os::unix::fs::PermissionsExt; let _ = f.set_permissions(fs::Permissions::from_mode(0o600)); }
        let _ = writeln!(f, "{line}"); }
    if let Some(cmd) = &cfg.event_cmd { exec_task(cmd, &line); } else { println!("{line}"); } }
fn fetch_events(cfg: &Cfg, agent: &Agent, base: &str) -> Option<Vec<Value>> { let mut since = event_cursor_get(&cfg.dir);
    let mut tries = 0;
    for attempt in 0..4 { let url = format!("{}/p/{}/events?since={}&limit=100", base, cfg.project, since); let r = match agent.get(&url).set("authorization", &format!("Bearer {}", cfg.token))
            .timeout(Duration::from_secs(40)).call() { Ok(r) => r, Err(e) => { eprintln!("[events] fetch failed (attempt {}): {e}", attempt + 1);
                if attempt < 3 { thread::sleep(Duration::from_millis(600 * (attempt + 1))); }
                continue; } }; let v: Value = match r.into_json() { Ok(v) => v, Err(e) => { eprintln!("[events] decode failed (attempt {}): {e}", attempt + 1);
                if attempt < 3 { thread::sleep(Duration::from_millis(600 * (attempt + 1))); }
                continue; } }; let ep = v["epoch"].as_str().unwrap_or("").to_string();
        if tries == 0 && !ep.is_empty() && event_epoch_get(&cfg.dir) != ep { event_cursor_set(&cfg.dir, 0); event_epoch_set(&cfg.dir, &ep); since = 0; tries = 1; continue; }
        if !ep.is_empty() { event_epoch_set(&cfg.dir, &ep); }
        let events = v["events"].as_array().cloned().unwrap_or_default(); let next = v["next_cursor"].as_u64().unwrap_or(since);
        if let Some(last) = events.last().and_then(|e| e["seq"].as_u64()) { event_cursor_set(&cfg.dir, last.max(next)); } else if next > since {
            event_cursor_set(&cfg.dir, next); }
        return Some(events); }
    None }
fn publish_events(cfg: &Cfg, agent: &Agent, base: &str) { if let Some(events) = fetch_events(cfg, agent, base) { for e in events { deliver_client_event(cfg, &e); } } }
#[derive(serde::Deserialize)] struct CursorSeq { seq: Option<u64> }
fn cursor_get(dir: &PathBuf) -> u64 { fs::read_to_string(dir.join("cursor.json")).ok().and_then(|s| serde_json::from_str::<CursorSeq>(&s).ok()).and_then(|v| v.seq).unwrap_or(0) }
fn cursor_set(dir: &PathBuf, seq: u64) { let s = format!("{{\"seq\":{seq},\"at\":{}}}", now_ms()); atomic_write(&dir.join("cursor.json"), s.as_bytes()); }
fn atomic_write(path: &std::path::Path, data: &[u8]) { let tmp = path.with_extension(format!("tmp.{}.{:?}", std::process::id(), std::thread::current().id()));
    if fs::write(&tmp, data).is_err() { return; }
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)); }
    if let Ok(f) = fs::File::open(&tmp) { let _ = f.sync_all(); }
    let _ = fs::rename(&tmp, path); }
fn write_private_json(path: &std::path::Path, body: &Value) -> Result<(), String> {
    let tmp = path.with_extension(format!("tmp.{}.{:?}", std::process::id(), std::thread::current().id()));
    fs::write(&tmp, serde_json::to_vec_pretty(body).map_err(|e| format!("序列化配置失败：{e}"))?).map_err(|e| format!("写临时配置失败：{e}"))?;
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)); }
    fs::rename(&tmp, path).map_err(|e| format!("落盘配置失败：{e}"))?; Ok(()) }
fn init_template_field(endpoint: &str, project: &str, agent: &str, token: &str) -> Option<&'static str> { let ep = endpoint.trim().to_ascii_lowercase();
    if ep.contains("example.com") || ep.contains("example.org") || ep.contains("<endpoint>") { return Some("endpoint"); }
    if matches!(project.trim(), "p" | "<project>" | "project" | "your-project") { return Some("project"); }
    if matches!(agent.trim(), "a" | "<agent>" | "agent" | "your-agent") { return Some("agent"); }
    if matches!(token.trim(), "t" | "<t>" | "<token>" | "token" | "your-token" | "...") { return Some("token"); }
    None }
fn backup_private_config(path: &std::path::Path) -> Result<PathBuf, String> { let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let base = format!("{}.bak-{}", path.display(), stamp); let mut backup = PathBuf::from(base); let mut n = 1;
    while backup.exists() { backup = PathBuf::from(format!("{}.bak-{}-{}", path.display(), stamp, n)); n += 1; }
    fs::copy(path, &backup).map_err(|e| format!("{}: {e}", backup.display()))?;
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; let _ = fs::set_permissions(&backup, fs::Permissions::from_mode(0o600)); }
    Ok(backup) }
fn journal_path(dir: &PathBuf) -> PathBuf { dir.join("inflight.json") }
fn journal_load(dir: &PathBuf) -> Vec<Value> { let mut items: Vec<Value> = fs::read_to_string(journal_path(dir)).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["items"].as_array().cloned()).unwrap_or_default(); items.sort_by_key(|m| m["seq"].as_u64().unwrap_or(0)); items }
#[derive(serde::Serialize)] struct JournalRef<'a> { items: &'a [Value] }
fn journal_save(dir: &PathBuf, items: &[Value]) { if let Ok(buf) = serde_json::to_vec(&JournalRef { items }) { atomic_write(&journal_path(dir), &buf); } }
fn seq_of(m: &Value) -> Option<u64> { m["seq"].as_u64() }
fn task_id_of(m: &Value) -> Option<&str> { m["payload"]["task_id"].as_str().or_else(|| m["payload"]["task"]["task_id"].as_str()).filter(|s| !s.is_empty()) }
fn is_work_item(m: &Value) -> bool { let topic = m["topic"].as_str().unwrap_or("");
    let kind = m["kind"].as_str().unwrap_or("");
    if topic != "task" || !matches!(kind, "task" | "reassigned") { return false; }
    if m["payload"]["notice"].as_bool() == Some(true) { return false; }
    m["payload"]["work_item"].as_bool() == Some(true) || task_id_of(m).is_some() }
fn directed_to_me(cfg: &Cfg, m: &Value) -> bool { match &m["to"] { Value::String(t) => t == &cfg.agent_id,
        Value::Array(a) => a.iter().any(|x| x.as_str() == Some(cfg.agent_id.as_str())), _ => false, } }
fn is_notice(m: &Value) -> bool { if m["payload"]["notice"].as_bool() == Some(true) { return true; }
    if matches!(m["kind"].as_str(), Some("notice") | Some("idle_reminder")) { return true; }
    if matches!(m["topic"].as_str(), Some("system") | Some("announce") | Some("admin")) { return true; }
    m["topic"].as_str() == Some("task") && m["kind"].as_str() == Some("task") && task_id_of(m).is_none() }
fn is_task_lifecycle(m: &Value) -> bool { if m["topic"].as_str() != Some("task") { return false; }
    !matches!(m["kind"].as_str(), Some("task") | Some("reassigned")) || m["payload"]["work_item"].as_bool() == Some(false) }
// 只有真正结束/关闭当前任务的生命周期消息才能清本地 active 锁。
// “claimed” 等非关闭消息（尤其是服务端 adoptExecutingClaims 代绑后发给节点的 kind=claimed）
// 绝不能清 active_task，否则节点会在任务仍 claimed 时自报 idle，触发 orphan 回收→重派→再代绑的死循环。
fn task_lifecycle_closes(kind: &str) -> bool { matches!(kind, "done" | "released" | "blocked" | "open" | "reclaimed"
    | "reassigned_away" | "reclaimed_away" | "closed" | "held" | "requeued") }
fn lifecycle_clears_active(active: Option<&str>, m: &Value) -> bool {
    if !is_task_lifecycle(m) { return false; }
    let Some(id) = lifecycle_task_id(m) else { return false; };
    active == Some(id) && task_lifecycle_closes(m["kind"].as_str().unwrap_or("")) }
fn active_task_path(dir: &PathBuf) -> PathBuf { dir.join("active_task.json") }
fn active_task_load(dir: &PathBuf) -> Option<Value> { let v: Value = fs::read_to_string(active_task_path(dir)).ok().and_then(|s| serde_json::from_str(&s).ok())?;
    let id = v["task_id"].as_str().filter(|s| !s.is_empty())?; Some(json!({ "task_id": id, "seq": v["seq"].as_u64().unwrap_or(0),
        "title": v["title"].as_str().unwrap_or(""), "since": v["since"].as_u64().unwrap_or(0), "claim_id": v["claim_id"].as_str().unwrap_or(""),
        "prompt_delivered": v["prompt_delivered"].as_bool().unwrap_or(false), "prompt_seq": v["prompt_seq"].as_u64().unwrap_or(0), })) }
fn active_task_set_id(cfg: &Cfg, id: &str, seq: u64, title: &str) { if id.trim().is_empty() { return; }
    let prev = active_task_load(&cfg.dir); let same = prev.as_ref().and_then(|v| v["task_id"].as_str()) == Some(id);
    let seq = if seq > 0 { seq } else if same { prev.as_ref().and_then(|v| v["seq"].as_u64()).unwrap_or(0) } else { 0 };
    let prompt_delivered = same && prev.as_ref().and_then(|v| v["prompt_delivered"].as_bool()).unwrap_or(false);
    let prompt_seq = if same { prev.as_ref().and_then(|v| v["prompt_seq"].as_u64()).unwrap_or(0) } else { 0 };
    let claim_id = if same { prev.as_ref().and_then(|v| v["claim_id"].as_str()).unwrap_or("") } else { "" };
    let body = json!({ "task_id": id, "seq": seq, "title": title, "since": now_ms(), "agent_id": cfg.agent_id, "claim_id": claim_id,
        "prompt_delivered": prompt_delivered, "prompt_seq": prompt_seq, });
    atomic_write(&active_task_path(&cfg.dir), body.to_string().as_bytes()); }
fn active_task_set_claim(cfg: &Cfg, id: &str, claim_id: &str) { if id.trim().is_empty() || claim_id.trim().is_empty() { return; }
    let Some(mut v) = active_task_load(&cfg.dir) else { return; }; if v["task_id"].as_str() != Some(id) { return; }
    v["claim_id"] = json!(claim_id); atomic_write(&active_task_path(&cfg.dir), v.to_string().as_bytes()); }
fn active_task_clear_claim(cfg: &Cfg, id: &str) { let Some(mut v) = active_task_load(&cfg.dir) else { return; };
    if v["task_id"].as_str() != Some(id) { return; } v["claim_id"] = json!("");
    atomic_write(&active_task_path(&cfg.dir), v.to_string().as_bytes()); }
fn active_task_claim_id(cfg: &Cfg, id: &str) -> Option<String> { active_task_load(&cfg.dir).filter(|v| v["task_id"].as_str() == Some(id))
    .and_then(|v| v["claim_id"].as_str().map(|s| s.to_string())).filter(|s| !s.is_empty()) }
fn active_task_mark_prompt_delivered(cfg: &Cfg, id: &str, seq: u64) { let Some(mut v) = active_task_load(&cfg.dir) else { return; };
    if v["task_id"].as_str() != Some(id) { return; } v["prompt_delivered"] = json!(true); v["prompt_seq"] = json!(seq);
    atomic_write(&active_task_path(&cfg.dir), v.to_string().as_bytes()); }
fn active_task_prompt_delivered(cfg: &Cfg, id: &str) -> bool { active_task_load(&cfg.dir)
    .map(|v| v["task_id"].as_str() == Some(id) && v["prompt_delivered"].as_bool() == Some(true)).unwrap_or(false) }
fn active_task_prompt_seq(cfg: &Cfg, id: &str) -> u64 { active_task_load(&cfg.dir)
    .filter(|v| v["task_id"].as_str() == Some(id)).and_then(|v| v["prompt_seq"].as_u64()).unwrap_or(0) }
fn same_task_prompt_already_delivered(cfg: &Cfg, active: Option<&str>, m: &Value) -> bool { let Some(id) = active else { return false; };
    if task_id_of(m) != Some(id) || !active_task_prompt_delivered(cfg, id) { return false; }
    seq_of(m).map(|s| s <= active_task_prompt_seq(cfg, id)).unwrap_or(true) }
fn active_task_set(cfg: &Cfg, m: &Value) { let Some(id) = task_id_of(m) else { return; };
    let seq = seq_of(m).unwrap_or(0); let prev_seq = active_task_prompt_seq(cfg, id);
    active_task_set_id(cfg, id, seq, m["payload"]["title"].as_str().unwrap_or(""));
    // 只有“更新的 prompt”才允许改写 claim：SurfacePump 重放同 seq 的旧 prompt 不能清掉刚 claim 的 token。
    if seq == 0 || seq > prev_seq { if let Some(d) = m["payload"]["directive"].as_object() { if d.contains_key("claim_id") {
            match d["claim_id"].as_str() { Some(cid) if !cid.trim().is_empty() => active_task_set_claim(cfg, id, cid),
                _ => active_task_clear_claim(cfg, id), } } } }
    active_task_mark_prompt_delivered(cfg, id, seq); }
fn active_task_clear(cfg: &Cfg, only: Option<&str>) { if let Some(id) = only { if let Some(cur) = active_task_load(&cfg.dir) {
            if cur["task_id"].as_str() != Some(id) { return; } } }
    let _ = fs::remove_file(active_task_path(&cfg.dir)); }
fn apply_next_response(cfg: &Cfg, v: &Value, current: &str) -> bool { if let Some(id) = v["next_task"]["task_id"].as_str().filter(|s| !s.trim().is_empty()) {
        let seq = v["next_task"]["seq"].as_u64().or_else(|| v["next_delivery"]["seq"].as_u64()).unwrap_or(0);
        active_task_set_id(cfg, id, seq, v["next_task"]["title"].as_str().unwrap_or(""));
        if let Some(cid) = v["next_task"]["claim_id"].as_str().or_else(|| v["claim_id"].as_str()) { active_task_set_claim(cfg, id, cid); }
        return true; }
    if v["want_next"].as_bool() == Some(true) { active_task_clear(cfg, Some(current)); return true; }
    false }
fn active_task_id(cfg: &Cfg) -> Option<String> { active_task_load(&cfg.dir).and_then(|v| v["task_id"].as_str().map(|s| s.to_string())) }
fn verify_token_identity(cfg: &Cfg, agent: &Agent, base: &str) -> Result<(), String> {
    let v = match admin_get(cfg, agent, base, &format!("/p/{}/whoami", cfg.project)) {
        Ok(v) => v, Err(e) => { eprintln!("[startup] 身份自检暂时失败（网络/服务端不可用，继续启动）：{e}"); return Ok(()); } };
    let actual = v["agent_id"].as_str().unwrap_or("").trim();
    if actual.is_empty() { return Err("whoami 没有返回 agent_id".into()); }
    if actual != cfg.agent_id { let msg = format!("token 身份错绑：配置 agent_id={}，token 实际={}；拒绝启动，避免交付写到错误身份", cfg.agent_id, actual);
        record_client_error("identity", &msg, Some("config/token mismatch".into())); return Err(msg); }
    Ok(()) }
fn reconcile_active_task(cfg: &Cfg, agent: &Agent, base: &str) {
    let Some(v) = active_task_load(&cfg.dir) else { return; }; let Some(id) = v["task_id"].as_str().filter(|s| !s.is_empty()) else {
        let _ = fs::remove_file(active_task_path(&cfg.dir)); return; };
    let terminal = |state: &str| matches!(state, "done" | "released" | "blocked" | "failed");
    match admin_get(cfg, agent, base, &format!("/p/{}/tasks/{}", cfg.project, urlencode(id))) {
        Ok(t) => { let t = t.get("task").cloned().unwrap_or(t); let state = t["state"].as_str().unwrap_or(""); let owner = t["owner"].as_str().unwrap_or(""); let to = t["to"].as_str().unwrap_or("");
            // open 只代表已投递/排队，尚未 claim；不能把 active_task 继续当成“忙”。
            let unclaimed_open = state == "open";
            if terminal(state) || unclaimed_open || (!owner.is_empty() && owner != cfg.agent_id) {
                let reason = if terminal(state) { format!("任务已是 {state}") } else if unclaimed_open {
                    if !to.is_empty() && to != cfg.agent_id { "任务已释放/改派，不再属于本节点".to_string() } else { "任务尚未 claim（open），不算本节点在忙".to_string() }
                    } else { format!("owner 已变为 {owner}") };
                eprintln!("[startup] 清理本地 active_task {id}：{reason}；不把它继续显示为忙");
                let _ = fs::remove_file(active_task_path(&cfg.dir)); } }
        Err(e) => eprintln!("[startup] active_task 对账失败（保留本地状态，等下一轮）：{e}"), } }
fn deliver_output(uploaded: &[Value], sub: &Value) -> Value { let first = uploaded.first().cloned().unwrap_or_else(|| json!({}));
    json!({ "ok": true, "files": uploaded, "sha256": first["sha256"].clone(), "bytes": first["bytes"].clone(),
        "submission_id": sub["submission_id"], "task_id": sub["task_id"], "state": sub["state"], "seq": sub["seq"], "next": sub["next"],
        "want_next": sub["want_next"], "auto_release": sub["auto_release"], "report": sub["report"], "report_error": sub["report_error"], "next_task": sub["next_task"], "claim_id": sub["claim_id"],
        "claim_expires_at": sub["claim_expires_at"], "next_directive": sub["next_directive"], "next_delivery": sub["next_delivery"], "next_error": sub["next_error"] }) }
fn lifecycle_task_id(m: &Value) -> Option<&str> { task_id_of(m).or_else(|| m["payload"]["task"]["task_id"].as_str()) }
fn event_task_id(event: &Value) -> Option<&str> { event["task_id"].as_str().or_else(|| event["data"]["task_id"].as_str()).filter(|s| !s.is_empty()) }
fn event_closes_active(cfg: &Cfg, event: &Value) -> bool { let Some(kind) = event["type"].as_str() else { return false; };
    if !matches!(kind, "task.done" | "task.released" | "task.blocked" | "task.failed"
        | "task.dead_lettered" | "task.retry_scheduled" | "task.reopened"
        | "task.reclaimed" | "task.reassigned" | "task.requeued" | "task.held")
    { return false; }
    let Some(id) = event_task_id(event) else { return false; };
    if active_task_id(cfg).as_deref() != Some(id) { return false; }
    active_task_clear(cfg, Some(id)); true }
#[derive(Default, Clone)]
struct SurfaceStatus { active_task: Option<String>, active_seq: u64, queue_len: usize, state: String, }
// 当前窗口（tmux/herdr 终端面板）是否正处于一轮对话中：TUI 忙时 send() 会把重复提示塞进内部队列，
// 因此 auto-next 兜底提示只在窗口空闲时补投；忙时留在 WAL 等下一拍（任务结束后关闭事件会自动清掉它）。
fn surface_pane_busy(cfg: &Cfg) -> bool { let (window, tmux) = effective_surfaces(cfg);
    !window && tmux && !cfg.tmux_target.trim().is_empty() && terminal::looks_busy(&cfg.tmux_target) }
struct SurfacePump { cfg: Cfg, journal: Arc<Mutex<Vec<Value>>>, status: Arc<Mutex<SurfaceStatus>>, pending: Vec<Value>, retry: SurfaceRetryBook, }
impl SurfacePump {
    fn new(cfg: &Cfg, journal: Arc<Mutex<Vec<Value>>>, status: Arc<Mutex<SurfaceStatus>>) -> Self { let mut st = status.lock().unwrap();
        if let Some(active) = active_task_load(&cfg.dir) { st.active_task = active["task_id"].as_str().map(|s| s.to_string());
            st.active_seq = active["seq"].as_u64().unwrap_or(0); st.state = "busy".into(); } else { st.state = "idle".into(); }
        drop(st); let retry = SurfaceRetryBook::load(&cfg.dir); SurfacePump { cfg: cfg.clone_lite(), journal, status, pending: Vec::new(), retry } }
    fn push(&mut self, m: Value) { if self.pending.iter().any(|x| same_message(x, &m)) { return; }
        let s = seq_of(&m).unwrap_or(0); let need_sort = self.pending.last().and_then(seq_of).unwrap_or(0) > s; self.pending.push(m);
        if need_sort { self.pending.sort_by_key(|x| seq_of(x).unwrap_or(0)); }
        self.set_queue(); }
    fn pending_len(&self) -> usize { self.pending.len() }
    fn set_queue(&self) { let mut st = self.status.lock().unwrap(); st.queue_len = self.pending.len();
        if st.active_task.is_none() { st.state = "idle".into(); } else { st.state = "busy".into(); } }
    fn refresh_active(&self) { let file = active_task_load(&self.cfg.dir); let mut st = self.status.lock().unwrap();
        match file { Some(v) => { let id = v["task_id"].as_str().unwrap_or("").to_string();
                if st.active_task.as_deref() != Some(id.as_str()) { st.active_task = Some(id); st.active_seq = v["seq"].as_u64().unwrap_or(0); }
                st.state = "busy".into(); }
            None => { if st.active_task.is_some() { st.active_task = None; st.active_seq = 0; }
                st.state = "idle".into(); } } }
    fn deliver(&mut self, m: &Value, notice_prefix: bool, agent: &Agent, base: &str, last_msg: &AtomicU64) -> Result<(), String> { let mut mm = m.clone();
        if notice_prefix { mm["_surface_notice"] = json!(true); }
        let delivered = { let _gate = SURFACE_SEND_LOCK.lock().unwrap(); forward_to_surface_impl(&self.cfg, &mm) };
        if !delivered { return Err(current_delivery_error()); }
        self.retry.on_success(seq_of(m).unwrap_or(0));
        if addressed_to_me(&self.cfg, m) { mark_surface_delivered(&self.cfg.dir, &self.journal, m); }
        if let Some(seq) = seq_of(m) { let _ = ack_message(&self.cfg, agent, base, seq, "done",
                                &json!({"note": ack_note(&self.cfg, "run 收到（已投递）", "run 收到（receipt）")}), ack_required(m)); }
        last_msg.store(now_ms() as u64, Ordering::Relaxed); Ok(()) }
    fn pump(&mut self, agent: &Agent, base: &str, last_msg: &AtomicU64) -> usize { let mut handled = 0usize;
        loop { self.refresh_active(); let mut active = self.status.lock().unwrap().active_task.clone(); let mut progressed = false; let mut idx = 0usize;
            while idx < self.pending.len() { let m = self.pending[idx].clone(); let seq = seq_of(&m).unwrap_or(0);
                if is_task_lifecycle(&m) { if idx < self.pending.len() { self.pending.remove(idx); }
                    self.pending.retain(|p| !same_message(p, &m)); let tid = lifecycle_task_id(&m).map(|s| s.to_string());
                    let kind = m["kind"].as_str().unwrap_or("<missing>"); let closes = task_lifecycle_closes(kind); let known_non_close = matches!(kind, "claimed" | "updated" | "task.updated" | "task.claimed"
                             | "task.released" | "task.dispatched" | "task.queued"
                             | "task.created" | "task.reopened" | "task.retried"
                             | "task.retry_scheduled" | "task.failed" | "task.dead_lettered"
                             | "task.merged" | "reassigned" | "requeued" | "dead_lettered"
                             | "hold_notice" | "hold_released");
                    if !closes && !known_non_close { eprintln!("[surface] 未知任务生命周期消息 kind={kind} seq={} task={:?}，已出队；请升级客户端或检查协议", seq, tid); }
                    if let Some(id) = &tid { if lifecycle_clears_active(active.as_deref(), &m) { active_task_clear(&self.cfg, Some(id)); active = None;
                            let mut st = self.status.lock().unwrap(); st.active_task = None; st.active_seq = 0; st.state = "idle".into(); }
                        if closes { self.pending.retain(|p| { if same_message(p, &m) { return false; }
                                !(is_work_item(p) && task_id_of(p) == Some(id.as_str()) && seq_of(p).map(|s| s <= seq).unwrap_or(true)) });
                            dequeue_task_messages(&self.cfg.dir, &self.journal, id, seq); } }
                    dequeue_message(&self.cfg.dir, &self.journal, &m); progressed = true; idx = 0; continue; }
                if is_work_item(&m) { if !directed_to_me(&self.cfg, &m) { dequeue_message(&self.cfg.dir, &self.journal, &m); self.pending.remove(idx); progressed = true;
                        continue; }
                    let mid = task_id_of(&m).map(|s| s.to_string());
                    let same_active = active.is_some() && mid.as_deref() == active.as_deref();
                    if active.is_some() && !same_active { idx += 1; continue; }
                    if same_task_prompt_already_delivered(&self.cfg, active.as_deref(), &m) {
                        if let Some(seq) = seq_of(&m) { let _ = ack_message(&self.cfg, agent, base, seq, "done",
                            &json!({"note": "同一任务的提示已投递，跳过重复消息"}), ack_required(&m)); }
                        dequeue_message(&self.cfg.dir, &self.journal, &m); self.pending.remove(idx); progressed = true; continue; }
                    if surface_was_delivered(&m) { if let Some(id) = task_id_of(&m) { active_task_set(&self.cfg, &m); let mut st = self.status.lock().unwrap();
                            st.active_task = Some(id.to_string()); st.active_seq = seq; st.state = "busy".into(); active = Some(id.to_string()); }
                        self.pending.remove(idx); progressed = true; continue; }
                    if active.is_some() && surface_pane_busy(&self.cfg) { idx += 1; continue; }
                    if !self.retry.due(seq, now_ms() as u64) { idx += 1; continue; }
                    if let Err(e) = self.deliver(&m, false, agent, base, last_msg) { eprintln!("[surface] seq={seq} 任务投递失败，保留 WAL、不 ACK：{}", short_err(&e)); self.retry.on_failure(seq, &e, now_ms() as u64);
                        idx += 1; continue; }
                    if let Some(id) = task_id_of(&m) { active_task_set(&self.cfg, &m); let mut st = self.status.lock().unwrap(); st.active_task = Some(id.to_string());
                        st.active_seq = seq; st.state = "busy".into(); active = Some(id.to_string()); }
                    self.pending.remove(idx); handled += 1; progressed = true; continue; }
                let notice = is_notice(&m); let mut already = surface_was_delivered(&m);
                if is_surface_noise(&self.cfg, &m) { already = true; }
                if !already && active.is_some() && !notice { idx += 1; continue; }
                if !already { if !self.retry.due(seq, now_ms() as u64) { idx += 1; continue; }
                    if let Err(e) = self.deliver(&m, notice && active.is_some(), agent, base, last_msg) { eprintln!("[surface] seq={seq} 提醒投递失败，保留 WAL、不 ACK：{}", short_err(&e));
                        self.retry.on_failure(seq, &e, now_ms() as u64); idx += 1; continue; } } else if let Some(s) = seq_of(&m) {
                    let _ = ack_message(&self.cfg, agent, base, s, "done", &json!({"note": "run 外部投递过滤（非本窗口消息）"}), ack_required(&m)); }
                dequeue_message(&self.cfg.dir, &self.journal, &m); self.pending.remove(idx); handled += 1; progressed = true; }
            self.set_queue();
            if !progressed { break; } }
        handled } }
fn dedupe_key_of(m: &Value) -> Option<&str> { m["dedupe_key"].as_str().filter(|s| !s.is_empty()) }
fn same_message(a: &Value, b: &Value) -> bool { match (dedupe_key_of(a), dedupe_key_of(b)) { (Some(x), Some(y)) => x == y,
        _ => (seq_of(a).is_some() && seq_of(a) == seq_of(b)) || a == b, } }
fn reset_room_state(cfg: &Cfg, epoch: &str, journal: Option<&Arc<Mutex<Vec<Value>>>>) { cursor_set(&cfg.dir, 0);
    epoch_set(&cfg.dir, epoch);
    match journal { Some(j) => { let mut g = j.lock().unwrap(); g.clear(); journal_save(&cfg.dir, &g); }
        None => journal_save(&cfg.dir, &[]), } }
fn is_noise(cfg: &Cfg, m: &Value) -> bool { if m["topic"].as_str() == Some("ack") { return true; }
    if m["payload"]["work_item"].as_bool() == Some(false) { return true; }
    if matches!(m["topic"].as_str(), Some("submission") | Some("artifact")) { return true; }
    if m["sender"].as_str() == Some(cfg.agent_id.as_str()) && std::env::var("SYNAPSE_INCLUDE_SELF").ok().as_deref() != Some("1")
    { if is_task_lifecycle(m) && task_id_of(m).is_some() { return false; }
        return true; }
    false }
fn addressed_to_me(cfg: &Cfg, m: &Value) -> bool { for_me(cfg, m) }
fn is_task_notice(m: &Value) -> bool { matches!(m["kind"].as_str(), Some("task_notice")) || matches!(m["topic"].as_str(), Some("task_notice")) ||
        (m["topic"].as_str() == Some("task") && m["kind"].as_str() != Some("task") && m["kind"].as_str() != Some("reassigned")) }
fn is_admin_announce(m: &Value) -> bool { m["sender"].as_str() == Some("admin") && m["topic"].as_str() == Some("announce") }
fn is_surface_noise(cfg: &Cfg, m: &Value) -> bool { if is_noise(cfg, m) || is_task_notice(m) || !addressed_to_me(cfg, m) { return true; }
    if m["topic"].as_str() == Some("artifact") { return true; }
    if m["to"].is_null() && !cfg.is_admin_surface() && !is_admin_announce(m) { return true; }
    false }
fn message_marker(text: &str) -> Option<&str> { let trimmed = text.trim_start();
    if !trimmed.starts_with("[Synapse #") { return None; }
    let end = trimmed.find(']')?; Some(&trimmed[..=end]) }
fn format_hub_message(m: &Value) -> Option<String> { let p = &m["payload"];
    let task = &p["task"]; let detail = &p["detail"]; let title = p["title"].as_str().or_else(|| task["title"].as_str()).unwrap_or("");
    let body = p["body"].as_str().or_else(|| task["body"].as_str()).or_else(|| p["text"].as_str()).or_else(|| detail["note"].as_str()).unwrap_or("");
    if title.trim().is_empty() && body.trim().is_empty() { return None; }
    let mut tags = String::new();
    if let Some(s) = seq_of(m) { tags.push_str(&format!("[Synapse #{s}] ")); }
    if is_work_item(m) { if let Some(id) = task_id_of(m) { tags.push_str(&format!("[task:{id}] ")); } }
    if m["_surface_notice"].as_bool() == Some(true) { tags.push_str("[提醒，不是新任务] "); }
    let mut text = String::new();
    if !title.trim().is_empty() { text.push_str(title.trim());
        if !body.trim().is_empty() { text.push('\n'); } }
    text.push_str(body.trim()); Some(format!("{tags}{text}")) }
fn flatten_hub_message(text: &str) -> String { text.lines().map(str::trim).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ") }
fn forward_to_tmux_impl(cfg: &Cfg, m: &Value) -> bool { if surface_was_delivered(m) { return true; }
    if !effective_surfaces(cfg).1 || is_surface_noise(cfg, m) { return true; }
    let Some(raw) = format_hub_message(m) else { return true; }; let text = flatten_hub_message(&raw); let seq = seq_of(m).unwrap_or(0);
    if cfg.tmux_target.trim().is_empty() { eprintln!("[terminal] seq={seq} 未配置 tmux_target/terminal_target，保留 WAL 且不 ACK"); return false; }
    let marker = format!("[Synapse #{seq}]"); let backend = terminal::backend_label(&cfg.tmux_target);
    let delivered = if cfg.tmux_verify { terminal::deliver(&cfg.tmux_target, &text, &marker, true) } else {
        terminal::deliver_no_verify(&cfg.tmux_target, &text, true) };
    match delivered { Ok(true) => { let pane = terminal::resolve_pane(&cfg.tmux_target).map(|p| format!("{} ({})", p.pane_id, p.command))
                .unwrap_or_else(|_| cfg.tmux_target.clone()); let mode = if cfg.tmux_verify { "" } else { "（无标记验证）" }; eprintln!("[{backend}] seq={seq} 已注入 {pane} 并回车{mode}"); true }
        Ok(false) => { eprintln!("[{backend}] seq={seq} pane 中未读到标记，保留 WAL 且不 ACK"); false }
        Err(e) => { eprintln!("[{backend}] seq={seq} 投递失败，保留 WAL 且不 ACK：{e}"); false } } }
fn forward_to_surface_impl(cfg: &Cfg, m: &Value) -> bool { let (window, tmux) = effective_surfaces(cfg);
    if !window && !tmux { return true; }
    delivery_attempt(); let ok = if tmux { forward_to_tmux_impl(cfg, m) } else { forward_to_window_impl(cfg, m) };
    if !ok { delivery_result(false, Some(format!("{} 投递失败 seq={}", surface_kind(cfg), seq_of(m).unwrap_or(0)))); } else { delivery_result(true, None);
        diag_log("debug", format!("delivered seq={}", seq_of(m).unwrap_or(0))); }
    ok }
static SURFACE_SEND_LOCK: Mutex<()> = Mutex::new(());
fn surface_was_delivered(m: &Value) -> bool { m["_window_delivered"].as_bool().unwrap_or(false) }
fn ack_note(cfg: &Cfg, delivered: &'static str, receipt: &'static str) -> &'static str { if cfg.surface_forward() { delivered } else { receipt } }
fn mark_surface_delivered(dir: &PathBuf, journal: &Arc<Mutex<Vec<Value>>>, m: &Value) { let mut items = journal.lock().unwrap();
    for x in items.iter_mut() { if same_message(x, m) { x["_window_delivered"] = json!(true); break; } }
    journal_save(dir, &items); }
fn window_targets(raw: &str) -> Vec<String> { let env = std::env::var("SYNAPSE_WINDOW_APP").unwrap_or_default();
    let source = if raw.trim().is_empty() { env } else { raw.to_string() }; source.split(|c| c == ',' || c == ';' || c == '|').map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty()).collect() }
fn window_send_app(app: &str, requested_title: &str, actual_title: &str) -> String { if !app.trim().is_empty() { return app.to_string(); }
    if winmsg::is_workbuddy(requested_title) || winmsg::is_workbuddy(actual_title) { "WorkBuddy".to_string() } else { String::new() } }
fn fallback_clicks(app: &str) -> &'static [(f64, f64)] { if app.to_lowercase().contains("workbuddy") { &[(0.75, 0.65), (0.75, 0.88), (0.53, 0.83)] } else { &[(0.53, 0.83)] } }
fn forward_to_window_impl(cfg: &Cfg, m: &Value) -> bool { if surface_was_delivered(m) { return true; }
    if !effective_surfaces(cfg).0 || is_surface_noise(cfg, m) { return true; }
    let Some(text) = format_hub_message(m) else { return true; }; let seq = seq_of(m).unwrap_or(0); let apps = window_targets(&cfg.window_app);
    if apps.is_empty() { eprintln!("[window] seq={seq} 未配置 window_app，保留 WAL 且不 ACK"); return false; }
    let mut last_err = String::new(); let mut resolved: Vec<(String, usize, String)> = Vec::new();
    for app in &apps { match resolve_target("", "", app) { Ok(w) => resolved.push((app.clone(), w.hwnd, w.title)), Err(e) => { last_err = format!("找不到目标窗口（window_app={app:?}）：{e}"); } }
    }
    let foreground = winmsg::foreground_hwnd(); let foreground_pos = if foreground != 0 { resolved.iter().position(|(_, hwnd, _)| *hwnd == foreground) } else { None };
    if let Some(pos) = foreground_pos { eprintln!("[window] seq={seq} 前台窗口是 {}，投递到该应用", resolved[pos].2); }
    if resolved.is_empty() { eprintln!("[window] seq={seq} 没有可用窗口，保留 WAL 且不 ACK：{last_err}"); return false; }
    let selected = if let Some(pos) = foreground_pos { resolved.remove(pos) } else { resolved.remove(0) }; let (app, hwnd, title) = selected;
    let was_foreground = winmsg::foreground_hwnd() == hwnd;
    if !was_foreground { eprintln!("[window] seq={seq} 目标窗口 {title:?}（{app}）不在前台/被遮挡，先切到前台再投递"); }
    if let Err(e) = winmsg::activate_window(hwnd) { eprintln!("[window] seq={seq} 目标窗口 {title:?}（{app}）切前台失败，保留 WAL 且不 ACK：{e}"); return false; }
    if winmsg::foreground_hwnd() != hwnd { eprintln!("[window] seq={seq} 目标窗口 {title:?}（{app}）激活后仍不是前台，保留 WAL 且不 ACK"); return false; }
    if !was_foreground { eprintln!("[window] seq={seq} 已把目标窗口切到前台 {title:?}（{app}）"); }
    if !cfg.window_conversation.trim().is_empty() { match winmsg::ensure_conversation_for(hwnd, &cfg.window_conversation, &app) { Ok(()) => eprintln!("[window] seq={seq} 已确认目标会话 {:?}（{app}）",
                cfg.window_conversation), Err(e) => { eprintln!("[window] seq={seq} 目标会话切换失败，保留 WAL 且不 ACK：{}：{e}", cfg.window_conversation); return false; } } }
    let &(cx, cy) = fallback_clicks(&app).first().unwrap_or(&(0.53, 0.83));
    match winmsg::send_text_click_paste_checked_for(hwnd, &app, &text, true, cx, cy) { Ok(verified) => { if verified { eprintln!("[window] seq={seq} 已确认送达 {title:?}（{app}）：UIA 验证通过"); } else { eprintln!("[window] seq={seq} 已发送 {title:?}（{app}）按 {cx}/{cy} 点击，Ctrl+A/C 复核通过"); }
            true }
        Err(e) => { eprintln!("[window] seq={seq} 投递失败，保留 WAL 且不 ACK：{app}@{cx}/{cy}: {e}"); false } } }
fn forward_to_surface(cfg: &Cfg, m: &Value) -> bool { let _gate = SURFACE_SEND_LOCK.lock().unwrap();
    forward_to_surface_impl(cfg, m) }
fn retry_pending_surfaces(cfg: &Cfg, agent: &Agent, base: &str, journal: &Arc<Mutex<Vec<Value>>>, last_msg: &AtomicU64, retry: &mut SurfaceRetryBook) -> usize {
    if !cfg.surface_forward() { return 0; }
    let pending: Vec<Value> = { journal.lock().unwrap().clone() }; let mut sent = 0usize;
    for m in pending { if surface_was_delivered(&m) { continue; }
        if is_surface_noise(cfg, &m) { let seq = seq_of(&m).unwrap_or(0); let _ = ack_message(cfg, agent, base, seq, "done",
                                &json!({"note": "run 外部投递过滤（非本窗口消息）"}), ack_required(&m)); dequeue_message(&cfg.dir, journal, &m); continue; }
        let seq = seq_of(&m).unwrap_or(0);
        if !retry.due(seq, now_ms() as u64) { continue; }
        let (already_delivered, delivered) = { let _gate = SURFACE_SEND_LOCK.lock().unwrap(); let already_marked = journal.lock().unwrap().iter()
                .any(|x| same_message(x, &m) && surface_was_delivered(x));
            if already_marked { (true, false) } else { let ok = forward_to_surface_impl(cfg, &m);
                if ok { mark_surface_delivered(&cfg.dir, journal, &m); }
                (false, ok) } };
        if already_delivered { retry.on_success(seq); continue; }
        if !delivered { let err = current_delivery_error(); eprintln!("[retry] seq={seq} 重试投递失败，保留 WAL、不 ACK：{}", short_err(&err)); retry.on_failure(seq, &err, now_ms() as u64); continue; }
        retry.on_success(seq); let _ = ack_message(cfg, agent, base, seq, "done", &json!({"note": "run 重试后已投递"}), ack_required(&m));
        let text = serde_json::to_string(&m).unwrap_or_default();
        if let Some(cmd) = &cfg.exec_cmd { exec_task(cmd, &text); } else { println!("{text}"); }
        dequeue_message(&cfg.dir, journal, &m); last_msg.store(now_ms() as u64, Ordering::Relaxed); sent += 1; }
    sent }
fn for_me(cfg: &Cfg, m: &Value) -> bool { match &m["to"] { Value::Null => cfg.is_admin_surface() || is_admin_announce(m), Value::String(t) => t == &cfg.agent_id,
        Value::Array(a) => a.iter().any(|x| x.as_str() == Some(cfg.agent_id.as_str())), _ => false, } }
fn enqueue_message(cfg: &Cfg, journal: &Arc<Mutex<Vec<Value>>>, m: &Value) -> bool { let Some(seq) = seq_of(m) else { return false };
    if seq <= cursor_get(&cfg.dir) { return false; }
    let mut items = journal.lock().unwrap();
    if items.iter().any(|x| same_message(x, m)) { drop(items);
        if seq > cursor_get(&cfg.dir) { cursor_set(&cfg.dir, seq); }
        return false; }
    let need_sort = items.last().and_then(seq_of).unwrap_or(0) > seq; items.push(m.clone());
    if need_sort { items.sort_by_key(|x| seq_of(x).unwrap_or(0)); }
    journal_save(&cfg.dir, &items); drop(items); cursor_set(&cfg.dir, seq); true }
fn dequeue_message(dir: &PathBuf, journal: &Arc<Mutex<Vec<Value>>>, m: &Value) { let mut items = journal.lock().unwrap();
    items.retain(|x| !same_message(x, m)); journal_save(dir, &items); }
fn dequeue_task_messages(dir: &PathBuf, journal: &Arc<Mutex<Vec<Value>>>, task_id: &str, max_seq: u64) { let mut items = journal.lock().unwrap();
    items.retain(|x| !(task_id_of(x) == Some(task_id) && seq_of(x).map(|s| s <= max_seq).unwrap_or(true))); journal_save(dir, &items); }
fn ack_message(cfg: &Cfg, agent: &Agent, base: &str, seq: u64, status: &str, detail: &Value, required: bool) -> bool { if !required { return true; }
    let body = json!({ "seq": seq, "agent_id": cfg.agent_id, "status": status, "detail": detail, });
    for attempt in 0..3u32 { match agent.post(&format!("{}/p/{}/ack", base, cfg.project)).set("authorization", &format!("Bearer {}", cfg.token)).send_json(body.clone())
        { Ok(_) => return true, Err(ureq::Error::Status(409, _)) => return true, Err(e) => { eprintln!("[ack] seq={seq} status={status} 第 {} 次失败：{e}", attempt + 1);
                thread::sleep(Duration::from_millis(300u64 * (1 << attempt))); } } }
    false }
fn ack_required(m: &Value) -> bool { m["payload"]["action_required"]["ack_required"].as_bool().unwrap_or(false) }
#[cfg(unix)]
fn acquire_run_lock(dir: &PathBuf) -> Option<fs::File> {
    use std::os::unix::io::AsRawFd; extern "C" { fn flock(fd: i32, op: i32) -> i32; }
    const LOCK_EX: i32 = 2; const LOCK_NB: i32 = 4; let f = fs::OpenOptions::new().create(true).write(true).open(dir.join("run.lock")).ok()?;
    let rc = unsafe { flock(f.as_raw_fd(), LOCK_EX | LOCK_NB) };
    if rc == 0 { Some(f) } else { None } }
#[cfg(windows)]
fn acquire_run_lock(dir: &PathBuf) -> Option<fs::File> {
    use std::os::windows::fs::OpenOptionsExt; fs::OpenOptions::new().create(true).write(true).share_mode(0).open(dir.join("run.lock")).ok() }
#[cfg(all(not(unix), not(windows)))]
fn acquire_run_lock(dir: &PathBuf) -> Option<fs::File> { fs::OpenOptions::new().create(true).write(true).open(dir.join("run.lock")).ok() }
#[cfg(unix)]
fn pid_alive(pid: u64) -> bool {
    extern "C" { fn kill(pid: i32, sig: i32) -> i32; }
    if pid == 0 { return false; }
    unsafe { kill(pid as i32, 0) == 0 } }
#[cfg(not(unix))]
fn pid_alive(pid: u64) -> bool { std::process::Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH"]).output()
        .map(|o| String::from_utf8_lossy(&o.stdout).contains(&pid.to_string())).unwrap_or(false) }
fn write_run_state(dir: &PathBuf, body: &Value) { atomic_write(&dir.join("run.state.json"), body.to_string().as_bytes()); }
fn write_ws_state(dir: &PathBuf, connected: bool, queue: usize, last_msg_ms: u64, unacked: usize, gate: &Mutex<()>) { let _g = gate.lock().unwrap();
    let old: Value = fs::read_to_string(dir.join("run.state.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!({}));
    let old_last_msg = old["last_msg_ms"].as_u64().unwrap_or(0); let last_msg_ms = old_last_msg.max(last_msg_ms); write_run_state(dir, &json!({
        "connected": connected, "transport": "ws", "last_hb_ok": old["last_hb_ok"].clone(), "last_hb_ms": old["last_hb_ms"].clone(),
        "last_msg_ms": last_msg_ms, "queue": queue, "unacked": unacked, "pid": std::process::id(), })); }
fn main() { let argv: Vec<String> = std::env::args().collect();
    if argv.iter().any(|a| a == "--help" || a == "-h" || a == "help") {
        println!("synapse-agent {}\n\n基础用法:\n  synapse-agent init --endpoint <url> --project <p> --token <t> [--agent <id>] [--force 1]\n  synapse-agent run  [--exec \"cmd\"] [--event-cmd \"cmd\"] [--window 1 | --tmux <target|1|0> | --herdr <target|1|0>] [--proxy <url>|off]\n        --window 1：Windows 收件后先切到 window_conversation 会话再注入 window_app 窗口，UIA/剪贴板验证成功才 ACK。\n        --conversation <标题>：临时指定目标会话标题（特殊标记）；默认用 config.json 的 window_conversation。\n        --tmux/--herdr <target|1|0>：Linux/macOS 收件后注入终端 pane；Herdr 用 w1:p1，tmux 用 %3 或 agent:0.0，看到 [Synapse #seq] 才 ACK；\n                          --herdr 1 使用 herdr-config 保存的目标；--tmux 1 / --herdr 0 分别启用/关闭本次投递。\n        代理：默认先探测直连，直连不可用才使用 HTTPS_PROXY/ALL_PROXY 环境代理；--proxy <url> 强制代理，--proxy off 强制直连；NO_PROXY 命中直连。\n  synapse-agent enroll --endpoint <url> --project <p> [--agent <id>] [--wait 120]
        零手工接入：本地生成 token → POST /p/enroll（项目 auto_enroll=1 时立即签发）→ 写 600 配置。
        人工审批项目会等到批准或超时；输出里 token 只出现一次。
  synapse-agent autostart --action enable|disable|status
        开机自启：Windows 计划任务(ONLOGON) / macOS LaunchAgent(KeepAlive) / systemd --user(Restart=always)。
  synapse-agent disk [--action status|clean] [--mode clean|recycle|clean+recycle] \
                     [--min-free-gb N] [--recycle 1] [--dry-run 1]
        查容量 / 按阈值清缓存 / 强制清空所有磁盘回收站；只动临时目录、用户缓存、回收站。
  synapse-agent status | whoami | restore [--backup <file>]\n        status 的 surface_retry 字段显示投递退避/停住现场；retry_halted 非空说明有消息等人工恢复。\n  synapse-agent retry-reset [--seq <n>]\n        清除投递失败的重试账（退避/停住）；WAL 不动，下轮 run 会重新尝试。\n  synapse-agent wait | peek | profile | subs [--mine] | sub-withdraw --submission <id> | get\n  synapse-agent agents | send | broadcast                  # 需 admin token\n  synapse-agent issue --title <t> [--body <s>|--body-file <path>] [--priority low|normal|high|urgent] [--labels <s>] [--self]\n        --self：上报的同时转成 reporter 自己的任务；也可稍后用 issue-take --issue <id> 转换。\n  synapse-agent issue-take --issue <id>                      # reporter 把本人 open Issue 转成自己的任务\n  synapse-agent issues [--status open|closed|merged|all] [--limit N] [--offset N]  # 需 admin token；分页遍历用返回的 next_offset
  synapse-agent upgrade [--apply 1] [--platform <tag>]   # 按当前平台选包；默认只检查；升级后首次 run 自动刷新 /ver → /capabilities → /skill\n  自动升级（run/ws）：启动时检查 /sdk/manifest；同版本按 sha256 识别新构建；升级后用原 config-dir 和原参数重启。SYNAPSE_NO_AUTO_UPGRADE=1 关闭。\n  init 覆盖已有 config.json 时先写 config.json.bak-<时间>（600）；文档模板值直接拒绝；换 token 需 --force 1。\n\n单机多身份（同一用户同时跑两个 synapse-agent 身份）:\n  所有子命令都可用 --config-dir <路径> 指定状态目录（config.json / cursor.json / run.lock /\n  run.state.json / 本机总线套接字都在该目录下）；也可用环境变量 SYNAPSE_AGENT_DIR 指定。\n  优先级：--config-dir > SYNAPSE_AGENT_DIR > 缺省 ~/.synapse-agent。\n  例：synapse-agent init --config-dir ~/.synapse-agent-2 --endpoint <url> --project <p> --token <t> --agent <id2>\n      synapse-agent run  --config-dir ~/.synapse-agent-2\n  不传覆盖时行为与旧版完全一致；不同目录的实例互不影响，同目录仍只允许一个 run 常驻。\n\n交付（upload/submit 已补齐，deliver 为回合制 agent 一次调用完成）:\n  synapse-agent upload --file <path>                       # 直传 R2，输出 ref\n  synapse-agent submit --kind patch --title <t> --ref <sha>[:<name>] [--ref ...] \\\n                        [--base-sha <sha>] [--repo <owner/repo>] [--checks <json字符串>] [--notes <s>] [--task <id>] [--report-text <s>|--report-file <path>] [--next 1]\n  synapse-agent deliver --file <path> --kind patch --title <t> [--base-sha <sha>] [--repo <owner/repo>] [--task <id>] [--report-text <s>|--report-file <path>] [--next 0|1]\n        deliver 默认 --next 1：交付成功自动 release 当前任务并领下一件；--next 0 走旧式两步。\n  synapse-agent task-release --task <id> --state done|open|blocked [--reason <s>] [--unblock-when <s>] [--report-text <s>|--report-file <path>] [--next 1]\n  synapse-agent task-fail --task <id> --error <s> [--retryable 0|1] [--next 1] [--report-text <s>|--report-file <path>]\n\nLinux/macOS 终端投递（Herdr 优先，tmux 兼容）:\n  synapse-agent herdr-config --target <w1:p1>  ★设置 Herdr pane 并开启；tmux-config --target <session:window.pane>（如 %3 或 agent:0.0）保留兼容\n        herdr-config / tmux-config [--show|--clear] 查看/清除；--enable 0 只关开关。\n        herdr-config --verify 0 关闭标记验证：alternate-screen TUI（CodeBuddy/Claude）不回显注入文字，\n                           用 0 改为注入即 ACK，避免标记读不到导致 WAL 每 5 秒重投、同一条消息反复粘贴。\n        也可用环境变量 SYNAPSE_TERMINAL_BACKEND=herdr|tmux、SYNAPSE_TMUX_TARGET / SYNAPSE_TMUX_FORWARD=1 / SYNAPSE_TMUX_VERIFY=0 临时覆盖。\n  synapse-agent herdr-list / tmux-list                         # 列出当前后端所有 pane，找 TUI 目标\n  synapse-agent herdr-send / tmux-send --target <...> (--text <文字>|--file <文件>|--stdin) [--enter 1] [--verify 1]\n        向 pane 注入文字并回车；--verify 1 用正文里的 [Synapse #seq] 标记验证。\n  synapse-agent run --herdr <target|1|0>                       # 收件后注入配置的 TUI pane，成功才 ACK\n\n本地窗口桥（Windows）:\n  synapse-agent win-config --app <应用名> --conversation <特殊标题标记>\n        ★设置默认目标与会话，写入 config.json（如 win-config --app 豆包 --conversation “◆dou-win-133”）\n        win-config [--show|--clear] 查看/清除默认目标与会话。设置后 win-send/win-read/bridge/run --window 1 自动使用。\n        也可用环境变量 SYNAPSE_WINDOW_APP / SYNAPSE_WINDOW_CONVERSATION 临时覆盖。\n  synapse-agent win-list [--app <应用名>] [--match <标题子串>]\n  synapse-agent uia-dump [--app <应用名>]    # 输出 UIA 控件树，用于排查 composer/输入框定位\n        发现窗口。--app 豆包 会按进程名自动找到豆包窗口（推荐，无需手输标题）。\n  synapse-agent win-send (--app <应用名> | --title <子串>) (--text <文字> | --file <UTF-8文件> | --stdin) [--enter 1] [--verify 1] [--method click|paste|copy|both]\n        向目标窗口发送文字。--app 时自动发现进程与窗口；默认 click=点击输入框再粘贴（对 Electron 豆包最稳，支持中文）。\n        ★发代码 / patch 请用 --file <文件> 或 --stdin（type p.patch | ... --stdin）：整段读 UTF-8，绕开命令行 32767 字符上限与转义。\n        --text / --file / --stdin 三选一（同时给时按此优先级取非空）。\n  synapse-agent win-probe (--app <应用名> | --title <子串>)\n        只读体检：输出会话标题、顶部横幅匹配、侧栏候选、composer 焦点/矩形/长度；不点击、不粘贴。\n  synapse-agent win-raise (--app <应用名> | --title <子串>)\n        只把目标窗口切到前台（不注入文字）：验证前台锁、窗口被遮挡时先抬到最前再投递。\n  synapse-agent win-read (--app <应用名> | --title <子串>) [--diff] [--no-restore]\n        读取目标窗口文本；--diff 输出相对上次的新增行（用于提取“新消息”）。\n  synapse-agent win-bridge --title <子串> --mode in|out [--name <管道名>]\n        把窗口对接到本机消息总线：in=窗口新消息读入总线；out=总线消息写入窗口。\n\n本机消息总线:\n  synapse-agent bus-serve [--name <管道名>]\n        常驻监听命名管道，逐条打印收到的 JSON Lines 消息（供配置程序/agent 读取）。\n  synapse-agent bus-send (--text <文字> | --file <UTF-8文件> | --stdin) [--dir in|out] [--topic <t>] [--sender <s>] [--name <管道名>]\n        向本机消息总线投递一条消息。发长文本同样推荐 --file / --stdin。\n  synapse-agent bridge --title <子串> [--name <管道名>] [--poll 3] [--hub 1|0]\n        一站式桥接：窗口↔总线↔Hub（需已 init）。--hub 1 时窗口新消息会 publish 到 Hub。", env!("CARGO_PKG_VERSION"));
        return; }
    if argv.iter().any(|a| a == "--version" || a == "-V") { println!("{}", env!("CARGO_PKG_VERSION")); return; }
    let cfg = Cfg::from_args();
    if cfg.project.trim().is_empty() && command_requires_project(&cfg.cmd) { eprintln!("✗ 缺少 project：请用 --project <name>、环境变量 SYNAPSE_PROJECT，或先运行 init 写入 config.json；不会静默使用默认项目"); std::process::exit(2); }
    load_error_outbox(&cfg.dir); { std::panic::set_hook(Box::new(|info| { record_client_error("panic", info.to_string(), Some("rust panic hook".into())); })); }
    if matches!(cfg.cmd.as_str(), "run" | "ws") { if cfg.window_forward && cfg.tmux_forward { eprintln!("window_forward 与 tmux_forward 不能同时开启；Linux/macOS 用 --herdr <target> 或 --tmux <target>，Windows 用 --window 1"); std::process::exit(2); }
        if cfg.tmux_forward && cfg.tmux_target.trim().is_empty() { eprintln!("终端投递已开启但未配置目标：请用 --herdr <w1:p1> / --tmux <target>，或先运行 herdr-config --target <pane> / tmux-config --target <session:window.pane>"); std::process::exit(2); } }
    if !ops::endpoint_secure(&cfg.endpoint) { eprintln!("refuse plaintext http; use https（本地调试可用 localhost/127.0.0.1）"); std::process::exit(2); }
    fs::create_dir_all(&cfg.dir).ok();
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; let _ = fs::set_permissions(&cfg.dir, fs::Permissions::from_mode(0o700)); }
    init_proxy(&cfg.endpoint); let mut agent_builder = ureq::AgentBuilder::new().timeout(Duration::from_secs(40)).user_agent(concat!("synapse-agent/", env!("CARGO_PKG_VERSION"), " (rust)"));
    if let Some(p) = proxy_for(&host_of(&cfg.endpoint)) { match ureq::Proxy::new(&p.url) { Ok(up) => agent_builder = agent_builder.proxy(up), Err(e) => eprintln!("[proxy] ureq 代理配置失败（HTTP 改直连）：{e}"), }
    }
    let agent: Agent = agent_builder.build(); let base = cfg.endpoint.trim_end_matches('/').to_string(); let toks: Vec<String> = std::env::args().skip(2).collect();
    let mut args_map: HashMap<String, String> = HashMap::new(); let mut flags: std::collections::HashSet<String> = std::collections::HashSet::new(); { let mut i = 0;
        while i < toks.len() { let t = &toks[i];
            if t.starts_with("--") { let key = t.trim_start_matches("--").to_string();
                if i + 1 < toks.len() && !toks[i + 1].starts_with("--") { args_map.insert(key, toks[i + 1].clone()); i += 2; } else { flags.insert(key); i += 1; }
            } else { i += 1; } } }
    let _run_lock = if matches!(cfg.cmd.as_str(), "run" | "ws") { match acquire_run_lock(&cfg.dir) { Some(f) => Some(f), None => { eprintln!("✗ 已有另一个 synapse-agent 常驻/等待进程持有 {}/run.lock；本进程退出",
                          cfg.dir.display()); std::process::exit(3); } } } else { None };
    if matches!(cfg.cmd.as_str(), "run" | "ws") { if let Err(e) = verify_token_identity(&cfg, &agent, &base) { eprintln!("✗ {e}"); std::process::exit(4); }
        reconcile_active_task(&cfg, &agent, &base); }
    if matches!(cfg.cmd.as_str(), "run" | "ws") { match auto_upgrade_once(&cfg, &agent, &base, true) { Ok(v) => { if v["update"].as_bool() == Some(true) {
                    eprintln!("[auto-upgrade] 已准备升级重启"); } }
            Err(e) => eprintln!("[auto-upgrade] 启动检查失败，继续当前版本：{e}"), }
        spawn_auto_upgrade_watchdog(&cfg, &agent, &base); }
    refresh_discovery_on_start(&cfg, &agent, &base);
    match cfg.cmd.as_str() { "enroll" => { let agent_id = args_map.get("agent").or_else(|| args_map.get("agent-id"))
                .cloned().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| cfg.agent_id.clone()); let scopes = args_map.get("scopes").cloned().unwrap_or_default();
            let wait = args_map.get("wait").and_then(|v| v.parse::<u64>().ok()).unwrap_or(120); let explicit = args_map.get("token").cloned();
            let out = match ops::enroll(&agent, &base, &cfg.project, &agent_id, explicit.as_deref(), &scopes, wait) { Ok(v) => v,
                Err(e) => { eprintln!("enroll 失败：{e}"); std::process::exit(1); } };
            if out["ok"].as_bool() == Some(true) { let path = cfg.dir.join("config.json"); let old: Value = fs::read_to_string(&path).ok()
                    .and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!({})); let old_token = old["token"].as_str().unwrap_or("").trim().to_string();
                let force = args_map.get("force").map(|v| cfg_truthy(v)).unwrap_or(false) || flags.contains("force");
                let new_token = out["token"].as_str().unwrap_or("").to_string();
                if !old_token.is_empty() && old_token != new_token && !force { eprintln!("✗ 已有配置且 token 不同；确认轮换请加 --force 1（旧配置会先备份）"); } else { if path.exists() { let _ = backup_private_config(&path); }
                    let prof = crate::profile::detect(); let mut body = old.as_object().cloned().unwrap_or_default(); body.insert("endpoint".into(), json!(base));
                    body.insert("project".into(), json!(cfg.project)); body.insert("agent_id".into(), json!(out["agent_id"].as_str().unwrap_or(&agent_id)));
                    body.insert("token".into(), json!(new_token)); body.insert("role".into(), json!("agent")); body.insert("heartbeat_s".into(), prof["heartbeat_s"].clone());
                    body.insert("runtime".into(), prof["runtime"].clone()); body.insert("host".into(), prof["host"].clone());
                    body.insert("transport".into(), prof["transport"].clone());
                    if let Err(e) = write_private_json(&path, &Value::Object(body)) { eprintln!("✗ 写配置失败：{e}"); std::process::exit(1); } } }
            println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default()); return; }
        "autostart" | "service" => { let action = args_map.get("action").cloned().or_else(|| if flags.contains("enable") { Some("enable".into()) }
                             else if flags.contains("disable") { Some("disable".into()) } else { None }).unwrap_or_else(|| "status".into());
            match ops::autostart(&action, &cfg.dir, &cfg.agent_id) { Ok(v) => println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default()),
                Err(e) => { eprintln!("autostart 失败：{e}"); std::process::exit(1); } }
            return; }
        "disk" | "disk-clean" => { let action = args_map.get("action").cloned().unwrap_or_else(|| if cfg.cmd == "disk-clean" { "clean".into() } else { "status".into() });
            let recycle_flag = args_map.get("recycle").map(|v| cfg_truthy(v)).unwrap_or(false) || flags.contains("recycle");
            let mode = args_map.get("mode").cloned().unwrap_or_else(|| { if recycle_flag { "clean+recycle".into() } else { "clean".into() } });
            let min = args_map.get("min-free-gb").and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0); let dry = args_map.get("dry-run").map(|v| cfg_truthy(v)).unwrap_or(false)
                || flags.contains("dry-run"); let out = if action == "clean" || action == "recycle" || action == "purge" { ops::disk_clean(&mode, min, dry) } else {
                ops::disk_status() }; println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default()); return; }
        "init" => { if cfg.token.is_empty() { eprintln!("init 需要 --token"); std::process::exit(2); }
            let path = cfg.dir.join("config.json"); let force = args_map.get("force").map(|v| cfg_truthy(v)).unwrap_or(false) || flags.contains("force");
            if let Some(field) = init_template_field(&cfg.endpoint, &cfg.project, &cfg.agent_id, &cfg.token) { eprintln!("✗ 检测到 init 模板值（{field}）；拒绝覆盖配置。请填入真实 endpoint/project/agent/token。"); std::process::exit(2); }
            let old: Value = fs::read_to_string(&path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!({}));
            let old_token = old["token"].as_str().unwrap_or("").trim().to_string();
            if !old_token.is_empty() && old_token != cfg.token && !force { eprintln!("✗ 已存在 {} 的配置（token 与本次不同）；为避免误覆盖，需显式加 --force 1。", cfg.agent_id); eprintln!("  旧配置不会被改写；确认要轮换请重跑并加 --force 1（会先自动备份）。"); std::process::exit(2); }
            let backup = if path.exists() { match backup_private_config(&path) { Ok(p) => Some(p), Err(e) => { eprintln!("✗ 覆盖前备份失败，已中止：{e}"); std::process::exit(1); } }
            } else { None }; let prof = crate::profile::detect(); let hb = args_map.get("heartbeat").and_then(|s| s.parse::<u64>().ok())
                .or_else(|| prof["heartbeat_s"].as_u64()).unwrap_or(cfg.heartbeat_s); let mut body = old.as_object().cloned().unwrap_or_default();
            body.insert("endpoint".into(), json!(cfg.endpoint)); body.insert("project".into(), json!(cfg.project)); body.insert("agent_id".into(), json!(cfg.agent_id));
            body.insert("token".into(), json!(cfg.token)); body.insert("role".into(), json!(cfg.role)); body.insert("heartbeat_s".into(), json!(hb));
            body.insert("runtime".into(), prof["runtime"].clone()); body.insert("host".into(), prof["host"].clone());
            body.insert("transport".into(), prof["transport"].clone()); let body = Value::Object(body);
            if let Err(e) = write_private_json(&path, &body) { eprintln!("落盘配置失败：{e}"); std::process::exit(1); }
            println!("✓ 已初始化 project={} agent={}", cfg.project, cfg.agent_id); println!("  运行环境：{}/{}，默认传输 {}，心跳 {}s", prof["runtime"].as_str().unwrap_or("generic"),
                     prof["host"].as_str().unwrap_or("local"), prof["transport"].as_str().unwrap_or("ws"), hb);
            if let Some(p) = backup { println!("  覆盖前备份：{}（600）", p.display()); }
            println!("  配置：{}（600）", path.display()); return; }
        "restore" | "restore-config" => { let file = args_map.get("backup").cloned().map(PathBuf::from).or_else(|| { fs::read_dir(&cfg.dir).ok().into_iter().flatten().flatten()
                    .filter_map(|e| { let p = e.path(); let name = p.file_name()?.to_string_lossy().to_string(); name.starts_with("config.json.bak-").then_some(p) })
                    .max_by(|a, b| a.file_name().cmp(&b.file_name())) }); let Some(src) = file else { eprintln!("没有可恢复的 config.json.bak-* 备份"); std::process::exit(2); };
            let body: Value = fs::read_to_string(&src).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!({}));
            if body["token"].as_str().unwrap_or("").trim().is_empty() { eprintln!("✗ 备份没有 token：{}", src.display()); std::process::exit(2); }
            let path = cfg.dir.join("config.json");
            if path.exists() { match backup_private_config(&path) { Ok(p) => println!("  当前配置已备份：{}", p.display()), Err(e) => { eprintln!("✗ 恢复前备份失败，已中止：{e}"); std::process::exit(1); } } }
            if let Err(e) = write_private_json(&path, &body) { eprintln!("✗ 恢复失败：{e}"); std::process::exit(1); }
            println!("✓ 已恢复 {} -> {}", src.display(), path.display()); println!("  project={} agent={}", body["project"].as_str().unwrap_or("?"),
                     body["agent_id"].as_str().unwrap_or("?")); println!("  下一步：synapse-agent whoami  # 核 token 真身"); return; }
        "whoami" => { match admin_get(&cfg, &agent, &base, &format!("/p/{}/whoami", cfg.project)) {
                Ok(v) => println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default()), Err(e) => { eprintln!("whoami 失败：{e}"); std::process::exit(1); } }
            return; }
        "status" => { let since = cursor_get(&cfg.dir); let st: Value = fs::read_to_string(cfg.dir.join("run.state.json")).ok().and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_else(|| json!({})); let pid = st["pid"].as_u64(); let alive = pid.map(pid_alive); println!("{}", json!({
                "endpoint": cfg.endpoint, "project": cfg.project, "agent_id": cfg.agent_id, "cursor": since, "event_cursor": event_cursor_get(&cfg.dir), "event_cmd": cfg.event_cmd,
                "unacked": journal_load(&cfg.dir).len(), "connected": st["connected"].clone(), "transport": st["transport"].clone(), "last_hb_ok": st["last_hb_ok"].clone(),
                "last_hb_ms": st["last_hb_ms"].clone(), "last_msg_ms": st["last_msg_ms"].clone(), "queue": st["queue"].clone(), "pid": pid, "alive": alive,
                "stale": alive.map(|a| !a), "window_forward": cfg.window_forward, "window_app": cfg.window_app, "window_conversation": cfg.window_conversation,
                "tmux_forward": cfg.tmux_forward, "tmux_target": cfg.tmux_target, "config": cfg.dir.join("config.json").display().to_string(),
                "surface_retry": SurfaceRetryBook::load(&cfg.dir).summary(), })); return; }
        "retry-reset" => { let seq_arg = std::env::args().skip(1).collect::<Vec<_>>().windows(2).find(|w| w[0] == "--seq").and_then(|w| w[1].parse::<u64>().ok());
            let mut book = SurfaceRetryBook::load(&cfg.dir); let before = book.summary(); let n = book.reset(seq_arg);
            println!("{}", json!({"ok": true, "cleared": n, "seq": seq_arg, "before": before}));
            if n > 0 { eprintln!("[retry] 已清除 {n} 条投递重试记录；这些消息仍在 WAL，run 会重新尝试投递"); } else { eprintln!("[retry] 没有找到需要清除的投递重试记录"); }
            return; }
        "run" | "ws" => { let hb_only = std::env::var("SYNAPSE_HB_ONLY").or_else(|_| std::env::var("YANSHI_HB_ONLY")).map(|v| v == "1").unwrap_or(false);
            let force_poll = std::env::var("SYNAPSE_NO_WS").or_else(|_| std::env::var("YANSHI_NO_WS")).map(|v| v == "1").unwrap_or(false) || hb_only;
            if hb_only { eprintln!("SYNAPSE_HB_ONLY=1：纯心跳模式，不消费 inbox（消息留给对话回合的 wait）"); }
            if force_poll { if cfg.cmd == "ws" { eprintln!("SYNAPSE_NO_WS=1 与 ws 冲突"); std::process::exit(2); }
                eprintln!("SYNAPSE_NO_WS=1：强制轮询"); run_poll(&cfg, &agent, &base, None); return; }
            if cfg.cmd == "ws" { if run_ws(&cfg, &agent, &base) { return; }
                eprintln!("长连接建立失败；把子命令换成 run 可自动回退轮询并定时重试 WS"); std::process::exit(2); }
            loop { if run_ws(&cfg, &agent, &base) { return; }
                eprintln!("[run] 长连接不可用，回退轮询 {}s 后重试 WS", WS_RETRY_AFTER_POLL); run_poll(&cfg, &agent, &base, Some(Duration::from_secs(WS_RETRY_AFTER_POLL))); eprintln!("[run] 轮询窗口结束，重试 WS"); } }
        "wait" => { let timeout: u64 = std::env::var("SYNAPSE_WAIT").or_else(|_| std::env::var("YANSHI_WAIT")).ok().and_then(|s| s.parse().ok()).unwrap_or(0);
            let started = SystemTime::now();
            loop { if let Some(m) = poll_once(&cfg, &agent, &base, true) { println!("{}", serde_json::to_string(&m).unwrap_or_default());
                    if let Some(seq) = seq_of(&m) { if ack_message(&cfg, &agent, &base, seq, "done", &json!({"note": "wait 已收到"}), ack_required(&m)) {
                            cursor_set(&cfg.dir, seq); } }
                    return; }
                if timeout > 0 && started.elapsed().unwrap_or_default().as_secs() >= timeout { std::process::exit(3); }
                thread::sleep(Duration::from_secs(2)); } }
        "upgrade" => { let apply = args_map.get("apply").map(|v| v == "1").unwrap_or(false); let check_only = !apply;
            let platform_override = args_map.get("platform").cloned().unwrap_or_default(); let tags = upgrade_platform_tags(&platform_override);
            if tags.is_empty() { eprintln!("当前平台不支持客户端自升级（{} / {}）；请用安装脚本重装。", std::env::consts::OS, std::env::consts::ARCH); std::process::exit(7); }
            let m = admin_get_public(&agent, &base, "/sdk/manifest");
            match m { Ok(man) => { let latest = man["version"].as_str().unwrap_or("").to_string(); let mine = env!("CARGO_PKG_VERSION").to_string();
                    let chosen = find_manifest_binary(&man, &tags); let chosen = match chosen { Some(b) => b, None => {
                            let avail: Vec<&str> = man["binaries"].as_array().map(|bs| { bs.iter().filter_map(|b| b["platform"].as_str()).collect() }).unwrap_or_default();
                            eprintln!("manifest 没有当前平台的 binary（需要 {}；可用：{}）；拒绝升级", tags.join(" / "), avail.join(", ")); std::process::exit(2); } };
                    let platform = chosen["platform"].as_str().unwrap_or("").to_string(); let url = chosen["url"].as_str().unwrap_or("").to_string();
                    if !url.starts_with("/dl/") { eprintln!("manifest 的下载地址不是本站 /dl/：{url}；拒绝升级"); std::process::exit(2); }
                    let sha = chosen["sha256"].as_str().unwrap_or("").to_string();
                    if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) { eprintln!("manifest 缺少有效 sha256（长度须 64 且为 hex）；拒绝升级"); std::process::exit(3); }
                    let current = match std::env::current_exe() { Ok(p) => p, Err(e) => { eprintln!("取当前可执行文件路径失败：{e}"); std::process::exit(1); } };
                    let (cur_sha, _) = match sha256_file(&current.to_string_lossy()) { Ok(v) => v, Err(e) => { eprintln!("计算当前可执行文件 sha256 失败：{e}"); std::process::exit(1); } };
                    let decision = auto_upgrade_decision(&latest, &mine, &sha, &cur_sha);
                    if decision["update"].as_bool() != Some(true) { println!("{}", json!({"current": mine, "latest": latest, "update": false,
                                              "reason": decision["reason"].clone(), "sha256": cur_sha, "platforms": tags})); return; }
                    if check_only { println!("{}", json!({"current": mine, "latest": latest, "update": true, "reason": decision["reason"].clone(),
                                              "platform": platform, "url": url, "sha256": sha, "hint": "加 --apply 1 才会真正替换二进制"})); return; }
                    let tmp = format!("{}.new", current.display());
                    match admin_bytes_public(&agent, &base, &url) { Ok(b) => { if let Err(e) = fs::write(&tmp, &b) { eprintln!("写临时文件失败：{e}"); std::process::exit(1); }
                            let got = match sha256_file(&tmp) { Ok((h, _)) => h, Err(e) => { eprintln!("读临时文件失败：{e}"); let _ = fs::remove_file(&tmp); std::process::exit(4); } };
                            if got.to_lowercase() != sha.to_lowercase() { eprintln!("sha256 不匹配：期望 {sha}，实际 {got}；已放弃替换"); let _ = fs::remove_file(&tmp); std::process::exit(4); }
                            #[cfg(windows)]
                            { mark_upgrade_pending(&cfg, &mine, &latest, &platform); eprintln!("Windows 不能覆盖运行中的 exe；新版本已下载到：{tmp}"); eprintln!("请先停止所有 synapse-agent 进程，再用 install.ps1 覆盖安装，或手动替换该文件。"); std::process::exit(6); }
                            #[cfg(not(windows))]
                            { if let Err(e) = apply_upgrade_mode(&tmp, &current) { eprintln!("设置新二进制权限失败：{e}；已放弃替换（旧版本未动）"); let _ = fs::remove_file(&tmp); std::process::exit(5); }
                                match fs::rename(&tmp, &current) { Ok(_) => { if let Err(e) = ensure_executable(&current) { eprintln!("替换后补可执行位失败：{e}；新二进制已写入但可能无法启动"); std::process::exit(5); }
                                        mark_upgrade_pending(&cfg, &mine, &latest, &platform);
                                        println!("{}", json!({"ok": true, "from": mine, "to": latest, "platform": platform, "bytes": b.len()})) }
                                    Err(e) => { eprintln!("替换失败：{e}（可能需要写权限，或系统限制）"); std::process::exit(5); } } } }
                        Err(e) => { eprintln!("下载失败：{e}"); std::process::exit(1); } } }
                Err(e) => { eprintln!("取 manifest 失败：{e}"); std::process::exit(1); } }
            return; }
        "profile" => { let p = crate::profile::detect(); println!("{}", serde_json::to_string_pretty(&p).unwrap_or_default()); return; }
        "agents" => { match admin_get(&cfg, &agent, &base, &format!("/x/admin/p/{}/agents", cfg.project)) {
                Ok(v) => println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default()), Err(e) => { eprintln!("agents 失败：{e}"); std::process::exit(1); } }
            return; }
        "subs" => { let state = args_map.get("state").cloned().unwrap_or_default();
            let mine = flags.contains("mine") || args_map.get("mine").map(|v| cfg_truthy(v)).unwrap_or(false); let mut qs: Vec<String> = Vec::new();
            if !state.is_empty() { qs.push(format!("state={state}")); }
            if mine { qs.push("mine=1".into()); }
            let q = if qs.is_empty() { String::new() } else { format!("?{}", qs.join("&")) };
            match admin_get(&cfg, &agent, &base, &format!("/p/{}/submissions{}", cfg.project, q)) { Ok(v) => println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default()),
                Err(e) => { eprintln!("subs 失败：{e}"); std::process::exit(1); } }
            return; }
        "sub-withdraw" | "submission-withdraw" => { let sid = args_map.get("submission").or_else(|| args_map.get("sid")).cloned().unwrap_or_default().trim().to_string();
            if sid.is_empty() { eprintln!("sub-withdraw 需要 --submission <id>"); std::process::exit(2); }
            match admin_post(&cfg, &agent, &base, &format!("/p/{}/submissions/{}/withdraw", cfg.project, urlencode(&sid)), json!({})) {
                Ok(v) => println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default()), Err(e) => { eprintln!("sub-withdraw 失败：{e}"); std::process::exit(1); } }
            return; }
        "issue" => { let title = args_map.get("title").cloned().unwrap_or_default().trim().to_string();
            if title.is_empty() { eprintln!("issue 需要 --title <标题>"); std::process::exit(2); }
            let body = if let Some(path) = args_map.get("body-file") { match read_text_file(path) { Ok(v) => v, Err(e) => { eprintln!("读 body-file 失败：{e}"); std::process::exit(2); } }
            } else { args_map.get("body").cloned().unwrap_or_default() }; let priority = args_map.get("priority").cloned().unwrap_or_else(|| "normal".into());
            let labels = args_map.get("labels").cloned().unwrap_or_default(); let self_assign = flags.contains("self");
            match admin_post(&cfg, &agent, &base, &format!("/p/{}/issues", cfg.project), json!({ "title": title, "body": body, "priority": priority, "labels": labels,
                                     "self_assign": self_assign })) { Ok(v) => println!("{}", serde_json::to_string(&v).unwrap_or_default()),
                Err(e) => { eprintln!("issue 失败：{e}"); std::process::exit(1); } }
            return; }
        "issue-take" => { let issue_id = args_map.get("issue").or_else(|| args_map.get("issue-id")).cloned().unwrap_or_default().trim().to_string();
            if issue_id.is_empty() { eprintln!("issue-take 需要 --issue <id>"); std::process::exit(2); }
            match admin_post(&cfg, &agent, &base, &format!("/p/{}/issues/{}/take", cfg.project, urlencode(&issue_id)), json!({})) {
                Ok(v) => println!("{}", serde_json::to_string(&v).unwrap_or_default()), Err(e) => { eprintln!("issue-take 失败：{e}"); std::process::exit(1); } }
            return; }
        "issues" => { let status = args_map.get("status").cloned().unwrap_or_default();
            let limit = args_map.get("limit").and_then(|s| s.parse::<u64>().ok()).unwrap_or(100);
            let offset = args_map.get("offset").and_then(|s| s.parse::<u64>().ok()).unwrap_or(0); let q = format!("?status={}&limit={}&offset={}", urlencode(&status), limit, offset);
            match admin_get(&cfg, &agent, &base, &format!("/x/admin/p/{}/issues{}", cfg.project, q)) { Ok(v) => println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default()),
                Err(e) => { eprintln!("issues 失败：{e}"); std::process::exit(1); } }
            return; }
        "send" | "broadcast" => { let title = args_map.get("title").cloned().unwrap_or_default(); let body = args_map.get("body").cloned().unwrap_or_default();
            let ack = args_map.get("ack").map(|v| v == "1" || v == "true").unwrap_or(true); let path = if cfg.cmd == "send" {
                let to = args_map.get("to").cloned().unwrap_or_default();
                if to.is_empty() { eprintln!("send 需要 --to a,b"); std::process::exit(2); }
                format!("/x/admin/p/{}/send", cfg.project) } else { format!("/x/admin/p/{}/broadcast", cfg.project) };
            let mut req = json!({"title": if title.is_empty() { "(无标题)".to_string() } else { title }, "body": body, "kind": "task",
                                 "action_required": {"kind": "task", "ack_required": ack}});
            if cfg.cmd == "send" { let to = args_map.get("to").cloned().unwrap_or_default();
                req["to"] = json!(to.split(',').filter(|x| !x.trim().is_empty()).map(|x| x.trim().to_string()).collect::<Vec<_>>()); } else {
                req["broadcast_id"] = json!(format!("bc-{}", now_ms())); }
            match admin_post(&cfg, &agent, &base, &path, req) { Ok(v) => println!("{}", serde_json::to_string(&v).unwrap_or_default()),
                Err(e) => { eprintln!("{} 失败：{e}", cfg.cmd); std::process::exit(1); } }
            return; }
        "get" => { let sid = args_map.get("sid").cloned().or_else(|| std::env::args().nth(2)).unwrap_or_default();
            let out = args_map.get("out").cloned().unwrap_or_else(|| format!("{}.zip", sid));
            match admin_bytes(&cfg, &agent, &base, &format!("/p/{}/submissions/{}/bundle", cfg.project, sid)) { Ok(b) => {
                    if let Err(e) = fs::write(&out, &b) { eprintln!("写文件失败：{e}"); std::process::exit(1); }
                    println!("{}", json!({"ok": true, "file": out, "bytes": b.len()})); }
                Err(e) => { eprintln!("get 失败：{e}"); std::process::exit(1); } }
            return; }
        "peek" => { let n = poll_once(&cfg, &agent, &base, false).map(|_| 1).unwrap_or(0); println!("{{\"new\":{}}}", n); return; }
        "upload" => { let file = args_map.get("file").cloned().unwrap_or_default();
            if file.is_empty() { eprintln!("upload 需要 --file <path>"); std::process::exit(2); }
            match artifact_upload(&cfg, &agent, &base, &file) { Ok(v) => println!("{}", serde_json::to_string(&v).unwrap_or_default()),
                Err(e) => { eprintln!("upload 失败：{e}"); std::process::exit(1); } }
            return; }
        "claim-next" | "task-claim-next" => { match admin_post_retry(&cfg, &agent, &base, &format!("/p/{}/tasks/claim-next", cfg.project), json!({}), 3) { Ok(v) => {
                    if let Some(id) = v["task_id"].as_str() { let seq = v["task"]["seq"].as_u64().or_else(|| v["seq"].as_u64()).unwrap_or(0);
                        let title = v["task"]["title"].as_str().unwrap_or(""); active_task_set_id(&cfg, id, seq, title);
                        if let Some(cid) = v["claim_id"].as_str() { active_task_set_claim(&cfg, id, cid); } }
                    println!("{}", serde_json::to_string(&v).unwrap_or_default()); }
                Err(e) => { eprintln!("claim-next 失败：{e}"); std::process::exit(1); } }
            return; }
        "task-claim" => { let id = args_map.get("task").or_else(|| args_map.get("task-id")).cloned().unwrap_or_default();
            if id.trim().is_empty() { eprintln!("task-claim 需要 --task <id>"); std::process::exit(2); }
            match admin_post_retry(&cfg, &agent, &base, &format!("/p/{}/tasks/claim", cfg.project), json!({ "task_id": id }), 3) { Ok(v) => {
                    let claimed = v["task"]["task_id"].as_str().or_else(|| v["task_id"].as_str()).unwrap_or(&id);
                    let seq = v["task"]["seq"].as_u64().or_else(|| v["seq"].as_u64()).unwrap_or(0); let title = v["task"]["payload"]["title"].as_str()
                        .or_else(|| v["task"]["title"].as_str()).unwrap_or(""); active_task_set_id(&cfg, claimed, seq, title);
                    if let Some(cid) = v["claim_id"].as_str() { active_task_set_claim(&cfg, claimed, cid); }
                    println!("{}", serde_json::to_string(&v).unwrap_or_default()); }
                Err(e) => { eprintln!("task-claim 失败：{e}"); if e.contains("already_done") || e.contains("task_done") {
                        active_task_clear(&cfg, Some(&id)); let journal = Arc::new(Mutex::new(journal_load(&cfg.dir)));
                        dequeue_task_messages(&cfg.dir, &journal, &id, u64::MAX); eprintln!("[claim] 服务端已终态，已清理本地 active/queue，避免继续显示忙"); }
                    std::process::exit(1); } }
            return; }
        "task-release" => { let id = args_map.get("task").or_else(|| args_map.get("task-id")).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).unwrap_or_default();
            if id.trim().is_empty() { eprintln!("task-release 需要显式 --task <id>；不会从 active_task.json 推断（避免误关别的任务）。先用 tasks?mine=1 核对 task_id。"); std::process::exit(2); }
            let state = args_map.get("state").cloned().unwrap_or_else(|| "done".into());
            if !["done", "open", "blocked"].contains(&state.as_str()) { eprintln!("task-release --state 只能是 done|open|blocked"); std::process::exit(2); }
            let want_next = args_map.get("next").map(|v| cfg_truthy(v)).unwrap_or(false); let mut payload = json!({ "task_id": id, "state": state });
            if let Some(cid) = active_task_claim_id(&cfg, &id) { payload["claim_id"] = json!(cid); }
            if want_next { payload["want_next"] = json!(true); }
            if let Some(r) = inline_report(&args_map, state.as_str()) { payload["report"] = r; }
            if state == "blocked" { let reason = args_map.get("reason").or_else(|| args_map.get("blocked-reason")).map(|s| s.trim().to_string()).unwrap_or_default();
                if reason.is_empty() { eprintln!("提示：建议加 --reason <原因>（例如 prerequisite_unmerged），否则节点只能看到“未说明”。"); }
                let unblock = args_map.get("unblock-when").or_else(|| args_map.get("unblock_when")).map(|s| s.trim().to_string()).unwrap_or_default();
                if !reason.is_empty() { payload["reason"] = json!(reason); }
                if !unblock.is_empty() { payload["unblock_when"] = json!(unblock); } }
            match admin_post(&cfg, &agent, &base, &format!("/p/{}/tasks/release", cfg.project), payload) { Ok(v) => { if want_next {
                        if !apply_next_response(&cfg, &v, &id) { active_task_clear(&cfg, Some(&id)); } } else { active_task_clear(&cfg, Some(&id)); }
                    println!("{}", serde_json::to_string(&v).unwrap_or_default()); }
                Err(e) => { eprintln!("task-release 失败：{e}"); std::process::exit(1); } }
            return; }
        "task-fail" => { let id = args_map.get("task").or_else(|| args_map.get("task-id")).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
                .or_else(|| active_task_id(&cfg)).unwrap_or_default();
            if id.trim().is_empty() { eprintln!("task-fail 需要 --task <id>，或先 claim 写入 active_task.json"); std::process::exit(2); }
            let error = args_map.get("error").or_else(|| args_map.get("reason")).cloned().unwrap_or_else(|| "task_failed".into());
            let retryable = args_map.get("retryable").map(|s| s != "false" && s != "0").unwrap_or(true);
            let want_next = args_map.get("next").map(|v| cfg_truthy(v)).unwrap_or(false);
            let mut payload = json!({ "task_id": id, "error": error, "retryable": retryable });
            if want_next { payload["want_next"] = json!(true); }
            if let Some(r) = inline_report(&args_map, "failed") { payload["report"] = r; }
            match admin_post(&cfg, &agent, &base, &format!("/p/{}/tasks/fail", cfg.project), payload) { Ok(v) => { if want_next {
                        if !apply_next_response(&cfg, &v, &id) { active_task_clear(&cfg, Some(&id)); } } else { active_task_clear(&cfg, Some(&id)); }
                    println!("{}", serde_json::to_string(&v).unwrap_or_default()); }
                Err(e) => { eprintln!("task-fail 失败：{e}"); std::process::exit(1); } }
            return; }
        "submit" => { let kind = args_map.get("kind").cloned().unwrap_or_else(|| "patch".into()); let title = args_map.get("title").cloned().unwrap_or_default();
            let base_sha = args_map.get("base-sha").cloned(); let repo = args_map.get("repo").cloned(); let notes = args_map.get("notes").cloned().unwrap_or_default();
            let sid = args_map.get("sid").cloned(); let revision_of = args_map.get("revision-of").cloned();
            let want_next = args_map.get("next").map(|v| cfg_truthy(v)).unwrap_or(false); let task = args_map.get("task").or_else(|| args_map.get("task-id"))
                .map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).or_else(|| active_task_id(&cfg)); let checks: Value = args_map.get("checks")
                .and_then(|s| serde_json::from_str(s).ok()).unwrap_or_else(|| json!({})); let refs: Vec<Value> = toks.windows(2).filter(|w| w[0] == "--ref").map(|w| {
                    let parts: Vec<&str> = w[1].splitn(2, ':').collect(); json!({"sha256": parts[0], "name": parts.get(1).copied().unwrap_or("artifact")})
                }).collect(); let report = inline_report(&args_map, "done");
            match artifact_submit(&cfg, &agent, &base, &kind, &title, refs, base_sha.as_deref(), repo.as_deref(), checks, &notes, sid.as_deref(), task.as_deref(),
                                  revision_of.as_deref(), want_next, report) { Ok(v) => {
                    if want_next { apply_next_response(&cfg, &v, task.as_deref().unwrap_or("")); }
                    println!("{}", serde_json::to_string(&v).unwrap_or_default()); }
                Err(e) => { eprintln!("submit 失败：{e}"); std::process::exit(1); } }
            return; }
        "deliver" => { let mut files: Vec<String> = toks.windows(2).filter(|w| w[0] == "--file").map(|w| w[1].clone()).filter(|s| !s.trim().is_empty()).collect();
            if files.is_empty() { let file = args_map.get("file").cloned().unwrap_or_default();
                if !file.is_empty() { files.push(file); } }
            if files.is_empty() { eprintln!("deliver 需要 --file <path>（可重复传多个）"); std::process::exit(2); }
            let kind = args_map.get("kind").cloned().unwrap_or_else(|| "patch".into()); let title = args_map.get("title").cloned().unwrap_or_default();
            let base_sha = args_map.get("base-sha").cloned(); let repo = args_map.get("repo").cloned(); let notes = args_map.get("notes").cloned().unwrap_or_default();
            let sid = args_map.get("sid").cloned(); let revision_of = args_map.get("revision-of").cloned();
            let want_next = args_map.get("next").map(|v| cfg_truthy(v)).unwrap_or(true); let task = args_map.get("task").or_else(|| args_map.get("task-id"))
                .map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).or_else(|| active_task_id(&cfg)); let checks: Value = args_map.get("checks")
                .and_then(|s| serde_json::from_str(s).ok()).unwrap_or_else(|| json!({})); let mut refs = Vec::new(); let mut uploaded = Vec::new();
            let report = inline_report(&args_map, "done");
            for file in files { let up = match artifact_upload(&cfg, &agent, &base, &file) { Ok(v) => v, Err(e) => { eprintln!("deliver/upload 失败（{file}）：{e}"); std::process::exit(1); } };
                refs.push(up["ref"].clone()); uploaded.push(json!({ "file": file, "sha256": up["sha256"], "bytes": up["bytes"],
                    "name": up["ref"]["name"].clone() })); }
            let sub = match artifact_submit(&cfg, &agent, &base, &kind, &title, refs, base_sha.as_deref(), repo.as_deref(), checks, &notes, sid.as_deref(), task.as_deref(),
                                            revision_of.as_deref(), want_next, report) { Ok(v) => v, Err(e) => { eprintln!("deliver/submit 失败（文件已上传）：{e}"); std::process::exit(1); } };
            if want_next { apply_next_response(&cfg, &sub, task.as_deref().unwrap_or("")); }
            println!("{}", serde_json::to_string(&deliver_output(&uploaded, &sub)).unwrap_or_default()); return; }
        "tmux-config" | "tui-config" | "herdr-config" => { let cfg_path = cfg.dir.join("config.json"); let mut saved: Value = fs::read_to_string(&cfg_path)
                .ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_else(|| json!({})); let target = args_map.get("target").cloned()
                .or_else(|| args_map.get("tmux").cloned()).or_else(|| args_map.get("herdr").cloned()); let enable = args_map.get("enable").map(|v| cfg_truthy(v));
            let verify = args_map.get("verify").map(|v| cfg_truthy(v));
            if let Some(v) = verify { saved["tmux_verify"] = json!(v);
                if let Err(e) = write_private_json(&cfg_path, &saved) { eprintln!("{e}"); std::process::exit(1); }
                println!("{}", json!({ "ok": true, "op": "tmux-config-verify", "tmux_verify": v, "note": "alternate-screen TUI（CodeBuddy/Claude）用 0：注入即 ACK，避免标记读不到导致重投风暴", "config": cfg_path.to_string_lossy() }));
                return; }
            if let Some(t) = target { if t.trim().is_empty() { eprintln!("终端配置的 target 不能为空"); std::process::exit(2); }
                saved["tmux_target"] = json!(t); saved["tmux_forward"] = json!(enable.unwrap_or(true));
                if let Err(e) = write_private_json(&cfg_path, &saved) { eprintln!("{e}"); std::process::exit(1); }
                println!("{}", json!({ "ok": true, "op": "tmux-config-set", "tmux_target": t, "tmux_forward": saved["tmux_forward"], "config": cfg_path.to_string_lossy()
                })); } else if flags.contains("clear") { if let Some(o) = saved.as_object_mut() { o.remove("tmux_target"); o.remove("tmux_forward"); o.remove("tmux_verify"); }
                if let Err(e) = write_private_json(&cfg_path, &saved) { eprintln!("{e}"); std::process::exit(1); }
                println!("{}", json!({"ok": true, "op": "tmux-config-clear"})); } else if let Some(en) = enable { saved["tmux_forward"] = json!(en);
                if let Err(e) = write_private_json(&cfg_path, &saved) { eprintln!("{e}"); std::process::exit(1); }
                println!("{}", json!({ "ok": true, "op": "tmux-config-enable", "tmux_forward": en,
                    "tmux_target": saved["tmux_target"].clone(), "config": cfg_path.to_string_lossy() })); } else { println!("{}", json!({ "op": "tmux-config-show",
                    "tmux_target": saved["tmux_target"].as_str().unwrap_or(""), "tmux_forward": saved["tmux_forward"].as_bool().unwrap_or(false),
                    "tmux_verify": saved["tmux_verify"].as_bool().unwrap_or(true), "from_env_target": std::env::var("SYNAPSE_TMUX_TARGET").unwrap_or_default(),
                    "from_env_forward": std::env::var("SYNAPSE_TMUX_FORWARD").unwrap_or_default(), "config": cfg_path.to_string_lossy() })); }
            return; }
        "tmux-list" | "herdr-list" => { match terminal::list_panes() { Ok(panes) => { let arr: Vec<Value> = panes.iter().map(|p| json!({ "target": p.target, "pane_id": p.pane_id,
                        "command": p.command, "path": p.path, "agent_status": p.status })).collect(); println!("{}", serde_json::to_string_pretty(&json!({
                        "count": arr.len(), "panes": arr })).unwrap_or_default()); }
                Err(e) => { eprintln!("pane 列表失败（{}）：{e}", terminal::backend_label(&cfg.tmux_target)); std::process::exit(1); } }
            return; }
        "tmux-send" | "herdr-send" => { let target = args_map.get("target").cloned().or_else(|| args_map.get("tmux").cloned()).or_else(|| args_map.get("herdr").cloned()).unwrap_or_else(|| cfg.tmux_target.clone());
            let text = resolve_send_text(&args_map, &flags);
            if text.is_empty() { eprintln!("pane 发送需要正文：--text <文字> 或 --file <文件> 或 --stdin；目标用 --target <pane> 或 herdr-config / tmux-config 设置"); std::process::exit(2); }
            let enter = args_map.get("enter").map(|v| cfg_truthy(v)).unwrap_or(true); let verify = args_map.get("verify").map(|v| cfg_truthy(v)).unwrap_or(false);
            let pane = match terminal::resolve_pane(&target) { Ok(p) => p, Err(e) => { eprintln!("pane 发送目标无效：{e}"); std::process::exit(1); } }; let result = if verify {
                let marker = message_marker(&text).map(|s| s.to_string()).unwrap_or_else(|| text.lines().next().unwrap_or("").chars().take(80).collect());
                terminal::deliver(&target, &text, &marker, enter) } else { terminal::send_text(&target, &text, enter).map(|_| true) };
            match result { Ok(verified) => { println!("{}", serde_json::to_string_pretty(&json!({ "ok": verified, "target": target, "pane_id": pane.pane_id,
                        "command": pane.command, "verified": verified })).unwrap_or_default());
                    if !verified { std::process::exit(1); } }
                Err(e) => { eprintln!("pane 发送失败：{e}"); std::process::exit(1); } }
            return; }
        "win-config" => { let cfg_path = cfg.dir.join("config.json"); let mut saved: Value = fs::read_to_string(&cfg_path)
                .ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_else(|| json!({})); let show = flags.contains("show"); let clear = flags.contains("clear");
            let app_arg = args_map.get("app").cloned(); let conversation_arg = args_map.get("conversation").cloned().or_else(|| args_map.get("window-conversation").cloned());
            let mut changed = false;
            if let Some(app) = app_arg { saved["window_app"] = json!(app); changed = true; }
            if let Some(conversation) = conversation_arg { saved["window_conversation"] = json!(conversation); changed = true; }
            if changed { if fs::write(&cfg_path, serde_json::to_string_pretty(&saved).unwrap_or_default()).is_err() { eprintln!("写入配置失败：{cfg_path:?}"); std::process::exit(1); }
                println!("{}", json!({ "ok": true, "op": "win-config-set", "window_app": saved["window_app"].as_str().unwrap_or(""),
                    "window_conversation": saved["window_conversation"].as_str().unwrap_or(""), "config": cfg_path.to_string_lossy() })); } else if clear {
                if let Some(o) = saved.as_object_mut() { o.remove("window_app"); o.remove("window_conversation"); }
                let _ = fs::write(&cfg_path, serde_json::to_string_pretty(&saved).unwrap_or_default());
                println!("{}", json!({"ok": true, "op": "win-config-clear"})); } else { println!("{}", json!({ "op": "win-config-show",
                    "window_app": saved["window_app"].as_str().unwrap_or(""), "window_conversation": saved["window_conversation"].as_str().unwrap_or(""),
                    "config": cfg_path.to_string_lossy(), "from_env": std::env::var("SYNAPSE_WINDOW_APP").unwrap_or_default(),
                    "from_env_app": std::env::var("SYNAPSE_WINDOW_APP").unwrap_or_default(), "from_env_conversation": std::env::var("SYNAPSE_WINDOW_CONVERSATION").unwrap_or_default() })); let _ = show; }
            return; }
        "win-list" => { let pat = args_map.get("match").cloned().unwrap_or_default();
            if let Some(app) = args_map.get("app") { match winmsg::find_app_window(app) { Ok(w) => println!("{}", serde_json::to_string_pretty(&json!({
                        "count": 1, "windows": [{"hwnd": w.hwnd, "title": w.title, "visible": w.visible}] })).unwrap_or_default()),
                    Err(e) => { eprintln!("win-list --app 失败：{e}"); std::process::exit(1); } }
                return; }
            match winmsg::list_windows(&pat) { Ok(ws) => { let arr: Vec<Value> = ws.iter().map(|w| json!({ "hwnd": w.hwnd, "title": w.title, "visible": w.visible
                    })).collect(); println!("{}", serde_json::to_string_pretty(&json!({ "count": arr.len(), "windows": arr })).unwrap_or_default()); }
                Err(e) => { eprintln!("win-list 失败：{e}"); std::process::exit(1); } }
            return; }
        "win-raise" => { let app = args_map.get("app").cloned().unwrap_or_default(); let title = args_map.get("title").cloned().unwrap_or_default();
            let w = match resolve_target(&app, &title, &cfg.window_app) { Ok(w) => w, Err(e) => { eprintln!("{e}"); std::process::exit(1); } };
            let before = winmsg::foreground_hwnd();
            match winmsg::activate_window(w.hwnd) { Ok(()) => { let after = winmsg::foreground_hwnd(); println!("{}", serde_json::to_string_pretty(&json!({
                        "hwnd": w.hwnd, "title": w.title, "foreground_before": before, "foreground_after": after, "activated": after == w.hwnd })).unwrap_or_default()); }
                Err(e) => { eprintln!("win-raise 失败：{e}"); std::process::exit(1); } }
            return; }
        "uia-dump" => { let app = args_map.get("app").cloned().unwrap_or_default(); let title = args_map.get("title").cloned().unwrap_or_default();
            let w = match resolve_target(&app, &title, &cfg.window_app) { Ok(w) => w, Err(e) => { eprintln!("{e}"); std::process::exit(1); } };
            println!("{}", serde_json::to_string_pretty(&json!({ "hwnd": w.hwnd, "title": w.title, "elements": winmsg::dump_uia(w.hwnd) })).unwrap_or_default());
            return; }
        "win-probe" => { let app = args_map.get("app").cloned().unwrap_or_default(); let title = args_map.get("title").cloned().unwrap_or_default();
            let conv = args_map.get("conversation").cloned().or_else(|| args_map.get("window-conversation").cloned()).unwrap_or_else(|| cfg.window_conversation.clone());
            let w = match resolve_target(&app, &title, &cfg.window_app) { Ok(w) => w, Err(e) => { eprintln!("{e}"); std::process::exit(1); } };
            let foreground = winmsg::foreground_hwnd(); println!("{}", serde_json::to_string_pretty(&json!({ "hwnd": w.hwnd, "title": w.title,
                "foreground": foreground, "window_forward": cfg.window_forward, "window_app": cfg.window_app, "window_conversation": conv, "probe": winmsg::probe(w.hwnd, &conv),
            })).unwrap_or_default()); return; }
        "uia-text" => { let app = args_map.get("app").cloned().unwrap_or_default(); let title = args_map.get("title").cloned().unwrap_or_default();
            let w = match resolve_target(&app, &title, &cfg.window_app) { Ok(w) => w, Err(e) => { eprintln!("{e}"); std::process::exit(1); } };
            let doc = winmsg::document_text(w.hwnd).unwrap_or_default(); let comp = winmsg::composer_text(w.hwnd).unwrap_or_default();
            let needle = args_map.get("needle").cloned().unwrap_or_default(); println!("{}", serde_json::to_string_pretty(&json!({
                "hwnd": w.hwnd, "title": w.title, "document_len": doc.chars().count(), "composer_len": comp.chars().count(), "needle": needle,
                "needle_in_document": if needle.is_empty() { 0 } else { doc.matches(&needle).count() }, "needle_in_composer": if needle.is_empty() { 0 } else { comp.matches(&needle).count() },
                "document_head": doc.chars().take(200).collect::<String>(), "document_tail": doc.chars().rev().take(200).collect::<String>().chars().rev().collect::<String>(),
            })).unwrap_or_default()); return; }
        "win-send" => { let app = args_map.get("app").cloned().unwrap_or_default(); let title = args_map.get("title").cloned().unwrap_or_default();
            let text = resolve_send_text(&args_map, &flags);
            if text.is_empty() { eprintln!("win-send 需要正文：--text <文字> 或 --file <文件> 或 --stdin（管道输入）；目标用 --app <应用名> 指定，或先 win-config --app 豆包 设默认"); std::process::exit(2); }
            let enter = args_map.get("enter").map(|v| v == "1" || v == "true").unwrap_or(true);
            let method = args_map.get("method").cloned().unwrap_or_else(|| "click".into());
            let verify = args_map.get("verify").map(|v| v == "1" || v == "true").unwrap_or(false);
            let click_x = args_map.get("click-x").and_then(|s| s.parse().ok()).unwrap_or(0.53);
            let click_y = args_map.get("click-y").and_then(|s| s.parse().ok()).unwrap_or(0.83); let w = match resolve_target(&app, &title, &cfg.window_app) {
                Ok(w) => w, Err(e) => { eprintln!("{e}"); std::process::exit(1); } }; let send_app = window_send_app(&app, &title, &w.title);
            let use_configured_conversation = (app.is_empty() && title.is_empty()) || (!cfg.window_app.is_empty() && app == cfg.window_app);
            if use_configured_conversation && !cfg.window_conversation.trim().is_empty() {
                if let Err(e) = winmsg::ensure_conversation_for(w.hwnd, &cfg.window_conversation, &send_app) { eprintln!("win-send 目标会话切换失败：{}：{e}", cfg.window_conversation);
                    std::process::exit(1); } }
            let mut results = json!({}); let mut any_ok = false;
            if verify { match winmsg::send_text_click_paste_checked_for(w.hwnd, &send_app, &text, enter, click_x, click_y) {
                    Ok(v) => { results["checked"] = json!({"ok": true, "verified": v}); any_ok = true; }
                    Err(e) => results["checked"] = json!({"ok": false, "error": e}), } } else if method == "click" || method.is_empty() || method == "both" {
                match winmsg::send_text_click_paste_for(w.hwnd, &send_app, &text, enter, click_x, click_y) {
                    Ok(_) => { results["click-paste"] = json!({"ok": true}); any_ok = true; }
                    Err(e) => results["click-paste"] = json!({"ok": false, "error": e}), } }
            if method == "paste" || method == "both" { match winmsg::send_text_paste(w.hwnd, &text, enter) {
                    Ok(_) => { results["paste"] = json!({"ok": true}); any_ok = true; }
                    Err(e) => results["paste"] = json!({"ok": false, "error": e}), } }
            if method == "copy" || method == "both" { match winmsg::send_text_copydata(w.hwnd, &text, 2000) {
                    Ok(r) => { results["copydata"] = json!({"ok": true, "result": r}); any_ok = true; }
                    Err(e) => results["copydata"] = json!({"ok": false, "error": e}), } }
            println!("{}", json!({ "module": "winmsg", "op": "send", "title": w.title, "hwnd": w.hwnd, "method": method, "results": results,
                "window_conversation": cfg.window_conversation, "ok": any_ok }));
            if !any_ok { std::process::exit(1); }
            return; }
        "win-read" => { let app = args_map.get("app").cloned().unwrap_or_default(); let title = args_map.get("title").cloned().unwrap_or_default();
            let diff = flags.contains("diff") || args_map.get("diff").map(|v| v == "1" || v == "true").unwrap_or(false);
            let restore = !(flags.contains("no-restore") || args_map.get("no-restore").map(|v| v == "1" || v == "true").unwrap_or(false));
            let w = match resolve_target(&app, &title, &cfg.window_app) { Ok(w) => w, Err(e) => { eprintln!("{e}"); std::process::exit(1); } };
            let text = match winmsg::read_window_text(w.hwnd, restore) { Ok(t) => t, Err(e) => { eprintln!("win-read 失败：{e}"); std::process::exit(1); } };
            if diff { let state_path = cfg.dir.join(format!("window_{}.txt", w.hwnd)); let old = fs::read_to_string(&state_path).unwrap_or_default();
                let fresh = winmsg::diff_new_lines(&old, &text, true); let _ = fs::write(&state_path, &text); println!("{}", json!({
                    "module": "winmsg", "op": "read-diff", "title": w.title, "new_count": fresh.len(), "new_lines": fresh })); } else { println!("{}", json!({
                    "module": "winmsg", "op": "read", "title": w.title, "text": text })); }
            return; }
        "bus-serve" => { let name = args_map.get("name").cloned().unwrap_or_else(|| localbus::endpoint_name(&cfg.dir, &cfg.agent_id));
            if let Err(e) = localbus::serve(&name, |v| { println!("{}", serde_json::to_string(&v).unwrap_or_default());
                Some(json!({"ok": true, "echo": v["id"].clone()}).to_string()) }) { eprintln!("bus-serve 失败：{e}"); std::process::exit(1); }
            return; }
        "bus-send" => { let text = resolve_send_text(&args_map, &flags);
            if text.is_empty() { eprintln!("bus-send 需要正文：--text <文字> 或 --file <文件> 或 --stdin"); std::process::exit(2); }
            let dir = args_map.get("dir").cloned().unwrap_or_else(|| "out".into());
            let topic = args_map.get("topic").cloned().unwrap_or_else(|| "announce".into());
            let sender = args_map.get("sender").cloned().unwrap_or_else(|| cfg.agent_id.clone()); let name = args_map.get("name").cloned()
                .unwrap_or_else(|| localbus::endpoint_name(&cfg.dir, &cfg.agent_id)); let msg = localbus::make_msg(&dir, &sender, &topic, &text, json!({}));
            match localbus::send_one(&name, &msg, true) { Ok(reply) => println!("{}", json!({ "module": "localbus", "op": "send", "endpoint": name,
                    "ok": true, "reply": reply })), Err(e) => { eprintln!("bus-send 失败：{e}"); std::process::exit(1); } }
            return; }
        "bridge" => { let app = args_map.get("app").cloned().unwrap_or_default(); let title = args_map.get("title").cloned().unwrap_or_default();
            let name = args_map.get("name").cloned().unwrap_or_else(|| localbus::endpoint_name(&cfg.dir, &cfg.agent_id));
            let poll_ms: u64 = args_map.get("poll").and_then(|s| s.parse().ok()).unwrap_or(3);
            let to_hub = args_map.get("hub").map(|v| v == "1" || v == "true").unwrap_or(true); let w = match resolve_target(&app, &title, &cfg.window_app) {
                Ok(w) => w, Err(e) => { eprintln!("{e}"); std::process::exit(1); } }; println!("{}", json!({
                "module": "bridge", "status": "starting", "title": w.title, "hwnd": w.hwnd, "endpoint": name, "to_hub": to_hub }));
            let conv2 = if app.is_empty() || app == cfg.window_app { cfg.window_conversation.clone() } else { String::new() };
            let send_app = window_send_app(&app, &title, &w.title); { let (name2, w2, send_app2, cfg2, agent2, base2, to_hub2) = (
                    name.clone(), w.hwnd, send_app, cfg.clone_lite(), agent.clone(), base.clone(), to_hub,); thread::spawn(move || { let _ = localbus::serve(&name2, move |v| {
                        let text = v["text"].as_str().unwrap_or("").to_string(); let dir = v["dir"].as_str().unwrap_or("in").to_string();
                        println!("{}", json!({ "module": "bridge", "from": "bus", "dir": dir, "sender": v["sender"], "text": text }));
                        if dir == "out" { if !conv2.trim().is_empty() { if let Err(e) = winmsg::ensure_conversation_for(w2, &conv2, &send_app2) { eprintln!("[bridge] 目标会话切换失败，拒绝写入窗口：{e}");
                                    return Some(json!({"ok": false, "error": e}).to_string()); } }
                            if let Err(e) = winmsg::send_text_click_paste_for(w2, &send_app2, &text, false, 0.53, 0.83) { eprintln!("[bridge] 写入窗口失败：{e}"); } }
                        if to_hub2 && dir == "in" { if let Err(e) = publish_to_hub(&cfg2, &agent2, &base2,
                                v["topic"].as_str().unwrap_or("announce"), &text, json!({}),) { eprintln!("[bridge] 上报 Hub 失败：{e}"); } }
                        Some(json!({"ok": true}).to_string()) }); }); }
            let state_path = cfg.dir.join(format!("window_{}.txt", w.hwnd)); let mut prev = fs::read_to_string(&state_path).unwrap_or_default();
            loop { thread::sleep(Duration::from_secs(poll_ms));
                match winmsg::read_window_text(w.hwnd, true) { Ok(cur) => { let fresh = winmsg::diff_new_lines(&prev, &cur, true);
                        if !fresh.is_empty() { let _ = fs::write(&state_path, &cur);
                            for line in &fresh { let msg = localbus::make_msg("in", &w.title, "announce", line, json!({})); println!("{}", json!({
                                    "module": "bridge", "from": "window", "text": line })); let _ = localbus::send_one(&name, &msg, false); }
                            if to_hub { let batch = fresh.join("\n");
                                if let Err(e) = publish_to_hub(&cfg, &agent, &base, "announce", &batch, json!({"lines": fresh.len()})) { eprintln!("[bridge] 上报 Hub 失败：{e}"); } } }
                        prev = cur; }
                    Err(e) => eprintln!("[bridge] 读取窗口失败：{e}"), } } }
        _ => {} }
    run_poll(&cfg, &agent, &base, None); }
fn admin_get_public(agent: &Agent, base: &str, path: &str) -> Result<Value, String> { agent.get(&format!("{}{}", base, path)).call().map_err(|e| format!("{e}"))
        .and_then(|r| r.into_json::<Value>().map_err(|e| format!("{e}"))) }
fn admin_bytes_public(agent: &Agent, base: &str, path: &str) -> Result<Vec<u8>, String> {
    let r = agent.get(&format!("{}{}", base, path)).call().map_err(|e| format!("{e}"))?; let mut buf: Vec<u8> = Vec::new();
    r.into_reader().read_to_end(&mut buf).map_err(|e| format!("{e}"))?; Ok(buf) }
const AUTO_UPGRADE_STATE_FILE: &str = "auto-upgrade.json";
const AUTO_UPGRADE_CHECK_MS: u64 = 30 * 60 * 1000;
const AUTO_UPGRADE_MANIFEST_TIMEOUT: Duration = Duration::from_secs(15);
const AUTO_UPGRADE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);
const AUTO_UPGRADE_MAX_BYTES: usize = 256 * 1024 * 1024;
fn auto_upgrade_get_json(agent: &Agent, base: &str, path: &str) -> Result<Value, String> { agent.get(&format!("{}{}", base, path)).timeout(AUTO_UPGRADE_MANIFEST_TIMEOUT)
        .call().map_err(|e| format!("{e}")).and_then(|r| r.into_json::<Value>().map_err(|e| format!("{e}"))) }
fn auto_upgrade_bytes(agent: &Agent, base: &str, path: &str) -> Result<Vec<u8>, String> { let r = agent.get(&format!("{}{}", base, path))
        .timeout(AUTO_UPGRADE_DOWNLOAD_TIMEOUT).call().map_err(|e| format!("{e}"))?; let mut buf: Vec<u8> = Vec::new();
    r.into_reader().take(AUTO_UPGRADE_MAX_BYTES as u64 + 1).read_to_end(&mut buf).map_err(|e| format!("{e}"))?;
    if buf.len() > AUTO_UPGRADE_MAX_BYTES { return Err(format!("下载包超过上限 {} 字节", AUTO_UPGRADE_MAX_BYTES)); }
    Ok(buf) }
fn auto_upgrade_enabled() -> bool { for k in ["SYNAPSE_NO_AUTO_UPGRADE", "YANSHI_NO_AUTO_UPGRADE"] { if std::env::var(k).ok().map(|v| cfg_truthy(&v)).unwrap_or(false) { return false; } }
    for k in ["SYNAPSE_AUTO_UPGRADE", "YANSHI_AUTO_UPGRADE"] { if std::env::var(k).ok().map(|v| cfg_falsey(&v)).unwrap_or(false) { return false; } }
    true }
fn auto_upgrade_state_path(cfg: &Cfg) -> PathBuf { cfg.dir.join(AUTO_UPGRADE_STATE_FILE) }
fn auto_upgrade_due(cfg: &Cfg) -> bool { if std::env::var("SYNAPSE_FORCE_UPGRADE").ok().map(|v| cfg_truthy(&v)).unwrap_or(false)
    { return true; }
    let st = read_json_file(&auto_upgrade_state_path(cfg)); let last = st["last_check_ms"].as_u64().unwrap_or(0);
    last == 0 || (now_ms() as u64).saturating_sub(last) >= AUTO_UPGRADE_CHECK_MS }
fn auto_upgrade_record(cfg: &Cfg, patch: Value) { let path = auto_upgrade_state_path(cfg);
    let mut st = read_json_file(&path);
    if !st.is_object() { st = json!({}); }
    if let (Some(dst), Some(src)) = (st.as_object_mut(), patch.as_object()) { for (k, v) in src { dst.insert(k.clone(), v.clone()); } }
    st["updated_at"] = json!(now_ms()); atomic_write(&path, serde_json::to_vec_pretty(&st).unwrap_or_default().as_slice()); }
fn parse_version(v: &str) -> Option<Vec<u64>> { let mut out = Vec::new();
    let base = v.trim().trim_start_matches('v'); let base = base.split(['-', '+']).next().unwrap_or(base);
    for part in base.split('.') { let digits: String = part.chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() { return None; }
        out.push(digits.parse::<u64>().ok()?); }
    while out.len() > 1 && out.last() == Some(&0) { out.pop(); }
    if out.is_empty() { None } else { Some(out) } }
fn version_cmp(latest: &str, mine: &str) -> Option<std::cmp::Ordering> { Some(parse_version(latest)?.cmp(&parse_version(mine)?)) }
#[cfg(test)]
fn version_gt(latest: &str, mine: &str) -> bool { matches!(version_cmp(latest, mine), Some(std::cmp::Ordering::Greater)) }
fn auto_upgrade_decision(latest: &str, mine: &str, manifest_sha: &str, current_sha: &str) -> Value { match version_cmp(latest, mine) { Some(std::cmp::Ordering::Greater) => {
            json!({"update": true, "reason": "version"}) }
        Some(std::cmp::Ordering::Equal) => { if manifest_sha.eq_ignore_ascii_case(current_sha) { json!({"update": false, "reason": "same_version_same_hash"}) } else {
                json!({"update": true, "reason": "same_version_new_hash"}) } }
        Some(std::cmp::Ordering::Less) => { json!({"update": false, "reason": "server_older"}) }
        None => json!({"update": false, "reason": "unparsable_version"}), } }
fn auto_task_name(agent_id: &str) -> String { let clean: String = agent_id.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' }).collect();
    format!("synapse-agent-{}", if clean.is_empty() { "default".to_string() } else { clean }) }
fn strip_token_args(raw: Vec<String>) -> Vec<String> { let mut out = Vec::new();
    let mut skip = false;
    for a in raw { if skip { skip = false; continue; }
        if a == "--token" { skip = true; continue; }
        if a.starts_with("--token=") { continue; }
        out.push(a); }
    out }
fn auto_restart_args() -> Vec<String> { strip_token_args(std::env::args().skip(1).collect()) }
fn auto_upgrade_safe(cfg: &Cfg) -> bool { journal_load(&cfg.dir).is_empty() }
fn auto_upgrade_step(cfg: &Cfg, agent: &Agent, base: &str, allow_busy: bool) -> Result<Value, String> { let now = now_ms() as u64;
    auto_upgrade_record(cfg, json!({"last_check_ms": now, "last_error": null}));
    if !allow_busy && !auto_upgrade_safe(cfg) { return Ok(json!({"checked": true, "update": false, "deferred": "busy"})); }
    let tags = upgrade_platform_tags("");
    if tags.is_empty() { return Err(format!("当前平台不支持自动升级（{} / {}）", std::env::consts::OS, std::env::consts::ARCH)); }
    let man = auto_upgrade_get_json(agent, base, "/sdk/manifest")?; let latest = man["version"].as_str().unwrap_or("").trim().to_string();
    if latest.is_empty() { return Err("/sdk/manifest 缺少 version".into()); }
    let mine = env!("CARGO_PKG_VERSION").to_string(); let chosen = find_manifest_binary(&man, &tags).ok_or_else(|| format!("manifest 没有当前平台包（需要 {}）", tags.join(" / ")))?;
    let platform = chosen["platform"].as_str().unwrap_or("").to_string(); let url = chosen["url"].as_str().unwrap_or("").to_string();
    if !url.starts_with("/dl/") { return Err(format!("manifest 下载地址不是本站 /dl/：{url}")); }
    let sha = chosen["sha256"].as_str().unwrap_or("").trim().to_string();
    if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) { return Err("manifest 缺少有效 sha256（长度须 64 且为 hex）".into()); }
    let current = std::env::current_exe().map_err(|e| format!("取当前可执行文件路径失败：{e}"))?; let current_text = current.to_string_lossy().to_string();
    let (cur_sha, _) = sha256_file(&current_text)?; let decision = auto_upgrade_decision(&latest, &mine, &sha, &cur_sha);
    if decision["update"].as_bool() != Some(true) { return Ok(json!({ "checked": true, "update": false, "current": mine, "latest": latest,
            "sha256": cur_sha, "reason": decision["reason"].clone(), })); }
    if !allow_busy && !auto_upgrade_safe(cfg) { return Ok(json!({"checked": true, "update": false, "deferred": "busy"})); }
    let tmp = format!("{}.new", current_text); let bytes = auto_upgrade_bytes(agent, base, &url)?;
    if let Err(e) = fs::write(&tmp, &bytes) { let _ = fs::remove_file(&tmp); return Err(format!("写新二进制失败：{e}")); }
    let got = match sha256_file(&tmp) { Ok((h, _)) => h, Err(e) => { let _ = fs::remove_file(&tmp); return Err(format!("读新二进制失败：{e}")); } };
    if !got.eq_ignore_ascii_case(&sha) { let _ = fs::remove_file(&tmp); return Err(format!("新二进制 sha256 不匹配：期望 {sha}，实际 {got}")); }
    #[cfg(unix)]
    { if let Err(e) = apply_upgrade_mode(&tmp, &current) { let _ = fs::remove_file(&tmp); return Err(format!("设置新二进制权限失败：{e}")); }
        if let Err(e) = fs::rename(&tmp, &current) { let _ = fs::remove_file(&tmp); return Err(format!("替换二进制失败：{e}")); }
        let _ = ensure_executable(&current); mark_upgrade_pending(cfg, &mine, &latest, &platform); eprintln!("[auto-upgrade] {} -> {}（{}），exec 原参数重启", mine, latest, platform);
        use std::os::unix::process::CommandExt; let err = std::process::Command::new(&current).args(auto_restart_args()).exec(); eprintln!("[auto-upgrade] exec 失败：{err}；交给 supervisor 拉起"); std::process::exit(75);
    }
    #[cfg(windows)]
    { use std::os::windows::process::CommandExt; let state_dir = fs::canonicalize(&cfg.dir).unwrap_or_else(|_| cfg.dir.clone()); let state_path = state_dir.join("upgrade-restart.json");
        let script_path = state_dir.join("upgrade-restart.ps1"); let log_path = state_dir.join("upgrade-restart.log"); let state = json!({ "pid": std::process::id(), "target": current_text,
            "new": tmp, "args": auto_restart_args(), "task": auto_task_name(&cfg.agent_id), "log": log_path.to_string_lossy(), "from": mine,
            "to": latest, "platform": platform, "sha256": sha, }); atomic_write(&state_path, serde_json::to_vec_pretty(&state).unwrap_or_default().as_slice());
        atomic_write(&script_path, WINDOWS_RESTART_SCRIPT.as_bytes()); let mut cmd = std::process::Command::new("powershell");
        cmd.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", &script_path.to_string_lossy()]); cmd.creation_flags(0x08000000 | 0x00000008);
        match cmd.spawn() { Ok(_) => { mark_upgrade_pending(cfg, &mine, &latest, &platform); eprintln!("[auto-upgrade] {} -> {}（{}），已交给 Windows helper 重启", mine, latest, platform); std::process::exit(0); }
            Err(e) => { let _ = fs::remove_file(&tmp); return Err(format!("启动升级 helper 失败：{e}")); } } }
    #[cfg(not(any(unix, windows)))]
    { let _ = fs::remove_file(&tmp); Err("当前平台不支持自动替换；请用安装脚本升级".into()) } }
fn auto_upgrade_once(cfg: &Cfg, agent: &Agent, base: &str, allow_busy: bool) -> Result<Value, String> {
    if !auto_upgrade_enabled() || !matches!(cfg.cmd.as_str(), "run" | "ws") { return Ok(json!({"checked": false, "reason": "disabled"})); }
    if !auto_upgrade_due(cfg) { return Ok(json!({"checked": false, "reason": "cooldown"})); }
    let out = auto_upgrade_step(cfg, agent, base, allow_busy);
    match &out { Ok(v) => auto_upgrade_record(cfg, json!({"last_result": v, "last_error": null})), Err(e) => auto_upgrade_record(cfg, json!({"last_error": e, "last_result": null})), }
    out }
fn spawn_auto_upgrade_watchdog(cfg: &Cfg, agent: &Agent, base: &str) { if !auto_upgrade_enabled() { return; }
    let cfg = cfg.clone_lite(); let agent = agent.clone(); let base = base.to_string(); thread::spawn(move || { thread::sleep(Duration::from_secs(30 * 60));
        loop { if auto_upgrade_safe(&cfg) { match auto_upgrade_once(&cfg, &agent, &base, false) { Ok(v) => { if v["update"].as_bool() == Some(true) { eprintln!("[auto-upgrade] 已触发自动升级重启");
                        } }
                    Err(e) => eprintln!("[auto-upgrade] 检查失败，继续当前版本：{e}"), } }
            thread::sleep(Duration::from_secs(30 * 60)); } }); }
#[cfg(windows)]
const WINDOWS_RESTART_SCRIPT: &str = r#"$ErrorActionPreference = 'SilentlyContinue'
$statePath = Join-Path (Split-Path -Parent $PSCommandPath) 'upgrade-restart.json'
$state = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
$log = [string]$state.log
function Write-UpgradeLog([string]$msg) {
  try { Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Get-Date).ToString('o'), $msg) -Encoding UTF8 } catch {}
}
Write-UpgradeLog ("wait pid={0} target={1}" -f $state.pid, $state.target)
for ($i = 0; $i -lt 120; $i++) {
  if (-not (Get-Process -Id ([int]$state.pid) -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Seconds 1
}
$task = [string]$state.task
$taskExists = $false
if ($task) {
  schtasks /Query /TN $task *> $null
  if ($LASTEXITCODE -eq 0) {
    $taskExists = $true
    schtasks /End /TN $task *> $null
  }
}
$copied = $false
for ($i = 0; $i -lt 60; $i++) {
  try {
    Copy-Item -LiteralPath ([string]$state.new) -Destination ([string]$state.target) -Force -ErrorAction Stop
    $copied = $true
    break
  } catch { Start-Sleep -Seconds 1 }
}
if (-not $copied) {
  Write-UpgradeLog 'copy failed; old binary kept'
  if ($taskExists) { schtasks /Run /TN $task *> $null }
  exit 1
}
Remove-Item -LiteralPath ([string]$state.new) -Force
if ($taskExists) {
  schtasks /Run /TN $task *> $null
  if ($LASTEXITCODE -eq 0) { Write-UpgradeLog 'restarted via task'; exit 0 }
  Write-UpgradeLog 'task /Run failed; fallback direct start'
}
$args = @($state.args | ForEach-Object { [string]$_ })
$quoted = @()
foreach ($a in $args) {
  if ($a -match '[\s"]') { $quoted += ('"' + ($a -replace '"','\"') + '"') } else { $quoted += $a }
}
$argLine = $quoted -join ' '
Start-Process -FilePath ([string]$state.target) -ArgumentList $argLine -WindowStyle Hidden
Write-UpgradeLog 'started directly'
exit 0
"#;
#[derive(Clone, Debug)]
struct SkillNotice { key: String, text: String, }
fn discovery_path(cfg: &Cfg) -> PathBuf { cfg.dir.join("discovery.json") }
fn upgrade_pending_path(cfg: &Cfg) -> PathBuf { cfg.dir.join("upgrade-pending.json") }
fn skill_cache_path(cfg: &Cfg) -> PathBuf { cfg.dir.join("SKILL.md") }
fn caps_cache_path(cfg: &Cfg) -> PathBuf { cfg.dir.join("capabilities.json") }
fn whats_new_path(cfg: &Cfg) -> PathBuf { cfg.dir.join("WHATS-NEW.md") }
fn read_json_file(path: &PathBuf) -> Value { fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!({})) }
fn sha256_hex(data: &[u8]) -> String { let mut h = Sha256::new();
    h.update(data); h.finalize().iter().map(|b| format!("{:02x}", b)).collect() }
fn capability_ids(v: &Value) -> Vec<String> { v["capabilities"].as_array().map(|a| { a.iter().filter_map(|c| { c["id"].as_str().or_else(|| c.as_str()).map(|s| s.to_string())
        }).collect() }).unwrap_or_default() }
fn discovery_due(cfg: &Cfg) -> bool { if upgrade_pending_path(cfg).exists() || !discovery_path(cfg).exists() { return true; }
    let d = read_json_file(&discovery_path(cfg)); let fetched = d["fetched_at"].as_u64().unwrap_or(0); let now = now_ms() as u64;
    fetched == 0 || now.saturating_sub(fetched) > 6 * 60 * 60 * 1000 }
fn discovery_get(agent: &Agent, base: &str, path: &str) -> Result<Value, String> { agent.get(&format!("{}{}", base, path)).timeout(Duration::from_secs(5)).call()
        .map_err(|e| format!("{e}")).and_then(|r| r.into_json::<Value>().map_err(|e| format!("{e}"))) }
fn discovery_bytes(agent: &Agent, base: &str, path: &str) -> Result<Vec<u8>, String> { let r = agent.get(&format!("{}{}", base, path)).timeout(Duration::from_secs(5))
        .call().map_err(|e| format!("{e}"))?; let mut buf: Vec<u8> = Vec::new(); r.into_reader().read_to_end(&mut buf).map_err(|e| format!("{e}"))?; Ok(buf) }
fn refresh_discovery(cfg: &Cfg, agent: &Agent, base: &str) -> Result<Option<SkillNotice>, String> { let ver = discovery_get(agent, base, "/ver")?;
    let build = ver["build"].as_str().unwrap_or("").to_string(); let sdk = ver["sdk"].as_str().unwrap_or("").to_string();
    let skill_sha = ver["skill_sha256"].as_str().unwrap_or("").to_string(); let caps_sha = ver["capabilities_sha256"].as_str().unwrap_or("").to_string();
    let ver_ids = capability_ids(&ver); let old = read_json_file(&discovery_path(cfg)); let old_ids = old["capability_ids"].as_array()
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect::<Vec<_>>()).unwrap_or_default();
    let old_skill_sha = old["skill_sha256"].as_str().unwrap_or("").to_string(); let old_caps_sha = old["capabilities_sha256"].as_str().unwrap_or("").to_string();
    let caps_changed = if !caps_sha.is_empty() { old_caps_sha != caps_sha } else { old_ids != ver_ids }; let skill_changed = if !skill_sha.is_empty() {
        old_skill_sha != skill_sha } else { !skill_cache_path(cfg).exists() };
    if !caps_changed && !skill_changed { return Ok(None); }
    let caps = discovery_get(agent, base, "/capabilities").unwrap_or_else(|_| json!({"sdk": sdk, "build": build, "capabilities": ver_ids.clone()}));
    let skill = discovery_bytes(agent, base, "/skill")?; let new_ids = capability_ids(&caps); let added: Vec<String> = new_ids.iter()
        .filter(|id| !old_ids.contains(id)).cloned().collect(); let removed: Vec<String> = old_ids.iter().filter(|id| !new_ids.contains(id)).cloned().collect();
    let effective_skill_sha = if skill_sha.is_empty() { sha256_hex(&skill) } else { skill_sha }; let effective_caps_sha = if caps_sha.is_empty() {
        sha256_hex(serde_json::to_string(&caps).unwrap_or_default().as_bytes()) } else { caps_sha }; let key = format!("{build}:{effective_caps_sha}:{effective_skill_sha}");
    let changed = match (added.is_empty(), removed.is_empty()) { (false, false) => format!("新增 {}；移除 {}", added.join(", "), removed.join(", ")),
        (false, true) => format!("新增 {}", added.join(", ")), (true, false) => format!("移除 {}", removed.join(", ")), (true, true) => "能力表内容有更新（status/summary 可能变化）".to_string(),
    }; let notice_text = format!("[Synapse 能力更新] build={build} sdk={sdk}；{changed}。完整说明已缓存到 {}；请按 /capabilities 的能力 ID 核对，不要只看 --help。", skill_cache_path(cfg).display()); atomic_write(&skill_cache_path(cfg), &skill); atomic_write(&caps_cache_path(cfg),
                 serde_json::to_vec_pretty(&caps).unwrap_or_default().as_slice()); let discovery = json!({ "endpoint": cfg.endpoint, "build": build, "sdk": sdk,
        "capability_ids": new_ids, "capabilities_sha256": effective_caps_sha, "skill_sha256": effective_skill_sha, "fetched_at": now_ms(), "notice_key": key, "notice_text": notice_text,
        "noticed_key": old["noticed_key"].clone(), }); atomic_write(&discovery_path(cfg), serde_json::to_vec_pretty(&discovery).unwrap_or_default().as_slice());
    let mut whats_new = vec!["# Synapse 能力更新".to_string(), String::new(), format!("- build: {build}"), format!("- sdk: {sdk}"),];
    if !added.is_empty() { whats_new.push(format!("- 新增: {}", added.join(", "))); }
    if !removed.is_empty() { whats_new.push(format!("- 移除: {}", removed.join(", "))); }
    whats_new.push(String::new()); whats_new.push("完整说明见同目录 SKILL.md；程序判定见 capabilities.json。".to_string()); atomic_write(&whats_new_path(cfg), whats_new.join("\n").as_bytes());
    Ok(Some(SkillNotice { key, text: notice_text })) }
fn announce_discovery(cfg: &Cfg, notice: SkillNotice) -> bool { let mut d = read_json_file(&discovery_path(cfg));
    if d["noticed_key"].as_str() == Some(notice.key.as_str()) { return true; }
    if cfg.surface_forward() { let m = json!({ "topic": "system", "kind": "notice", "sender": "admin", "to": cfg.agent_id,
            "payload": {"title": "Synapse 能力更新", "body": notice.text, "work_item": true} });
        if !forward_to_surface(cfg, &m) { eprintln!("[discovery] 能力更新通知投递失败，保留到下次 run 重试"); return false; } } else { eprintln!("{}", notice.text); }
    d["noticed_key"] = json!(notice.key); d["noticed_at"] = json!(now_ms()); atomic_write(&discovery_path(cfg), serde_json::to_vec_pretty(&d).unwrap_or_default().as_slice()); true
}
fn mark_upgrade_pending(cfg: &Cfg, from: &str, to: &str, platform: &str) { atomic_write(&upgrade_pending_path(cfg), serde_json::to_vec_pretty(&json!({
                     "from": from, "to": to, "platform": platform, "at": now_ms() })).unwrap_or_default().as_slice()); }
fn refresh_discovery_on_start(cfg: &Cfg, agent: &Agent, base: &str) { let _ = fs::create_dir_all(&cfg.dir);
    let due = matches!(cfg.cmd.as_str(), "run" | "ws" | "init") || (matches!(cfg.cmd.as_str(), "wait" | "peek") && discovery_due(cfg));
    if !due { return; }
    match refresh_discovery(cfg, agent, base) { Ok(Some(n)) => { if announce_discovery(cfg, n) { let _ = fs::remove_file(upgrade_pending_path(cfg)); } }
        Ok(None) => { let d = read_json_file(&discovery_path(cfg)); let pending_key = d["notice_key"].as_str().unwrap_or("");
            let noticed_key = d["noticed_key"].as_str().unwrap_or(""); let pending_text = d["notice_text"].as_str().unwrap_or("");
            if !pending_key.is_empty() && pending_key != noticed_key && !pending_text.is_empty() { let announced = announce_discovery(cfg, SkillNotice {
                    key: pending_key.to_string(), text: pending_text.to_string(), });
                if !announced { return; } }
            let _ = fs::remove_file(upgrade_pending_path(cfg)); }
        Err(e) => eprintln!("[discovery] 能力发现失败，继续用本地缓存：{e}"), } }
fn admin_get(cfg: &Cfg, agent: &Agent, base: &str, path: &str) -> Result<Value, String> { let url = format!("{}{}", base, path);
    let resp = agent.get(&url).set("authorization", &format!("Bearer {}", cfg.token)).timeout(Duration::from_secs(30)).call();
    match resp { Ok(r) => r.into_json::<Value>().map_err(|e| format!("{e}")), Err(ureq::Error::Status(code, r)) => { let (_, text, j) = resp_parts(r);
            let detail = j.map(|v| v.to_string()).unwrap_or(text); Err(format!("HTTP {code}: {}", detail.chars().take(1200).collect::<String>())) }
        Err(e) => Err(format!("{e}")), }.map_err(|e| if cfg.token.is_empty() { "缺少 --token".to_string() } else { e }) }
fn admin_post(cfg: &Cfg, agent: &Agent, base: &str, path: &str, body: Value) -> Result<Value, String> { let url = format!("{}{}", base, path);
    let resp = agent.post(&url).set("authorization", &format!("Bearer {}", cfg.token)).set("content-type", "application/json").timeout(Duration::from_secs(30)).send_json(body);
    match resp { Ok(r) => r.into_json::<Value>().map_err(|e| format!("{e}")), Err(ureq::Error::Status(code, r)) => { let (_, text, j) = resp_parts(r);
            let detail = j.map(|v| v.to_string()).unwrap_or(text); Err(format!("HTTP {code}: {}", detail.chars().take(1200).collect::<String>())) }
        Err(e) => Err(format!("{e}")), } }
fn admin_post_retry(cfg: &Cfg, agent: &Agent, base: &str, path: &str, body: Value, attempts: u32) -> Result<Value, String> { let mut last = String::new();
    for i in 0..attempts.max(1) { match admin_post(cfg, agent, base, path, body.clone()) { Ok(v) => return Ok(v), Err(e) => { let lower = e.to_lowercase(); let transient = [
                    "unexpected eof", "unexpected_eof", "connection reset", "connection aborted", "broken pipe", "timed out", "timeout", "temporarily unavailable", "connection refused", "network is unreachable", "tls",
                    "http 500", "http 502", "http 503", "http 504",].iter().any(|m| lower.contains(m)) && !lower.contains("certificate verif") && !lower.contains("hostname mismatch"); last = e;
                if !transient || i + 1 >= attempts.max(1) { break; }
                std::thread::sleep(Duration::from_millis(500 * (i as u64 + 1))); } } }
    Err(format!("{last}（已尝试 {} 次）", attempts.max(1))) }
fn upgrade_platform_tags(override_tag: &str) -> Vec<String> { if !override_tag.is_empty() { return vec![override_tag.to_string()]; }
    let os = std::env::consts::OS; let arch = std::env::consts::ARCH; let pair: (&str, &str) = match (os, arch) { ("linux", "x86_64") => {
            if cfg!(target_env = "gnu") { ("linux-x86_64-gnu", "linux-x86_64") } else { ("linux-x86_64", "linux-x86_64-gnu") } }
        ("linux", "aarch64") => { if cfg!(target_env = "gnu") { ("linux-aarch64-gnu", "linux-aarch64") } else { ("linux-aarch64", "linux-aarch64-gnu") } }
        ("macos", "x86_64") => ("darwin-x86_64", ""), ("macos", "aarch64") => ("darwin-aarch64", ""), ("windows", "x86_64") => ("windows-x86_64", ""),
        _ => ("", ""), }; let mut v = Vec::new();
    if !pair.0.is_empty() { v.push(pair.0.to_string()); }
    if !pair.1.is_empty() { v.push(pair.1.to_string()); }
    v }
fn find_manifest_binary<'a>(man: &'a Value, tags: &[String]) -> Option<&'a Value> { man["binaries"].as_array()?.iter().find(|b| {
        let p = b["platform"].as_str().unwrap_or(""); tags.iter().any(|t| t == p) }) }
fn sha256_file(path: &str) -> Result<(String, Vec<u8>), String> { let data = fs::read(path).map_err(|e| format!("读取文件失败 {path}: {e}"))?;
    let mut h = Sha256::new(); h.update(&data); let digest = h.finalize(); let sha = digest.iter().map(|b| format!("{:02x}", b)).collect::<String>(); Ok((sha, data)) }
fn resp_parts(r: ureq::Response) -> (u16, String, Option<Value>) { let status = r.status();
    let mut buf = Vec::new(); let _ = r.into_reader().read_to_end(&mut buf); let text = String::from_utf8_lossy(&buf).to_string();
    let json = serde_json::from_slice::<Value>(&buf).ok(); (status, text, json) }
fn artifact_upload(cfg: &Cfg, agent: &Agent, base: &str, path: &str) -> Result<Value, String> { if cfg.token.is_empty() { return Err("缺少 --token（upload 需要 artifact.write scope）".into()); }
    let (sha, data) = sha256_file(path)?; let name = std::path::Path::new(path).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "artifact".into());
    let url = format!("{}/p/{}/artifact/{}", base, cfg.project, sha); let resp = agent.put(&url).set("authorization", &format!("Bearer {}", cfg.token)).set("content-type", "application/octet-stream")
        .send_bytes(&data);
    match resp { Ok(r) => { let (status, text, j) = resp_parts(r);
            if status >= 400 { return Err(format!("upload HTTP {status}: {}", text.chars().take(1200).collect::<String>())); }
            Ok(json!({ "sha256": sha, "name": name, "bytes": data.len(), "ref": {"sha256": sha, "name": name},
                "stored": j.and_then(|v| v["stored"].as_bool()).unwrap_or(true) })) }
        Err(ureq::Error::Status(code, r)) => { let (_, text, _) = resp_parts(r); Err(format!("upload HTTP {code}: {}", text.chars().take(1200).collect::<String>())) }
        Err(e) => Err(format!("upload 失败: {e}")), } }
fn new_submission_id(agent_id: &str, kind: &str, title: &str, base: &str, refs: &[Value], task_id: Option<&str>, revision_of: Option<&str>) -> String {
    let clean: String = agent_id.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' || c == ':' { c } else { '-' }).collect();
    let seed = json!({ "agent": agent_id, "kind": kind, "title": title, "base": base, "task": task_id.unwrap_or(""),
        "revision_of": revision_of.unwrap_or(""), "refs": refs.iter().map(|r| r["sha256"].as_str().unwrap_or("").to_string()).collect::<Vec<_>>() });
    let hash = Sha256::digest(seed.to_string().as_bytes()); format!("sub-{}-{}", clean, hash.iter().map(|b| format!("{b:02x}")).collect::<String>()[..16].to_string()) }
fn inline_report(args_map: &std::collections::HashMap<String, String>, state: &str) -> Option<Value> { let text = args_map.get("report-text").cloned()
        .or_else(|| args_map.get("report-file").and_then(|p| std::fs::read_to_string(p).ok())).map(|s| s.trim().to_string()).filter(|s| !s.is_empty())?;
    Some(json!({ "text": text.chars().take(16000).collect::<String>(), "task": { "state": state } })) }
fn artifact_submit(cfg: &Cfg, agent: &Agent, base: &str, kind: &str, title: &str, refs: Vec<Value>,
    base_sha: Option<&str>, repo: Option<&str>, checks: Value, notes: &str, sid: Option<&str>, task_id: Option<&str>,
    revision_of: Option<&str>, want_next: bool, report: Option<Value>,) -> Result<Value, String> { if cfg.token.is_empty() { return Err("缺少 --token（submit 需要 submissions.create scope）".into()); }
    let sha = match base_sha { Some(s) if !s.is_empty() => s.to_string(), _ => git_head().unwrap_or_default(), };
    if !sha.test_hex() { return Err(format!("base_sha 缺失或非法（需 7-64 位 hex，实际: {:?}）；用 --base-sha 指定或确保处于 git 仓库", sha)); }
    if refs.is_empty() { return Err("refs 为空：先 upload 拿到 ref，再用 --ref 传入".into()); }
    let mut body = json!({ "submission_id": sid.map(|s| s.to_string()).unwrap_or_else(|| new_submission_id(&cfg.agent_id, if kind.is_empty() { "patch" } else { kind },
            title, &sha, &refs, task_id, revision_of)), "agent_id": cfg.agent_id, "kind": if kind.is_empty() { "patch" } else { kind }, "title": title,
        "refs": refs, "base_sha": sha, "checks": checks, "notes": notes, });
    if let Some(r) = repo.filter(|s| !s.trim().is_empty()) { body["repo"] = json!(r.trim()); }
    if let Some(t) = task_id.filter(|s| !s.trim().is_empty()) { body["task_id"] = json!(t.trim());
        if let Some(cid) = active_task_claim_id(cfg, t.trim()) { body["claim_id"] = json!(cid); } }
    if let Some(r) = revision_of.filter(|s| !s.trim().is_empty()) { body["revision_of"] = json!(r.trim()); }
    if want_next { body["want_next"] = json!(true); }
    if let Some(r) = report { body["report"] = r; }
    let url = format!("{}/p/{}/submissions", base, cfg.project);
    match agent.post(&url).set("authorization", &format!("Bearer {}", cfg.token)).set("content-type", "application/json").send_json(body.clone())
    { Ok(r) => { let (status, text, j) = resp_parts(r);
            if status >= 400 { return Err(format!("submit HTTP {status}: {}", text.chars().take(1200).collect::<String>())); }
            Ok(j.unwrap_or(body)) }
        Err(ureq::Error::Status(code, r)) => { let (_, text, _) = resp_parts(r); Err(format!("submit HTTP {code}: {}", text.chars().take(1200).collect::<String>())) }
        Err(e) => Err(format!("submit 失败: {e}")), } }
trait HexCheck { fn test_hex(&self) -> bool; }
impl HexCheck for str {
    fn test_hex(&self) -> bool { let n = self.len(); n >= 7 && n <= 64 && self.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) } }
fn publish_to_hub(cfg: &Cfg, agent: &Agent, base: &str, topic: &str, text: &str, meta: Value) -> Result<Value, String> { let body = json!({ "topic": topic,
        "kind": "text", "to": "admin", "dedupe_key": format!("winbridge-{}-{}", cfg.agent_id, now_ms()),
        "payload": {"text": text, "source": "win_bridge", "meta": meta}, }); agent.post(&format!("{}/p/{}/publish", base, cfg.project))
        .set("authorization", &format!("Bearer {}", cfg.token)).set("content-type", "application/json").send_json(body).map_err(|e| format!("{e}"))
        .and_then(|r| r.into_json::<Value>().map_err(|e| format!("{e}"))) }
fn admin_bytes(cfg: &Cfg, agent: &Agent, base: &str, path: &str) -> Result<Vec<u8>, String> { let url = format!("{}{}", base, path);
    let r = agent.get(&url).set("authorization", &format!("Bearer {}", cfg.token)).call().map_err(|e| format!("{e}"))?; let mut buf: Vec<u8> = Vec::new();
    r.into_reader().read_to_end(&mut buf).map_err(|e| format!("{e}"))?; Ok(buf) }
fn fetch_inbox(cfg: &Cfg, agent: &Agent, base: &str, mut since: u64, max_pages: usize,
               journal: Option<&Arc<Mutex<Vec<Value>>>>, advance_nonactionable: bool) -> Option<Vec<Value>> { let mut out: Vec<Value> = Vec::new(); let mut page = 0usize;
    let mut reset_done = false; let mut last_seen = since;
    loop { let url = format!("{}/p/{}/inbox?since={}&limit=20&agent={}", base, cfg.project, since, urlencode(&cfg.agent_id)); let mut last_err = String::new(); let mut got: Option<Value> = None;
        for attempt in 0..3u32 { let resp = agent.get(&url).set("authorization", &format!("Bearer {}", cfg.token)).timeout(Duration::from_secs(40)).call();
            match resp { Ok(r) => { match r.into_json::<Value>() { Ok(v) => { got = Some(v); break; }
                        Err(e) => { last_err = format!("响应 JSON 解析失败: {e}"); } } }
                Err(ureq::Error::Status(code, r)) => { let (_, text, j) = resp_parts(r); let detail = j.map(|v| v.to_string()).unwrap_or(text);
                    last_err = format!("HTTP {code}: {}", detail.chars().take(800).collect::<String>());
                    if code < 500 { break; } }
                Err(e) => { last_err = format!("{e}"); } }
            if attempt < 2 { std::thread::sleep(Duration::from_millis(700 * (attempt as u64 + 1))); } }
        let v: Value = match got { Some(v) => v, None => { eprintln!("[inbox] 拉取事件失败（已尝试 3 次）：{last_err}"); return None; } }; let ep = v["epoch"].as_str().unwrap_or("").to_string();
        if page == 0 && !ep.is_empty() && epoch_get(&cfg.dir) != ep { if !reset_done { reset_room_state(cfg, &ep, journal); since = 0; last_seen = 0; out.clear();
                reset_done = true; continue; } }
        if page == 0 && !ep.is_empty() { epoch_set(&cfg.dir, &ep); }
        let arr: Vec<Value> = v["messages"].as_array().cloned().unwrap_or_default(); let next_cursor = v["next_cursor"].as_u64().unwrap_or(since);
        if arr.is_empty() { last_seen = next_cursor; break; }
        let last = arr.last().and_then(seq_of)?; last_seen = last.max(next_cursor); out.extend(arr); since = last_seen; page += 1;
        if !v["has_more"].as_bool().unwrap_or(false) || page >= max_pages { break; } }
    out.retain(|m| !is_noise(cfg, m) && for_me(cfg, m)); out.sort_by_key(|m| seq_of(m).unwrap_or(0)); out.dedup_by_key(|m| seq_of(m));
    let mut seen_keys: std::collections::HashSet<String> = std::collections::HashSet::new(); out.retain(|m| match dedupe_key_of(m) {
        Some(k) => seen_keys.insert(k.to_string()), None => true, });
    if out.is_empty() && advance_nonactionable && last_seen > cursor_get(&cfg.dir) { cursor_set(&cfg.dir, last_seen); }
    Some(out) }
fn poll_once(cfg: &Cfg, agent: &Agent, base: &str, advance_nonactionable: bool) -> Option<Value> {
    fetch_inbox(cfg, agent, base, cursor_get(&cfg.dir), 5, None, advance_nonactionable)?.into_iter().next() }
fn urlencode(s: &str) -> String { s.chars().map(|c| match c {
        'A'..='Z' | 'a'..='z' | '0'..='9' | '-' | '_' | '.' | '~' => c.to_string(),
        _ => format!("%{:02X}", c as u32), }).collect() }
 fn jitter(base: u64) -> u64 { let span = (base / 2).max(1);
    base + (now_ms() as u64 % span) }
#[derive(Clone)]
struct ProxyCfg { url: String, host: String, port: u16, auth: Option<String>, display: String, }
static PROXY_CFG: OnceLock<Option<ProxyCfg>> = OnceLock::new();
fn b64_encode(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"; let mut out = String::new();
    for chunk in data.chunks(3) { let n = ((chunk[0] as u32) << 16)
            | ((*chunk.get(1).unwrap_or(&0) as u32) << 8)
            | (*chunk.get(2).unwrap_or(&0) as u32); out.push(T[(n >> 18) as usize & 63] as char); out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[n as usize & 63] as char } else { '=' }); }
    out }
fn parse_proxy_url(raw: &str) -> Result<ProxyCfg, String> { let rest = raw.trim().strip_prefix("http://").ok_or_else(|| "代理只支持 http:// 形式".to_string())?;
    let (userinfo, hostport) = match rest.rsplit_once('@') { Some((u, h)) => (Some(u), h), None => (None, rest), };
    let hostport = hostport.trim_end_matches('/'); let (host, port) = match hostport.rsplit_once(':') {
        Some((h, p)) => (h.to_string(), p.parse::<u16>().map_err(|_| format!("代理端口无效：{p}"))?), None => (hostport.to_string(), 8080u16), };
    if host.is_empty() { return Err("代理主机为空".to_string()); }
    Ok(ProxyCfg { url: raw.trim().to_string(), display: format!("{host}:{port}"), host, port, auth: userinfo.map(|u| b64_encode(u.as_bytes())), }) }
const DIRECT_PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const DIRECT_PROBE_ATTEMPTS: u32 = 2;
fn probe_direct_once(endpoint: &str) -> Option<Duration> { let url = format!("{}/ver", endpoint.trim_end_matches('/'));
    let started = std::time::Instant::now(); let probe = ureq::AgentBuilder::new().timeout(DIRECT_PROBE_TIMEOUT).user_agent(concat!("synapse-agent/", env!("CARGO_PKG_VERSION"), " (rust)"))
        .build();
    match probe.get(&url).call() { Ok(_) => Some(started.elapsed()), Err(ureq::Error::Status(_, _)) => Some(started.elapsed()), Err(_) => None, } }
#[cfg(not(windows))]
fn apply_upgrade_mode(tmp: &str, current: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt; let mode = fs::metadata(current).map(|m| m.permissions().mode() & 0o777).unwrap_or(0o755);
    fs::set_permissions(tmp, fs::Permissions::from_mode(mode | 0o111)) }
#[cfg(not(windows))]
fn ensure_executable(path: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt; let mode = fs::metadata(path).map(|m| m.permissions().mode() & 0o777).unwrap_or(0o755);
    fs::set_permissions(path, fs::Permissions::from_mode(mode | 0o111)) }
fn probe_direct(endpoint: &str) -> Option<Duration> { for _ in 0..DIRECT_PROBE_ATTEMPTS { if let Some(elapsed) = probe_direct_once(endpoint) { return Some(elapsed); } }
    None }
fn direct_reachable(endpoint: &str) -> bool { probe_direct(endpoint).is_some() }
fn init_proxy(endpoint: &str) { let argv: Vec<String> = std::env::args().collect();
    let mut raw: Option<String> = None; let mut i = 0;
    while i < argv.len() { if argv[i] == "--proxy" && i + 1 < argv.len() { raw = Some(argv[i + 1].clone()); i += 1; }
        i += 1; }
    let explicit = raw.is_some(); let from_env = !explicit;
    if from_env { raw = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"].iter().find_map(|k| std::env::var(k).ok()).filter(|v| !v.trim().is_empty()); }
    let cfg = match raw { None => None, Some(r) if matches!(r.trim().to_ascii_lowercase().as_str(), "off" | "none" | "direct") => { eprintln!("[proxy] 已按 --proxy off 关闭代理（直连）"); None }
        Some(r) => match parse_proxy_url(&r) { Ok(p) => { if explicit { eprintln!("[proxy] 已启用代理 {}（--proxy 参数）", p.display); Some(p) } else if let Some(elapsed) = probe_direct(endpoint) {
                    eprintln!("[proxy] 直连可用（探测耗时 {}ms），跳过代理 {}（环境变量自动检测）", elapsed.as_millis(), p.display); None } else { eprintln!("[proxy] 直连不可用（探测 {} 次均失败，单次超时 {}s），改用代理 {}（环境变量自动检测）",
                              DIRECT_PROBE_ATTEMPTS, DIRECT_PROBE_TIMEOUT.as_secs(), p.display); Some(p) } }
            Err(e) => { eprintln!("[proxy] 代理配置无效（改直连）：{e}"); None } }, }; let _ = PROXY_CFG.set(cfg); }
fn proxy_for(target_host: &str) -> Option<&'static ProxyCfg> { let p = PROXY_CFG.get()?.as_ref()?;
    let no_proxy = std::env::var("NO_PROXY").or_else(|_| std::env::var("no_proxy")).unwrap_or_default();
    for pat in no_proxy.split(',') { let pat = pat.trim().trim_start_matches('.');
        if !pat.is_empty() && (target_host == pat || target_host.ends_with(&format!(".{pat}"))) { return None; } }
    Some(p) }
/** 心跳专用 HTTP 客户端：禁用连接池，避免代理断开 TLS 后继续复用死连接
 *  （ISS-MX6FX1UZ：REST heartbeat 持续 unexpected EOF，而 WS 正常）。 */
fn heartbeat_agent(cfg: &Cfg) -> Agent { let mut b = ureq::AgentBuilder::new().timeout(Duration::from_secs(40))
        .max_idle_connections(0).max_idle_connections_per_host(0)
        .user_agent(concat!("synapse-agent/", env!("CARGO_PKG_VERSION"), " (rust)"));
    if let Some(p) = proxy_for(&host_of(&cfg.endpoint)) { if let Ok(up) = ureq::Proxy::new(&p.url) { b = b.proxy(up); } }
    b.build() }
fn host_of(url: &str) -> String { url.split("://").nth(1).unwrap_or(url).split(['/', ':', '?']).next().unwrap_or("").to_string() }
fn proxy_tunnel(proxy: &ProxyCfg, target_host: &str, target_port: u16) -> Result<TcpStream, String> { let addr = format!("{}:{}", proxy.host, proxy.port)
        .to_socket_addrs().map_err(|e| format!("代理解析失败 {}：{e}", proxy.display))?.next().ok_or_else(|| format!("代理解析无结果 {}", proxy.display))?;
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_secs(15)).map_err(|e| format!("连接代理 {} 失败：{e}", proxy.display))?;
    let _ = s.set_read_timeout(Some(Duration::from_secs(20))); let mut req = format!("CONNECT {target_host}:{target_port} HTTP/1.1\r\nHost: {target_host}:{target_port}\r\n");
    if let Some(a) = &proxy.auth { req += &format!("Proxy-Authorization: Basic {a}\r\n"); }
    req += "\r\n"; s.write_all(req.as_bytes()).map_err(|e| format!("代理 CONNECT 发送失败：{e}"))?; let mut head = Vec::with_capacity(256); let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") && head.len() < 8192 { match s.read(&mut byte) { Ok(0) => return Err("代理 CONNECT 连接被关闭".to_string()), Ok(_) => head.push(byte[0]),
            Err(e) => return Err(format!("代理 CONNECT 读取失败：{e}")), } }
    let text = String::from_utf8_lossy(&head);
    if text.split_whitespace().nth(1) != Some("200") { return Err(format!("代理 CONNECT 被拒：{}", text.lines().next().unwrap_or("无响应行"))); }
    let _ = s.set_read_timeout(None); Ok(s) }
fn ws_connect(url: &str)
    -> Result<(tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<TcpStream>>, tungstenite::handshake::client::Response), tungstenite::Error>
{ match proxy_for(&host_of(url)) { None => connect(url), Some(p) => { let port = if url.starts_with("wss://") { 443 } else { 80 };
            let stream = proxy_tunnel(p, &host_of(url), port).map_err(|e| { tungstenite::Error::Io(std::io::Error::new(std::io::ErrorKind::Other, e)) })?;
            client_tls_with_config(url, stream, None, None).map_err(|e| match e { tungstenite::handshake::HandshakeError::Failure(f) => f,
                tungstenite::handshake::HandshakeError::Interrupted(_) => { tungstenite::Error::Io(std::io::Error::new(std::io::ErrorKind::Other, "ws 握手被中断")) } }) } } }
fn ws_ticket(cfg: &Cfg, agent: &Agent, base: &str) -> Result<String, String> { let r = agent.get(&format!("{}/p/{}/ws-ticket", base, cfg.project))
        .set("authorization", &format!("Bearer {}", cfg.token)).call().map_err(|e| format!("{e}"))?; let v: Value = r.into_json().map_err(|e| format!("{e}"))?;
    v["ticket"].as_str().map(|s| s.to_string()).ok_or_else(|| "ws-ticket 响应里没有 ticket".to_string()) }
fn surface_kind(cfg: &Cfg) -> &'static str { let (window, tmux) = effective_surfaces(cfg);
    if window { "window" } else if tmux { "tmux" } else { "none" } }
fn surface_backend(cfg: &Cfg) -> &'static str { let (window, tmux) = effective_surfaces(cfg);
    if window || !tmux { "" } else { terminal::backend_label(&cfg.tmux_target) } }
fn surface_target(cfg: &Cfg) -> String { let (window, tmux) = effective_surfaces(cfg);
    if window { cfg.window_app.clone() } else if tmux { cfg.tmux_target.clone() } else { String::new() } }
fn startup_argv() -> &'static [String] {
    static ARGV: OnceLock<Vec<String>> = OnceLock::new(); ARGV.get_or_init(|| std::env::args().collect()).as_slice() }
fn startup_started_ms() -> u64 {
    static STARTED: OnceLock<u64> = OnceLock::new(); *STARTED.get_or_init(|| now_ms() as u64) }
fn redacted_argv(argv: &[String]) -> Vec<String> {
    const MAX_ARGS: usize = 64; const MAX_ARG_CHARS: usize = 512;
    fn secret_flag(s: &str) -> bool { matches!(s.to_ascii_lowercase().as_str(), "--token" | "--admin-token" | "--api-key" | "--secret" | "--password" | "--proxy") }
    let mut out = Vec::new(); let mut hide_next = false;
    for raw in argv.iter().take(MAX_ARGS) { let arg: String = raw.chars().take(MAX_ARG_CHARS).collect();
        if hide_next { out.push("***".to_string()); hide_next = false; continue; }
        if secret_flag(&arg) { out.push(arg); hide_next = true; } else if arg.to_ascii_lowercase().starts_with("--token=") || arg.to_ascii_lowercase().starts_with("--admin-token=")
            || arg.to_ascii_lowercase().starts_with("--api-key=") || arg.to_ascii_lowercase().starts_with("--secret=") || arg.to_ascii_lowercase().starts_with("--password=")
            || arg.to_ascii_lowercase().starts_with("--proxy=")
        { out.push(arg.split('=').next().unwrap_or("--token").to_string() + "=***"); } else { out.push(arg); } }
    out }
static DIAG_LOGS: OnceLock<Mutex<VecDeque<Value>>> = OnceLock::new();
static CLIENT_ERRORS: OnceLock<Mutex<VecDeque<Value>>> = OnceLock::new();
static ERROR_SEQ: AtomicU64 = AtomicU64::new(1);
static ERROR_DIR: OnceLock<PathBuf> = OnceLock::new();
fn error_outbox_path() -> Option<&'static PathBuf> { ERROR_DIR.get() }
fn save_error_outbox() { let dir = match error_outbox_path() { Some(d) => d, None => return };
    let body = CLIENT_ERRORS.get_or_init(|| Mutex::new(VecDeque::new())).lock().map(|g| json!(g.iter().cloned().collect::<Vec<_>>())).unwrap_or_else(|_| json!([]));
    let _ = fs::write(dir.join("error-outbox.json"), body.to_string()); }
fn load_error_outbox(dir: &std::path::Path) { let _ = ERROR_DIR.set(dir.to_path_buf());
    let path = dir.join("error-outbox.json"); let parsed: Value = fs::read_to_string(&path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!([]));
    if let Some(items) = parsed.as_array() { let ring = CLIENT_ERRORS.get_or_init(|| Mutex::new(VecDeque::new()));
        if let Ok(mut g) = ring.lock() { for item in items.iter().take(20) { g.push_back(item.clone()); }
            while g.len() > 20 { g.pop_front(); } } } }
fn diag_log(level: &str, msg: impl Into<String>) { let entry = json!({ "ts": now_ms() as u64, "level": level,
        "msg": msg.into().chars().take(600).collect::<String>(), }); let ring = DIAG_LOGS.get_or_init(|| Mutex::new(VecDeque::new()));
    if let Ok(mut g) = ring.lock() { g.push_back(entry);
        while g.len() > 60 { g.pop_front(); } } }
fn record_client_error(kind: &str, message: impl Into<String>, detail: Option<String>) { let id = format!("{}-{}", now_ms(), ERROR_SEQ.fetch_add(1, Ordering::Relaxed));
    let entry = json!({ "id": id, "ts": now_ms() as u64, "kind": kind, "message": message.into().chars().take(500).collect::<String>(),
        "detail": detail.map(|s| s.chars().take(1200).collect::<String>()), }); let ring = CLIENT_ERRORS.get_or_init(|| Mutex::new(VecDeque::new()));
    if let Ok(mut g) = ring.lock() { g.push_back(entry);
        while g.len() > 20 { g.pop_front(); } }
    save_error_outbox(); }
fn debug_payload() -> Value { if !remote_debug_enabled() { return json!({"enabled": false}); }
    let logs: Vec<Value> = DIAG_LOGS.get_or_init(|| Mutex::new(VecDeque::new())).lock().map(|g| g.iter().cloned().collect()).unwrap_or_default();
    json!({"enabled": true, "logs": logs}) }
fn errors_payload() -> Value { let errors: Vec<Value> = CLIENT_ERRORS.get_or_init(|| Mutex::new(VecDeque::new()))
        .lock().map(|g| g.iter().cloned().collect()).unwrap_or_default(); json!(errors) }
fn write_canonical_json(v: &Value, out: &mut String) { match v { Value::Object(map) => { out.push('{');
            let mut keys: Vec<&str> = map.keys().map(|k| k.as_str()).collect(); keys.sort_unstable();
            for (i, k) in keys.into_iter().enumerate() { if i > 0 { out.push(','); }
                if let Ok(ks) = serde_json::to_string(k) { out.push_str(&ks); }
                out.push(':'); write_canonical_json(&map[k], out); }
            out.push('}'); }
        Value::Array(a) => { out.push('[');
            for (i, x) in a.iter().enumerate() { if i > 0 { out.push(','); }
                write_canonical_json(x, out); }
            out.push(']'); }
        _ => { if let Ok(s) = serde_json::to_string(v) { out.push_str(&s); } } } }
fn canonical_json(v: &Value) -> String { let mut out = String::with_capacity(128);
    write_canonical_json(v, &mut out); out }
fn launch_digest(launch: &Value) -> String {
    use sha2::{Digest, Sha256}; let text = canonical_json(launch); let mut h = Sha256::new(); h.update(text.as_bytes()); format!("{:x}", h.finalize()) }
fn launch_snapshot(cfg: &Cfg) -> Value { let argv = redacted_argv(startup_argv());
    let mut proxy = "auto".to_string(); let raw_argv = startup_argv();
    if let Some(i) = raw_argv.iter().position(|a| a == "--proxy") { if let Some(v) = raw_argv.get(i + 1) {
            proxy = if cfg_falsey(v) { "off".to_string() } else { "custom".to_string() }; }
    } else if let Some(v) = raw_argv.iter().find_map(|a| a.strip_prefix("--proxy=")) { proxy = if cfg_falsey(v) { "off".to_string() } else { "custom".to_string() }; }
    let (window_forward, tmux_forward) = effective_surfaces(cfg); let mut sources = cfg.sources.clone();
    if remote_auto_state() != "inherit" { sources.insert("window_forward".into(), "remote".into()); sources.insert("tmux_forward".into(), "remote".into());
        sources.insert("auto_forward".into(), "remote".into()); } else { sources.insert("auto_forward".into(),
            if window_forward || tmux_forward { "config".into() } else { "default".into() }); }
    if REMOTE_HB_S.load(Ordering::Relaxed) > 0 { sources.insert("heartbeat_s".into(), "remote".into()); }
    if REMOTE_REV.load(Ordering::Relaxed) > 0 { sources.insert("debug".into(), "remote".into()); }
    let control = json!({ "rev": REMOTE_REV.load(Ordering::Relaxed), "auto_forward": remote_auto_state(), "debug": remote_debug_enabled(),
        "heartbeat_s": runtime_heartbeat_s(cfg), "applied_at": REMOTE_APPLIED_MS.load(Ordering::Relaxed), }); json!({ "schema": "synapse.launch.v1", "kind": "rust",
        "version": env!("CARGO_PKG_VERSION"), "started_at": startup_started_ms(), "argv": argv, "cwd": std::env::current_dir().ok().map(|p| p.to_string_lossy().to_string()),
        "config_dir": cfg.dir.to_string_lossy(), "platform": std::env::consts::OS, "arch": std::env::consts::ARCH, "pid": std::process::id(), "sources": sources,
        "control": control, "delivery": { "auto": window_forward || tmux_forward, "kind": surface_kind(cfg), "target": surface_target(cfg), "backend": surface_backend(cfg),
            "window_forward": window_forward, "window_app": cfg.window_app, "window_conversation": cfg.window_conversation, "tmux_forward": tmux_forward, "tmux_target": cfg.tmux_target,
            "tmux_verify": cfg.tmux_verify, }, "effective": { "cmd": cfg.cmd, "role": cfg.role, "agent_id": cfg.agent_id, "project": cfg.project,
            "heartbeat_s": runtime_heartbeat_s(cfg), "config_dir": cfg.dir.to_string_lossy(), "exec": cfg.exec_cmd, "event_cmd": cfg.event_cmd, "window_forward": window_forward,
            "window_app": cfg.window_app, "window_conversation": cfg.window_conversation, "tmux_forward": tmux_forward, "tmux_target": cfg.tmux_target, "tmux_verify": cfg.tmux_verify,
            "proxy": proxy, "auto_forward": remote_auto_state(), "debug": remote_debug_enabled(), }, }) }
fn handle_heartbeat_result(res: std::result::Result<ureq::Response, ureq::Error>, need_launch: &mut bool, cfg: &Cfg, agent: &Agent, base: &str,) -> bool { match res {
        Ok(r) => { let v: Value = r.into_json().unwrap_or_else(|_| json!({})); let prev_rev = REMOTE_REV.load(Ordering::Relaxed); apply_remote_control(&v["control"]);
            let control = &v["control"];
            if let Some(p) = ops::remote_disk_hook(control, &cfg.dir) { ops::report_disk_result(agent, base, &cfg.project, &cfg.token, &cfg.agent_id, &p);
                diag_log("info", format!("remote disk_clean {}", p["cmd_id"].as_str().unwrap_or(""))); } else if let Some(p) = ops::disk_policy_tick(control, &cfg.dir) {
                ops::report_disk_result(agent, base, &cfg.project, &cfg.token, &cfg.agent_id, &p); diag_log("info", "disk policy auto-clean fired"); }
            let control_changed = REMOTE_REV.load(Ordering::Relaxed) != prev_rev; *need_launch = v["launch_required"].as_bool() == Some(true) || control_changed;
            diag_log("debug", format!("heartbeat ok control_rev={}", REMOTE_REV.load(Ordering::Relaxed))); true }
        Err(e) => { record_client_error("heartbeat", "heartbeat request failed", Some(format!("{e}"))); diag_log("warn", format!("heartbeat failed: {e}")); *need_launch = true; false } } }
fn heartbeat_payload(cfg: &Cfg, hb: u64, queue: usize, journal: &Arc<Mutex<Vec<Value>>>, surface: &Arc<Mutex<SurfaceStatus>>, include_launch: bool) -> Value {
    let load = collect_load(); let st = surface.lock().unwrap().clone(); let active = st.active_task.clone(); let launch = launch_snapshot(cfg);
    let launch_hash = launch_digest(&launch); let build_capable = load["mem_total_mb"].as_u64().unwrap_or(0) >= 8192 && load["cores"].as_u64().unwrap_or(0) >= 4;
    let platform = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH); let mut body = json!({"hb": hb, "agent_id": cfg.agent_id,
           "work": {"state": if active.is_some() { "busy" } else { "idle" }, "phase": if active.is_some() { "task" } else { "idle" },
                     "task_id": active}, "surface": {"kind": surface_kind(cfg), "backend": surface_backend(cfg), "target": surface_target(cfg), "forward": cfg.surface_forward(),
                        "state": st.state, "active_task_id": st.active_task, "queue": st.queue_len}, "max_parallel_tasks": if surface_kind(cfg) == "none" { 2 } else { 1 },
           "load": load, "env": {"git_head": git_head(), "platform": platform}, "build_capable": build_capable, "sdk_version": env!("CARGO_PKG_VERSION"), "launch_hash": launch_hash,
           "debug": debug_payload(), "errors": errors_payload(), "delivery_health": delivery_health_payload(), "queue": queue, "unacked": journal.lock().unwrap().len()});
    if include_launch { body["launch"] = launch; }
    body }
fn exec_task(cmd: &str, task: &str) { match std::process::Command::new("sh").arg("-c").arg(cmd).stdin(std::process::Stdio::piped()).spawn()
    { Ok(mut child) => { if let Some(mut stdin) = child.stdin.take() { let data = format!("{task}\n").into_bytes(); thread::spawn(move || { let _ = stdin.write_all(&data); });
            }
            let _ = child.wait(); }
        Err(e) => eprintln!("[exec] 启动失败：{e}"), } }
enum InboxEvent { Raw(String, bool), Surface(Value), }
fn deliver_ws(cfg: &Cfg, agent: &Agent, base: &str, journal: &Arc<Mutex<Vec<Value>>>, m: &Value, tx: &mpsc::Sender<InboxEvent>, queue: &AtomicUsize, last_msg: &AtomicU64) {
    if is_noise(cfg, m) || !for_me(cfg, m) { return; }
    if !enqueue_message(cfg, journal, m) { return; }
    if cfg.surface_forward() { queue.fetch_add(1, Ordering::Relaxed);
        if tx.send(InboxEvent::Surface(m.clone())).is_err() { let _ = queue.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |x| Some(x.saturating_sub(1))); } else {
            last_msg.store(now_ms() as u64, Ordering::Relaxed); }
        return; }
    let delivered = { let _gate = SURFACE_SEND_LOCK.lock().unwrap(); let ok = forward_to_surface_impl(cfg, m);
        if ok && cfg.surface_forward() && addressed_to_me(cfg, m) { mark_surface_delivered(&cfg.dir, journal, m); }
        ok };
    if !delivered { eprintln!("[ws] seq={} 外部投递未确认，保留 WAL、不 ACK；等待重投/重连重放", seq_of(m).unwrap_or(0)); return; }
    let seq = seq_of(m).unwrap_or(0); let (cfg_ack, agent_ack, base_ack) = (cfg.clone_lite(), agent.clone(), base.to_string());
    let detail = json!({"note": ack_note(cfg, "run 收到（已投递）", "run 收到（receipt）")}); let required = ack_required(m); thread::spawn(move || {
        let _ = ack_message(&cfg_ack, &agent_ack, &base_ack, seq, "done", &detail, required); }); let text = serde_json::to_string(m).unwrap_or_default();
    queue.fetch_add(1, Ordering::Relaxed);
    if tx.send(InboxEvent::Raw(text, false)).is_err() { let _ = queue.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |x| Some(x.saturating_sub(1))); }
    last_msg.store(now_ms() as u64, Ordering::Relaxed); }
fn run_poll(cfg: &Cfg, agent: &Agent, base: &str, max_duration: Option<Duration>) { let poll_s = crate::profile::detect()["poll_s"].as_u64().unwrap_or(4).max(1);
    let journal: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(journal_load(&cfg.dir))); let last_msg = Arc::new(AtomicU64::new(0));
    let poll_stop = Arc::new(AtomicBool::new(false)); let surface_status = Arc::new(Mutex::new(SurfaceStatus::default())); let mut surface_pump = if cfg.surface_forward() {
        Some(SurfacePump::new(cfg, journal.clone(), surface_status.clone())) } else { None }; let hb_handle = { let (cfg2, base2, journal2, last2, stop2, surface2) =
            (cfg.clone_lite(), base.to_string(), journal.clone(), last_msg.clone(), poll_stop.clone(), surface_status.clone()); thread::spawn(move || {
            let hb_agent = heartbeat_agent(&cfg2);
            let mut hb: u64 = 0; let mut need_launch = true;
            loop { if stop2.load(Ordering::Relaxed) { break; }
                hb += 1; let st = surface2.lock().unwrap().clone(); let queue_len = if cfg2.surface_forward() { st.queue_len } else { journal2.lock().unwrap().len() };
                let sent_full = need_launch; let body = heartbeat_payload(&cfg2, hb, queue_len, &journal2, &surface2, sent_full); let res = hb_agent
                    .post(&format!("{}/p/{}/heartbeat", base2, cfg2.project)).set("authorization", &format!("Bearer {}", cfg2.token)).set("connection", "close").set("x-sdk-version", env!("CARGO_PKG_VERSION")).send_json(body.clone());
                let res = if res.is_err() { hb_agent.post(&format!("{}/p/{}/heartbeat", base2, cfg2.project)).set("authorization", &format!("Bearer {}", cfg2.token))
                    .set("connection", "close").set("x-sdk-version", env!("CARGO_PKG_VERSION")).send_json(body) } else { res };
                let ok = handle_heartbeat_result(res, &mut need_launch, &cfg2, &hb_agent, &base2);
                if !ok { eprintln!("[poll] heartbeat 失败 hb={hb}"); }
                write_run_state(&cfg2.dir, &json!({ "connected": ok, "transport": "poll", "last_hb_ok": ok, "last_hb_ms": now_ms() as u64,
                    "last_msg_ms": last2.load(Ordering::Relaxed), "queue": queue_len, "unacked": journal2.lock().unwrap().len(),
                    "surface": {"kind": surface_kind(&cfg2), "state": st.state, "active_task_id": st.active_task, "queue": st.queue_len}, "pid": std::process::id(),
                })); let wait_until = Instant::now() + Duration::from_secs(runtime_heartbeat_s(&cfg2).max(1));
                while !stop2.load(Ordering::Relaxed) && Instant::now() < wait_until { thread::sleep(Duration::from_secs(1)); } } }) };
    let hb_only_poll = std::env::var("SYNAPSE_HB_ONLY").or_else(|_| std::env::var("YANSHI_HB_ONLY")).map(|v| v == "1").unwrap_or(false);
    let replay: Vec<Value> = if hb_only_poll { Vec::new() } else { journal.lock().unwrap().clone() };
    if let Some(pump) = surface_pump.as_mut() { if !hb_only_poll { for m in replay { pump.push(m); }
            pump.pump(agent, base, &last_msg); } } else { for m in replay { if !forward_to_surface(cfg, &m) { eprintln!("[poll] seq={} 重放投递失败，保留 WAL、不 ACK", seq_of(&m).unwrap_or(0)); continue; }
            if cfg.surface_forward() && addressed_to_me(cfg, &m) { mark_surface_delivered(&cfg.dir, &journal, &m); }
            if let Some(seq) = seq_of(&m) { let _ = ack_message(cfg, agent, base, seq, "done",
                                    &json!({"note": ack_note(cfg, "poll 启动重放（已投递）", "poll 启动重放（receipt）")}), ack_required(&m)); }
            let text = serde_json::to_string(&m).unwrap_or_default();
            if is_work_item(&m) { active_task_set(cfg, &m); }
            if let Some(cmd) = &cfg.exec_cmd { exec_task(cmd, &text); } else { println!("{text}"); }
            dequeue_message(&cfg.dir, &journal, &m);
            if is_work_item(&m) { active_task_clear(cfg, task_id_of(&m)); }
            last_msg.store(now_ms() as u64, Ordering::Relaxed); } }
    if hb_only_poll { loop { thread::sleep(Duration::from_secs(3600)); } }
    let started = Instant::now(); let mut surface_retry = SurfaceRetryBook::load(&cfg.dir);
    loop { if let Some(limit) = max_duration { if started.elapsed() >= limit { break; } }
        if let Some(pump) = surface_pump.as_mut() { pump.pump(agent, base, &last_msg); } else { let retried = retry_pending_surfaces(cfg, agent, base, &journal, &last_msg,
                                                &mut surface_retry);
            if retried > 0 { eprintln!("[poll] 重试补发 {retried} 条外部投递消息"); } }
        publish_events(cfg, agent, base);
        if let Some(msgs) = fetch_inbox(&cfg, &agent, &base, cursor_get(&cfg.dir), 5, Some(&journal), true) { for m in msgs {
                if is_noise(&cfg, &m) || !for_me(&cfg, &m) { continue; }
                if !enqueue_message(&cfg, &journal, &m) { continue; }
                if let Some(pump) = surface_pump.as_mut() { pump.push(m); continue; }
                let seq = seq_of(&m).unwrap_or(0);
                if !forward_to_surface(cfg, &m) { eprintln!("[poll] seq={seq} 外部投递失败，保留 WAL、不 ACK"); continue; }
                if cfg.surface_forward() && addressed_to_me(cfg, &m) { mark_surface_delivered(&cfg.dir, &journal, &m); }
                let _ = ack_message(&cfg, &agent, &base, seq, "done", &json!({"note": ack_note(cfg, "poll 收到（已投递）", "poll 收到（receipt）")}), ack_required(&m));
                let text = serde_json::to_string(&m).unwrap_or_default();
                if is_work_item(&m) { active_task_set(cfg, &m); }
                if let Some(cmd) = &cfg.exec_cmd { exec_task(cmd, &text); } else { println!("{text}"); }
                dequeue_message(&cfg.dir, &journal, &m);
                if is_work_item(&m) { active_task_clear(cfg, task_id_of(&m)); }
                last_msg.store(now_ms() as u64, Ordering::Relaxed); } }
        if let Some(pump) = surface_pump.as_mut() { pump.pump(agent, base, &last_msg); }
        thread::sleep(Duration::from_secs(poll_s)); }
    poll_stop.store(true, Ordering::Relaxed); let _ = hb_handle.join(); let mut st: Value = fs::read_to_string(cfg.dir.join("run.state.json")).ok()
        .and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!({})); st["connected"] = json!(false); st["transport"] = json!("poll");
    st["pid"] = json!(std::process::id()); write_run_state(&cfg.dir, &st); }
const STALL_MARKER: &str = "stall_restart.json";
fn stall_exit_s() -> u64 { std::env::var("SYNAPSE_STALL_EXIT_S").ok().and_then(|v| v.trim().parse::<u64>().ok()).unwrap_or(900).max(60) }
fn consume_stall_marker(cfg: &Cfg, journal: &Arc<Mutex<Vec<Value>>>) { let path = cfg.dir.join(STALL_MARKER);
    let Ok(txt) = fs::read_to_string(&path) else { return; }; let _ = fs::remove_file(&path); let v: Value = serde_json::from_str(&txt).unwrap_or_else(|_| json!({}));
    let id = v["task_id"].as_str().unwrap_or("").trim().to_string(); let at = v["at"].as_u64().unwrap_or(0);
    if id.is_empty() { return; }
    dequeue_task_messages(&cfg.dir, journal, &id, u64::MAX); let _ = fs::remove_file(active_task_path(&cfg.dir)); record_client_error("surface", format!("放弃重启前卡死的投递：{id}"),
                        Some(format!("stalled_at={at}"))); eprintln!("[surface] 重启前 {id} 投递卡死，已丢弃该任务的待投递消息"); }
fn spawn_stall_watchdog(cfg: &Cfg, stop: Arc<AtomicBool>) { let cfg2 = cfg.clone_lite();
    thread::spawn(move || { let limit_ms = stall_exit_s().saturating_mul(1000);
        loop { if stop.load(Ordering::Relaxed) { break; }
            thread::sleep(Duration::from_secs(15)); let since = DELIVERY_INFLIGHT_SINCE_MS.load(Ordering::Relaxed);
            if since == 0 { continue; }
            let now = now_ms() as u64;
            if now.saturating_sub(since) < limit_ms { continue; }
            let id = active_task_id(&cfg2).unwrap_or_else(|| "unknown".into()); let body = json!({"task_id": id, "at": now, "stalled_ms": now.saturating_sub(since)});
            let _ = atomic_write(&cfg2.dir.join(STALL_MARKER), body.to_string().as_bytes()); active_task_clear(&cfg2, None);
            record_client_error("surface", format!("外部投递卡死超过 {}s，重启自愈", limit_ms/1000), Some(id.clone())); eprintln!("[surface] {id} 投递调用卡死 {}s，写重启标记并退出（supervisor 拉起）", limit_ms/1000); std::process::exit(75); } }); }
fn run_ws(cfg: &Cfg, agent: &Agent, base: &str) -> bool { let ws_base = base.replace("https://", "wss://").replace("http://", "ws://");
    let journal: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(journal_load(&cfg.dir))); consume_stall_marker(cfg, &journal);
    let pending: Vec<Value> = { let g = journal.lock().unwrap(); g.clone() }; let (tx, rx) = mpsc::channel::<InboxEvent>();
    let (event_tx, event_rx) = mpsc::channel::<Value>(); { let cfg_ev = cfg.clone_lite(); thread::spawn(move || { while let Ok(ev) = event_rx.recv() {
                deliver_client_event(&cfg_ev, &ev); } }); }
    let state = Arc::new(Mutex::new(("idle".to_string(), String::new(), 0usize))); let surface_status = Arc::new(Mutex::new(SurfaceStatus::default()));
    let mut surface_pump = if cfg.surface_forward() { Some(SurfacePump::new(cfg, journal.clone(), surface_status.clone())) } else { None };
    let connected = Arc::new(AtomicBool::new(false)); let queue = Arc::new(AtomicUsize::new(0)); let last_msg = Arc::new(AtomicU64::new(0));
    let stop = Arc::new(AtomicBool::new(false)); let superseded = Arc::new(AtomicBool::new(false)); let state_gate = Arc::new(Mutex::new(()));
    spawn_stall_watchdog(cfg, stop.clone());
    for m in pending { if let Some(p) = surface_pump.as_mut() { p.push(m); } else { let text = serde_json::to_string(&m).unwrap_or_default();
            if tx.send(InboxEvent::Raw(text, true)).is_ok() { queue.fetch_add(1, Ordering::Relaxed); } } }
    if let Some(p) = surface_pump.as_ref() { queue.store(p.pending_len(), Ordering::Relaxed); }
    { let (cfg2, agent2, base2) = (cfg.clone_lite(), agent.clone(), base.to_string()); let tx2 = tx.clone(); let connected2 = connected.clone(); let queue2 = queue.clone();
        let last2 = last_msg.clone(); let journal2 = journal.clone(); let ws_base2 = ws_base.clone(); let stop2 = stop.clone(); let superseded2 = superseded.clone();
        let gate2 = state_gate.clone(); let event_tx2 = event_tx.clone(); thread::spawn(move || { let mut backoff = 1u64; let mut fails = 0u32;
            let connected_at: std::cell::Cell<Option<Instant>> = std::cell::Cell::new(None);
            loop { if stop2.load(Ordering::Relaxed) { break; }
                let ticket = match ws_ticket(&cfg2, &agent2, &base2) { Ok(t) => t, Err(e) => { fails += 1; eprintln!("[ws] 取票据失败({fails}/6)：{e}");
                        if fails >= 6 { eprintln!("[ws] 连续失败，回退轮询"); break; }
                        thread::sleep(Duration::from_secs(jitter(backoff))); backoff = (backoff * 2).min(30); continue; } };
                let url = format!("{}/p/{}/ws?ticket={}", ws_base2, cfg2.project, ticket);
                match ws_connect(&url) { Ok((mut sock, _r)) => { connected_at.set(Some(Instant::now())); fails = 0; connected2.store(true, Ordering::Relaxed);
                        println!("ws connected {}", url.split("/ws?").next().unwrap_or("")); let unacked = journal2.lock().unwrap().len();
                        write_ws_state(&cfg2.dir, true, queue2.load(Ordering::Relaxed), last2.load(Ordering::Relaxed), unacked, &gate2); {
                            use tungstenite::stream::MaybeTlsStream;
                            match sock.get_ref() { MaybeTlsStream::Plain(s) => { let _ = s.set_read_timeout(Some(Duration::from_secs(45))); }
                                MaybeTlsStream::Rustls(s) => { let _ = s.sock.set_read_timeout(Some(Duration::from_secs(45))); }
                                _ => {} } }
                        let _ = sock.send(Message::Ping(Vec::new().into()));
                        for _ in 0..10 { match fetch_inbox(&cfg2, &agent2, &base2, cursor_get(&cfg2.dir), 5, Some(&journal2), true) { Some(msgs) if !msgs.is_empty() => {
                                    for m in &msgs { deliver_ws(&cfg2, &agent2, &base2, &journal2, m, &tx2, &queue2, &last2); } }
                                _ => break, } }
                        publish_events(&cfg2, &agent2, &base2); let mut timeouts = 0u32;
                        loop { match sock.read() { Ok(Message::Text(t)) => { timeouts = 0; fails = 0;
                                    if let Ok(v) = serde_json::from_str::<Value>(&t) { if v["type"] == "msg" { deliver_ws(&cfg2, &agent2, &base2, &journal2, &v,
                                                       &tx2, &queue2, &last2); } else if v["type"] == "event" { let _ = event_tx2.send(v["event"].clone()); } } }
                                Ok(Message::Ping(p)) => { timeouts = 0; fails = 0; let _ = sock.send(Message::Pong(p)); }
                                Ok(Message::Pong(_)) => { timeouts = 0; fails = 0; }
                                Ok(Message::Close(frame)) => { if frame.as_ref().map(|f| u16::from(f.code) == 4001).unwrap_or(false) { eprintln!("[ws] 已被同一 agent 的新连接取代，本进程退出");
                                        superseded2.store(true, Ordering::Relaxed); } else { eprintln!("[ws] 服务端关闭连接"); }
                                    break; }
                                Ok(_) => {}
                                Err(tungstenite::Error::Io(ref e))
                                    if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => { timeouts += 1;
                                    let _ = sock.send(Message::Ping(Vec::new().into()));
                                    if timeouts >= 2 { eprintln!("[ws] 读两次超时，判定断线"); break; } }
                                Err(e) => { eprintln!("[ws] 读失败：{e}"); break; } } }
                        connected2.store(false, Ordering::Relaxed); let unacked = journal2.lock().unwrap().len();
                        write_ws_state(&cfg2.dir, false, queue2.load(Ordering::Relaxed), last2.load(Ordering::Relaxed), unacked, &gate2);
                        if connected_at.get().map(|t| t.elapsed() >= Duration::from_secs(10)).unwrap_or(true) { backoff = 1; }
                        if superseded2.load(Ordering::Relaxed) { break; }
                        fails += 1; eprintln!("[ws] 连接断开({fails}/6)，{}s 后重连", jitter(backoff));
                        if fails >= 6 { eprintln!("[ws] 连续断线，回退轮询"); break; } }
                    Err(e) => { fails += 1; eprintln!("[ws] 连接失败({fails}/6)：{e}");
                        if fails >= 6 { eprintln!("[ws] 连续失败，回退轮询"); break; } } }
                thread::sleep(Duration::from_secs(jitter(backoff))); backoff = (backoff * 2).min(30); } }); }
    drop(tx); { let (base2, proj, tok, aid, dir2) = (base.to_string(), cfg.project.clone(), cfg.token.clone(), cfg.agent_id.clone(), cfg.dir.clone());
        let st = state.clone(); let conn3 = connected.clone(); let q3 = queue.clone(); let last3 = last_msg.clone(); let journal3 = journal.clone(); let stop3 = stop.clone();
        let gate3 = state_gate.clone(); let surface4 = surface_status.clone(); let cfg4 = cfg.clone_lite(); thread::spawn(move || { let hb_agent = heartbeat_agent(&cfg4); let mut hb = 0u64;
            let mut need_launch = true;
            loop { if stop3.load(Ordering::Relaxed) { break; }
                hb += 1; let (ws, ph, _q) = { let g = st.lock().unwrap(); (g.0.clone(), g.1.clone(), g.2) }; let queue_now = q3.load(Ordering::Relaxed);
                let unacked = journal3.lock().unwrap().len(); let surf = surface4.lock().unwrap().clone(); let launch = launch_snapshot(&cfg4);
                let launch_hash = launch_digest(&launch); let mut body = json!({"hb": hb, "agent_id": aid,
                                  "work": {"state": ws, "phase": ph, "task_id": surf.active_task.clone()},
                                  "surface": {"kind": surface_kind(&cfg4), "backend": surface_backend(&cfg4), "target": surface_target(&cfg4), "forward": cfg4.surface_forward(),
                                               "state": surf.state, "active_task_id": surf.active_task.clone(), "queue": surf.queue_len},
                                  "max_parallel_tasks": if surface_kind(&cfg4) == "none" { 2 } else { 1 }, "load": collect_load(), "sdk_version": env!("CARGO_PKG_VERSION"),
                                  "launch_hash": launch_hash, "debug": debug_payload(), "errors": errors_payload(), "delivery_health": delivery_health_payload(),
                                  "queue": queue_now, "unacked": unacked});
                if need_launch { body["launch"] = launch; }
                let res = hb_agent.post(&format!("{}/p/{}/heartbeat", base2, proj)).set("authorization", &format!("Bearer {}", tok)).set("connection", "close").send_json(body.clone());
                let res = if res.is_err() { hb_agent.post(&format!("{}/p/{}/heartbeat", base2, proj)).set("authorization", &format!("Bearer {}", tok))
                    .set("connection", "close").send_json(body) } else { res };
                let ok = handle_heartbeat_result(res, &mut need_launch, &cfg4, &hb_agent, &base2); let _g = gate3.lock().unwrap();
                let connected_now = conn3.load(Ordering::Relaxed); write_run_state(&dir2, &json!({ "connected": connected_now, "transport": "ws", "last_hb_ok": ok,
                    "last_hb_ms": now_ms() as u64, "last_msg_ms": last3.load(Ordering::Relaxed), "queue": queue_now, "unacked": unacked,
                    "surface": {"kind": surface_kind(&cfg4), "state": surf.state, "active_task_id": surf.active_task.clone(), "queue": surf.queue_len},
                    "pid": std::process::id(), })); drop(_g); thread::sleep(Duration::from_secs(runtime_heartbeat_s(&cfg4).max(1))); } }); }
    let mut surface_retry = SurfaceRetryBook::load(&cfg.dir);
    loop { match rx.recv_timeout(Duration::from_secs(5)) { Ok(InboxEvent::Surface(v)) => { if surface_pump.is_none() && cfg.surface_forward() {
                    surface_pump = Some(SurfacePump::new(cfg, journal.clone(), surface_status.clone())); }
                if let Some(pump) = surface_pump.as_mut() { pump.push(v); pump.pump(agent, base, &last_msg); queue.store(pump.pending_len(), Ordering::Relaxed);
                    let st = surface_status.lock().unwrap().clone(); let mut g = state.lock().unwrap();
                    g.0 = if st.active_task.is_some() { "busy".into() } else { "idle".into() }; g.1 = st.active_task.clone().unwrap_or_else(|| "等指令".into());
                    g.2 = pump.pending_len(); } }
            Ok(InboxEvent::Raw(task, replay)) => { let parsed = serde_json::from_str::<Value>(&task).ok(); let title = parsed.as_ref()
                    .and_then(|v| v["payload"]["title"].as_str().map(|x| x.to_string())).unwrap_or_default();
                { let mut g = state.lock().unwrap(); g.0 = "busy".into(); g.1 = title.clone(); }
                let mut delivered = true;
                if replay { if let Some(v) = &parsed { if !forward_to_surface(cfg, v) { delivered = false; } else if cfg.surface_forward() && addressed_to_me(cfg, v) {
                            mark_surface_delivered(&cfg.dir, &journal, v); } }
                    if delivered { if let Some(v) = &parsed { if let Some(seq) = seq_of(v) { let _ = ack_message(cfg, agent, base, seq, "done",
                                                    &json!({"note": ack_note(cfg, "run 启动重放（已投递）", "run 启动重放（receipt）")}), ack_required(v)); } } } }
                if delivered { if let Some(v) = &parsed { if is_work_item(v) { active_task_set(cfg, v); } }
                    if let Some(cmd) = &cfg.exec_cmd { exec_task(cmd, &task); } else { println!("{task}"); }
                    if let Some(v) = &parsed { dequeue_message(&cfg.dir, &journal, v);
                        if is_work_item(v) { active_task_clear(cfg, task_id_of(v)); } } } else if let Some(v) = &parsed { eprintln!("[ws] seq={} 重放投递失败，保留 WAL、不 ACK", seq_of(v).unwrap_or(0)); }
                let _ = queue.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |x| Some(x.saturating_sub(1)));
                { let mut g = state.lock().unwrap(); g.0 = "idle".into(); g.1 = "等指令".into(); } }
            Err(mpsc::RecvTimeoutError::Timeout) => { if let Some(pump) = surface_pump.as_mut() { pump.pump(agent, base, &last_msg);
                    queue.store(pump.pending_len(), Ordering::Relaxed); let st = surface_status.lock().unwrap().clone(); let mut g = state.lock().unwrap();
                    g.0 = if st.active_task.is_some() { "busy".into() } else { "idle".into() }; g.1 = st.active_task.clone().unwrap_or_else(|| "等指令".into());
                    g.2 = pump.pending_len(); } else { let n = retry_pending_surfaces(cfg, agent, base, &journal, &last_msg, &mut surface_retry);
                    if n > 0 { eprintln!("[ws] 空闲重试补发 {n} 条外部投递消息"); } } }
            Err(mpsc::RecvTimeoutError::Disconnected) => break, } }
    stop.store(true, Ordering::Relaxed); connected.store(false, Ordering::Relaxed); superseded.load(Ordering::Relaxed) }
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn surface_retry_delay_doubles_then_caps() { assert_eq!(SurfaceRetryBook::delay_ms(1), 5_000); assert_eq!(SurfaceRetryBook::delay_ms(2), 10_000);
        assert_eq!(SurfaceRetryBook::delay_ms(3), 20_000); assert_eq!(SurfaceRetryBook::delay_ms(4), 40_000);
        assert_eq!(SurfaceRetryBook::delay_ms(7), SURFACE_RETRY_MAX_DELAY_MS); assert_eq!(SurfaceRetryBook::delay_ms(64), SURFACE_RETRY_MAX_DELAY_MS); }
    #[test]
    fn surface_retry_backs_off_then_halts_and_survives_restart() { let dir = scratch("retry-halt"); let mut book = SurfaceRetryBook::load(&dir); let seq = 4242u64;
        let t0 = 1_000_000u64; assert!(book.due(seq, t0)); book.on_failure(seq, "点击后 composer 未获得键盘焦点", t0); assert!(!book.due(seq, t0 + 1)); assert!(!book.due(seq, t0 + 4_999));
        assert!(book.due(seq, t0 + 5_000)); book.on_failure(seq, "still failing", t0); assert!(!book.due(seq, t0 + 9_999)); assert!(book.due(seq, t0 + 10_000));
        for _ in 2..SURFACE_RETRY_MAX_ATTEMPTS { book.on_failure(seq, "still failing", t0); }
        assert!(!book.due(seq, t0 + 10_000_000)); assert_eq!(book.summary()["halted"].as_array().map(|a| a.len()), Some(1)); let mut reloaded = SurfaceRetryBook::load(&dir);
        assert!(!reloaded.due(seq, t0 + 10_000_000)); assert_eq!(reloaded.reset(Some(seq)), 1); assert!(reloaded.due(seq, t0)); assert_eq!(reloaded.summary()["tracked"], 0);
    }
    #[test]
    fn surface_retry_budget_is_per_message_and_clears_on_success() { let dir = scratch("retry-per-seq"); let mut book = SurfaceRetryBook::load(&dir); let t0 = 2_000_000u64;
        for _ in 0..SURFACE_RETRY_MAX_ATTEMPTS { book.on_failure(101, "boom", t0); }
        assert!(!book.due(101, t0 + 10_000_000)); assert!(book.due(202, t0 + 10_000_000)); book.on_failure(202, "boom", t0); book.on_success(202);
        assert!(book.due(202, t0 + 1), "成功后应清账，重新从即时重试开始"); assert_eq!(book.summary()["tracked"], 1, "另一条仍然被记账"); assert_eq!(book.reset(None), 1);
        assert!(book.due(101, t0 + 10_000_000)); }
    #[test]
    fn retry_reset_from_another_process_is_seen_without_restart() { let dir = scratch("retry-external-reset"); let mut running = SurfaceRetryBook::load(&dir); let seq = 7777u64;
        for _ in 0..SURFACE_RETRY_MAX_ATTEMPTS { running.on_failure(seq, "boom", 1_000_000); }
        assert!(!running.due(seq, 10_000_000)); let mut cli = SurfaceRetryBook::load(&dir); assert_eq!(cli.reset(Some(seq)), 1);
        std::thread::sleep(std::time::Duration::from_millis(20)); assert!(running.due(seq, 10_000_000), "外部 reset 后 due 应重新读取文件"); }
    #[test]
    fn window_send_app_keeps_doubao_on_legacy_path() { assert_eq!(window_send_app("", "", "豆包 - 主窗口"), "");
        assert_eq!(window_send_app("", "豆包", "豆包 - 主窗口"), ""); assert_eq!(window_send_app("", "", "WorkBuddy - 任务"), "WorkBuddy");
        assert_eq!(window_send_app("", "WorkBuddy", "任意标题"), "WorkBuddy"); assert_eq!(window_send_app("豆包", "", "WorkBuddy - 任务"), "豆包"); }
    #[test]
    fn launch_argv_redacts_token_and_proxy_values() { let argv = vec!["synapse-agent".to_string(), "run".to_string(), "--token".to_string(), "secret-token".to_string(),
            "--proxy".to_string(), "http://user:pass@proxy".to_string(), "--token=abc".to_string(), "--window".to_string(), "0".to_string(),
            "--admin-token=xyz".to_string(), "--secret".to_string(), "s".to_string(),]; let got = redacted_argv(&argv); assert_eq!(got, vec![
            "synapse-agent".to_string(), "run".to_string(), "--token".to_string(), "***".to_string(), "--proxy".to_string(), "***".to_string(),
            "--token=***".to_string(), "--window".to_string(), "0".to_string(), "--admin-token=***".to_string(), "--secret".to_string(), "***".to_string(),]); }
    #[test]
    fn launch_snapshot_reports_delivery_switches() { let dir = scratch("launch-snapshot"); let mut cfg = test_cfg(dir); let off = launch_snapshot(&cfg);
        assert_eq!(off["kind"], "rust"); assert_eq!(off["delivery"]["auto"], false); assert_eq!(off["delivery"]["kind"], "none");
        cfg.window_forward = true; cfg.window_app = "豆包".into(); let on = launch_snapshot(&cfg); assert_eq!(on["delivery"]["auto"], true);
        assert_eq!(on["delivery"]["kind"], "window"); assert_eq!(on["delivery"]["target"], "豆包");
        cfg.window_forward = false; cfg.tmux_forward = true; cfg.tmux_target = "w1:p1".into(); let term = launch_snapshot(&cfg);
        assert_eq!(term["delivery"]["kind"], "tmux"); assert_eq!(term["delivery"]["backend"], "herdr"); }
    #[test]
    fn launch_digest_is_stable_and_changes_with_target() { let dir = scratch("launch-digest"); let mut cfg = test_cfg(dir); cfg.window_forward = true;
        cfg.window_app = "豆包".into(); let a = launch_snapshot(&cfg); let b = launch_snapshot(&cfg); assert_eq!(launch_digest(&a), launch_digest(&b));
        cfg.window_app = "另一个窗口".into(); let c = launch_snapshot(&cfg); assert_ne!(launch_digest(&a), launch_digest(&c)); }
    #[test]
    fn canonical_json_ignores_object_key_order() { let a: Value = serde_json::from_str(r#"{"z":1,"a":{"y":2,"b":3}}"#).unwrap(); let b: Value = serde_json::from_str(r#"{"a":{"b":3,"y":2},"z":1}"#).unwrap();
        assert_eq!(canonical_json(&a), canonical_json(&b)); }
    #[test]
    fn state_dir_cli_override_wins_over_env_and_default() { let got = resolve_state_dir(Some("/tmp/cli-dir"), Some("/tmp/env-dir"), "/tmp/home-x");
        assert_eq!(got, PathBuf::from("/tmp/cli-dir")); }
    #[test]
    fn state_dir_env_override_wins_over_default() { let got = resolve_state_dir(None, Some("/tmp/env-dir"), "/tmp/home-x"); assert_eq!(got, PathBuf::from("/tmp/env-dir")); }
    #[test]
    fn state_dir_blank_overrides_fall_through_to_default() { let home = scratch("statedir-home");
        let got = resolve_state_dir(Some("  "), Some(""), home.to_str().unwrap()); assert_eq!(got, home.join(".synapse-agent")); }
    #[test]
    fn state_dir_default_keeps_legacy_yanshi_fallback() { let home = scratch("statedir-legacy"); fs::create_dir_all(home.join(".yanshi-agent")).unwrap();
        let got = resolve_state_dir(None, None, home.to_str().unwrap()); assert_eq!(got, home.join(".yanshi-agent"));
        let got2 = resolve_state_dir(Some("/tmp/cli-dir"), None, home.to_str().unwrap()); assert_eq!(got2, PathBuf::from("/tmp/cli-dir")); }
    fn scratch(name: &str) -> PathBuf { let dir = std::env::temp_dir().join(format!("synapse-test-{}-{}", std::process::id(), name)); let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap(); dir }
    fn test_cfg(dir: PathBuf) -> Cfg { Cfg { cmd: "run".into(), endpoint: "https://example.invalid".into(), project: "p".into(), token: "t".into(),
            agent_id: "a1".into(), role: "agent".into(), dir, heartbeat_s: 30, exec_cmd: None, event_cmd: None, window_app: String::new(),
            window_conversation: String::new(), window_forward: false, tmux_target: String::new(), tmux_forward: false, tmux_verify: true, sources: HashMap::new(), } }
    fn test_cfg_admin(dir: PathBuf) -> Cfg { let mut cfg = test_cfg(dir); cfg.role = "admin".into(); cfg }
    #[cfg(unix)]
    #[test]
    fn upgrade_mode_preserves_exec_bit() { use std::os::unix::fs::PermissionsExt; let dir = scratch("upgrade-mode"); let current = dir.join("synapse-agent");
        let tmp = dir.join("synapse-agent.new"); fs::write(&current, b"old").unwrap(); fs::set_permissions(&current, fs::Permissions::from_mode(0o751)).unwrap();
        fs::write(&tmp, b"new").unwrap(); let before = fs::metadata(&tmp).unwrap().permissions().mode() & 0o777; assert_eq!(before & 0o111, 0, "fixture tmp file must start without exec bits");
        apply_upgrade_mode(tmp.to_str().unwrap(), &current).unwrap(); let mode = fs::metadata(&tmp).unwrap().permissions().mode() & 0o777; assert_eq!(mode, 0o751, "tmp must inherit the old binary's mode before rename");
    }
    #[cfg(unix)]
    #[test]
    fn upgrade_mode_restores_exec_bit_when_current_is_0644() { use std::os::unix::fs::PermissionsExt; let dir = scratch("upgrade-mode-0644"); let current = dir.join("synapse-agent");
        let tmp = dir.join("synapse-agent.new"); fs::write(&current, b"old").unwrap(); fs::set_permissions(&current, fs::Permissions::from_mode(0o644)).unwrap();
        fs::write(&tmp, b"new").unwrap(); apply_upgrade_mode(tmp.to_str().unwrap(), &current).unwrap();
        let mode = fs::metadata(&tmp).unwrap().permissions().mode() & 0o777; assert_eq!(mode, 0o755, "upgrade must add exec bits when the old binary is 0644"); }
    #[cfg(unix)]
    #[test]
    fn ensure_executable_repairs_0644_after_rename() { use std::os::unix::fs::PermissionsExt; let dir = scratch("ensure-executable"); let bin = dir.join("synapse-agent");
        fs::write(&bin, b"new").unwrap(); fs::set_permissions(&bin, fs::Permissions::from_mode(0o644)).unwrap(); ensure_executable(&bin).unwrap();
        assert_eq!(fs::metadata(&bin).unwrap().permissions().mode() & 0o777, 0o755); }
    #[cfg(unix)]
    #[test]
    fn upgrade_mode_strips_special_bits() { use std::os::unix::fs::PermissionsExt; let dir = scratch("upgrade-mode-special"); let current = dir.join("synapse-agent");
        let tmp = dir.join("synapse-agent.new"); fs::write(&current, b"old").unwrap(); fs::set_permissions(&current, fs::Permissions::from_mode(0o4751)).unwrap();
        fs::write(&tmp, b"new").unwrap(); apply_upgrade_mode(tmp.to_str().unwrap(), &current).unwrap();
        let mode = fs::metadata(&tmp).unwrap().permissions().mode() & 0o777; assert_eq!(mode, 0o751, "special bits must not be copied to the downloaded binary"); }
    #[test]
    fn direct_probe_reaches_local_listener() { use std::io::{Read, Write}; let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port(); let server = std::thread::spawn(move || { if let Ok((mut s, _)) = listener.accept() { let mut buf = [0u8; 512];
                let _ = s.read(&mut buf); let _ = s.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}"); } }); let endpoint = format!("http://127.0.0.1:{port}"); assert!(probe_direct(&endpoint).is_some(), "live local listener must probe reachable");
        let _ = server.join(); }
    #[test]
    fn direct_probe_dead_port_is_unreachable() { let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        assert!(probe_direct(&format!("http://127.0.0.1:{port}")).is_none(), "refused port must probe unreachable after retries"); }
    #[test]
    fn cursor_is_atomic_and_readable() { let dir = scratch("cursor"); cursor_set(&dir, 7); assert_eq!(cursor_get(&dir), 7); cursor_set(&dir, 9);
        assert_eq!(cursor_get(&dir), 9); let raw = fs::read_to_string(dir.join("cursor.json")).unwrap(); assert!(serde_json::from_str::<Value>(&raw).is_ok(), "cursor must stay valid JSON"); }
    #[test]
    fn event_cursor_is_independent_from_task_cursor() { let dir = scratch("event-cursor"); cursor_set(&dir, 41); event_cursor_set(&dir, 7);
        assert_eq!(cursor_get(&dir), 41, "消费消息不能推进事件游标"); assert_eq!(event_cursor_get(&dir), 7, "事件游标独立落盘"); event_epoch_set(&dir, "ep-a");
        assert_eq!(event_epoch_get(&dir), "ep-a"); }
    #[test]
    fn client_event_is_logged_not_persisted_as_task() { let dir = scratch("event-log"); let cfg = test_cfg(dir.clone());
        let event = json!({"id": "evt-p-9", "type": "submission.created", "seq": 9, "task_id": "t1", "submission_id": "s1"}); deliver_client_event(&cfg, &event);
        assert_eq!(event_cursor_get(&dir), 9); let log = fs::read_to_string(dir.join("events.jsonl")).unwrap();
        let last: Value = serde_json::from_str(log.lines().last().unwrap()).unwrap(); assert_eq!(last["type"], "submission.created");
        assert!(journal_load(&dir).is_empty(), "事件绝不能进入任务 WAL"); }
    #[test]
    fn enqueue_persists_wal_and_advances_cursor() { let dir = scratch("enqueue"); let cfg = test_cfg(dir.clone()); let journal = Arc::new(Mutex::new(Vec::new()));
        let msg = json!({"seq": 5, "topic": "task", "payload": {"title": "x"}}); assert!(enqueue_message(&cfg, &journal, &msg));
        assert_eq!(cursor_get(&dir), 5); assert_eq!(journal_load(&dir).len(), 1, "WAL must survive in memory->disk"); assert!(!enqueue_message(&cfg, &journal, &msg), "same seq must not duplicate");
        assert_eq!(journal_load(&dir).len(), 1); dequeue_message(&dir, &journal, &msg); assert_eq!(journal_load(&dir).len(), 0); assert_eq!(cursor_get(&dir), 5, "ack/processing must not rewind cursor");
        let msg6 = json!({"seq": 6, "topic": "task", "payload": {"title": "y"}}); journal.lock().unwrap().push(msg6.clone());
        journal_save(&dir, &journal.lock().unwrap()); cursor_set(&dir, 5); assert!(!enqueue_message(&cfg, &journal, &msg6)); assert_eq!(cursor_get(&dir), 6, "duplicate in WAL must still advance cursor");
        assert_eq!(journal_load(&dir).len(), 1); let m7 = json!({"seq": 7, "topic": "task", "dedupe_key": "task:d1", "payload": {"title": "z"}});
        let m9 = json!({"seq": 9, "topic": "task", "dedupe_key": "task:d1", "payload": {"title": "z"}}); assert!(enqueue_message(&cfg, &journal, &m7));
        assert!(!enqueue_message(&cfg, &journal, &m9), "same dedupe_key must be idempotent"); assert_eq!(cursor_get(&dir), 9); assert_eq!(journal_load(&dir).len(), 2);
        dequeue_message(&dir, &journal, &m9); assert_eq!(journal_load(&dir).len(), 1); }
    #[test]
    fn epoch_reset_drops_old_cursor_and_wal() { let dir = scratch("epoch"); let cfg = test_cfg(dir.clone());
        let journal = Arc::new(Mutex::new(vec![json!({"seq": 42, "topic": "task"})])); cursor_set(&dir, 42); epoch_set(&dir, "old");
        reset_room_state(&cfg, "new", Some(&journal)); assert_eq!(cursor_get(&dir), 0); assert_eq!(epoch_get(&dir), "new"); assert!(journal_load(&dir).is_empty());
        assert!(journal.lock().unwrap().is_empty()); }
    #[test]
    fn epoch_reset_without_memory_journal_clears_disk_wal() { let dir = scratch("epoch-none"); let cfg = test_cfg(dir.clone());
        journal_save(&dir, &[json!({"seq": 42, "topic": "task"})]); reset_room_state(&cfg, "new", None); assert_eq!(cursor_get(&dir), 0);
        assert_eq!(epoch_get(&dir), "new"); assert!(journal_load(&dir).is_empty()); }
    #[test]
    fn noise_and_target_filter() { let dir = scratch("filter"); let cfg = test_cfg(dir.clone()); let admin_cfg = test_cfg_admin(dir);
        assert!(is_noise(&cfg, &json!({"topic": "ack", "payload": {}})));
        assert!(is_noise(&cfg, &json!({"topic": "announce", "sender": "a1", "to": null})));
        assert!(!is_noise(&cfg, &json!({"topic": "task", "sender": "admin"})));
        assert!(for_me(&cfg, &json!({"topic": "announce", "sender": "admin", "to": null})));
        assert!(for_me(&admin_cfg, &json!({"topic": "announce", "sender": "admin", "to": null})));
        assert!(!for_me(&cfg, &json!({"topic": "announce", "sender": "b2", "to": null})));
        assert!(for_me(&admin_cfg, &json!({"topic": "announce", "sender": "b2", "to": null})));
        assert!(for_me(&cfg, &json!({"topic": "task", "to": "a1"}))); assert!(!for_me(&cfg, &json!({"topic": "task", "to": "b2"})));
        assert!(for_me(&cfg, &json!({"topic": "task", "to": ["b2", "a1"]})));
        assert!(!for_me(&cfg, &json!({"topic": "task", "to": ["b2", "c3"]}))); }
    #[test]
    fn tmux_verify_flag_parses_truthy_values() { assert!(cfg_truthy("1")); assert!(cfg_truthy("true")); assert!(!cfg_truthy("0"));
        assert!(!cfg_truthy("false")); assert!(!cfg_truthy("off")); }
    #[test]
    fn window_filter_skips_project_events() { let dir = scratch("window-filter"); let cfg = test_cfg(dir.clone()); let admin_cfg = test_cfg_admin(dir); let artifact = json!({
            "seq": 99, "sender": "b2", "to": null, "topic": "artifact", "kind": "report", "payload": {"title": "T-FIX done"} });
        assert!(is_surface_noise(&cfg, &artifact)); let released = json!({ "seq": 100, "sender": "b2", "to": null, "topic": "task",
            "kind": "released", "payload": {"task_id": "T-1"} }); assert!(is_surface_noise(&cfg, &released)); let report = json!({
            "sender": "b2", "to": null, "topic": "report", "kind": "report", "payload": {"text": "done"} });
        assert!(is_surface_noise(&cfg, &report)); let admin_bc = json!({ "sender": "admin", "to": null, "topic": "announce",
            "kind": "broadcast", "payload": {"title": "git pull"} }); assert!(!is_surface_noise(&cfg, &admin_bc)); assert!(!is_surface_noise(&admin_cfg, &admin_bc));
        let agent_bc = json!({ "sender": "b2", "to": null, "topic": "announce", "kind": "broadcast", "payload": {"title": "我这里完成了"} });
        assert!(is_surface_noise(&cfg, &agent_bc)); assert!(!is_surface_noise(&admin_cfg, &agent_bc)); let issue = json!({
            "sender": "admin", "to": null, "topic": "issue", "kind": "closed", "payload": {"issue_id": "ISS-1", "title": "已修"} });
        assert!(is_surface_noise(&cfg, &issue)); assert!(!is_surface_noise(&admin_cfg, &issue)); let legacy_task = json!({
            "sender": "admin", "to": null, "topic": "task",
            "kind": "task", "payload": {"task_id": "T-OLD", "title": "旧任务", "work_item": true} }); assert!(is_surface_noise(&cfg, &legacy_task));
        let admin_dm = json!({ "sender": "admin", "to": "a1", "topic": "task", "kind": "task", "payload": {"title": "do it"} });
        assert!(!is_surface_noise(&cfg, &admin_dm)); let agent_dm = json!({ "sender": "b2", "to": "a1", "topic": "task",
            "kind": "task", "payload": {"title": "review"} }); assert!(!is_surface_noise(&cfg, &agent_dm)); let admin_reassigned = json!({
            "seq": 101, "sender": "admin", "to": "a1", "topic": "task", "kind": "reassigned",
            "payload": {"task_id": "T-2", "title": "转派", "body": "do it"} }); assert!(!is_task_notice(&admin_reassigned));
        assert!(!is_surface_noise(&cfg, &admin_reassigned)); }
    #[test]
    fn lifecycle_claimed_does_not_clear_active() { let claimed = json!({"seq": 2, "topic": "task", "kind": "claimed", "to": "a1", "payload": {"task_id": "T-1"}});
        assert!(is_task_lifecycle(&claimed)); assert!(!task_lifecycle_closes("claimed")); assert!(task_lifecycle_closes("done"));
        assert!(!lifecycle_clears_active(Some("T-1"), &claimed), "代绑 claim 的 kind=claimed 不能清 active_task");
        let done = json!({"seq": 3, "topic": "task", "kind": "done", "to": "a1", "payload": {"task_id": "T-1"}});
        assert!(lifecycle_clears_active(Some("T-1"), &done)); assert!(!lifecycle_clears_active(Some("T-2"), &done));
        let requeued = json!({"seq": 4, "topic": "task", "kind": "requeued", "to": "a1", "payload": {"task_id": "T-1", "work_item": false}});
        assert!(lifecycle_clears_active(Some("T-1"), &requeued), "管理侧退回公共池后不能继续占着本地 active 锁"); }
    #[test]
    fn auto_next_response_uses_delivery_seq_without_marking_prompt_delivered() { let dir = scratch("next-delivery"); let cfg = test_cfg(dir);
        let resp = json!({"next_task": {"task_id": "T-2", "title": "next", "body": "b"}, "next_delivery": {"queued": true, "seq": 777}, "claim_id": "c-2"});
        assert!(apply_next_response(&cfg, &resp, "T-1")); assert_eq!(active_task_id(&cfg).as_deref(), Some("T-2"));
        assert_eq!(active_task_claim_id(&cfg, "T-2").as_deref(), Some("c-2")); assert_eq!(active_task_load(&cfg.dir).and_then(|v| v["seq"].as_u64()), Some(777));
        assert!(!active_task_prompt_delivered(&cfg, "T-2"), "仍由 SurfacePump 兜底投递，只由窗口忙碌检测决定是否补发"); }
    #[test]
    fn terminal_event_releases_active_lock() { let dir = scratch("event-active-release"); let cfg = test_cfg(dir); active_task_set_id(&cfg, "T-1", 42, "do it");
        assert!(active_task_load(&cfg.dir).is_some()); assert!(!event_closes_active(&cfg, &json!({"type": "task.queued", "task_id": "T-1"})));
        assert!(active_task_load(&cfg.dir).is_some()); assert!(event_closes_active(&cfg, &json!({"type": "task.done", "data": {"task_id": "T-1"}})));
        assert!(active_task_load(&cfg.dir).is_none()); }
    #[test]
    fn active_task_prompt_flag_tracks_surface_delivery() { let dir = scratch("active-prompt"); let cfg = test_cfg(dir); active_task_set_id(&cfg, "T-2", 9, "next");
        assert!(!active_task_prompt_delivered(&cfg, "T-2")); active_task_mark_prompt_delivered(&cfg, "T-2", 159450);
        assert!(active_task_prompt_delivered(&cfg, "T-2")); assert_eq!(active_task_load(&cfg.dir).unwrap()["prompt_seq"], json!(159450));
        let delivered = json!({"topic": "task", "seq": 159450, "payload": {"task_id": "T-2"}});
        assert!(same_task_prompt_already_delivered(&cfg, Some("T-2"), &delivered));
        assert!(!same_task_prompt_already_delivered(&cfg, Some("T-2"), &json!({"topic": "task", "seq": 159451, "payload": {"task_id": "T-2"}})));
        assert!(!same_task_prompt_already_delivered(&cfg, Some("T-9"), &delivered));
        active_task_set_id(&cfg, "T-2", 10, "next"); assert!(active_task_prompt_delivered(&cfg, "T-2"), "同一任务更新不应重置已投递标记");
        active_task_set_id(&cfg, "T-3", 11, "other"); assert!(!active_task_prompt_delivered(&cfg, "T-3")); }
    #[test]
    fn active_task_claim_id_is_fenced_and_preserved_for_same_task() { let dir = scratch("active-claim"); let cfg = test_cfg(dir);
        active_task_set_id(&cfg, "T-2", 1, "task"); active_task_set_claim(&cfg, "T-2", "claim-a");
        assert_eq!(active_task_claim_id(&cfg, "T-2").as_deref(), Some("claim-a"));
        active_task_set_id(&cfg, "T-2", 2, "task"); assert_eq!(active_task_claim_id(&cfg, "T-2").as_deref(), Some("claim-a"), "同任务更新不应丢 claim_id");
        let replay = json!({"seq": 2, "topic": "task", "payload": {"task_id": "T-2", "title": "task", "directive": {"claim_id": null}}});
        active_task_mark_prompt_delivered(&cfg, "T-2", 2); active_task_set(&cfg, &replay);
        assert_eq!(active_task_claim_id(&cfg, "T-2").as_deref(), Some("claim-a"), "同 seq 重放不能清掉 active claim");
        active_task_clear_claim(&cfg, "T-2"); assert_eq!(active_task_claim_id(&cfg, "T-2"), None, "released/reassigned 任务必须清掉旧 claim_id");
        active_task_set_id(&cfg, "T-3", 3, "other"); assert_eq!(active_task_claim_id(&cfg, "T-3"), None); }
    #[test]
    fn tmux_message_flat_and_marker() { let raw = "[Synapse #12] 定向\ngit pull\n第二段"; assert_eq!(flatten_hub_message(raw), "[Synapse #12] 定向 git pull 第二段"); assert_eq!(message_marker(raw), Some("[Synapse #12]"));
        assert_eq!(message_marker("plain text"), None); }
    #[test]
    fn hub_message_formats_for_composer() { let m = json!({"seq": 12, "payload": {"title": "定向", "body": "git pull"}});
        assert_eq!(format_hub_message(&m).as_deref(), Some("[Synapse #12] 定向\ngit pull"));
        let task = json!({"seq": 3, "payload": {"task": {"title": "t", "body": "b"}}});
        assert_eq!(format_hub_message(&task).as_deref(), Some("[Synapse #3] t\nb")); assert_eq!(format_hub_message(&json!({"payload": {}})), None);
        assert!(is_task_notice(&json!({"kind": "task_notice"}))); assert!(is_task_notice(&json!({"topic": "task", "kind": "released"})));
        assert!(!is_task_notice(&json!({"kind": "task", "payload": {"title": "x"}})));
        let work = json!({"seq": 9, "topic": "task", "kind": "task", "payload": {"task_id": "T-1", "title": "do", "body": "it",
                                      "work_item": true}}); assert!(is_work_item(&work)); assert_eq!(format_hub_message(&work).as_deref(), Some("[Synapse #9] [task:T-1] do\nit"));
        let mut notice = json!({"seq": 10, "topic": "admin", "kind": "notice",
                                "payload": {"title": "提醒", "body": "继续", "notice": true}}); assert!(is_notice(&notice));
        notice["_surface_notice"] = json!(true); assert_eq!(format_hub_message(&notice).as_deref(), Some("[Synapse #10] [提醒，不是新任务] 提醒\n继续")); } }
#[cfg(test)]
mod manifest_tests {
    use super::*;
    #[test]
    fn selects_by_platform_not_first_entry() { let man = json!({"binaries": [{"platform": "linux-x86_64", "url": "/dl/linux"}, {"platform": "windows-x86_64", "url": "/dl/win"}
        ]}); let tags = vec!["windows-x86_64".to_string()]; let b = find_manifest_binary(&man, &tags).unwrap(); assert_eq!(b["url"].as_str(), Some("/dl/win")); }
    #[test]
    fn missing_platform_is_none() { let man = json!({"binaries": [{"platform": "linux-x86_64"}]}); let tags = vec!["darwin-arm64".to_string()];
        assert!(find_manifest_binary(&man, &tags).is_none()); }
    #[test]
    fn explicit_override_is_single_tag() { let tags = upgrade_platform_tags("linux-x86_64-gnu"); assert_eq!(tags, vec!["linux-x86_64-gnu".to_string()]); }
    #[test]
    fn auto_upgrade_version_compare_is_numeric() { assert!(version_gt("0.6.2", "0.6.1")); assert!(version_gt("0.7.0", "0.6.99"));
        assert!(!version_gt("0.6.1", "0.6.1")); assert!(!version_gt("0.6.0", "0.6.1")); assert!(version_gt("0.6.10", "0.6.9"));
        assert!(!version_gt("0.6.1.0", "0.6.1")); assert!(!version_gt("0.6.1-beta", "0.6.1")); assert!(!version_gt("0.6.1-rc.1", "0.6.1"));
        assert!(!version_gt("garbage", "0.6.1")); }
    #[test]
    fn auto_upgrade_decision_prefers_newer_and_detects_rebuild() { let d = auto_upgrade_decision("0.6.2", "0.6.1", "a", "b");
        assert_eq!(d["update"].as_bool(), Some(true)); assert_eq!(d["reason"].as_str(), Some("version"));
        let d = auto_upgrade_decision("0.6.1", "0.6.1", "aa", "AA"); assert_eq!(d["update"].as_bool(), Some(false));
        assert_eq!(d["reason"].as_str(), Some("same_version_same_hash")); let d = auto_upgrade_decision("0.6.1", "0.6.1", "new", "old");
        assert_eq!(d["update"].as_bool(), Some(true)); assert_eq!(d["reason"].as_str(), Some("same_version_new_hash"));
        let d = auto_upgrade_decision("0.6.0", "0.6.1", "new", "old"); assert_eq!(d["update"].as_bool(), Some(false));
        assert_eq!(d["reason"].as_str(), Some("server_older")); let d = auto_upgrade_decision("not-a-version", "0.6.1", "new", "old");
        assert_eq!(d["update"].as_bool(), Some(false)); assert_eq!(d["reason"].as_str(), Some("unparsable_version")); }
    #[test]
    fn auto_upgrade_task_name_is_sanitized() { assert_eq!(auto_task_name("dou-win-133"), "synapse-agent-dou-win-133"); assert_eq!(auto_task_name("a/b c"), "synapse-agent-a-b-c");
        assert_eq!(auto_task_name(""), "synapse-agent-default"); }
    #[test]
    fn auto_upgrade_restart_args_drop_plaintext_token() { let got = strip_token_args(vec!["run".into(), "--config-dir".into(), "/tmp/a".into(),
            "--token".into(), "secret".into(), "--window".into(), "1".into(),]); assert_eq!(got, vec!["run", "--config-dir", "/tmp/a", "--window", "1"]);
        let got = strip_token_args(vec!["run".into(), "--token=secret".into(), "--config-dir=/tmp/a".into(),]); assert_eq!(got, vec!["run", "--config-dir=/tmp/a"]); } }
#[cfg(test)]
mod discovery_tests {
    use super::*;
    #[test]
    fn capability_ids_accepts_objects_and_strings() { let v = json!({"capabilities": [{"id": "a"}, {"id": "b"}]});
        assert_eq!(capability_ids(&v), vec!["a".to_string(), "b".to_string()]); let v = json!({"capabilities": ["c", "d"]});
        assert_eq!(capability_ids(&v), vec!["c".to_string(), "d".to_string()]); }
    #[test]
    fn config_dir_before_subcommand_is_global() { let (cmd, map) = Cfg::parse_cli_argv(vec!["--config-dir".into(), "/tmp/synapse-idtest".into(), "status".into(),]);
        assert_eq!(cmd, "status"); assert_eq!(map.get("config-dir").map(String::as_str), Some("/tmp/synapse-idtest")); }
    #[test]
    fn config_dir_after_subcommand_still_works() { let (cmd, map) = Cfg::parse_cli_argv(vec!["task-release".into(), "--task".into(), "T-1".into(),
            "--state".into(), "done".into(), "--config-dir=/tmp/synapse-idtest".into(),]); assert_eq!(cmd, "task-release"); assert_eq!(map.get("task").map(String::as_str), Some("T-1"));
        assert_eq!(map.get("state").map(String::as_str), Some("done")); assert_eq!(map.get("config-dir").map(String::as_str), Some("/tmp/synapse-idtest")); }
    #[test]
    fn sha256_hex_matches_known_vector() { assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"); }
    #[test]
    fn init_rejects_doc_template_identity() { assert_eq!(init_template_field("https://example.com", "p", "a", "t"), Some("endpoint"));
        assert_eq!(init_template_field("https://hub.example.test", "p", "a", "t"), Some("project"));
        assert_eq!(init_template_field("https://hub.example.test", "yeban", "a", "t"), Some("agent"));
        assert_eq!(init_template_field("https://hub.example.test", "yeban", "doubao-dev-003", "..."), Some("token"));
        assert_eq!(init_template_field("https://hub.example.test", "yeban", "doubao-dev-003", "real"), None); }
    #[test]
    fn only_projectless_commands_skip_project_requirement() { assert!(command_requires_project("init")); assert!(command_requires_project("run"));
        assert!(command_requires_project("deliver")); assert!(!command_requires_project("win-config")); assert!(!command_requires_project("upgrade"));
        assert!(command_requires_project("bridge")); } }
#[cfg(test)]
mod resource_tests {
    use super::*;
    #[test]
    fn parses_cgroup_cpu_quota() { assert_eq!(quota_cores("800000 100000"), Some(8.0)); assert_eq!(quota_cores("150000 100000"), Some(1.5)); assert_eq!(quota_cores("max 100000"), None); }
    #[test]
    fn counts_cpuset_ranges() { assert_eq!(count_cpu_list("0-3,8-9"), Some(6.0)); assert_eq!(count_cpu_list("5"), Some(1.0));
        assert_eq!(count_cpu_list(""), None); }
    #[test]
    fn decodes_mount_escapes() { assert_eq!(decode_mount("/data/my\\040disk"), "/data/my disk"); }
    #[test]
    fn skips_pseudo_filesystems_but_keeps_overlay() { assert!(!real_mount("proc", "proc")); assert!(!real_mount("tmpfs", "tmpfs"));
        assert!(real_mount("/dev/vda1", "ext4")); assert!(real_mount("overlay", "overlay")); }
    #[test]
    fn memory_never_exceeds_host_total() { assert_eq!(cgroup_mem_mb(126277, 8 * 1024 * 1024 * 1024), Some(8192)); assert_eq!(cgroup_mem_mb(8192, 0), None, "0 表示未限额/读取失败");
        assert_eq!(cgroup_mem_mb(8192, u64::MAX), None, "接近 max 的哨兵值应忽略"); assert_eq!(cgroup_mem_mb(8192, 16 * 1024 * 1024 * 1024), None, "大于宿主总量不应抬高上限");
        if let Some((used, total, host, _)) = mem_mb() { assert!(total <= host); assert!(used <= total); } }
    #[test]
    fn deliver_output_keeps_next_directive() { let sub = json!({ "submission_id": "sub-1", "next_task": {"task_id": "T-2"},
            "next_directive": {"auto_execute": true, "instruction": "start next"}, "next_delivery": {"queued": true, "seq": 159450} });
        let out = deliver_output(&[], &sub); assert_eq!(out["next_directive"]["auto_execute"], json!(true));
        assert_eq!(out["next_directive"]["instruction"], "start next"); assert_eq!(out["next_task"]["task_id"], "T-2");
        assert_eq!(out["next_delivery"]["seq"], json!(159450)); } }
