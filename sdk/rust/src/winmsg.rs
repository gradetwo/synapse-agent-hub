use serde_json::{json, Value};
#[cfg(windows)]
use std::ffi::c_void;
#[cfg(windows)]
use std::os::raw::c_uint;
#[cfg(windows)]
use std::os::raw::{c_int, c_long};
#[cfg(windows)]
mod sys {
    use std::ffi::c_void;
    use std::os::raw::{c_int, c_long, c_uint}; pub type HWND = *mut c_void; pub type HANDLE = *mut c_void; pub type DWORD = u32; pub type BOOL = c_int;
    pub type WPARAM = usize; pub type LPARAM = isize; pub type LRESULT = isize; pub const WM_COPYDATA: c_uint = 0x004A; pub const SMTO_ABORTIFHUNG: c_uint = 0x0002;
    pub const CF_UNICODETEXT: c_uint = 13; pub const GMEM_MOVEABLE: c_uint = 0x0002; pub const SW_SHOW: c_int = 5; pub const SW_RESTORE: c_int = 9;
    pub const VK_CONTROL: u8 = 0x11; pub const VK_A: u8 = 0x41; pub const VK_C: u8 = 0x43; pub const VK_V: u8 = 0x56; pub const VK_RETURN: u8 = 0x0D;
    pub const VK_RIGHT: u8 = 0x27; pub const KEYEVENTF_KEYUP: DWORD = 0x0002; pub const VK_MENU: u8 = 0x12; pub const MAPVK_VK_TO_VSC: c_uint = 0;
    pub const TH32CS_SNAPPROCESS: DWORD = 0x00000002; pub const GA_ROOT: c_uint = 2; pub const SWP_NOSIZE: c_uint = 0x0001; pub const SWP_NOMOVE: c_uint = 0x0002;
    pub const SWP_SHOWWINDOW: c_uint = 0x0040; pub const HWND_TOP: HWND = 0isize as HWND; pub const HWND_TOPMOST: HWND = -1isize as HWND;
    pub const HWND_NOTOPMOST: HWND = -2isize as HWND;
    #[repr(C)]
    pub struct PROCESSENTRY32W { pub dw_size: DWORD, pub cnt_usage: DWORD, pub th32_process_id: DWORD, pub th32_default_heap_id: usize, pub th32_module_id: DWORD,
        pub cnt_threads: DWORD, pub th32_parent_process_id: DWORD, pub pc_pri_class_base: c_int, pub dw_flags: DWORD, pub sz_exe_file: [u16; 260], }
    #[repr(C)]
    pub struct COPYDATASTRUCT { pub dw_data: usize, pub cb_data: DWORD, pub lp_data: *mut c_void, }
    #[repr(C)]
    pub struct POINT { pub x: c_long, pub y: c_long, }
    pub type WndEnumProc = Option<extern "system" fn(HWND, LPARAM) -> BOOL>;
    #[link(name = "user32")]
    extern "system" { pub fn FindWindowW(lp_class_name: *const u16, lp_window_name: *const u16) -> HWND; pub fn EnumWindows(lp_enum_proc: WndEnumProc, l_param: LPARAM) -> BOOL;
        pub fn GetWindowTextLengthW(h_wnd: HWND) -> c_int; pub fn GetWindowTextW(h_wnd: HWND, lp_string: *mut u16, n_max_count: c_int) -> c_int;
        pub fn IsWindow(h_wnd: HWND) -> BOOL; pub fn IsWindowVisible(h_wnd: HWND) -> BOOL; pub fn IsIconic(h_wnd: HWND) -> BOOL; pub fn GetForegroundWindow() -> HWND;
        pub fn SetForegroundWindow(h_wnd: HWND) -> BOOL; pub fn BringWindowToTop(h_wnd: HWND) -> BOOL; pub fn SetFocus(h_wnd: HWND) -> HWND;
        pub fn SetActiveWindow(h_wnd: HWND) -> HWND; pub fn PeekMessageW(lp_msg: *mut c_void, h_wnd: HWND, w_msg_filter_min: c_uint,
            w_msg_filter_max: c_uint, w_remove_msg: c_uint,) -> BOOL; pub fn ShowWindow(h_wnd: HWND, n_cmd_show: c_int) -> BOOL; pub fn SetWindowPos(
            h_wnd: HWND, h_wnd_insert_after: HWND, x: c_int, y: c_int, cx: c_int, cy: c_int, u_flags: c_uint,) -> BOOL; pub fn WindowFromPoint(point: POINT) -> HWND;
        pub fn GetAncestor(h_wnd: HWND, ga_flags: c_uint) -> HWND; pub fn GetWindowThreadProcessId(h_wnd: HWND, lpdw_process_id: *mut DWORD) -> DWORD;
        pub fn AttachThreadInput(id_attach: DWORD, id_attach_to: DWORD, f_attach: BOOL) -> BOOL; pub fn GetCurrentThreadId() -> DWORD; pub fn SendMessageTimeoutW(
            h_wnd: HWND, msg: c_uint, w_param: WPARAM, l_param: LPARAM, fu_flags: c_uint, u_timeout: c_uint, lpdw_result: *mut usize,) -> LRESULT;
        pub fn keybd_event(b_vk: u8, b_scan: u8, dw_flags: DWORD, dw_extra_info: usize); pub fn OpenClipboard(h_wnd_new_owner: HWND) -> BOOL; pub fn CloseClipboard() -> BOOL;
        pub fn EmptyClipboard() -> BOOL; pub fn SetClipboardData(u_format: c_uint, h_mem: HANDLE) -> HANDLE; pub fn GetClipboardData(u_format: c_uint) -> HANDLE;
        pub fn GetClipboardSequenceNumber() -> DWORD; pub fn MapVirtualKeyW(u_code: c_uint, u_map_type: c_uint) -> c_uint;
        pub fn SwitchToThisWindow(h_wnd: HWND, f_alt_tab: BOOL); pub fn SetCursorPos(x: c_int, y: c_int) -> BOOL;
        pub fn mouse_event(dw_flags: DWORD, dx: DWORD, dy: DWORD, dw_data: usize, dw_extra: usize); pub fn GetWindowRect(h_wnd: HWND, lp_rect: *mut RECT); }
    #[repr(C)]
    #[derive(Default)]
    pub struct RECT { pub left: c_long, pub top: c_long, pub right: c_long, pub bottom: c_long, }
    pub const MOUSEEVENTF_LEFTDOWN: DWORD = 0x0002; pub const MOUSEEVENTF_LEFTUP: DWORD = 0x0004;
    #[link(name = "kernel32")]
    extern "system" { pub fn GlobalAlloc(u_flags: c_uint, dw_bytes: usize) -> HANDLE; pub fn GlobalLock(h_mem: HANDLE) -> *mut c_void;
        pub fn GlobalUnlock(h_mem: HANDLE) -> BOOL; pub fn GetLastError() -> DWORD; pub fn Sleep(dw_milliseconds: DWORD);
        pub fn CreateToolhelp32Snapshot(dw_flags: DWORD, th32_process_id: DWORD) -> HANDLE; pub fn Process32FirstW(h_snapshot: HANDLE, lp_pe: *mut PROCESSENTRY32W) -> BOOL;
        pub fn Process32NextW(h_snapshot: HANDLE, lp_pe: *mut PROCESSENTRY32W) -> BOOL; pub fn CloseHandle(h_object: HANDLE) -> BOOL; } }
#[cfg(windows)]
mod uia {
    use std::os::raw::c_long;
    use windows::Win32::Foundation::{HWND, POINT};
    use windows::Win32::System::Com::{ CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, };
    use windows::Win32::UI::Accessibility::{ CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationValuePattern,
        TreeScope_Descendants, UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_GroupControlTypeId, UIA_HyperlinkControlTypeId, UIA_PaneControlTypeId,
        UIA_TextControlTypeId, UIA_TextPatternId, UIA_ValuePatternId, IUIAutomationTextPattern, IUIAutomationSelectionItemPattern, UIA_SelectionItemPatternId, };
    use windows::core::Interface;
    fn find_composer(hwnd: usize) -> Option<(IUIAutomationElement, (i32, i32, i32, i32))> { for attempt in 0..6 { if let Some(result) = find_composer_once(hwnd) {
                return Some(result); }
            if attempt < 5 { std::thread::sleep(std::time::Duration::from_millis(100)); } }
        None }
    fn find_composer_once(hwnd: usize) -> Option<(IUIAutomationElement, (i32, i32, i32, i32))> { unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let automation: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            let root = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void)).ok()?; let condition = automation.CreateTrueCondition().ok()?;
            let elements = root.FindAll(TreeScope_Descendants, &condition).ok()?; let count = elements.Length().ok()?; let mut wr = super::sys::RECT::default();
            super::sys::GetWindowRect(hwnd as super::sys::HWND, &mut wr); let win_w = (wr.right - wr.left) as i32; let win_h = (wr.bottom - wr.top) as i32;
            let mut best: Option<(i32, IUIAutomationElement, (i32, i32, i32, i32))> = None;
            for i in 0..count { let Ok(el) = elements.GetElement(i) else { continue }; let Ok(ct) = el.CurrentControlType() else { continue };
                let class_name = el.CurrentClassName().map(|s| s.to_string()).unwrap_or_default(); let lower_class = class_name.to_lowercase();
                let class_looks_like_composer = ["input-content", "composer", "chat-input", "chatinput", "message-input", "prompt-input", "editor-input", "input-container", "tiptap", "prosemirror", "contenteditable", "text-input",
                ].iter().any(|x| lower_class.contains(x)); let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default(); let lower = name.to_lowercase();
                let composer_class_or_name = class_looks_like_composer || lower.contains("doc_editor");
                let is_input_container = ct == UIA_GroupControlTypeId || ct == UIA_PaneControlTypeId;
                if ct != UIA_EditControlTypeId && ct != UIA_DocumentControlTypeId && !(is_input_container && composer_class_or_name) { continue; }
                if let Ok(off) = el.CurrentIsOffscreen() { if off.as_bool() { continue; } }
                if let Ok(enabled) = el.CurrentIsEnabled() { if !enabled.as_bool() { continue; } }
                let Ok(r) = el.CurrentBoundingRectangle() else { continue }; let w = r.right - r.left; let h = r.bottom - r.top;
                let min_h = if class_looks_like_composer { 18 } else { 36 };
                if w < 160 || h < min_h { continue; }
                let editor_like = ["tiptap", "prosemirror", "contenteditable"].iter().any(|x| lower_class.contains(x)); let in_input_container = lower_class.contains("input-content");
                if h > 180 && editor_like && !in_input_container { continue; }
                let focusable = el.CurrentIsKeyboardFocusable().map(|b| b.as_bool()).unwrap_or(false);
                if ct == UIA_DocumentControlTypeId && h > 320 && !class_looks_like_composer { continue; }
                if w >= win_w.saturating_mul(9) / 10 && h >= win_h.saturating_mul(2) / 3 { continue; }
                let mut score = if ct == UIA_EditControlTypeId { 8 } else { 2 };
                if class_looks_like_composer { score += 16; }
                if in_input_container { score += 12; }
                if ["tiptap", "prosemirror", "contenteditable"].iter().any(|x| lower_class.contains(x)) { score += 10; }
                if lower.contains("doc_editor") { score += 6; }
                if focusable { score += 6; }
                if h >= 60 { score += 4; } else if h >= 40 { score += 1; }
                if w >= 300 { score += 2; }
                if h >= 18 && r.bottom >= wr.bottom - 160 { score += 6; }
                if r.top >= wr.top + 30 { score += 1; }
                if ["输入", "发送", "消息", "message", "composer", "chat", "ask"].iter().any(|x| lower.contains(x)) { score += 2; }
                if ["搜索", "search"].iter().any(|x| lower.contains(x)) { score -= 20; }
                if score <= 0 { continue; }
                if best.as_ref().map(|(s, _, _)| score > *s).unwrap_or(true) { eprintln!("[uia] candidate score={score} type={ct:?} name={name:?} class={:?} rect=({},{},{},{}) focus={focusable}", class_name.chars().take(100).collect::<String>(),
                        r.left, r.top, r.right, r.bottom); best = Some((score, el, (r.left, r.top, r.right, r.bottom))); } }
            best.map(|(_, el, rect)| (el, rect)) } }
    pub fn find_input_rect(hwnd: usize) -> Option<(i32, i32, i32, i32)> { find_composer(hwnd).map(|(_, rect)| rect) }
    pub fn input_value(hwnd: usize) -> Option<String> { unsafe { let (el, _) = find_composer(hwnd)?; let pattern: IUIAutomationValuePattern =
                el.GetCurrentPatternAs(UIA_ValuePatternId).ok()?; pattern.CurrentValue().ok().map(|v| v.to_string()) } }
    pub fn composer_text(hwnd: usize) -> Option<String> { unsafe { let (el, _) = find_composer(hwnd)?;
            if let Ok(pattern) = el.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) { if let Ok(range) = pattern.DocumentRange() {
                    if let Ok(text) = range.GetText(-1) { return Some(text.to_string()); } } }
            let class = el.CurrentClassName().map(|s| s.to_string()).unwrap_or_default(); let lower = class.to_lowercase(); let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?; let condition = automation.CreateTrueCondition().ok()?;
            let children = el.FindAll(TreeScope_Descendants, &condition).ok()?; let count = children.Length().ok()?; let mut text = String::new(); let mut found = false;
            for i in 0..count { let Ok(child) = children.GetElement(i) else { continue };
                if child.CurrentControlType().ok() != Some(UIA_TextControlTypeId) { continue; }
                found = true;
                if let Ok(name) = child.CurrentName() { text.push_str(&name.to_string()); } }
            if found { Some(text) } else if lower.contains("tiptap") || lower.contains("prosemirror") { Some(String::new()) } else { None } } }
    pub fn document_text(hwnd: usize) -> Option<String> { unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?; let root = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void)).ok()?;
            if let Ok(pattern) = root.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) { if let Ok(range) = pattern.DocumentRange() {
                    if let Ok(text) = range.GetText(-1) { let s = text.to_string();
                        if !s.trim().is_empty() { return Some(s); } } } }
            let condition = automation.CreateTrueCondition().ok()?; let elements = root.FindAll(TreeScope_Descendants, &condition).ok()?; let count = elements.Length().ok()?;
            for i in 0..count { let Ok(el) = elements.GetElement(i) else { continue };
                if el.CurrentControlType().ok() != Some(UIA_DocumentControlTypeId) { continue; }
                if let Ok(pattern) = el.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) { if let Ok(range) = pattern.DocumentRange() {
                        if let Ok(text) = range.GetText(-1) { let s = text.to_string();
                            if !s.trim().is_empty() { return Some(s); } } } } }
            None } }
    pub fn dump(hwnd: usize) -> Vec<serde_json::Value> { let mut out = Vec::new(); unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let Ok(automation): Result<IUIAutomation, _> = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) else { return out };
            let Ok(root) = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void)) else { return out };
            let Ok(condition) = automation.CreateTrueCondition() else { return out }; let Ok(elements) = root.FindAll(TreeScope_Descendants, &condition) else { return out };
            let Ok(count) = elements.Length() else { return out };
            for i in 0..count { let Ok(el) = elements.GetElement(i) else { continue }; let Ok(ct) = el.CurrentControlType() else { continue };
                if ct != UIA_EditControlTypeId && ct != UIA_DocumentControlTypeId && ct != UIA_GroupControlTypeId && ct != UIA_PaneControlTypeId { continue; }
                let Ok(r) = el.CurrentBoundingRectangle() else { continue };
                if r.right - r.left < 80 || r.bottom - r.top < 10 { continue; }
                let clickable = { let mut p = windows::Win32::Foundation::POINT::default(); el.GetClickablePoint(&mut p).ok().map(|_| [p.x, p.y]) };
                out.push(serde_json::json!({ "type": format!("{ct:?}"), "name": el.CurrentName().map(|s| s.to_string()).unwrap_or_default(),
                    "class": el.CurrentClassName().map(|s| s.to_string()).unwrap_or_default(), "rect": [r.left, r.top, r.right, r.bottom], "clickable": clickable,
                    "focus": el.CurrentIsKeyboardFocusable().map(|b| b.as_bool()).unwrap_or(false),
                    "has_focus": el.CurrentHasKeyboardFocus().map(|b| b.as_bool()).unwrap_or(false), "offscreen": el.CurrentIsOffscreen().map(|b| b.as_bool()).unwrap_or(false), }));
            } }
        out }
    fn current_conversation_title(hwnd: usize) -> Option<String> { unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?; let root = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void)).ok()?;
            let condition = automation.CreateTrueCondition().ok()?; let elements = root.FindAll(TreeScope_Descendants, &condition).ok()?; let count = elements.Length().ok()?;
            for i in 0..count { let Ok(el) = elements.GetElement(i) else { continue };
                if el.CurrentControlType().ok() != Some(UIA_DocumentControlTypeId) { continue; }
                let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
                if let Some(pos) = name.rfind(" - ") { let prefix = name[..pos].trim();
                    if !prefix.is_empty() { return Some(prefix.to_string()); } } }
            let mut wr = super::sys::RECT::default(); super::sys::GetWindowRect(hwnd as super::sys::HWND, &mut wr); let win_w = (wr.right - wr.left) as i32;
            let win_center = wr.left + win_w / 2; let mut best: Option<(i32, String)> = None;
            for i in 0..count { let Ok(el) = elements.GetElement(i) else { continue };
                if el.CurrentControlType().ok() != Some(UIA_TextControlTypeId) { continue; }
                if el.CurrentIsOffscreen().map(|b| b.as_bool()).unwrap_or(true) { continue; }
                let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
                if name.trim().is_empty() { continue; }
                let Ok(r) = el.CurrentBoundingRectangle() else { continue }; let h = r.bottom - r.top; let w = r.right - r.left;
                if h < 14 || h > 60 || w < 40 || w > 600 { continue; }
                if r.top > wr.top + 180 || r.bottom < wr.top + 40 { continue; }
                let center = (r.left + r.right) / 2; let dist = (center - win_center).abs();
                if dist > 400 { continue; }
                if best.as_ref().map(|(d, _)| dist < *d).unwrap_or(true) { best = Some((dist, name)); } }
            best.map(|(_, name)| name) } }
    pub fn find_conversation_item(hwnd: usize, want: &str,) -> Result<Option<(i32, i32, String, &'static str)>, String> { let want = want.trim();
        if want.is_empty() { return Ok(None); }
        let mut wr = super::sys::RECT::default(); unsafe { super::sys::GetWindowRect(hwnd as super::sys::HWND, &mut wr) };
        let sidebar_right = wr.left + ((wr.right - wr.left) as f32 * 0.30) as i32; unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).map_err(|e| format!("创建 UIAutomation 失败：{e}"))?; let root = automation
                .ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void)).map_err(|e| format!("取窗口 UIA 根失败：{e}"))?; let condition = automation.CreateTrueCondition()
                .map_err(|e| format!("创建 UIA 条件失败：{e}"))?; let elements = root.FindAll(TreeScope_Descendants, &condition).map_err(|e| format!("枚举 UIA 控件失败：{e}"))?; let count = elements
                .Length().map_err(|e| format!("读取 UIA 控件数失败：{e}"))?; let mut loose: Option<(i64, i32, i32, String)> = None;
            for i in 0..count { let Ok(el) = elements.GetElement(i) else { continue; }; let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
                if !name.contains(want) { continue; }
                if el.CurrentIsOffscreen().map(|b| b.as_bool()).unwrap_or(false)
                { continue; }
                let Ok(r) = el.CurrentBoundingRectangle() else { continue; }; let (w, h) = (r.right - r.left, r.bottom - r.top);
                if w < 80 || !(18..=80).contains(&h) || w > 420 { continue; }
                let class = el.CurrentClassName().map(|s| s.to_string()).unwrap_or_default(); let strict = el.CurrentControlType().ok() == Some(UIA_HyperlinkControlTypeId)
                    && class.contains("conversation-item"); let in_sidebar = r.right <= sidebar_right + 8;
                if !strict && !in_sidebar { continue; }
                let mut p = POINT::default(); let point = el.GetClickablePoint(&mut p).ok().map(|_| (p.x, p.y)).unwrap_or(((r.left + r.right) / 2, (r.top + r.bottom) / 2));
                if strict { return Ok(Some((point.0, point.1, name, "conversation-item"))); }
                let area = (w as i64) * (h as i64);
                if loose.as_ref().map(|(a, _, _, _)| area < *a).unwrap_or(true) { loose = Some((area, point.0, point.1, name)); } }
            Ok(loose.map(|(_, x, y, name)| (x, y, name, "sidebar-name"))) } }
    fn header_shows(hwnd: usize, want: &str) -> bool { let want = want.trim();
        if want.is_empty() { return true; }
        let mut wr = super::sys::RECT::default(); unsafe { super::sys::GetWindowRect(hwnd as super::sys::HWND, &mut wr) }; unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED); let Ok(automation) = CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) else {
                return false; }; let Ok(root) = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void)) else { return false; };
            let Ok(condition) = automation.CreateTrueCondition() else { return false; }; let Ok(elements) = root.FindAll(TreeScope_Descendants, &condition) else {
                return false; }; let Ok(count) = elements.Length() else { return false; };
            for i in 0..count { let Ok(el) = elements.GetElement(i) else { continue; }; let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
                if !name.contains(want) { continue; }
                let Ok(r) = el.CurrentBoundingRectangle() else { continue; }; let h = r.bottom - r.top; let w = r.right - r.left;
                if !(14..=45).contains(&h) || !(40..=600).contains(&w) { continue; }
                if r.top < wr.top + 10 || r.bottom > wr.top + 130 { continue; }
                if r.left < wr.left + 80 { continue; }
                return true; }
            false } }
    fn conversation_candidates(hwnd: usize, want: &str) -> Vec<serde_json::Value> { use serde_json::json; let want = want.trim();
        if want.is_empty() { return Vec::new(); }
        let mut wr = super::sys::RECT::default(); unsafe { super::sys::GetWindowRect(hwnd as super::sys::HWND, &mut wr) };
        let sidebar_right = wr.left + ((wr.right - wr.left) as f32 * 0.30) as i32; let mut out = Vec::new(); unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let Ok(automation) = CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) else { return out; };
            let Ok(root) = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void)) else { return out; }; let Ok(condition) = automation.CreateTrueCondition() else {
                return out; }; let Ok(elements) = root.FindAll(TreeScope_Descendants, &condition) else { return out; }; let Ok(count) = elements.Length() else { return out; };
            for i in 0..count { let Ok(el) = elements.GetElement(i) else { continue; }; let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
                if !name.contains(want) { continue; }
                let Ok(r) = el.CurrentBoundingRectangle() else { continue; };
                if r.right > sidebar_right + 8 || r.bottom - r.top < 18 { continue; }
                let selected = el.GetCurrentPattern(UIA_SelectionItemPatternId).ok().and_then(|p| p.cast::<IUIAutomationSelectionItemPattern>().ok())
                    .and_then(|p| p.CurrentIsSelected().ok().map(|b| b.as_bool())); out.push(json!({ "name": name, "type": format!("{:?}", el.CurrentControlType().ok()),
                    "class": el.CurrentClassName().map(|s| s.to_string()).unwrap_or_default(), "rect": [r.left, r.top, r.right, r.bottom], "selected": selected, }));
                if out.len() >= 6 { break; } } }
        out }
    pub fn probe(hwnd: usize, want: &str) -> serde_json::Value { use serde_json::{json, Value}; let conversation_title = current_conversation_title(hwnd).unwrap_or_default();
        let item = find_conversation_item(hwnd, want); let (composer, rect) = match find_composer(hwnd) { Some((_, r)) => (true, json!([r.0, r.1, r.2, r.3])),
            None => (false, Value::Null), }; let focused = if composer { input_has_focus(hwnd) } else { false }; let composer_len = if composer {
            composer_text(hwnd).map(|t| t.chars().count()).unwrap_or(0) } else { 0 }; json!({ "conversation_title": conversation_title, "conversation_want": want.trim(),
            "conversation_matched": !want.trim().is_empty() && conversation_title.contains(want.trim()), "header_match": header_shows(hwnd, want), "conversation_item": match &item {
                Ok(Some((x, y, name, how))) => json!({"name": name, "click": [x, y], "via": how}), Ok(None) => Value::Null, Err(e) => json!({"error": e}), },
            "conversation_candidates": conversation_candidates(hwnd, want), "composer": composer, "composer_focused": focused, "composer_rect": rect, "composer_text_len": composer_len, }) }
    pub fn ensure_conversation(hwnd: usize, want: &str) -> Result<(), String> { let want = want.trim();
        if want.is_empty() { return Ok(()); }
        super::activate_window(hwnd)?; let _top = super::TopmostGuard::hold(hwnd);
        if let Some(current) = current_conversation_title(hwnd) { if current.contains(want) { eprintln!("[conversation] 当前会话已匹配：{current:?}"); return Ok(()); }
            eprintln!("[conversation] 当前会话={current:?}，目标={want:?}，准备从会话列表切换"); } else { eprintln!("[conversation] 无法读取当前会话标题，目标={want:?}，仍尝试从会话列表切换"); }
        let click_pos = unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).map_err(|e| format!("创建 UIAutomation 失败：{e}"))?;
            let root = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void)).map_err(|e| format!("取窗口 UIA 根失败：{e}"))?; let condition = automation.CreateTrueCondition()
                .map_err(|e| format!("创建 UIA 条件失败：{e}"))?; let elements = root.FindAll(TreeScope_Descendants, &condition).map_err(|e| format!("枚举 UIA 控件失败：{e}"))?;
            let count = elements.Length().map_err(|e| format!("读取 UIA 控件数失败：{e}"))?; let mut hit: Option<(i32, i32, String)> = None;
            for i in 0..count { let Ok(el) = elements.GetElement(i) else { continue };
                if el.CurrentControlType().ok() != Some(UIA_HyperlinkControlTypeId) { continue; }
                let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default(); let class = el.CurrentClassName().map(|s| s.to_string()).unwrap_or_default();
                if !name.contains(want) || !class.contains("conversation-item") { continue; }
                if el.CurrentIsOffscreen().map(|b| b.as_bool()).unwrap_or(false) { continue; }
                let Ok(r) = el.CurrentBoundingRectangle() else { continue };
                if r.right - r.left < 80 || r.bottom - r.top < 18 { continue; }
                let mut p = POINT::default(); let point = el.GetClickablePoint(&mut p).ok().map(|_| (p.x, p.y)).unwrap_or(((r.left + r.right) / 2, (r.top + r.bottom) / 2));
                hit = Some((point.0, point.1, name)); break; }
            hit }; let Some((x, y, name)) = click_pos else { return Err(format!("会话列表中没有找到包含 {want:?} 的 conversation-item")); }; eprintln!("[conversation] 点击会话 {name:?} @({x},{y})"); unsafe { let h = hwnd as super::sys::HWND;
            let pt = super::sys::POINT { x: x as c_long, y: y as c_long }; let hit = super::sys::WindowFromPoint(pt);
            if hit.is_null() || super::sys::GetAncestor(hit, super::sys::GA_ROOT) != h { return Err(format!("会话列表点击坐标被其它窗口遮挡（hit hwnd={:#x}）", hit as usize)); }
            super::sys::SetCursorPos(x, y); super::sys::Sleep(80); super::sys::mouse_event(super::sys::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0); super::sys::Sleep(50);
            super::sys::mouse_event(super::sys::MOUSEEVENTF_LEFTUP, 0, 0, 0, 0); }
        for _ in 0..20 { std::thread::sleep(std::time::Duration::from_millis(100));
            if current_conversation_title(hwnd).map(|s| s.contains(want)).unwrap_or(false) { eprintln!("[conversation] 已切换到目标会话：{want:?}"); return Ok(()); } }
        let current = current_conversation_title(hwnd).unwrap_or_else(|| "<unknown>".into()); Err(format!("点击会话后仍未匹配目标标题：当前={current:?} 目标={want:?}")) }
    pub fn ensure_conversation_workbuddy(hwnd: usize, want: &str) -> Result<(), String> { let want = want.trim();
        if want.is_empty() { return Ok(()); }
        super::activate_window(hwnd)?; let _top = super::TopmostGuard::hold(hwnd);
        if header_shows(hwnd, want) { eprintln!("[conversation] 顶部横幅已是目标会话：{want:?}"); return Ok(()); }
        eprintln!("[conversation] 顶部横幅未显示 {want:?}，准备从会话列表切换"); let click_pos = find_conversation_item(hwnd, want)?; let Some((x, y, name, how)) = click_pos else { return Err(format!("会话列表中没有找到包含 {want:?} 的会话项")); };
        eprintln!("[conversation] 点击会话 {name:?} @({x},{y})（{how}）"); unsafe { let h = hwnd as super::sys::HWND; let pt = super::sys::POINT { x: x as c_long, y: y as c_long };
            let hit = super::sys::WindowFromPoint(pt);
            if hit.is_null() || super::sys::GetAncestor(hit, super::sys::GA_ROOT) != h { return Err(format!("会话列表点击坐标被其它窗口遮挡（hit hwnd={:#x}）", hit as usize)); }
            super::sys::SetCursorPos(x, y); super::sys::Sleep(80); super::sys::mouse_event(super::sys::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0); super::sys::Sleep(50);
            super::sys::mouse_event(super::sys::MOUSEEVENTF_LEFTUP, 0, 0, 0, 0); }
        for _ in 0..20 { std::thread::sleep(std::time::Duration::from_millis(100));
            if header_shows(hwnd, want) { eprintln!("[conversation] 已切换到目标会话：{want:?}"); return Ok(()); } }
        let current = current_conversation_title(hwnd).unwrap_or_else(|| "<unknown>".into()); Err(format!("点击会话后顶部横幅仍未显示目标：当前读到={current:?} 目标={want:?}")) }
    pub(super) fn input_has_focus(hwnd: usize) -> bool { let Some((el, _)) = find_composer(hwnd) else { return false };
        unsafe { el.CurrentHasKeyboardFocus().map(|b| b.as_bool()).unwrap_or(false) } }
    pub(super) fn focused_is_composer(hwnd: usize) -> bool { unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); let automation: IUIAutomation =
                match CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) { Ok(a) => a, Err(_) => return false, };
            let Ok(el) = automation.GetFocusedElement() else { return false }; let Ok(ct) = el.CurrentControlType() else { return false };
            if ct != UIA_EditControlTypeId && ct != UIA_DocumentControlTypeId && ct != UIA_GroupControlTypeId
            { return false; }
            let Ok(r) = el.CurrentBoundingRectangle() else { return false };
            if r.right - r.left < 40 || r.bottom - r.top < 12 { return false; }
            let mut wr = super::sys::RECT::default(); super::sys::GetWindowRect(hwnd as super::sys::HWND, &mut wr); let cx = (r.left + r.right) / 2;
            let cy = (r.top + r.bottom) / 2; cx > wr.left && cx < wr.right && cy > wr.top && cy < wr.bottom } } }
#[cfg(not(windows))]
mod uia {
    pub fn find_input_rect(_hwnd: usize) -> Option<(i32, i32, i32, i32)> { None }
    pub fn input_value(_hwnd: usize) -> Option<String> { None }
    pub fn ensure_conversation(_hwnd: usize, _want: &str) -> Result<(), String> { Err("窗口桥仅在 Windows 上可用".into()) } }
pub struct WindowInfo { pub hwnd: usize, pub title: String, pub visible: bool, }
fn to_wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }
#[cfg(windows)]
pub fn list_windows(filter: &str) -> Result<Vec<WindowInfo>, String> {
    struct Ctx { needle: String, out: Vec<WindowInfo>, }
    extern "system" fn cb(hwnd: sys::HWND, lparam: sys::LPARAM) -> sys::BOOL { unsafe { let ctx = &mut *(lparam as *mut Ctx); let len = sys::GetWindowTextLengthW(hwnd);
            if len <= 0 { return 1; }
            let mut buf = vec![0u16; (len as usize) + 1]; let n = sys::GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            if n <= 0 { return 1; }
            let title = String::from_utf16_lossy(&buf[..n as usize]); let visible = sys::IsWindowVisible(hwnd) != 0; let hit = ctx.needle.is_empty()
                || title.to_lowercase().contains(&ctx.needle.to_lowercase());
            if hit && visible { ctx.out.push(WindowInfo { hwnd: hwnd as usize, title, visible, }); } }
        1 }
    let mut ctx = Ctx { needle: filter.to_string(), out: Vec::new() }; let ok = unsafe { sys::EnumWindows(Some(cb), &mut ctx as *mut Ctx as sys::LPARAM) };
    if ok == 0 { return Err("EnumWindows 调用失败".into()); }
    Ok(ctx.out) }
#[cfg(not(windows))]
pub fn list_windows(_filter: &str) -> Result<Vec<WindowInfo>, String> { Err("窗口桥仅在 Windows 上可用（当前为非 Windows 平台）".into()) }
pub fn find_window(title_contains: &str) -> Result<WindowInfo, String> { let list = list_windows(title_contains)?;
    list.into_iter().next().ok_or_else(|| format!("未找到标题包含「{title_contains}」的窗口")) }
#[cfg(windows)]
pub fn find_app_window(app: &str) -> Result<WindowInfo, String> { let needle = app.trim().trim_end_matches(".exe").to_lowercase();
    if needle.is_empty() { return Err("应用名不能为空".into()); }
    let mut pids: std::collections::HashSet<u32> = std::collections::HashSet::new(); unsafe { let snap = sys::CreateToolhelp32Snapshot(sys::TH32CS_SNAPPROCESS, 0);
        if snap as isize == -1 { return Err("CreateToolhelp32Snapshot 失败".into()); }
        let mut pe: sys::PROCESSENTRY32W = std::mem::zeroed(); pe.dw_size = std::mem::size_of::<sys::PROCESSENTRY32W>() as u32;
        let mut ok = sys::Process32FirstW(snap, &mut pe);
        while ok != 0 { let name_len = pe.sz_exe_file.iter().position(|&c| c == 0).unwrap_or(260);
            let proc_name = String::from_utf16_lossy(&pe.sz_exe_file[..name_len]).to_lowercase(); let proc_base = proc_name.trim_end_matches(".exe");
            let alias_hit = proc_base.contains(&needle) || needle.contains(proc_base) || (needle.contains("豆包") && proc_base.contains("doubao"))
                || (needle.contains("doubao") && proc_base.contains("豆包"));
            if alias_hit { pids.insert(pe.th32_process_id); }
            ok = sys::Process32NextW(snap, &mut pe); }
        sys::CloseHandle(snap); }
    if pids.is_empty() { return Err(format!("未找到名为「{app}」的进程，请确认应用已启动")); }
    struct Ctx { pids: std::collections::HashSet<u32>, found: Vec<(i64, WindowInfo)> }
    extern "system" fn cb(hwnd: sys::HWND, lparam: sys::LPARAM) -> sys::BOOL { unsafe { let ctx = &mut *(lparam as *mut Ctx);
            if sys::IsWindowVisible(hwnd) == 0 { return 1; }
            let mut pid: sys::DWORD = 0; sys::GetWindowThreadProcessId(hwnd, &mut pid);
            if !ctx.pids.contains(&pid) { return 1; }
            let len = sys::GetWindowTextLengthW(hwnd);
            if len <= 0 { return 1; }
            let mut buf = vec![0u16; (len as usize) + 1]; let n = sys::GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            if n <= 0 { return 1; }
            let title = String::from_utf16_lossy(&buf[..n as usize]); let lower = title.to_lowercase();
            if ["candidatewindow", "msctfime ui", "default ime", "gdi+ window"].iter().any(|x| lower.contains(x)) { return 1; }
            let mut r: sys::RECT = std::mem::zeroed(); sys::GetWindowRect(hwnd, &mut r); let w = (r.right - r.left).max(0) as i64; let h = (r.bottom - r.top).max(0) as i64;
            if w < 300 || h < 200 { return 1; }
            ctx.found.push((w * h, WindowInfo { hwnd: hwnd as usize, title, visible: true })); }
        1 }
    let mut ctx = Ctx { pids, found: Vec::new() }; unsafe { sys::EnumWindows(Some(cb), &mut ctx as *mut Ctx as sys::LPARAM); }
    ctx.found.sort_by_key(|(area, _)| -*area); ctx.found.into_iter().map(|(_, w)| w).next().ok_or_else(|| format!("找到「{app}」进程，但没有可用的可见主窗口（可能已最小化到托盘）")) }
#[cfg(not(windows))]
pub fn find_app_window(_app: &str) -> Result<WindowInfo, String> { Err("窗口桥仅在 Windows 上可用".into()) }
pub fn resolve_window(app: &str, title: &str) -> Result<WindowInfo, String> { if !app.is_empty() { return find_app_window(app); }
    if !title.is_empty() { return find_window(title); }
    Err("请提供 --app（如 豆包）或 --title（窗口标题子串）".into()) }
#[cfg(windows)]
pub fn activate_window(hwnd: usize) -> Result<(), String> { ensure_message_queue();
    unsafe { let h = hwnd as sys::HWND;
        if sys::IsWindow(h) == 0 { return Err(format!("窗口句柄已失效（hwnd={hwnd:#x}）")); }
        if sys::IsWindowVisible(h) == 0 { sys::ShowWindow(h, sys::SW_SHOW); sys::Sleep(150);
            if sys::IsWindowVisible(h) == 0 { return Err("目标窗口不可见，请先恢复/显示窗口".into()); } }
        if sys::IsIconic(h) != 0 { sys::ShowWindow(h, sys::SW_RESTORE); sys::Sleep(150); }
        if sys::GetForegroundWindow() == h { return Ok(()); }
        let mut last_fg = sys::GetForegroundWindow() as usize;
        for attempt in 1..=3 { sys::SetWindowPos(h, sys::HWND_TOP, 0, 0, 0, 0, sys::SWP_NOMOVE | sys::SWP_NOSIZE | sys::SWP_SHOWWINDOW,); sys::BringWindowToTop(h);
            nudge_foreground_lock(); let fg = sys::GetForegroundWindow(); let tid_fg = sys::GetWindowThreadProcessId(fg, std::ptr::null_mut());
            let tid_target = sys::GetWindowThreadProcessId(h, std::ptr::null_mut()); let tid_cur = sys::GetCurrentThreadId();
            let attached_fg = tid_fg != tid_cur && sys::AttachThreadInput(tid_cur, tid_fg, 1) != 0; let attached_target =
                tid_target != tid_cur && sys::AttachThreadInput(tid_cur, tid_target, 1) != 0; sys::SetForegroundWindow(h); sys::SetActiveWindow(h); sys::SetFocus(h);
            sys::SwitchToThisWindow(h, 0);
            if attached_target { sys::AttachThreadInput(tid_cur, tid_target, 0); }
            if attached_fg { sys::AttachThreadInput(tid_cur, tid_fg, 0); }
            sys::Sleep(160);
            if sys::GetForegroundWindow() == h { eprintln!("[winmsg] 第 {attempt} 轮激活成功（hwnd={hwnd:#x}）"); return Ok(()); }
            last_fg = sys::GetForegroundWindow() as usize; sys::SetWindowPos(h, sys::HWND_TOPMOST, 0, 0, 0, 0, sys::SWP_NOMOVE | sys::SWP_NOSIZE | sys::SWP_SHOWWINDOW,);
            sys::SetForegroundWindow(h); sys::Sleep(120);
            if sys::GetForegroundWindow() == h { sys::SetWindowPos(h, sys::HWND_NOTOPMOST, 0, 0, 0, 0, sys::SWP_NOMOVE | sys::SWP_NOSIZE | sys::SWP_SHOWWINDOW,);
                eprintln!("[winmsg] 第 {attempt} 轮激活成功（置顶兜底，hwnd={hwnd:#x}）"); return Ok(()); }
            sys::SetWindowPos(h, sys::HWND_NOTOPMOST, 0, 0, 0, 0, sys::SWP_NOMOVE | sys::SWP_NOSIZE | sys::SWP_SHOWWINDOW,); eprintln!("[winmsg] 第 {attempt} 轮激活未成功，当前前台 hwnd={last_fg:#x}"); sys::Sleep(180); }
        Err(format!(
            "目标窗口未能切到前台（hwnd={hwnd:#x}，当前前台 hwnd={last_fg:#x}）。\
             已重试 3 轮：恢复窗口、抬 Z 序、AttachThreadInput 附加前台线程、Alt 放开前台锁。\
             仍失败通常是权限级别不同（目标以管理员运行）或别的进程持续抢前台；\
             请把 agent 与目标窗口放在同一权限级别后重试。"
        )) } }
#[cfg(windows)]
fn ensure_message_queue() { let mut msg = [0u64; 16];
    unsafe { sys::PeekMessageW(msg.as_mut_ptr() as *mut c_void, std::ptr::null_mut(), 0, 0, 0,); } }
#[cfg(windows)]
fn nudge_foreground_lock() { unsafe { sys::keybd_event(sys::VK_MENU, 0, 0, 0);
        sys::keybd_event(sys::VK_MENU, 0, sys::KEYEVENTF_KEYUP, 0); } }
#[cfg(windows)]
pub struct TopmostGuard { hwnd: usize, armed: bool, }
#[cfg(windows)]
impl TopmostGuard {
    pub fn hold(hwnd: usize) -> Self { unsafe { let h = hwnd as sys::HWND;
            if sys::IsWindow(h) != 0 { sys::SetWindowPos(h, sys::HWND_TOPMOST, 0, 0, 0, 0, sys::SWP_NOMOVE | sys::SWP_NOSIZE | sys::SWP_SHOWWINDOW,); } }
        Self { hwnd, armed: true } } }
#[cfg(windows)]
impl Drop for TopmostGuard {
    fn drop(&mut self) { if !self.armed { return; }
        unsafe { let h = self.hwnd as sys::HWND;
            if sys::IsWindow(h) != 0 { sys::SetWindowPos(h, sys::HWND_NOTOPMOST, 0, 0, 0, 0, sys::SWP_NOMOVE | sys::SWP_NOSIZE | sys::SWP_SHOWWINDOW,); } }
        self.armed = false; } }
#[cfg(not(windows))]
pub fn activate_window(_hwnd: usize) -> Result<(), String> { Err("窗口桥仅在 Windows 上可用".into()) }
pub fn is_workbuddy(app: &str) -> bool { app.to_ascii_lowercase().contains("workbuddy") }
pub fn ensure_conversation(hwnd: usize, want: &str) -> Result<(), String> { uia::ensure_conversation(hwnd, want) }
#[cfg(windows)]
pub fn ensure_conversation_workbuddy(hwnd: usize, want: &str) -> Result<(), String> { uia::ensure_conversation_workbuddy(hwnd, want) }
#[cfg(not(windows))]
pub fn ensure_conversation_workbuddy(_hwnd: usize, _want: &str) -> Result<(), String> { Err("窗口桥仅在 Windows 上可用".into()) }
pub fn ensure_conversation_for(hwnd: usize, want: &str, app: &str) -> Result<(), String> { if is_workbuddy(app) { ensure_conversation_workbuddy(hwnd, want) } else {
        ensure_conversation(hwnd, want) } }
#[cfg(windows)]
pub fn probe(hwnd: usize, want: &str) -> Value { uia::probe(hwnd, want) }
#[cfg(not(windows))]
pub fn probe(_hwnd: usize, _want: &str) -> Value { json!({"error": "窗口桥仅在 Windows 上可用"}) }
#[cfg(windows)]
unsafe fn set_clipboard_text(text: &str) -> Result<(), String> { let wide = to_wide(text);
    let bytes = wide.len() * 2; let h = sys::GlobalAlloc(sys::GMEM_MOVEABLE, bytes);
    if h.is_null() { return Err("GlobalAlloc 失败".into()); }
    let ptr = sys::GlobalLock(h) as *mut u16;
    if ptr.is_null() { return Err("GlobalLock 失败".into()); }
    std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len()); sys::GlobalUnlock(h);
    if sys::SetClipboardData(sys::CF_UNICODETEXT, h).is_null() { return Err(format!("SetClipboardData 失败: {}", sys::GetLastError())); }
    Ok(()) }
#[cfg(windows)]
unsafe fn key(vk: u8, up: bool) { let flags = if up { sys::KEYEVENTF_KEYUP } else { 0 };
    let scan = sys::MapVirtualKeyW(vk as c_uint, sys::MAPVK_VK_TO_VSC) as u8; sys::keybd_event(vk, scan, flags, 0); sys::Sleep(40); }
#[cfg(windows)]
unsafe fn paste_and_maybe_enter(press_enter: bool) { key(sys::VK_CONTROL, false);
    key(sys::VK_V, false); key(sys::VK_V, true); key(sys::VK_CONTROL, true); sys::Sleep(250);
    if press_enter { enter_key(); } }
#[cfg(windows)]
unsafe fn enter_key() { key(sys::VK_RETURN, false);
    key(sys::VK_RETURN, true); sys::Sleep(150); }
#[cfg(windows)]
pub fn send_text_paste(hwnd: usize, text: &str, press_enter: bool) -> Result<(), String> { let text = &crate::ops::strip_control_chars(text);
    activate_window(hwnd)?; let _top = TopmostGuard::hold(hwnd); unsafe { let h = hwnd as sys::HWND;
        if sys::GetForegroundWindow() != h { return Err("目标窗口不是前台窗口，已中止粘贴".into()); }
        sys::Sleep(150);
        if sys::OpenClipboard(std::ptr::null_mut()) == 0 { return Err(format!("OpenClipboard 失败: {}", sys::GetLastError())); }
        sys::EmptyClipboard(); let r = set_clipboard_text(text); sys::CloseClipboard(); r?; sys::Sleep(80);
        if sys::GetForegroundWindow() != h { eprintln!("[winmsg] 写入剪贴板后目标窗口失去前台，重新激活后继续"); activate_window(hwnd)?;
            if sys::GetForegroundWindow() != h { return Err("写入剪贴板后目标窗口失去前台，重新激活仍失败，已中止粘贴".into()); } }
        paste_and_maybe_enter(press_enter); }
    Ok(()) }
#[cfg(not(windows))]
pub fn send_text_paste(_hwnd: usize, _text: &str, _press_enter: bool) -> Result<(), String> { Err("窗口桥仅在 Windows 上可用".into()) }
#[cfg(windows)]
pub fn find_input_rect(hwnd: usize) -> Option<(i32, i32, i32, i32)> { uia::find_input_rect(hwnd) }
#[cfg(windows)]
pub fn composer_text(hwnd: usize) -> Option<String> { uia::composer_text(hwnd) }
#[cfg(not(windows))]
pub fn composer_text(_hwnd: usize) -> Option<String> { None }
#[cfg(windows)]
pub fn document_text(hwnd: usize) -> Option<String> { uia::document_text(hwnd) }
#[cfg(not(windows))]
pub fn document_text(_hwnd: usize) -> Option<String> { None }
#[cfg(windows)]
pub fn input_has_focus(hwnd: usize) -> bool { uia::input_has_focus(hwnd) }
#[cfg(not(windows))]
pub fn input_has_focus(_hwnd: usize) -> bool { false }
#[cfg(windows)]
pub fn foreground_hwnd() -> usize { unsafe { sys::GetForegroundWindow() as usize } }
#[cfg(not(windows))]
pub fn foreground_hwnd() -> usize { 0 }
#[cfg(windows)]
pub fn dump_uia(hwnd: usize) -> Vec<Value> { uia::dump(hwnd) }
#[cfg(not(windows))]
pub fn dump_uia(_hwnd: usize) -> Vec<Value> { Vec::new() }
#[cfg(not(windows))]
pub fn find_input_rect(_hwnd: usize) -> Option<(i32, i32, i32, i32)> { None }
#[cfg(windows)]
fn click_composer_once(hwnd: usize, click_x_ratio: f64, click_y_ratio: f64) -> Result<(), String> { activate_window(hwnd)?;
    let _top = TopmostGuard::hold(hwnd); unsafe { let h = hwnd as sys::HWND;
        if sys::GetForegroundWindow() != h { return Err("目标窗口不是前台窗口，已中止点击，避免把文字发到其它窗口".into()); }
        let mut rect: sys::RECT = std::mem::zeroed(); sys::GetWindowRect(h, &mut rect); let w = (rect.right - rect.left) as f64; let hgt = (rect.bottom - rect.top) as f64;
        if w <= 0.0 || hgt <= 0.0 { return Err("窗口矩形无效".into()); }
        let (cx, cy) = match uia::find_input_rect(hwnd) { Some((l, t, r, b)) if r > l && b > t => { eprintln!("[winmsg] UIA 输入框 rect=({l},{t},{r},{b})"); let h = b - t;
                let cy = if h > 100 { b - 30 } else { (t + b) / 2 }; (((l + r) / 2) as c_long, cy as c_long) }
            _ => { eprintln!("[winmsg] UIA 未找到输入框，回退窗口底部输入区 (x_ratio={click_x_ratio}, y=bottom-80)"); let fallback_cy = if hgt >= 240.0 { rect.bottom - 80 } else { rect.top + (hgt * click_y_ratio) as c_long }; (
                    rect.left + (w * click_x_ratio) as c_long, fallback_cy,) } }; let hit = sys::WindowFromPoint(sys::POINT { x: cx, y: cy });
        if hit.is_null() || sys::GetAncestor(hit, sys::GA_ROOT) != h { return Err(format!("点击坐标被其它窗口遮挡（hit hwnd={:#x}）。已中止发送，避免把文字送进前台终端；请先把目标窗口切到前台。", hit as usize)); }
        sys::SetCursorPos(cx as c_int, cy as c_int); sys::Sleep(80); sys::mouse_event(sys::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0); sys::Sleep(50);
        sys::mouse_event(sys::MOUSEEVENTF_LEFTUP, 0, 0, 0, 0); sys::Sleep(200);
        if sys::GetForegroundWindow() != h { return Err("点击后目标窗口失去前台，已中止粘贴".into()); } }
    Ok(()) }
#[cfg(windows)]
fn wait_composer_focus(hwnd: usize, timeout_ms: u64) -> bool { let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    loop { if uia::focused_is_composer(hwnd) || uia::input_has_focus(hwnd) { return true; }
        if std::time::Instant::now() >= deadline { return false; }
        std::thread::sleep(std::time::Duration::from_millis(60)); } }
#[cfg(windows)]
fn click_composer_until_ready(hwnd: usize, click_x_ratio: f64, click_y_ratio: f64,) -> Result<(), String> { let mut last_err = String::new();
    for attempt in 1..=3 { match click_composer_once(hwnd, click_x_ratio, click_y_ratio) { Ok(()) => { if wait_composer_focus(hwnd, 700) { return Ok(()); }
                last_err = "点击后 composer 未获得键盘焦点".to_string(); }
            Err(e) => last_err = e, }
        if attempt < 3 { eprintln!("[winmsg] composer 第 {attempt} 次点击未就绪：{last_err}"); std::thread::sleep(std::time::Duration::from_millis(250)); } }
    if !last_err.is_empty() { return Err(format!("{last_err}（点击重试 3 次仍失败）")); }
    Ok(()) }
#[cfg(windows)]
fn click_composer_legacy(hwnd: usize, click_x_ratio: f64, click_y_ratio: f64,) -> Result<(), String> { let mut last_err = String::new();
    for attempt in 1..=3 { match click_composer_once(hwnd, click_x_ratio, click_y_ratio) { Ok(()) => { last_err.clear(); break; }
            Err(e) => { last_err = e; eprintln!("[winmsg] composer 点击第 {attempt} 次失败：{last_err}");
                if attempt < 3 { std::thread::sleep(std::time::Duration::from_millis(250)); } } } }
    if !last_err.is_empty() { return Err(format!("{last_err}（点击重试 3 次仍失败）")); }
    Ok(()) }
#[cfg(windows)]
fn send_text_click_paste_impl(hwnd: usize, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64, workbuddy: bool,) -> Result<(), String> {
    let text = &crate::ops::strip_control_chars(text);
    if workbuddy { click_composer_until_ready(hwnd, click_x_ratio, click_y_ratio)?; } else { click_composer_legacy(hwnd, click_x_ratio, click_y_ratio)?; }
    let _top = TopmostGuard::hold(hwnd); unsafe { let h = hwnd as sys::HWND;
        if sys::GetForegroundWindow() != h { return Err("点击成功后目标窗口仍不是前台，已中止粘贴".into()); }
        if sys::OpenClipboard(std::ptr::null_mut()) == 0 { return Err(format!("OpenClipboard 失败: {}", sys::GetLastError())); }
        sys::EmptyClipboard(); let r = set_clipboard_text(text); sys::CloseClipboard(); r?; sys::Sleep(120); paste_and_maybe_enter(press_enter); }
    Ok(()) }
#[cfg(windows)]
pub fn send_text_click_paste(hwnd: usize, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,) -> Result<(), String> {
    send_text_click_paste_impl(hwnd, text, press_enter, click_x_ratio, click_y_ratio, false) }
#[cfg(windows)]
pub fn send_text_click_paste_workbuddy(hwnd: usize, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,) -> Result<(), String> {
    send_text_click_paste_impl(hwnd, text, press_enter, click_x_ratio, click_y_ratio, true) }
#[cfg(windows)]
pub fn send_text_click_paste_for(hwnd: usize, app: &str, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,) -> Result<(), String> {
    send_text_click_paste_impl(hwnd, text, press_enter, click_x_ratio, click_y_ratio, is_workbuddy(app)) }
#[cfg(not(windows))]
pub fn send_text_click_paste(_hwnd: usize, _text: &str, _press_enter: bool, _click_x_ratio: f64, _click_y_ratio: f64,) -> Result<(), String> { Err("窗口桥仅在 Windows 上可用".into()) }
#[cfg(not(windows))]
pub fn send_text_click_paste_workbuddy(_hwnd: usize, _text: &str, _press_enter: bool, _click_x_ratio: f64, _click_y_ratio: f64,) -> Result<(), String> { Err("窗口桥仅在 Windows 上可用".into())
}
#[cfg(not(windows))]
pub fn send_text_click_paste_for(_hwnd: usize, _app: &str, _text: &str, _press_enter: bool, _click_x_ratio: f64, _click_y_ratio: f64,) -> Result<(), String> {
    Err("窗口桥仅在 Windows 上可用".into()) }
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PastePlan { AlreadyDelivered, SubmitDraft, Paste, }
pub(crate) fn plan_paste(doc_count: usize, composer_count: usize, composer_len: usize) -> PastePlan { if doc_count > composer_count { PastePlan::AlreadyDelivered
    } else if doc_count == 0 && composer_count > 0 && composer_len < 4000 { PastePlan::SubmitDraft } else { PastePlan::Paste } }
#[cfg(windows)]
fn send_text_click_paste_checked_impl(hwnd: usize, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64, workbuddy: bool,) -> Result<bool, String> {
    let trimmed = text.trim(); let marker: String = if let Some(end) = trimmed.find(']') { trimmed[..=end].trim().to_string() } else { trimmed.chars().take(24).collect()
    };
    if marker.is_empty() { return Err("待发送文本为空".into()); }
    let composer_now = uia::composer_text(hwnd).unwrap_or_default(); let value_now = uia::input_value(hwnd).unwrap_or_default();
    let composer_count = composer_now.matches(&marker).count().max(value_now.matches(&marker).count()); let doc_before = uia::document_text(hwnd).or_else(|| { if workbuddy {
            read_window_text_for(hwnd, true, workbuddy).ok() } else { None } }); let doc_before_count = doc_before.as_deref()
        .map(|d| d.matches(&marker).count()).unwrap_or(0); let plan = if workbuddy { plan_paste(doc_before_count, composer_count, composer_now.chars().count())
    } else if doc_before_count > composer_count { PastePlan::AlreadyDelivered } else { PastePlan::Paste };
    if plan == PastePlan::AlreadyDelivered { eprintln!("[winmsg] 正文已含 {marker:?}（document={doc_before_count} > composer={composer_count}），判定已投递，跳过重复粘贴"); return Ok(true); }
    let had_value = uia::input_value(hwnd); let direct_text = uia::composer_text(hwnd).is_some(); let already_focused = uia::input_has_focus(hwnd); eprintln!("[winmsg] composer 读取方式：value_pattern={} uia_text={} focused={}",
              had_value.is_some(), direct_text, already_focused);
    if plan == PastePlan::SubmitDraft { eprintln!("[winmsg] 正文已在 composer（{marker:?}），跳过重复粘贴，直接提交"); } else if already_focused { eprintln!("[winmsg] composer 已有键盘焦点，跳过点击，直接粘贴"); send_text_paste(hwnd, text, false)?; } else if workbuddy {
        click_composer_until_ready(hwnd, click_x_ratio, click_y_ratio)?; send_text_paste(hwnd, text, false)?; } else {
        send_text_click_paste_impl(hwnd, text, false, click_x_ratio, click_y_ratio, false)?; }
    let mut entered = false;
    if had_value.is_some() { for _ in 0..30 { if uia::input_value(hwnd).map(|v| v.contains(&marker)).unwrap_or(false) { entered = true; break; }
            std::thread::sleep(std::time::Duration::from_millis(100)); } } else if direct_text { for _ in 0..20 {
            if uia::composer_text(hwnd).map(|t| t.contains(&marker)).unwrap_or(false) { entered = true; break; }
            std::thread::sleep(std::time::Duration::from_millis(150)); } } else { for _ in 0..20 {
            if read_window_text_for(hwnd, true, workbuddy).map(|t| t.contains(&marker)).unwrap_or(false) { entered = true; break; }
            std::thread::sleep(std::time::Duration::from_millis(150)); } }
    if !entered { let doc_after_count = uia::document_text(hwnd).map(|d| d.matches(&marker).count()).unwrap_or(0);
        if doc_after_count > doc_before_count { let composer_after = uia::composer_text(hwnd).unwrap_or_default();
            let value_after = uia::input_value(hwnd).unwrap_or_default();
            if !composer_after.contains(&marker) && !value_after.contains(&marker) { eprintln!("[winmsg] composer 读不到 {marker:?}，但正文新增了该标记，判定已上屏"); return Ok(true); } }
        return if workbuddy { Err("粘贴后输入框没有出现预期文本（焦点已确认、粘贴已执行，但回读不到标记）".into()) } else { Err("粘贴后输入框没有出现预期文本：点击没有把焦点送进 composer".into()) }; }
    if !press_enter { return Ok(had_value.is_some() || direct_text); }
    unsafe { if sys::GetForegroundWindow() != hwnd as sys::HWND { eprintln!("[winmsg] 回车前目标窗口失去前台，重新激活后继续"); activate_window(hwnd)?;
            if sys::GetForegroundWindow() != hwnd as sys::HWND { return Err("回车前目标窗口不是前台，重新激活仍失败，已中止发送".into()); } }
        let _top = TopmostGuard::hold(hwnd); enter_key(); }
    let mut cleared = false;
    if had_value.is_some() { for _ in 0..30 { match uia::input_value(hwnd) { Some(v) if v.contains(&marker) => { std::thread::sleep(std::time::Duration::from_millis(100)); }
                _ => { cleared = true; break; } } } } else if direct_text { for _ in 0..20 { match uia::composer_text(hwnd) { Some(t) if t.contains(&marker) => {
                    std::thread::sleep(std::time::Duration::from_millis(150)); }
                _ => { cleared = true; break; } } } } else { for _ in 0..20 { if read_window_text_for(hwnd, true, workbuddy).map(|t| !t.contains(&marker)).unwrap_or(false) {
                cleared = true; break; }
            std::thread::sleep(std::time::Duration::from_millis(150)); } }
    if !cleared { eprintln!("[winmsg] 已按回车，但回读未确认输入框清空；为避免重复投递，按已提交处理"); }
    Ok(true) }
#[cfg(windows)]
pub fn send_text_click_paste_checked(hwnd: usize, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,) -> Result<bool, String> {
    send_text_click_paste_checked_impl(hwnd, text, press_enter, click_x_ratio, click_y_ratio, false) }
#[cfg(windows)]
pub fn send_text_click_paste_checked_workbuddy(hwnd: usize, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,) -> Result<bool, String> {
    send_text_click_paste_checked_impl(hwnd, text, press_enter, click_x_ratio, click_y_ratio, true) }
#[cfg(windows)]
pub fn send_text_click_paste_checked_for(hwnd: usize, app: &str, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,) -> Result<bool, String> {
    send_text_click_paste_checked_impl(hwnd, text, press_enter, click_x_ratio, click_y_ratio, is_workbuddy(app)) }
#[cfg(not(windows))]
pub fn send_text_click_paste_checked(_hwnd: usize, _text: &str, _press_enter: bool, _click_x_ratio: f64, _click_y_ratio: f64,) -> Result<bool, String> { Err("窗口桥仅在 Windows 上可用".into())
}
#[cfg(not(windows))]
pub fn send_text_click_paste_checked_workbuddy(_hwnd: usize, _text: &str, _press_enter: bool, _click_x_ratio: f64, _click_y_ratio: f64,) -> Result<bool, String> {
    Err("窗口桥仅在 Windows 上可用".into()) }
#[cfg(not(windows))]
pub fn send_text_click_paste_checked_for(_hwnd: usize, _app: &str, _text: &str, _press_enter: bool, _click_x_ratio: f64, _click_y_ratio: f64,) -> Result<bool, String> {
    Err("窗口桥仅在 Windows 上可用".into()) }
#[cfg(windows)]
pub fn send_text_copydata(hwnd: usize, text: &str, timeout_ms: u32) -> Result<isize, String> { let text = &crate::ops::strip_control_chars(text);
    let mut bytes = text.as_bytes().to_vec(); bytes.push(0); let mut cds = sys::COPYDATASTRUCT { dw_data: 0x53595041, cb_data: bytes.len() as u32,
        lp_data: bytes.as_mut_ptr() as *mut c_void, }; let mut result: usize = 0; let r = unsafe { sys::SendMessageTimeoutW(hwnd as sys::HWND, sys::WM_COPYDATA, 0,
            &mut cds as *mut sys::COPYDATASTRUCT as sys::LPARAM, sys::SMTO_ABORTIFHUNG, timeout_ms, &mut result,) }; Ok(r) }
#[cfg(not(windows))]
pub fn send_text_copydata(_hwnd: usize, _text: &str, _timeout_ms: u32) -> Result<isize, String> { Err("窗口桥仅在 Windows 上可用".into()) }
#[cfg(windows)]
unsafe fn get_clipboard_text() -> Option<String> { if sys::OpenClipboard(std::ptr::null_mut()) == 0 { return None; }
    let h = sys::GetClipboardData(sys::CF_UNICODETEXT);
    if h.is_null() { sys::CloseClipboard(); return None; }
    let ptr = sys::GlobalLock(h) as *const u16; let out = if ptr.is_null() { None } else { let mut len = 0usize;
        while *ptr.add(len) != 0 { len += 1;
            if len > 1_000_000 { break; } }
        Some(String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))) }; sys::GlobalUnlock(h); sys::CloseClipboard(); out }
#[cfg(windows)]
unsafe fn set_clipboard_raw_text(text: &str) { if sys::OpenClipboard(std::ptr::null_mut()) == 0 { return; }
    sys::EmptyClipboard(); let _ = set_clipboard_text(text); sys::CloseClipboard(); }
#[cfg(windows)]
fn read_window_text_impl(hwnd: usize, restore_clipboard: bool, strict: bool) -> Result<String, String> { activate_window(hwnd)?;
    unsafe { let h = hwnd as sys::HWND;
        if sys::GetForegroundWindow() != h { return Err("目标窗口不是前台窗口，已中止读取".into()); }
        let seq_before = sys::GetClipboardSequenceNumber(); let saved = get_clipboard_text(); sys::Sleep(100); key(sys::VK_CONTROL, false); key(sys::VK_A, false);
        key(sys::VK_A, true); key(sys::VK_CONTROL, true); sys::Sleep(80); key(sys::VK_CONTROL, false); key(sys::VK_C, false); key(sys::VK_C, true); key(sys::VK_CONTROL, true);
        sys::Sleep(180);
        if strict && sys::GetClipboardSequenceNumber() == seq_before { return Err("目标窗口没有响应复制（Ctrl+A/C 未产生新的剪贴板内容），读不到正文".into()); }
        let grabbed = get_clipboard_text();
        if strict { key(sys::VK_RIGHT, false); key(sys::VK_RIGHT, true); sys::Sleep(60); }
        if restore_clipboard && sys::GetClipboardSequenceNumber() != seq_before { if let Some(s) = saved { set_clipboard_raw_text(&s); } }
        grabbed.ok_or_else(|| "读取剪贴板失败".into()) } }
#[cfg(windows)]
pub fn read_window_text(hwnd: usize, restore_clipboard: bool) -> Result<String, String> { read_window_text_impl(hwnd, restore_clipboard, false) }
#[cfg(windows)]
pub fn read_window_text_workbuddy(hwnd: usize, restore_clipboard: bool) -> Result<String, String> { read_window_text_impl(hwnd, restore_clipboard, true) }
#[cfg(windows)]
fn read_window_text_for(hwnd: usize, restore_clipboard: bool, workbuddy: bool) -> Result<String, String> { if workbuddy { read_window_text_workbuddy(hwnd, restore_clipboard)
    } else { read_window_text(hwnd, restore_clipboard) } }
#[cfg(not(windows))]
pub fn read_window_text(_hwnd: usize, _restore_clipboard: bool) -> Result<String, String> { Err("窗口桥仅在 Windows 上可用".into()) }
#[cfg(not(windows))]
pub fn read_window_text_workbuddy(_hwnd: usize, _restore_clipboard: bool) -> Result<String, String> { Err("窗口桥仅在 Windows 上可用".into()) }
pub fn diff_new_lines(old: &str, new: &str, stateful: bool) -> Vec<String> {
    use std::collections::HashSet; let old_lines: Vec<&str> = old.lines().collect(); let old_set: HashSet<&str> = old_lines.iter().copied().collect();
    let mut seen: HashSet<String> = HashSet::new(); let mut out = Vec::new();
    for line in new.lines() { let t = line.trim_end();
        if t.is_empty() { continue; }
        if stateful && old_set.contains(t) { continue; }
        if seen.insert(t.to_string()) { out.push(t.to_string()); } }
    out }
pub fn send_to_window(app: &str, title_contains: &str, text: &str, press_enter: bool, method: &str, click_x: f64, click_y: f64,) -> Result<(String, String), String> {
    let w = resolve_window(app, title_contains)?; let used = if method == "click" || method.is_empty() {
        send_text_click_paste_for(w.hwnd, app, text, press_enter, click_x, click_y)?; "click-paste" } else if method == "copy" {
        send_text_copydata(w.hwnd, text, 2000).map(|_| ())?; "copydata" } else { send_text_paste(w.hwnd, text, press_enter)?; "paste" }; Ok((w.title, used.to_string())) }
#[allow(dead_code)]
pub fn op_result(op: &str, ok: bool, extra: Value) -> Value { let mut v = json!({"module": "winmsg", "op": op, "ok": ok, "platform": std::env::consts::OS});
    if let Some(obj) = v.as_object_mut() { for (k, val) in extra.as_object().cloned().unwrap_or_default() { obj.insert(k, val); } }
    v }
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paste_plan_skips_when_already_on_screen() { assert_eq!(plan_paste(1, 0, 0), PastePlan::AlreadyDelivered);
        assert_eq!(plan_paste(2, 1, 120), PastePlan::AlreadyDelivered); }
    #[test]
    fn paste_plan_submits_draft_without_repasting() { assert_eq!(plan_paste(0, 1, 80), PastePlan::SubmitDraft); assert_eq!(plan_paste(0, 3, 3999), PastePlan::SubmitDraft); }
    #[test]
    fn paste_plan_does_not_treat_container_text_as_draft() { assert_eq!(plan_paste(2, 2, 900), PastePlan::Paste); assert_eq!(plan_paste(0, 1, 5000), PastePlan::Paste); }
    #[test]
    fn paste_plan_pastes_when_absent() { assert_eq!(plan_paste(0, 0, 0), PastePlan::Paste); }
    #[test]
    fn only_workbuddy_uses_new_window_path() { assert!(is_workbuddy("WorkBuddy")); assert!(is_workbuddy("workbuddy.exe")); assert!(!is_workbuddy("豆包"));
        assert!(!is_workbuddy("Doubao")); assert!(!is_workbuddy("")); assert!(is_workbuddy("豆包,WorkBuddy")); } }
