use std::path::Path;
use std::process::Command;
use std::time::Duration;

use serde_json::Value;

use crate::terminal::PaneInfo;

fn herdr_bin() -> String {
    for key in ["SYNAPSE_HERDR_BIN", "HERDR_BIN_PATH"] { if let Ok(p) = std::env::var(key) { if !p.trim().is_empty() { return p; } } }
    for p in ["/opt/homebrew/bin/herdr", "/usr/local/bin/herdr", "/usr/bin/herdr"] { if Path::new(p).exists() { return p.to_string(); } }
    "herdr".into()
}
fn command() -> Command { Command::new(herdr_bin()) }
fn run(args: &[&str]) -> Result<String, String> {
    let out = command().args(args).output().map_err(|e| format!("无法执行 herdr：{e}（请安装 herdr，或设置 SYNAPSE_HERDR_BIN）"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() { format!("herdr {} 失败（exit={}）", args.join(" "), out.status) }
            else { format!("herdr {} 失败：{stderr}", args.join(" ")) });
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}
fn str_field<'a>(v: &'a Value, key: &str) -> &'a str { v.get(key).and_then(Value::as_str).unwrap_or("") }
fn pane_from_value(v: &Value) -> Option<PaneInfo> {
    let pane_id = str_field(v, "pane_id").trim();
    if pane_id.is_empty() { return None; }
    let command = if !str_field(v, "agent").trim().is_empty() { str_field(v, "agent") }
        else { v.get("foreground_processes").and_then(Value::as_array).and_then(|a| a.first())
            .map(|p| str_field(p, "name")).unwrap_or("") };
    let path = if !str_field(v, "foreground_cwd").trim().is_empty() { str_field(v, "foreground_cwd") } else { str_field(v, "cwd") };
    Some(PaneInfo { target: pane_id.to_string(), pane_id: pane_id.to_string(), command: command.trim().to_string(), path: path.trim().to_string(),
        status: str_field(v, "agent_status").trim().to_string() })
}
fn parse_pane_json(out: &str) -> Result<PaneInfo, String> {
    let v: Value = serde_json::from_str(out).map_err(|e| format!("herdr pane get 返回非 JSON：{e}"))?;
    let result = v.get("result").unwrap_or(&v); let pane = result.get("pane").unwrap_or(result);
    pane_from_value(pane).ok_or_else(|| "herdr pane get 未返回 pane_id".to_string())
}
fn parse_panes_json(out: &str) -> Result<Vec<PaneInfo>, String> {
    let v: Value = serde_json::from_str(out).map_err(|e| format!("herdr pane list 返回非 JSON：{e}"))?;
    let result = v.get("result").unwrap_or(&v); let arr = result.get("panes").or_else(|| v.get("panes")).and_then(Value::as_array)
        .ok_or_else(|| "herdr pane list 未返回 result.panes[]".to_string())?;
    Ok(arr.iter().filter_map(pane_from_value).collect())
}
pub fn resolve_pane(target: &str) -> Result<PaneInfo, String> {
    let target = target.trim(); if target.is_empty() { return Err("Herdr target 为空：请配置 pane id（如 w1:p1）".into()); }
    match run(&["pane", "get", target]).and_then(|out| parse_pane_json(&out)) {
        Ok(p) => Ok(p),
        Err(first) => list_panes().map_err(|e| format!("{first}；{e}"))?.into_iter()
            .find(|p| p.pane_id == target || p.target == target).ok_or_else(|| format!("Herdr target {target:?} 不是有效 pane")),
    }
}
pub fn list_panes() -> Result<Vec<PaneInfo>, String> { parse_panes_json(&run(&["pane", "list"])?) }
pub fn capture(target: &str, lines: usize) -> Result<String, String> {
    let n = lines.max(1).to_string();
    run(&["pane", "read", target, "--source", "recent-unwrapped", "--lines", &n, "--format", "text"])
}
pub fn send_text(target: &str, text: &str, enter: bool) -> Result<(), String> {
    let pane = resolve_pane(target)?;
    let cleaned = crate::ops::strip_control_chars(text); let text = cleaned.as_str();
    if text.is_empty() { return Err("发送正文为空".into()); }
    // Herdr 的 send-text 会按当前 bracketed-paste 模式写入，适合把多行正文作为一段文本。
    run(&["pane", "send-text", target, text])?;
    if enter { if is_codex(&pane) { std::thread::sleep(Duration::from_millis(250)); } run(&["pane", "send-keys", target, "enter"])?; }
    Ok(())
}
pub fn deliver_no_verify(target: &str, text: &str, enter: bool) -> Result<bool, String> { send_text(target, text, enter)?; Ok(true) }
fn is_codex(pane: &PaneInfo) -> bool { pane.command.eq_ignore_ascii_case("codex") || pane.command.eq_ignore_ascii_case("codex-cli") }
fn contains_marker_prefix(hay: &str, prefix: &str) -> bool {
    if prefix.is_empty() { return false; }
    let mut offset = 0;
    while let Some(pos) = hay[offset..].find(prefix) { let end = offset + pos + prefix.len();
        match hay[end..].chars().next() { None => return true, Some(']') => return true, Some(c) if c.is_whitespace() => return true, _ => {} }
        offset = end; }
    false
}
pub fn deliver(target: &str, text: &str, marker: &str, enter: bool) -> Result<bool, String> {
    let pane = resolve_pane(target)?; let cleaned = crate::ops::strip_control_chars(text); let text = cleaned.as_str();
    let before = capture(target, 2000)?; let partial = if marker.starts_with("[Synapse #") { marker.trim_end_matches(']') } else { "" };
    if !marker.is_empty() && before.contains(marker) { if enter { send_enter(target)?; } return Ok(true); }
    if !partial.is_empty() && contains_marker_prefix(&before, partial) { if enter { send_enter(target)?; } return Ok(true); }
    run(&["pane", "send-text", target, text])?;
    let mut pasted = String::new(); let capture_delay = Duration::from_millis(200).max(if is_codex(&pane) { Duration::from_millis(250) } else { Duration::ZERO });
    for _ in 0..5 { std::thread::sleep(capture_delay); pasted = capture(target, 2000)?;
        if marker.is_empty() || pasted.contains(marker) { break; } }
    if !marker.is_empty() && !pasted.contains(marker) {
        if !partial.is_empty() && contains_marker_prefix(&pasted, partial) { if enter { send_enter(target)?; } return Ok(true); }
        return Ok(false); }
    if enter { send_enter(target)?; }
    Ok(true)
}
fn send_enter(target: &str) -> Result<(), String> { run(&["pane", "send-keys", target, "enter"]).map(|_| ()) }

#[cfg(test)]
mod tests {
    use super::{parse_pane_json, parse_panes_json};
    #[test]
    fn parses_pane_get() {
        let p = parse_pane_json(r#"{"id":"cli:pane:get","result":{"type":"pane_info","pane":{"pane_id":"w1:p1","cwd":"/repo","foreground_cwd":"/repo/sub","agent":"codex","agent_status":"idle"}}}"#).unwrap();
        assert_eq!(p.pane_id, "w1:p1"); assert_eq!(p.command, "codex"); assert_eq!(p.path, "/repo/sub"); assert_eq!(p.status, "idle");
    }
    #[test]
    fn parses_pane_list() {
        let panes = parse_panes_json(r#"{"id":"cli:pane:list","result":{"panes":[{"pane_id":"w1:p1","cwd":"/repo","agent_status":"idle"},{"pane_id":"w1:p2","cwd":"/tmp","foreground_processes":[{"name":"zsh"}]}]}}"#).unwrap();
        assert_eq!(panes.len(), 2); assert_eq!(panes[0].pane_id, "w1:p1"); assert_eq!(panes[0].status, "idle"); assert_eq!(panes[1].command, "zsh");
    }
}
