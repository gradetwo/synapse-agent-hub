use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use crate::terminal::PaneInfo;
fn now_ms() -> u128 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() }
fn tmux_bin() -> String { if let Ok(p) = std::env::var("SYNAPSE_TMUX_BIN") { if !p.trim().is_empty() { return p; } }
    for p in ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"] { if Path::new(p).exists() { return p.to_string(); } }
    "tmux".into() }
fn command() -> Command { Command::new(tmux_bin()) }
fn run(args: &[&str]) -> Result<String, String> { let out = command().args(args).output().map_err(|e| format!("无法执行 tmux：{e}（Linux/macOS 请先安装 tmux；macOS 可设 SYNAPSE_TMUX_BIN）"))?;
    if !out.status.success() { let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string(); return Err(if stderr.is_empty() {
            format!("tmux {} 失败（exit={}）", args.join(" "), out.status) } else { format!("tmux {} 失败：{stderr}", args.join(" ")) }); }
    Ok(String::from_utf8_lossy(&out.stdout).to_string()) }
fn run_with_stdin(args: &[&str], text: &str) -> Result<(), String> { let mut child = command().args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .spawn().map_err(|e| format!("无法执行 tmux：{e}（Linux/macOS 请先安装 tmux；macOS 可设 SYNAPSE_TMUX_BIN）"))?;
    if let Some(stdin) = child.stdin.as_mut() { stdin.write_all(text.as_bytes()).map_err(|e| format!("写入 tmux buffer 失败：{e}"))?; }
    let out = child.wait_with_output().map_err(|e| format!("等待 tmux 失败：{e}"))?;
    if !out.status.success() { let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string(); return Err(if stderr.is_empty() {
            format!("tmux {} 失败（exit={}）", args.join(" "), out.status) } else { format!("tmux {} 失败：{stderr}", args.join(" ")) }); }
    Ok(()) }
pub fn resolve_pane(target: &str) -> Result<PaneInfo, String> { let target = target.trim();
    if target.is_empty() { return Err("tmux target 为空：请配置 tmux_target（如 agent:0.0 或 %3）".into()); }
    let out = run(&["display-message", "-p", "-t", target, "#{pane_id}\t#{pane_current_command}\t#{pane_current_path}"])?; let line = out.trim_end_matches(['\r', '\n']); let mut parts = line.splitn(3, '\t');
    let pane_id = parts.next().unwrap_or("").trim().to_string();
    if pane_id.is_empty() { return Err(format!("tmux target {target:?} 不是有效 pane")); }
    Ok(PaneInfo { target: target.to_string(), pane_id, command: parts.next().unwrap_or("").trim().to_string(), path: parts.next().unwrap_or("").trim().to_string(),
        status: String::new(), }) }
pub fn list_panes() -> Result<Vec<PaneInfo>, String> { let out = run(&["list-panes", "-a", "-F", "#{session_name}:#{window_index}.#{pane_index}\t#{pane_id}\t#{pane_current_command}\t#{pane_current_path}",])?;
    let mut panes = Vec::new();
    for line in out.lines() { let mut parts = line.splitn(4, '\t'); let target = parts.next().unwrap_or("").trim().to_string();
        let pane_id = parts.next().unwrap_or("").trim().to_string();
        if target.is_empty() || pane_id.is_empty() { continue; }
        panes.push(PaneInfo { target, pane_id, command: parts.next().unwrap_or("").trim().to_string(), path: parts.next().unwrap_or("").trim().to_string(),
            status: String::new(), }); }
    Ok(panes) }
pub fn capture(target: &str, lines: usize) -> Result<String, String> { let start = format!("-{}", lines.max(1));
    run(&["capture-pane", "-p", "-J", "-t", target, "-S", &start]) }
pub fn pane_text_busy(text: &str) -> bool { let lower = text.to_lowercase();
    ["esc to interrupt", "ctrl+c to interrupt", "press esc to interrupt"].iter().any(|m| lower.contains(m)) }
pub fn looks_busy(target: &str) -> bool { capture(target, 16).map(|t| pane_text_busy(&t)).unwrap_or(false) }
fn contains_marker_prefix(hay: &str, prefix: &str) -> bool { if prefix.is_empty() { return false; }
    let mut offset = 0;
    while let Some(pos) = hay[offset..].find(prefix) { let end = offset + pos + prefix.len();
        match hay[end..].chars().next() { None => return true, Some(']') => return true, Some(c) if c.is_whitespace() => return true, _ => {} }
        offset = end; }
    false }
fn send_literal(target: &str, text: &str) -> Result<(), String> { run(&["send-keys", "-t", target, "-l", "--", text]).map(|_| ()) }
fn paste_bracketed(target: &str, text: &str) -> Result<(), String> { let buffer = format!("synapse-{}-{}", std::process::id(), now_ms());
    run_with_stdin(&["load-buffer", "-b", &buffer, "-"], text)?; let pasted = run(&["paste-buffer", "-p", "-b", &buffer, "-t", target]);
    let _ = run(&["delete-buffer", "-b", &buffer]); pasted.map(|_| ()) }
fn is_codex(pane: &PaneInfo) -> bool { matches!(pane.command.as_str(), "codex" | "codex-cli") }
fn paste_settle_delay(pane: &PaneInfo) -> Duration { if is_codex(pane) { Duration::from_millis(250) } else { Duration::ZERO } }
pub fn send_text(target: &str, text: &str, enter: bool) -> Result<(), String> { let pane = resolve_pane(target)?;
    let cleaned = crate::ops::strip_control_chars(text); let text = cleaned.as_str();
    if text.is_empty() { return Err("发送正文为空".into()); }
    if is_codex(&pane) || text.contains('\n') { paste_bracketed(target, text)?; } else { send_literal(target, text)?; }
    if enter { std::thread::sleep(paste_settle_delay(&pane)); run(&["send-keys", "-t", target, "Enter"]).map(|_| ())?; }
    Ok(()) }
pub fn deliver_no_verify(target: &str, text: &str, enter: bool) -> Result<bool, String> { send_text(target, text, enter)?;
    Ok(true) }
pub fn deliver(target: &str, text: &str, marker: &str, enter: bool) -> Result<bool, String> { let pane = resolve_pane(target)?;
    let cleaned = crate::ops::strip_control_chars(text); let text = cleaned.as_str(); let before = capture(target, 2000)?;
    let partial = if marker.starts_with("[Synapse #") { marker.trim_end_matches(']') } else { "" };
    if !marker.is_empty() && before.contains(marker) { if enter { run(&["send-keys", "-t", target, "Enter"])?; std::thread::sleep(Duration::from_millis(120)); }
        return Ok(true); }
    if !partial.is_empty() && contains_marker_prefix(&before, partial) { if enter { run(&["send-keys", "-t", target, "Enter"])?;
            std::thread::sleep(Duration::from_millis(120)); }
        return Ok(true); }
    if text.contains('\n') { paste_bracketed(target, text)?; } else { send_literal(target, text)?; }
    let mut pasted = String::new(); let capture_delay = Duration::from_millis(200).max(paste_settle_delay(&pane));
    for _ in 0..5 { std::thread::sleep(capture_delay); pasted = capture(target, 2000)?;
        if marker.is_empty() || pasted.contains(marker) { break; } }
    if !marker.is_empty() && !pasted.contains(marker) { if !partial.is_empty() && contains_marker_prefix(&pasted, partial) { if enter {
                run(&["send-keys", "-t", target, "Enter"])?; std::thread::sleep(Duration::from_millis(120)); }
            return Ok(true); }
        return Ok(false); }
    if enter { run(&["send-keys", "-t", target, "Enter"])?; std::thread::sleep(Duration::from_millis(120)); }
    Ok(true) }
#[cfg(test)]
mod tests {
    use super::contains_marker_prefix;
    #[test]
    fn pane_busy_detects_tui_interrupt_hint() { use super::pane_text_busy;
        assert!(pane_text_busy("\u{25c7} Running tool\u{2026} (12s \u{2022} esc to interrupt)"));
        assert!(pane_text_busy("thinking (3s \u{2022} Ctrl+C to interrupt)"));
        assert!(!pane_text_busy("\u{25c7} 执行命令 \u{00b7} Done\n\u{276f} Ask Doubao to do anything")); }
    #[test]
    fn marker_prefix_has_boundary() { assert!(contains_marker_prefix("[Synapse #1] hi", "[Synapse #1")); assert!(contains_marker_prefix("[Synapse #1\nhi", "[Synapse #1"));
        assert!(!contains_marker_prefix("[Synapse #10] hi", "[Synapse #1")); assert!(!contains_marker_prefix("nothing", "[Synapse #1")); } }
