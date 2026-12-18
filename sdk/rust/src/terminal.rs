use std::sync::atomic::{AtomicU8, Ordering};

use crate::{herdr, tmux};

#[derive(Debug, Clone)]
pub struct PaneInfo { pub target: String, pub pane_id: String, pub command: String, pub path: String, pub status: String }

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Backend { Tmux, Herdr }

// 0=auto, 1=tmux, 2=herdr. `--tmux` / `--herdr` / herdr-* 子命令会写这里。
static OVERRIDE: AtomicU8 = AtomicU8::new(0);

pub fn set_backend_override(raw: &str) {
    let v = match raw.trim().to_ascii_lowercase().as_str() {
        "herdr" => 2, "tmux" => 1, _ => 0,
    };
    OVERRIDE.store(v, Ordering::Relaxed);
}

pub fn backend() -> Backend {
    match OVERRIDE.load(Ordering::Relaxed) { 1 => Backend::Tmux, 2 => Backend::Herdr, _ => {
        if let Some(b) = env_backend() { b }
        else if herdr_env() || (herdr_bin_present() && !tmux_bin_present()) { Backend::Herdr }
        else { Backend::Tmux }
    } }
}

pub fn backend_for_target(target: &str) -> Backend {
    match OVERRIDE.load(Ordering::Relaxed) {
        1 => Backend::Tmux, 2 => Backend::Herdr,
        _ => match env_backend() {
            Some(b) => b,
            None if looks_herdr_target(target) => Backend::Herdr,
            None if herdr_env() || (herdr_bin_present() && !tmux_bin_present()) => Backend::Herdr,
            None => Backend::Tmux,
        },
    }
}

pub fn backend_label(target: &str) -> &'static str {
    match backend_for_target(target) { Backend::Herdr => "herdr", Backend::Tmux => "tmux" }
}

pub fn resolve_pane(target: &str) -> Result<PaneInfo, String> {
    match backend_for_target(target) { Backend::Herdr => herdr::resolve_pane(target), Backend::Tmux => tmux::resolve_pane(target) }
}
pub fn list_panes() -> Result<Vec<PaneInfo>, String> {
    match backend() { Backend::Herdr => herdr::list_panes(), Backend::Tmux => tmux::list_panes() }
}
pub fn send_text(target: &str, text: &str, enter: bool) -> Result<(), String> {
    match backend_for_target(target) { Backend::Herdr => herdr::send_text(target, text, enter), Backend::Tmux => tmux::send_text(target, text, enter) }
}
pub fn deliver_no_verify(target: &str, text: &str, enter: bool) -> Result<bool, String> {
    match backend_for_target(target) { Backend::Herdr => herdr::deliver_no_verify(target, text, enter), Backend::Tmux => tmux::deliver_no_verify(target, text, enter) }
}
pub fn deliver(target: &str, text: &str, marker: &str, enter: bool) -> Result<bool, String> {
    match backend_for_target(target) { Backend::Herdr => herdr::deliver(target, text, marker, enter), Backend::Tmux => tmux::deliver(target, text, marker, enter) }
}
pub fn looks_busy(target: &str) -> bool {
    match backend_for_target(target) { Backend::Herdr => false, Backend::Tmux => tmux::looks_busy(target) }
}

fn herdr_env() -> bool {
    std::env::var("HERDR_ENV").ok().as_deref() == Some("1") || std::env::var("HERDR_PANE_ID").ok().filter(|s| !s.trim().is_empty()).is_some()
}
fn env_backend() -> Option<Backend> {
    match std::env::var("SYNAPSE_TERMINAL_BACKEND").ok().as_deref().map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("herdr") => Some(Backend::Herdr), Some("tmux") => Some(Backend::Tmux), _ => None,
    }
}
fn herdr_bin_present() -> bool {
    binary_present("SYNAPSE_HERDR_BIN") || binary_present("HERDR_BIN_PATH") || binary_present("herdr")
}
fn tmux_bin_present() -> bool { binary_present("SYNAPSE_TMUX_BIN") || binary_present("tmux") }
fn binary_present(env_or_name: &str) -> bool {
    if let Ok(p) = std::env::var(env_or_name) { if !p.trim().is_empty() { return std::path::Path::new(&p).exists() || which(&p); } }
    which(env_or_name)
}
fn which(name: &str) -> bool {
    if name.contains('/') || name.contains('\\') { return std::path::Path::new(name).exists(); }
    std::env::var_os("PATH").map(|paths| std::env::split_paths(&paths).any(|dir| {
        let p = dir.join(name); p.exists() || dir.join(format!("{name}.exe")).exists()
    })).unwrap_or(false)
}
fn looks_herdr_target(target: &str) -> bool {
    let t = target.trim();
    t.starts_with('w') && (t.contains(":p") || t.contains('-'))
}

#[cfg(test)]
mod tests {
    use super::looks_herdr_target;
    #[test]
    fn recognizes_herdr_pane_ids() {
        assert!(looks_herdr_target("w1:p1")); assert!(looks_herdr_target("w651d456f8444f3-2"));
        assert!(!looks_herdr_target("w1:t1")); assert!(!looks_herdr_target("%3")); assert!(!looks_herdr_target("agent:0.0"));
    }
}
