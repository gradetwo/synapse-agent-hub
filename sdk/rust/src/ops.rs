//! 客户端运维动作：自助注册、开机自启、磁盘清理。
//!
//! 这三件事以前都要人工做：管理台点批准、手写计划任务、SSH 上去删文件。
//! 现在都收敛成 CLI 子命令，安装脚本和远程指令可以直接调用：
//!   synapse-agent enroll     —— 本地生成 token + 服务端免审批签发 + 落配置
//!   synapse-agent autostart  —— Windows 计划任务 / macOS LaunchAgent / systemd user
//!   synapse-agent disk       —— 查看容量、按阈值清理缓存与回收站
//!
//! 安全边界：磁盘清理只动白名单目录（临时目录、用户缓存、回收站），
//! 不接受任意路径；远程指令带 cmd_id + 过期时间，同一 id 只执行一次。

use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const GIB: f64 = 1024.0 * 1024.0 * 1024.0;

// ── 基础工具 ────────────────────────────────────────────────

/// 生成本地 token：统一走 OS CSPRNG（getrandom），取不到熵直接失败。
pub fn random_hex(bytes: usize) -> String {
    // token/一次性密钥必须用操作系统 CSPRNG。此前 Windows 落到 RandomState 兜底，
    // 输出可预测；现在任何平台取不到熵都直接报错，绝不静默降级。
    let mut buf = vec![0u8; bytes];
    getrandom::getrandom(&mut buf).expect("OS CSPRNG unavailable; refusing to generate predictable token");
    hex(&buf)
}

/// 注入终端/TUI 前剥离 ANSI 转义与其它控制字符（保留换行和制表符）。
/// hub 消息可能被恶意节点塞入 ESC 序列，不能原样进 tmux/窗口输入框。
pub fn strip_control_chars(input: &str) -> String {
    input.chars()
        .filter(|c| matches!(*c, '\n' | '\t')
            || (!c.is_control() && !matches!(*c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')))
        .collect()
}

/// 只允许 https；本地调试放行 http://localhost、http://127.0.0.1、http://[::1]。
/// 不能用 contains("localhost") 这类子串判断：`http://127.0.0.1.evil.com` 也会命中。
pub fn endpoint_secure(url: &str) -> bool {
    let u = url.trim();
    if u.starts_with("https://") { return true; }
    if !u.starts_with("http://") { return false; }
    let authority = u[7..].split(['/', '?', '#']).next().unwrap_or("");
    let hostport = authority.rsplit('@').next().unwrap_or("");
    let host = if hostport.starts_with('[') {
        hostport.split(']').next().unwrap_or("").trim_start_matches('[')
    } else {
        hostport.split(':').next().unwrap_or("")
    };
    matches!(host.to_ascii_lowercase().as_str(), "localhost" | "127.0.0.1" | "::1")
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn sha256_hex(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(data);
    hex(&h.finalize())
}

fn now_ms() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis()).unwrap_or(0)
}

// ── 自助注册 ────────────────────────────────────────────────

/// 一次调用完成“本地生成 token → 服务端注册 → 等待/直接拿到批准”。
/// 返回 { token, agent_id, status, id, scopes }；服务端只存 token 的 sha256。
pub fn enroll(
    agent: &ureq::Agent,
    endpoint: &str,
    project: &str,
    agent_id: &str,
    explicit_token: Option<&str>,
    scopes: &str,
    wait_s: u64,
) -> Result<Value, String> {
    let base = endpoint.trim_end_matches('/');
    if !endpoint_secure(base) {
        return Err("refuse plaintext http; use https (localhost/127.0.0.1/::1 excepted)".into());
    }
    let token = match explicit_token.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(t) => t.to_string(),
        None => random_hex(32),
    };
    let token_sha = sha256_hex(token.as_bytes());
    let machine = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
    let body = json!({
        "project": project,
        "agent_id": agent_id,
        "token_sha": token_sha,
        "machine": machine,
        "scopes": scopes,
    });
    let r = agent.post(&format!("{base}/p/enroll")).send_json(body)
        .map_err(|e| format!("enroll 请求失败：{e}"))?;
    let mut v: Value = r.into_json().map_err(|e| format!("enroll 响应解析失败：{e}"))?;
    let mut status = v["status"].as_str().unwrap_or("pending").to_string();
    let id = v["id"].as_str().unwrap_or("").to_string();
    let code = v["code"].as_str().unwrap_or("").to_string();

    if status != "approved" && wait_s > 0 {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(wait_s);
        while std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let url = format!("{base}/p/enroll/{id}?code={code}");
            let cur: Value = match agent.get(&url).call() {
                Ok(r) => r.into_json().unwrap_or_else(|_| json!({})),
                Err(_) => continue,          // 网络抖动不当作拒绝
            };
            status = cur["status"].as_str().unwrap_or("pending").to_string();
            if status != "pending" {
                v = cur;
                break;
            }
        }
    }
    Ok(json!({
        "ok": status == "approved",
        "status": status,
        "id": id,
        "agent_id": v["agent_id"].as_str().unwrap_or(agent_id),
        "project": project,
        "endpoint": base,
        "token": token,
        "scopes": v["scopes"].as_str().unwrap_or(scopes),
        "auto": v["auto"].as_bool().unwrap_or(false),
        "warning": v["warning"].clone(),
        "hint": if status == "approved" {
            "已签发：token 只在这次输出里出现一次，立刻写入本地 600 配置"
        } else if status == "pending" {
            "服务端仍是人工审批：让管理员在 /admin 批准，或把项目切成 auto_enroll"
        } else { "申请被拒绝或过期：换 agent_id 重新 enroll" },
    }))
}

// ── 开机自启 ────────────────────────────────────────────────

fn exe_path() -> PathBuf {
    std::env::current_exe().unwrap_or_else(|_| PathBuf::from("synapse-agent"))
}

fn quote(p: &Path) -> String {
    p.to_string_lossy().to_string()
}

/// action = enable | disable | status
pub fn autostart(action: &str, dir: &Path, agent_id: &str) -> Result<Value, String> {
    let exe = exe_path();
    match action {
        "enable" => enable_autostart(&exe, dir, agent_id),
        "disable" => disable_autostart(agent_id),
        "status" | "" => Ok(json!({
            "ok": true,
            "platform": std::env::consts::OS,
            "enabled": autostart_enabled(agent_id),
            "exe": quote(&exe),
            "config_dir": quote(dir),
            "agent_id": agent_id,
        })),
        other => Err(format!("autostart 只支持 enable|disable|status，收到 {other}")),
    }
}

fn unit_name(agent_id: &str) -> String {
    let clean: String = agent_id.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    format!("synapse-agent-{}", if clean.is_empty() { "default".into() } else { clean })
}

#[cfg(target_os = "windows")]
fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// 用 XML 注册计划任务：登录触发 + 崩溃 1 分钟后自动重启 + 不允许并发实例。
/// schtasks 的 /TR 简写没有 RestartOnFailure，所以这里走 XML；失败再退回简写。
#[cfg(target_os = "windows")]
fn enable_autostart(exe: &Path, dir: &Path, agent_id: &str) -> Result<Value, String> {
    let name = unit_name(agent_id);
    let xml = format!(r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Synapse agent：登录自启 + 崩溃自拉</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec>
    <Command>{exe}</Command><Arguments>run --config-dir "{dir}"</Arguments>
  </Exec></Actions>
</Task>
"#, exe = xml_escape(&quote(exe)), dir = xml_escape(&quote(dir)));
    let xml_path = dir.join(format!("{name}.task.xml"));
    let _ = fs::create_dir_all(dir);
    // schtasks 需要 UTF-16LE（带 BOM）的 XML
    let mut bytes: Vec<u8> = vec![0xFF, 0xFE];
    bytes.extend(xml.encode_utf16().flat_map(|c| c.to_le_bytes()));
    fs::write(&xml_path, bytes).map_err(|e| format!("写任务 XML 失败：{e}"))?;

    let out = Command::new("schtasks")
        .args(["/Create", "/TN", &name, "/XML"])
        .arg(&xml_path)
        .arg("/F")
        .output().map_err(|e| format!("调用 schtasks 失败：{e}"))?;
    if out.status.success() {
        let _ = Command::new("schtasks").args(["/Run", "/TN", &name]).output();
        return Ok(json!({ "ok": true, "platform": "windows", "task": name, "mode": "xml",
                          "trigger": "ONLOGON", "restart_on_failure": "PT1M",
                          "command": format!("\"{}\" run --config-dir \"{}\"", quote(exe), quote(dir)) }));
    }
    let first_err = String::from_utf8_lossy(&out.stderr).trim().to_string();

    // 回退：简写注册（无崩溃重启，但至少登录自启）
    let tr = format!("\"{}\" run --config-dir \"{}\"", quote(exe), quote(dir));
    let out2 = Command::new("schtasks")
        .args(["/Create", "/TN", &name, "/TR", &tr, "/SC", "ONLOGON", "/RL", "LIMITED", "/F"])
        .output().map_err(|e| format!("调用 schtasks 失败：{e}"))?;
    if !out2.status.success() {
        return Err(format!("schtasks 注册失败：{first_err} / {}",
            String::from_utf8_lossy(&out2.stderr).trim()));
    }
    Ok(json!({ "ok": true, "platform": "windows", "task": name, "mode": "tr", "trigger": "ONLOGON",
               "restart_on_failure": null, "command": tr,
               "warning": format!("XML 注册被拒（{first_err}），已退回简写：有登录自启、无崩溃重启") }))
}

#[cfg(target_os = "windows")]
fn disable_autostart(agent_id: &str) -> Result<Value, String> {
    let name = unit_name(agent_id);
    let out = Command::new("schtasks").args(["/Delete", "/TN", &name, "/F"]).output()
        .map_err(|e| format!("调用 schtasks 失败：{e}"))?;
    Ok(json!({ "ok": out.status.success(), "platform": "windows", "task": name,
               "removed": out.status.success() }))
}

#[cfg(target_os = "windows")]
fn autostart_enabled(agent_id: &str) -> bool {
    Command::new("schtasks").args(["/Query", "/TN", &unit_name(agent_id)])
        .output().map(|o| o.status.success()).unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn plist_path(agent_id: &str) -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join("Library/LaunchAgents")
        .join(format!("com.synapse.{}.plist", unit_name(agent_id)))
}

#[cfg(target_os = "macos")]
fn enable_autostart(exe: &Path, dir: &Path, agent_id: &str) -> Result<Value, String> {
    let path = plist_path(agent_id);
    if let Some(parent) = path.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
    let label = format!("com.synapse.{}", unit_name(agent_id));
    let xml = format!(r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>{label}</string>
  <key>ProgramArguments</key><array>
    <string>{exe}</string><string>run</string>
    <string>--config-dir</string><string>{dir}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
</dict></plist>
"#, label = label, exe = quote(exe), dir = quote(dir));
    fs::write(&path, xml).map_err(|e| format!("写 plist 失败：{e}"))?;
    let _ = Command::new("launchctl").args(["unload", "-w"]).arg(&path).output();
    let out = Command::new("launchctl").args(["load", "-w"]).arg(&path).output()
        .map_err(|e| format!("launchctl load 失败：{e}"))?;
    Ok(json!({ "ok": out.status.success(), "platform": "macos", "plist": quote(&path),
               "label": label, "keepalive": true,
               "stderr": String::from_utf8_lossy(&out.stderr).trim() }))
}

#[cfg(target_os = "macos")]
fn disable_autostart(agent_id: &str) -> Result<Value, String> {
    let path = plist_path(agent_id);
    let _ = Command::new("launchctl").args(["unload", "-w"]).arg(&path).output();
    let removed = fs::remove_file(&path).is_ok();
    Ok(json!({ "ok": true, "platform": "macos", "plist": quote(&path), "removed": removed }))
}

#[cfg(target_os = "macos")]
fn autostart_enabled(agent_id: &str) -> bool {
    plist_path(agent_id).exists()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn unit_path(agent_id: &str) -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".config/systemd/user")
        .join(format!("{}.service", unit_name(agent_id)))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn enable_autostart(exe: &Path, dir: &Path, agent_id: &str) -> Result<Value, String> {
    let path = unit_path(agent_id);
    if let Some(parent) = path.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
    let unit = unit_name(agent_id);
    let text = format!(r#"[Unit]
Description=Synapse agent ({unit})

[Service]
ExecStart={exe} run --config-dir {dir}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
"#, unit = unit, exe = quote(exe), dir = quote(dir));
    fs::write(&path, text).map_err(|e| format!("写 unit 失败：{e}"))?;
    let _ = Command::new("systemctl").args(["--user", "daemon-reload"]).output();
    let out = Command::new("systemctl").args(["--user", "enable", "--now", &unit]).output()
        .map_err(|e| format!("systemctl 不可用：{e}"))?;
    Ok(json!({ "ok": out.status.success(), "platform": "linux", "unit": unit,
               "path": quote(&path), "restart": "always",
               "stderr": String::from_utf8_lossy(&out.stderr).trim() }))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn disable_autostart(agent_id: &str) -> Result<Value, String> {
    let unit = unit_name(agent_id);
    let _ = Command::new("systemctl").args(["--user", "disable", "--now", &unit]).output();
    let removed = fs::remove_file(unit_path(agent_id)).is_ok();
    Ok(json!({ "ok": true, "platform": "linux", "unit": unit, "removed": removed }))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn autostart_enabled(agent_id: &str) -> bool {
    unit_path(agent_id).exists()
}

// ── 磁盘容量与清理 ──────────────────────────────────────────

#[cfg(unix)]
fn space_gb(path: &Path) -> Option<(f64, f64)> {
    use std::ffi::CString;
    let c = CString::new(path.to_string_lossy().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 { return None; }
    let fr = if st.f_frsize > 0 { st.f_frsize as u64 } else { st.f_bsize as u64 };
    let total = (st.f_blocks as u64).saturating_mul(fr) as f64 / GIB;
    let free = (st.f_bavail as u64).saturating_mul(fr) as f64 / GIB;
    if total <= 0.0 { None } else { Some((total, free)) }
}

#[cfg(not(unix))]
fn space_gb(path: &Path) -> Option<(f64, f64)> {
    // Windows：用 PowerShell 读所在盘；拿不到就返回 None，不影响清理本身。
    let s = path.to_string_lossy();
    let drive = s.chars().next().filter(|c| c.is_ascii_alphabetic()).unwrap_or('C');
    let script = format!(
        "$d=Get-PSDrive -Name {drive} -ErrorAction SilentlyContinue; if($d){{ \
         \"$($d.Used) $($d.Free)\" }}",
        drive = drive);
    let out = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output().ok()?;
    let txt = String::from_utf8_lossy(&out.stdout);
    let mut it = txt.split_whitespace();
    let used: f64 = it.next()?.parse().ok()?;
    let free: f64 = it.next()?.parse().ok()?;
    if used + free <= 0.0 { None } else { Some(((used + free) / GIB, free / GIB)) }
}

fn dir_bytes(p: &Path) -> u64 {
    let mut total = 0u64;
    let rd = match fs::read_dir(p) { Ok(r) => r, Err(_) => return 0 };
    for e in rd.flatten() {
        let path = e.path();
        match e.file_type() {
            Ok(t) if t.is_dir() => total += dir_bytes(&path),
            Ok(t) if t.is_file() => total += e.metadata().map(|m| m.len()).unwrap_or(0),
            _ => {}
        }
    }
    total
}

/// 清空目录内容（保留目录本身）；symbolic link 只删链接不跟随。
fn purge(p: &Path, dry: bool) -> (u64, u64) {
    let mut files = 0u64;
    let mut freed = 0u64;
    let rd = match fs::read_dir(p) { Ok(r) => r, Err(_) => return (0, 0) };
    for e in rd.flatten() {
        let path = e.path();
        let meta = match e.metadata() { Ok(m) => m, Err(_) => continue };
        if meta.is_dir() {
            let (f, b) = purge(&path, dry);
            files += f; freed += b;
            if !dry { let _ = fs::remove_dir(&path); }
        } else {
            files += 1;
            freed += meta.len();
            if !dry { let _ = fs::remove_file(&path); }
        }
    }
    (files, freed)
}

fn home() -> PathBuf {
    PathBuf::from(std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".into()))
}

/// 清理白名单：只包含缓存/临时目录，不含任何用户文档路径。
fn clean_targets() -> Vec<(String, PathBuf)> {
    let mut v: Vec<(String, PathBuf)> = Vec::new();
    let h = home();
    #[cfg(target_os = "windows")]
    {
        if let Ok(t) = std::env::var("TEMP") { v.push(("temp".into(), PathBuf::from(t))); }
        if let Ok(t) = std::env::var("LOCALAPPDATA") {
            let base = PathBuf::from(t);
            v.push(("localappdata-temp".into(), base.join("Temp")));
            v.push(("inetcache".into(), base.join("Microsoft/Windows/INetCache")));
        }
        v.push(("windows-temp".into(), PathBuf::from(r"C:\Windows\Temp")));
    }
    #[cfg(target_os = "macos")]
    {
        v.push(("user-caches".into(), h.join("Library/Caches")));
        v.push(("user-logs".into(), h.join("Library/Logs")));
        v.push(("tmp".into(), PathBuf::from("/tmp")));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        v.push(("user-cache".into(), h.join(".cache")));
    }
    v.retain(|(_, p)| p.exists() && p.is_dir());
    v
}

/// 强制清空所有磁盘的回收站。
fn empty_recycle_bin(dry: bool) -> Value {
    if dry { return json!({ "ok": true, "dry_run": true, "mode": "recycle" }); }
    #[cfg(target_os = "windows")]
    {
        let out = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command",
                   "Clear-RecycleBin -Force -ErrorAction SilentlyContinue; 'ok'"])
            .output();
        return match out {
            Ok(o) => json!({ "ok": o.status.success(), "mode": "recycle",
                             "scope": "all_drives",
                             "stderr": String::from_utf8_lossy(&o.stderr).trim() }),
            Err(e) => json!({ "ok": false, "mode": "recycle", "error": e.to_string() }),
        };
    }
    #[cfg(target_os = "macos")]
    {
        let t = home().join(".Trash");
        let (files, bytes) = purge(&t, false);
        return json!({ "ok": true, "mode": "recycle", "path": quote(&t),
                       "files": files, "freed_mb": round1(bytes as f64 / 1024.0 / 1024.0) });
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let base = home().join(".local/share/Trash");
        let mut files = 0u64;
        let mut bytes = 0u64;
        for sub in ["files", "info"] {
            let (f, b) = purge(&base.join(sub), false);
            files += f; bytes += b;
        }
        return json!({ "ok": true, "mode": "recycle", "path": quote(&base),
                       "files": files, "freed_mb": round1(bytes as f64 / 1024.0 / 1024.0) });
    }
}

fn round1(v: f64) -> f64 { (v * 10.0).round() / 10.0 + 0.0 }

pub fn disk_status() -> Value {
    let anchor = home();
    let (total, free) = space_gb(&anchor).unwrap_or((0.0, 0.0));
    let targets: Vec<Value> = clean_targets().iter()
        .map(|(name, p)| json!({ "name": name, "path": quote(p),
                                 "size_mb": round1(dir_bytes(p) as f64 / 1024.0 / 1024.0) }))
        .collect();
    json!({
        "ok": true,
        "platform": std::env::consts::OS,
        "mount": quote(&anchor),
        "total_gb": round1(total),
        "free_gb": round1(free),
        "free_pct": if total > 0.0 { round1(free / total * 100.0) } else { 0.0 },
        "cleanable_mb": targets.iter().filter_map(|t| t["size_mb"].as_f64()).sum::<f64>(),
        "targets": targets,
    })
}

/// mode: clean | recycle | clean+recycle；min_free_gb>0 时只有低于阈值才真正清理。
pub fn disk_clean(mode: &str, min_free_gb: f64, dry_run: bool) -> Value {
    let anchor = home();
    let (total, free_before) = space_gb(&anchor).unwrap_or((0.0, 0.0));
    let need = min_free_gb > 0.0 && free_before >= min_free_gb;
    if need {
        return json!({ "ok": true, "skipped": true, "reason": "free_above_threshold",
                       "free_gb": round1(free_before), "min_free_gb": min_free_gb });
    }
    let do_clean = mode.contains("clean");
    let do_recycle = mode.contains("recycle");
    let mut entries: Vec<Value> = Vec::new();
    let mut files = 0u64;
    let mut bytes = 0u64;
    if do_clean {
        for (name, p) in clean_targets() {
            let (f, b) = purge(&p, dry_run);
            files += f; bytes += b;
            entries.push(json!({ "name": name, "path": quote(&p), "files": f,
                                 "freed_mb": round1(b as f64 / 1024.0 / 1024.0) }));
        }
    }
    let recycle = if do_recycle { empty_recycle_bin(dry_run) } else { json!(null) };
    let (_, free_after) = space_gb(&anchor).unwrap_or((total, free_before));
    json!({
        "ok": true,
        "mode": mode,
        "dry_run": dry_run,
        "platform": std::env::consts::OS,
        "total_gb": round1(total),
        "free_gb_before": round1(free_before),
        "free_gb_after": round1(free_after),
        "freed_mb": round1(bytes as f64 / 1024.0 / 1024.0),
        "files": files,
        "recycle": recycle,
        "entries": entries,
    })
}

// ── 远程指令执行 ────────────────────────────────────────────

fn state_path(dir: &Path) -> PathBuf { dir.join("disk-clean-state.json") }

fn read_state(dir: &Path) -> Value {
    fs::read_to_string(state_path(dir)).ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}))
}

fn write_state(dir: &Path, v: &Value) {
    let _ = fs::create_dir_all(dir);
    let _ = fs::write(state_path(dir), v.to_string());
}

/// 处理服务端下发的 disk_clean：同一个 cmd_id 只执行一次，过期不执行。
/// 返回 Some(result) 表示这次真的执行了（调用方负责回传 report）。
pub fn remote_disk_hook(control: &Value, dir: &Path) -> Option<Value> {
    let spec = control.get("disk_clean")?;
    if !spec.is_object() { return None; }
    let cmd_id = spec["cmd_id"].as_str().unwrap_or("").to_string();
    if cmd_id.is_empty() { return None; }
    let expires = spec["expires_at"].as_u64().unwrap_or(0) as u128;
    if expires > 0 && now_ms() > expires {
        return None;
    }
    let st = read_state(dir);
    if st["last_cmd_id"].as_str() == Some(cmd_id.as_str()) {
        return None;
    }
    let mode = spec["mode"].as_str().unwrap_or("clean");
    let min_free = spec["min_free_gb"].as_f64().unwrap_or(0.0);
    let dry = spec["dry_run"].as_bool().unwrap_or(false);
    let result = disk_clean(mode, min_free, dry);
    write_state(dir, &json!({ "last_cmd_id": cmd_id, "last_run_ms": now_ms() as u64,
                              "last_result": result }));
    Some(json!({ "cmd_id": cmd_id, "result": result }))
}

/// 本地策略：容量低于阈值时自动清理一次（同一小时内不重复）。
pub fn disk_policy_tick(control: &Value, dir: &Path) -> Option<Value> {
    let policy = control.get("disk_policy")?;
    if policy["enabled"].as_bool() != Some(true) { return None; }
    let min_free = policy["min_free_gb"].as_f64().unwrap_or(10.0);
    let (_, free) = space_gb(&home())?;
    if free >= min_free { return None; }
    let st = read_state(dir);
    let last = st["last_policy_ms"].as_u64().unwrap_or(0) as u128;
    if last > 0 && now_ms().saturating_sub(last) < 60 * 60_000 {
        return None;
    }
    let mode = if policy["recycle"].as_bool() == Some(true) { "clean+recycle" } else { "clean" };
    let result = disk_clean(mode, 0.0, false);
    write_state(dir, &json!({ "last_policy_ms": now_ms() as u64, "last_result": result }));
    Some(json!({ "policy": true, "min_free_gb": min_free, "result": result }))
}

/// 把清理结果写回管理端（report 通道，不占用任务）。
pub fn report_disk_result(agent: &ureq::Agent, base: &str, project: &str, token: &str,
                          agent_id: &str, payload: &Value) {
    let cmd = payload["cmd_id"].as_str().unwrap_or("policy");
    let text = format!("[disk] {} → {}", cmd, payload["result"].to_string());
    let body = json!({
        "report_id": format!("disk-{}-{}", agent_id, cmd),
        "text": text.chars().take(4000).collect::<String>(),
        "summary": payload["result"]["freed_mb"].clone(),
        "resources": { "disk": payload["result"] },
        "task": { "state": "done" },
    });
    let _ = agent.post(&format!("{}/p/{}/report", base.trim_end_matches('/'), project))
        .set("authorization", &format!("Bearer {token}"))
        .set("connection", "close")
        .send_json(body);
}
