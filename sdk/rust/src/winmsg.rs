//! Windows 窗口桥：发现/激活第三方窗口（如豆包）、注入文字、读取窗口文本。
//!
//! 设计要点（来自实测经验）：
//!   - 中文一律走「剪贴板 + Ctrl+V」，不用逐字符 SendInput；否则输入法状态会打乱字符。
//!   - SetForegroundWindow 有前台限制，用 AttachThreadInput 附加到前台线程绕过。
//!   - Electron / 自绘窗口的定位优先用窗口标题子串匹配（标题随版本变，不做精确匹配）。
//!   - 读取窗口文本用 Ctrl+A / Ctrl+C 抓剪贴板，尽力而为；非 Windows 平台编译为桩并返回错误。
//!
//! 该模块只依赖系统 DLL（user32 / kernel32），不引入任何第三方 crate。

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
    use std::os::raw::{c_int, c_long, c_uint};

    pub type HWND = *mut c_void;
    pub type HANDLE = *mut c_void;
    pub type DWORD = u32;
    pub type BOOL = c_int;
    pub type WPARAM = usize;
    pub type LPARAM = isize;
    pub type LRESULT = isize;

    pub const WM_COPYDATA: c_uint = 0x004A;
    pub const SMTO_ABORTIFHUNG: c_uint = 0x0002;
    pub const CF_UNICODETEXT: c_uint = 13;
    pub const GMEM_MOVEABLE: c_uint = 0x0002;
    pub const SW_SHOW: c_int = 5;
    pub const SW_RESTORE: c_int = 9;
    pub const VK_CONTROL: u8 = 0x11;
    pub const VK_A: u8 = 0x41;
    pub const VK_C: u8 = 0x43;
    pub const VK_V: u8 = 0x56;
    pub const VK_RETURN: u8 = 0x0D;
    pub const VK_RIGHT: u8 = 0x27;
    pub const KEYEVENTF_KEYUP: DWORD = 0x0002;
    pub const VK_MENU: u8 = 0x12;
    pub const MAPVK_VK_TO_VSC: c_uint = 0;
    pub const TH32CS_SNAPPROCESS: DWORD = 0x00000002;
    pub const GA_ROOT: c_uint = 2;
    pub const SWP_NOSIZE: c_uint = 0x0001;
    pub const SWP_NOMOVE: c_uint = 0x0002;
    pub const SWP_SHOWWINDOW: c_uint = 0x0040;
    pub const HWND_TOP: HWND = 0isize as HWND;
    pub const HWND_TOPMOST: HWND = -1isize as HWND;
    pub const HWND_NOTOPMOST: HWND = -2isize as HWND;

    #[repr(C)]
    pub struct PROCESSENTRY32W {
        pub dw_size: DWORD,
        pub cnt_usage: DWORD,
        pub th32_process_id: DWORD,
        pub th32_default_heap_id: usize,
        pub th32_module_id: DWORD,
        pub cnt_threads: DWORD,
        pub th32_parent_process_id: DWORD,
        pub pc_pri_class_base: c_int,
        pub dw_flags: DWORD,
        pub sz_exe_file: [u16; 260],
    }

    #[repr(C)]
    pub struct COPYDATASTRUCT {
        pub dw_data: usize,
        pub cb_data: DWORD,
        pub lp_data: *mut c_void,
    }

    #[repr(C)]
    pub struct POINT {
        pub x: c_long,
        pub y: c_long,
    }

    pub type WndEnumProc = Option<extern "system" fn(HWND, LPARAM) -> BOOL>;

    #[link(name = "user32")]
    extern "system" {
        pub fn FindWindowW(lp_class_name: *const u16, lp_window_name: *const u16) -> HWND;
        pub fn EnumWindows(lp_enum_proc: WndEnumProc, l_param: LPARAM) -> BOOL;
        pub fn GetWindowTextLengthW(h_wnd: HWND) -> c_int;
        pub fn GetWindowTextW(h_wnd: HWND, lp_string: *mut u16, n_max_count: c_int) -> c_int;
        pub fn IsWindow(h_wnd: HWND) -> BOOL;
        pub fn IsWindowVisible(h_wnd: HWND) -> BOOL;
        pub fn IsIconic(h_wnd: HWND) -> BOOL;
        pub fn GetForegroundWindow() -> HWND;
        pub fn SetForegroundWindow(h_wnd: HWND) -> BOOL;
        pub fn BringWindowToTop(h_wnd: HWND) -> BOOL;
        pub fn SetFocus(h_wnd: HWND) -> HWND;
        pub fn SetActiveWindow(h_wnd: HWND) -> HWND;
        pub fn PeekMessageW(
            lp_msg: *mut c_void, h_wnd: HWND, w_msg_filter_min: c_uint,
            w_msg_filter_max: c_uint, w_remove_msg: c_uint,
        ) -> BOOL;
        pub fn ShowWindow(h_wnd: HWND, n_cmd_show: c_int) -> BOOL;
        pub fn SetWindowPos(
            h_wnd: HWND, h_wnd_insert_after: HWND, x: c_int, y: c_int,
            cx: c_int, cy: c_int, u_flags: c_uint,
        ) -> BOOL;
        pub fn WindowFromPoint(point: POINT) -> HWND;
        pub fn GetAncestor(h_wnd: HWND, ga_flags: c_uint) -> HWND;
        pub fn GetWindowThreadProcessId(h_wnd: HWND, lpdw_process_id: *mut DWORD) -> DWORD;
        pub fn AttachThreadInput(id_attach: DWORD, id_attach_to: DWORD, f_attach: BOOL) -> BOOL;
        pub fn GetCurrentThreadId() -> DWORD;
        pub fn SendMessageTimeoutW(
            h_wnd: HWND, msg: c_uint, w_param: WPARAM, l_param: LPARAM,
            fu_flags: c_uint, u_timeout: c_uint, lpdw_result: *mut usize,
        ) -> LRESULT;
        pub fn keybd_event(b_vk: u8, b_scan: u8, dw_flags: DWORD, dw_extra_info: usize);
        pub fn OpenClipboard(h_wnd_new_owner: HWND) -> BOOL;
        pub fn CloseClipboard() -> BOOL;
        pub fn EmptyClipboard() -> BOOL;
        pub fn SetClipboardData(u_format: c_uint, h_mem: HANDLE) -> HANDLE;
        pub fn GetClipboardData(u_format: c_uint) -> HANDLE;
        pub fn GetClipboardSequenceNumber() -> DWORD;
        pub fn MapVirtualKeyW(u_code: c_uint, u_map_type: c_uint) -> c_uint;
        pub fn SwitchToThisWindow(h_wnd: HWND, f_alt_tab: BOOL);
        pub fn SetCursorPos(x: c_int, y: c_int) -> BOOL;
        pub fn mouse_event(dw_flags: DWORD, dx: DWORD, dy: DWORD, dw_data: usize, dw_extra: usize);
        pub fn GetWindowRect(h_wnd: HWND, lp_rect: *mut RECT);
    }

    #[repr(C)]
    #[derive(Default)]
    pub struct RECT {
        pub left: c_long,
        pub top: c_long,
        pub right: c_long,
        pub bottom: c_long,
    }

    pub const MOUSEEVENTF_LEFTDOWN: DWORD = 0x0002;
    pub const MOUSEEVENTF_LEFTUP: DWORD = 0x0004;

    #[link(name = "kernel32")]
    extern "system" {
        pub fn GlobalAlloc(u_flags: c_uint, dw_bytes: usize) -> HANDLE;
        pub fn GlobalLock(h_mem: HANDLE) -> *mut c_void;
        pub fn GlobalUnlock(h_mem: HANDLE) -> BOOL;
        pub fn GetLastError() -> DWORD;
        pub fn Sleep(dw_milliseconds: DWORD);
        pub fn CreateToolhelp32Snapshot(dw_flags: DWORD, th32_process_id: DWORD) -> HANDLE;
        pub fn Process32FirstW(h_snapshot: HANDLE, lp_pe: *mut PROCESSENTRY32W) -> BOOL;
        pub fn Process32NextW(h_snapshot: HANDLE, lp_pe: *mut PROCESSENTRY32W) -> BOOL;
        pub fn CloseHandle(h_object: HANDLE) -> BOOL;
    }
}

#[cfg(windows)]
mod uia {
    use std::os::raw::c_long;
    use windows::Win32::Foundation::{HWND, POINT};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationValuePattern,
        TreeScope_Descendants, UIA_DocumentControlTypeId, UIA_EditControlTypeId,
        UIA_GroupControlTypeId, UIA_HyperlinkControlTypeId, UIA_PaneControlTypeId,
        UIA_TextControlTypeId, UIA_TextPatternId, UIA_ValuePatternId, IUIAutomationTextPattern,
        IUIAutomationSelectionItemPattern, UIA_SelectionItemPatternId,
    };
    use windows::core::Interface;

    /// 找 composer 控件本身，供“取矩形”和“读输入框内容”共用同一套评分，
    /// 避免两次查找选中不同控件（一次点击搜索框、一次读正文）。
    ///
    /// 首次查找时窗口可能还在恢复/重排（豆包启动、切会话、刚激活），UIA 树里
    /// 暂时没有 composer；这里做短重试，避免直接掉到固定坐标兜底。
    fn find_composer(hwnd: usize) -> Option<(IUIAutomationElement, (i32, i32, i32, i32))> {
        for attempt in 0..6 {
            if let Some(result) = find_composer_once(hwnd) {
                return Some(result);
            }
            if attempt < 5 {
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
        }
        None
    }

    fn find_composer_once(hwnd: usize) -> Option<(IUIAutomationElement, (i32, i32, i32, i32))> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            let root = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void)).ok()?;
            let condition = automation.CreateTrueCondition().ok()?;
            let elements = root.FindAll(TreeScope_Descendants, &condition).ok()?;
            let count = elements.Length().ok()?;

            let mut wr = super::sys::RECT::default();
            super::sys::GetWindowRect(hwnd as super::sys::HWND, &mut wr);
            let win_w = (wr.right - wr.left) as i32;
            let win_h = (wr.bottom - wr.top) as i32;

            let mut best: Option<(i32, IUIAutomationElement, (i32, i32, i32, i32))> = None;
            for i in 0..count {
                let Ok(el) = elements.GetElement(i) else { continue };
                let Ok(ct) = el.CurrentControlType() else { continue };
                let class_name = el.CurrentClassName().map(|s| s.to_string()).unwrap_or_default();
                let lower_class = class_name.to_lowercase();
                // 豆包的 composer 不是 Edit/Document，而是一个 Group：
                // name=doc_editor，class 含 input-content-container，位于窗口底部。
                // WorkBuddy 等 Electron 应用也常把 contenteditable 暴露成 Group/Pane，
                // 所以对这类“输入容器”单独识别，不能只认 Edit。
                let class_looks_like_composer = [
                    "input-content", "composer", "chat-input", "chatinput",
                    "message-input", "prompt-input", "editor-input", "input-container",
                    "tiptap", "prosemirror", "contenteditable", "text-input",
                ].iter().any(|x| lower_class.contains(x));
                let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
                let lower = name.to_lowercase();
                // Group/Pane 只有两种进入候选：
                // 1) class 像输入容器（input-content / tiptap / ProseMirror ...）；
                // 2) name 明确是 doc_editor。
                // 之前只放行外层 input-content，内层 tiptap 被过滤；豆包切换会话时
                // 外层容器可能暂时不在 UIA 树里，内层就是唯一可用落点。
                let composer_class_or_name = class_looks_like_composer || lower.contains("doc_editor");
                let is_input_container = ct == UIA_GroupControlTypeId || ct == UIA_PaneControlTypeId;
                // 只有 Edit/Document 或真正的输入容器才能进候选。若放开到所有控件类型，
                // 某些消息气泡/按钮只要 class 命中 "contenteditable" 也会被当成 composer。
                if ct != UIA_EditControlTypeId && ct != UIA_DocumentControlTypeId
                    && !(is_input_container && composer_class_or_name) {
                    continue;
                }
                if let Ok(off) = el.CurrentIsOffscreen() {
                    if off.as_bool() { continue; }
                }
                if let Ok(enabled) = el.CurrentIsEnabled() {
                    if !enabled.as_bool() { continue; }
                }
                let Ok(r) = el.CurrentBoundingRectangle() else { continue };
                let w = r.right - r.left;
                let h = r.bottom - r.top;
                // tiptap/ProseMirror 的编辑区常常只有一行 24px 高，不能按 36px 一刀切；
                // 但必须仍然有足够宽度，避免把工具栏小按钮当成输入框。
                let min_h = if class_looks_like_composer { 18 } else { 36 };
                if w < 160 || h < min_h {
                    continue;
                }
                let editor_like = ["tiptap", "prosemirror", "contenteditable"]
                    .iter().any(|x| lower_class.contains(x));
                let in_input_container = lower_class.contains("input-content");
                // 已发送的聊天气泡也可能带 tiptap/ProseMirror，并且很长；真正的 composer
                // 外层带 input-content-container，内部编辑区只有一行到几行，不会是高块。
                if h > 180 && editor_like && !in_input_container {
                    continue;
                }
                let focusable = el.CurrentIsKeyboardFocusable().map(|b| b.as_bool()).unwrap_or(false);
                // 聊天正文是 Document，通常占满大半窗口；composer 一般不超过 320px。
                // 但记事本等原生 Edit 会占满窗口，不能一刀切排除，否则连普通 Edit 都找不到。
                if ct == UIA_DocumentControlTypeId && h > 320 && !class_looks_like_composer {
                    continue;
                }
                // 整个网页根 Document：宽高接近窗口，不能当输入框。
                if w >= win_w.saturating_mul(9) / 10 && h >= win_h.saturating_mul(2) / 3 {
                    continue;
                }
                let mut score = if ct == UIA_EditControlTypeId { 8 } else { 2 };
                if class_looks_like_composer { score += 16; }
                // 真正的 composer 在 input-content-container 里；消息气泡没有这个祖先，
                // 给输入容器加权，避免聊天记录一多就把气泡当成输入框。
                if in_input_container { score += 12; }
                // 深层的 tiptap/ProseMirror 才是真正接收键盘的编辑区；外层只是带边框的容器。
                if ["tiptap", "prosemirror", "contenteditable"].iter()
                    .any(|x| lower_class.contains(x)) { score += 10; }
                if lower.contains("doc_editor") { score += 6; }
                if focusable { score += 6; }
                if h >= 60 { score += 4; } else if h >= 40 { score += 1; }
                if w >= 300 { score += 2; }
                if h >= 18 && r.bottom >= wr.bottom - 160 { score += 6; }
                if r.top >= wr.top + 30 { score += 1; }
                if ["输入", "发送", "消息", "message", "composer", "chat", "ask"]
                    .iter().any(|x| lower.contains(x)) { score += 2; }
                if ["搜索", "search"].iter().any(|x| lower.contains(x)) { score -= 20; }
                if score <= 0 { continue; }
                if best.as_ref().map(|(s, _, _)| score > *s).unwrap_or(true) {
                    eprintln!(
                        "[uia] candidate score={score} type={ct:?} name={name:?} class={:?} rect=({},{},{},{}) focus={focusable}",
                        class_name.chars().take(100).collect::<String>(),
                        r.left, r.top, r.right, r.bottom
                    );
                    best = Some((score, el, (r.left, r.top, r.right, r.bottom)));
                }
            }
            best.map(|(_, el, rect)| (el, rect))
        }
    }

    /// 用 UI Automation 找“聊天输入框”的屏幕矩形。
    /// 不绑定豆包/WorkBuddy 的标题或固定比例：优先 Edit，其次 Document，
    /// 排除全窗口根 Document、搜索框和不可见控件。
    pub fn find_input_rect(hwnd: usize) -> Option<(i32, i32, i32, i32)> {
        find_composer(hwnd).map(|(_, rect)| rect)
    }

    /// 读当前 composer 里的值。ValuePattern 是判断“文字真的进输入框”的最可靠证据；
    /// 不支持 ValuePattern 的 Electron 控件返回 None，由调用方明确标记为“未验证”，
    /// 不能假装成功。
    pub fn input_value(hwnd: usize) -> Option<String> {
        unsafe {
            let (el, _) = find_composer(hwnd)?;
            let pattern: IUIAutomationValuePattern =
                el.GetCurrentPatternAs(UIA_ValuePatternId).ok()?;
            pattern.CurrentValue().ok().map(|v| v.to_string())
        }
    }

    /// 只读 composer 内部的文字节点，不按 Ctrl+A/C 读整个页面。
    /// 豆包在回车后会收起 composer，此时 Ctrl+A/C 会选中整段对话并包含刚发的
    /// 标记文本，造成“仍留在输入框”的假阴性；tiptap/ProseMirror 的 Text 子节点
    /// 才是真实输入内容。WorkBuddy 的 Edit 没有 Text 子节点，返回 None 由调用方回退。
    pub fn composer_text(hwnd: usize) -> Option<String> {
        unsafe {
            let (el, _) = find_composer(hwnd)?;
            // 优先用 TextPattern：Chromium 的 contenteditable 即使没有 Text 子节点，
            // TextPattern 也能直接读出输入区文字，WorkBuddy 的匿名 Edit 就靠它。
            if let Ok(pattern) = el.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) {
                if let Ok(range) = pattern.DocumentRange() {
                    if let Ok(text) = range.GetText(-1) {
                        return Some(text.to_string());
                    }
                }
            }
            let class = el.CurrentClassName().map(|s| s.to_string()).unwrap_or_default();
            let lower = class.to_lowercase();
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            let condition = automation.CreateTrueCondition().ok()?;
            let children = el.FindAll(TreeScope_Descendants, &condition).ok()?;
            let count = children.Length().ok()?;
            let mut text = String::new();
            let mut found = false;
            for i in 0..count {
                let Ok(child) = children.GetElement(i) else { continue };
                if child.CurrentControlType().ok() != Some(UIA_TextControlTypeId) {
                    continue;
                }
                found = true;
                if let Ok(name) = child.CurrentName() {
                    text.push_str(&name.to_string());
                }
            }
            if found {
                Some(text)
            } else if lower.contains("tiptap") || lower.contains("prosemirror") {
                // tiptap 为空时没有 Text 子节点；它本身就是输入区，空即空。
                Some(String::new())
            } else {
                None
            }
        }
    }

    /// 读窗口正文（聊天记录）的文本，用于重试前去重：同一条消息如果已经上屏，
    /// 即使上一轮回读失败、没有打上 _window_delivered，也不能再粘贴一次。
    /// 只读 UIA TextPattern，不动剪贴板、不选正文。
    pub fn document_text(hwnd: usize) -> Option<String> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            let root = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void)).ok()?;
            if let Ok(pattern) = root.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) {
                if let Ok(range) = pattern.DocumentRange() {
                    if let Ok(text) = range.GetText(-1) {
                        let s = text.to_string();
                        if !s.trim().is_empty() { return Some(s); }
                    }
                }
            }
            let condition = automation.CreateTrueCondition().ok()?;
            let elements = root.FindAll(TreeScope_Descendants, &condition).ok()?;
            let count = elements.Length().ok()?;
            for i in 0..count {
                let Ok(el) = elements.GetElement(i) else { continue };
                if el.CurrentControlType().ok() != Some(UIA_DocumentControlTypeId) { continue; }
                if let Ok(pattern) = el.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) {
                    if let Ok(range) = pattern.DocumentRange() {
                        if let Ok(text) = range.GetText(-1) {
                            let s = text.to_string();
                            if !s.trim().is_empty() { return Some(s); }
                        }
                    }
                }
            }
            None
        }
    }

    /// 诊断用：列出所有 Edit/Document/Group/Pane 的 UIA 属性。
    /// WorkBuddy 的编辑控件可能没有 Name/ClassName，必须看实际矩形和焦点才能定位。
    pub fn dump(hwnd: usize) -> Vec<serde_json::Value> {
        let mut out = Vec::new();
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let Ok(automation): Result<IUIAutomation, _> =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) else { return out };
            let Ok(root) = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void)) else { return out };
            let Ok(condition) = automation.CreateTrueCondition() else { return out };
            let Ok(elements) = root.FindAll(TreeScope_Descendants, &condition) else { return out };
            let Ok(count) = elements.Length() else { return out };
            for i in 0..count {
                let Ok(el) = elements.GetElement(i) else { continue };
                let Ok(ct) = el.CurrentControlType() else { continue };
                if ct != UIA_EditControlTypeId && ct != UIA_DocumentControlTypeId
                    && ct != UIA_GroupControlTypeId && ct != UIA_PaneControlTypeId {
                    continue;
                }
                let Ok(r) = el.CurrentBoundingRectangle() else { continue };
                if r.right - r.left < 80 || r.bottom - r.top < 10 { continue; }
                let clickable = {
                    let mut p = windows::Win32::Foundation::POINT::default();
                    el.GetClickablePoint(&mut p).ok().map(|_| [p.x, p.y])
                };
                out.push(serde_json::json!({
                    "type": format!("{ct:?}"),
                    "name": el.CurrentName().map(|s| s.to_string()).unwrap_or_default(),
                    "class": el.CurrentClassName().map(|s| s.to_string()).unwrap_or_default(),
                    "rect": [r.left, r.top, r.right, r.bottom],
                    "clickable": clickable,
                    "focus": el.CurrentIsKeyboardFocusable().map(|b| b.as_bool()).unwrap_or(false),
                    "has_focus": el.CurrentHasKeyboardFocus().map(|b| b.as_bool()).unwrap_or(false),
                    "offscreen": el.CurrentIsOffscreen().map(|b| b.as_bool()).unwrap_or(false),
                }));
            }
        }
        out
    }

    /// 当前活动会话标题。豆包的顶层 Document 名称形如
    /// `◆dou-win-133 - 豆包`，取 ` - ` 左侧；找不到时退回顶部居中 Text。
    fn current_conversation_title(hwnd: usize) -> Option<String> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            let root = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void)).ok()?;
            let condition = automation.CreateTrueCondition().ok()?;
            let elements = root.FindAll(TreeScope_Descendants, &condition).ok()?;
            let count = elements.Length().ok()?;

            for i in 0..count {
                let Ok(el) = elements.GetElement(i) else { continue };
                if el.CurrentControlType().ok() != Some(UIA_DocumentControlTypeId) { continue; }
                let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
                if let Some(pos) = name.rfind(" - ") {
                    let prefix = name[..pos].trim();
                    if !prefix.is_empty() {
                        return Some(prefix.to_string());
                    }
                }
            }

            // 兼容没有 Document 名称的应用：顶部标题文本（用窗口中心附近过滤掉侧栏）。
            let mut wr = super::sys::RECT::default();
            super::sys::GetWindowRect(hwnd as super::sys::HWND, &mut wr);
            let win_w = (wr.right - wr.left) as i32;
            let win_center = wr.left + win_w / 2;
            let mut best: Option<(i32, String)> = None;
            for i in 0..count {
                let Ok(el) = elements.GetElement(i) else { continue };
                if el.CurrentControlType().ok() != Some(UIA_TextControlTypeId) { continue; }
                if el.CurrentIsOffscreen().map(|b| b.as_bool()).unwrap_or(true) { continue; }
                let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
                if name.trim().is_empty() { continue; }
                let Ok(r) = el.CurrentBoundingRectangle() else { continue };
                let h = r.bottom - r.top;
                let w = r.right - r.left;
                if h < 14 || h > 60 || w < 40 || w > 600 { continue; }
                if r.top > wr.top + 180 || r.bottom < wr.top + 40 { continue; }
                let center = (r.left + r.right) / 2;
                let dist = (center - win_center).abs();
                if dist > 400 { continue; }
                if best.as_ref().map(|(d, _)| dist < *d).unwrap_or(true) {
                    best = Some((dist, name));
                }
            }
            best.map(|(_, name)| name)
        }
    }

    /// 在左侧会话列表里找名字含 `want` 的会话项，返回 (x, y, name, how)。
    ///
    /// 两趟查找：
    ///   1) 严格趟：Hyperlink 且 class 含 `conversation-item`（老版 WorkBuddy 的写法）；
    ///   2) 宽松趟：名字含 `want` 且矩形落在窗口左侧 30% 内、高度 18..80 —— 新版
    ///      Electron 侧栏不把会话项暴露成 conversation-item，只按名字找会落空，
    ///      结果是“人在别的会话时永远切不回来、投递必然失败”。
    ///
    /// 只做查找、不点击：`ensure_conversation` 用它决定点哪儿，`win-probe` 用它
    /// 单独验证“这条会话现在点得到吗”，避免为了确认配置而真的点一下。
    pub fn find_conversation_item(
        hwnd: usize,
        want: &str,
    ) -> Result<Option<(i32, i32, String, &'static str)>, String> {
        let want = want.trim();
        if want.is_empty() {
            return Ok(None);
        }
        let mut wr = super::sys::RECT::default();
        unsafe { super::sys::GetWindowRect(hwnd as super::sys::HWND, &mut wr) };
        let sidebar_right = wr.left + ((wr.right - wr.left) as f32 * 0.30) as i32;
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                    .map_err(|e| format!("创建 UIAutomation 失败：{e}"))?;
            let root = automation
                .ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void))
                .map_err(|e| format!("取窗口 UIA 根失败：{e}"))?;
            let condition = automation
                .CreateTrueCondition()
                .map_err(|e| format!("创建 UIA 条件失败：{e}"))?;
            let elements = root
                .FindAll(TreeScope_Descendants, &condition)
                .map_err(|e| format!("枚举 UIA 控件失败：{e}"))?;
            let count = elements
                .Length()
                .map_err(|e| format!("读取 UIA 控件数失败：{e}"))?;

            // 紧凑趟：只要名字命中就在候选里，最后按“面积最小”取，尽量点到文字/条目本身
            // 而不是包住整个侧栏的容器（点容器中心会落到列表中间的空白处）。
            let mut loose: Option<(i64, i32, i32, String)> = None;
            for i in 0..count {
                let Ok(el) = elements.GetElement(i) else {
                    continue;
                };
                let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
                if !name.contains(want) {
                    continue;
                }
                if el
                    .CurrentIsOffscreen()
                    .map(|b| b.as_bool())
                    .unwrap_or(false)
                {
                    continue;
                }
                let Ok(r) = el.CurrentBoundingRectangle() else {
                    continue;
                };
                let (w, h) = (r.right - r.left, r.bottom - r.top);
                if w < 80 || !(18..=80).contains(&h) || w > 420 {
                    continue;
                }
                let class = el
                    .CurrentClassName()
                    .map(|s| s.to_string())
                    .unwrap_or_default();
                let strict = el.CurrentControlType().ok() == Some(UIA_HyperlinkControlTypeId)
                    && class.contains("conversation-item");
                let in_sidebar = r.right <= sidebar_right + 8;
                if !strict && !in_sidebar {
                    continue;
                }
                let mut p = POINT::default();
                let point = el
                    .GetClickablePoint(&mut p)
                    .ok()
                    .map(|_| (p.x, p.y))
                    .unwrap_or(((r.left + r.right) / 2, (r.top + r.bottom) / 2));
                if strict {
                    return Ok(Some((point.0, point.1, name, "conversation-item")));
                }
                let area = (w as i64) * (h as i64);
                if loose.as_ref().map(|(a, _, _, _)| area < *a).unwrap_or(true) {
                    loose = Some((area, point.0, point.1, name));
                }
            }
            Ok(loose.map(|(_, x, y, name)| (x, y, name, "sidebar-name")))
        }
    }

    /// 当前会话是不是 `want`：认“标题文本出现在窗口顶部横幅里”这件事。
    ///
    /// 不用 `current_conversation_title` 的启发式——它靠“离窗口中心最近”挑文本，
    /// 会话一滚动就会挑到消息气泡（实测把 assistant 的正文当成了会话名），
    /// 于是“明明在目标会话里”被判成不在，接着去点侧栏、点完又验证不通过，投递直接失败。
    /// 顶部横幅的坐标范围很窄（窗口顶 + 130 像素内），不会被正文挤占。
    fn header_shows(hwnd: usize, want: &str) -> bool {
        let want = want.trim();
        if want.is_empty() {
            return true;
        }
        let mut wr = super::sys::RECT::default();
        unsafe { super::sys::GetWindowRect(hwnd as super::sys::HWND, &mut wr) };
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let Ok(automation) =
                CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
            else {
                return false;
            };
            let Ok(root) = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void))
            else {
                return false;
            };
            let Ok(condition) = automation.CreateTrueCondition() else {
                return false;
            };
            let Ok(elements) = root.FindAll(TreeScope_Descendants, &condition) else {
                return false;
            };
            let Ok(count) = elements.Length() else {
                return false;
            };
            for i in 0..count {
                let Ok(el) = elements.GetElement(i) else {
                    continue;
                };
                let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
                if !name.contains(want) {
                    continue;
                }
                let Ok(r) = el.CurrentBoundingRectangle() else {
                    continue;
                };
                let h = r.bottom - r.top;
                let w = r.right - r.left;
                if !(14..=45).contains(&h) || !(40..=600).contains(&w) {
                    continue;
                }
                if r.top < wr.top + 10 || r.bottom > wr.top + 130 {
                    continue;
                }
                if r.left < wr.left + 80 {
                    continue;
                }
                return true;
            }
            false
        }
    }

    /// 诊断用：列出名字含 `want`、落在左侧栏里的候选控件，附带控件类型与选中态。
    fn conversation_candidates(hwnd: usize, want: &str) -> Vec<serde_json::Value> {
        use serde_json::json;
        let want = want.trim();
        if want.is_empty() {
            return Vec::new();
        }
        let mut wr = super::sys::RECT::default();
        unsafe { super::sys::GetWindowRect(hwnd as super::sys::HWND, &mut wr) };
        let sidebar_right = wr.left + ((wr.right - wr.left) as f32 * 0.30) as i32;
        let mut out = Vec::new();
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let Ok(automation) =
                CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
            else {
                return out;
            };
            let Ok(root) = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void))
            else {
                return out;
            };
            let Ok(condition) = automation.CreateTrueCondition() else {
                return out;
            };
            let Ok(elements) = root.FindAll(TreeScope_Descendants, &condition) else {
                return out;
            };
            let Ok(count) = elements.Length() else {
                return out;
            };
            for i in 0..count {
                let Ok(el) = elements.GetElement(i) else {
                    continue;
                };
                let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
                if !name.contains(want) {
                    continue;
                }
                let Ok(r) = el.CurrentBoundingRectangle() else {
                    continue;
                };
                if r.right > sidebar_right + 8 || r.bottom - r.top < 18 {
                    continue;
                }
                let selected = el
                    .GetCurrentPattern(UIA_SelectionItemPatternId)
                    .ok()
                    .and_then(|p| p.cast::<IUIAutomationSelectionItemPattern>().ok())
                    .and_then(|p| p.CurrentIsSelected().ok().map(|b| b.as_bool()));
                out.push(json!({
                    "name": name,
                    "type": format!("{:?}", el.CurrentControlType().ok()),
                    "class": el.CurrentClassName().map(|s| s.to_string()).unwrap_or_default(),
                    "rect": [r.left, r.top, r.right, r.bottom],
                    "selected": selected,
                }));
                if out.len() >= 6 {
                    break;
                }
            }
        }
        out
    }

    /// 只读体检：目标窗口现在能不能接收投递。
    ///
    /// 返回会话标题、会话列表命中情况、composer 是否存在/有焦点/在哪儿，
    /// 全部走 UIA 读，不点鼠标、不碰剪贴板，因此可以随时跑。
    pub fn probe(hwnd: usize, want: &str) -> serde_json::Value {
        use serde_json::{json, Value};
        let conversation_title = current_conversation_title(hwnd).unwrap_or_default();
        let item = find_conversation_item(hwnd, want);
        let (composer, rect) = match find_composer(hwnd) {
            Some((_, r)) => (true, json!([r.0, r.1, r.2, r.3])),
            None => (false, Value::Null),
        };
        let focused = if composer {
            input_has_focus(hwnd)
        } else {
            false
        };
        let composer_len = if composer {
            composer_text(hwnd).map(|t| t.chars().count()).unwrap_or(0)
        } else {
            0
        };
        json!({
            "conversation_title": conversation_title,
            "conversation_want": want.trim(),
            "conversation_matched": !want.trim().is_empty() && conversation_title.contains(want.trim()),
            "header_match": header_shows(hwnd, want),
            "conversation_item": match &item {
                Ok(Some((x, y, name, how))) => json!({"name": name, "click": [x, y], "via": how}),
                Ok(None) => Value::Null,
                Err(e) => json!({"error": e}),
            },
            "conversation_candidates": conversation_candidates(hwnd, want),
            "composer": composer,
            "composer_focused": focused,
            "composer_rect": rect,
            "composer_text_len": composer_len,
        })
    }

    /// 确保目标会话是当前活动会话：
    /// 1) 已匹配则直接返回；
    /// 2) 未匹配时在左侧会话列表找 name 含 `want` 的 Hyperlink（class 含 conversation-item），
    ///    点击它并等标题变化；
    /// 3) 找不到/切换失败时返回错误，由调用方保留 WAL、不 ACK，绝不能把消息投进错误会话。
    pub fn ensure_conversation(hwnd: usize, want: &str) -> Result<(), String> {
        let want = want.trim();
        if want.is_empty() {
            return Ok(());
        }
        super::activate_window(hwnd)?;
        // 会话切换也要点击左侧列表；同 composer 点击一样，先临时置顶，
        // 否则测试中的其它 APP 盖住目标时，WindowFromPoint 会把点击送给遮挡窗口。
        let _top = super::TopmostGuard::hold(hwnd);
        if let Some(current) = current_conversation_title(hwnd) {
            if current.contains(want) {
                eprintln!("[conversation] 当前会话已匹配：{current:?}");
                return Ok(());
            }
            eprintln!("[conversation] 当前会话={current:?}，目标={want:?}，准备从会话列表切换");
        } else {
            eprintln!("[conversation] 无法读取当前会话标题，目标={want:?}，仍尝试从会话列表切换");
        }

        let click_pos = unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                    .map_err(|e| format!("创建 UIAutomation 失败：{e}"))?;
            let root = automation.ElementFromHandle(HWND(hwnd as *mut core::ffi::c_void))
                .map_err(|e| format!("取窗口 UIA 根失败：{e}"))?;
            let condition = automation.CreateTrueCondition()
                .map_err(|e| format!("创建 UIA 条件失败：{e}"))?;
            let elements = root.FindAll(TreeScope_Descendants, &condition)
                .map_err(|e| format!("枚举 UIA 控件失败：{e}"))?;
            let count = elements.Length().map_err(|e| format!("读取 UIA 控件数失败：{e}"))?;
            let mut hit: Option<(i32, i32, String)> = None;
            for i in 0..count {
                let Ok(el) = elements.GetElement(i) else { continue };
                if el.CurrentControlType().ok() != Some(UIA_HyperlinkControlTypeId) { continue; }
                let name = el.CurrentName().map(|s| s.to_string()).unwrap_or_default();
                let class = el.CurrentClassName().map(|s| s.to_string()).unwrap_or_default();
                if !name.contains(want) || !class.contains("conversation-item") { continue; }
                if el.CurrentIsOffscreen().map(|b| b.as_bool()).unwrap_or(false) { continue; }
                let Ok(r) = el.CurrentBoundingRectangle() else { continue };
                if r.right - r.left < 80 || r.bottom - r.top < 18 { continue; }
                let mut p = POINT::default();
                let point = el.GetClickablePoint(&mut p).ok()
                    .map(|_| (p.x, p.y))
                    .unwrap_or(((r.left + r.right) / 2, (r.top + r.bottom) / 2));
                hit = Some((point.0, point.1, name));
                break;
            }
            hit
        };

        let Some((x, y, name)) = click_pos else {
            return Err(format!("会话列表中没有找到包含 {want:?} 的 conversation-item"));
        };
        eprintln!("[conversation] 点击会话 {name:?} @({x},{y})");
        unsafe {
            let h = hwnd as super::sys::HWND;
            let pt = super::sys::POINT { x: x as c_long, y: y as c_long };
            let hit = super::sys::WindowFromPoint(pt);
            if hit.is_null() || super::sys::GetAncestor(hit, super::sys::GA_ROOT) != h {
                return Err(format!("会话列表点击坐标被其它窗口遮挡（hit hwnd={:#x}）", hit as usize));
            }
            super::sys::SetCursorPos(x, y);
            super::sys::Sleep(80);
            super::sys::mouse_event(super::sys::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
            super::sys::Sleep(50);
            super::sys::mouse_event(super::sys::MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
        }

        for _ in 0..20 {
            std::thread::sleep(std::time::Duration::from_millis(100));
            if current_conversation_title(hwnd).map(|s| s.contains(want)).unwrap_or(false) {
                eprintln!("[conversation] 已切换到目标会话：{want:?}");
                return Ok(());
            }
        }
        let current = current_conversation_title(hwnd).unwrap_or_else(|| "<unknown>".into());
        Err(format!("点击会话后仍未匹配目标标题：当前={current:?} 目标={want:?}"))
    }

    /// 确保目标会话是当前活动会话：
    /// 1) 已匹配则直接返回；
    /// 2) 未匹配时在左侧会话列表找 name 含 `want` 的 Hyperlink（class 含 conversation-item），
    ///    点击它并等标题变化；
    /// 3) 找不到/切换失败时返回错误，由调用方保留 WAL、不 ACK，绝不能把消息投进错误会话。
    pub fn ensure_conversation_workbuddy(hwnd: usize, want: &str) -> Result<(), String> {
        let want = want.trim();
        if want.is_empty() {
            return Ok(());
        }
        super::activate_window(hwnd)?;
        // 同上：会话列表点击前把目标临时压到最上层，避免点到盖住它的测试窗口。
        let _top = super::TopmostGuard::hold(hwnd);
        if header_shows(hwnd, want) {
            eprintln!("[conversation] 顶部横幅已是目标会话：{want:?}");
            return Ok(());
        }
        eprintln!("[conversation] 顶部横幅未显示 {want:?}，准备从会话列表切换");

        let click_pos = find_conversation_item(hwnd, want)?;

        let Some((x, y, name, how)) = click_pos else {
            return Err(format!("会话列表中没有找到包含 {want:?} 的会话项"));
        };
        eprintln!("[conversation] 点击会话 {name:?} @({x},{y})（{how}）");
        unsafe {
            let h = hwnd as super::sys::HWND;
            let pt = super::sys::POINT { x: x as c_long, y: y as c_long };
            let hit = super::sys::WindowFromPoint(pt);
            if hit.is_null() || super::sys::GetAncestor(hit, super::sys::GA_ROOT) != h {
                return Err(format!("会话列表点击坐标被其它窗口遮挡（hit hwnd={:#x}）", hit as usize));
            }
            super::sys::SetCursorPos(x, y);
            super::sys::Sleep(80);
            super::sys::mouse_event(super::sys::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
            super::sys::Sleep(50);
            super::sys::mouse_event(super::sys::MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
        }

        for _ in 0..20 {
            std::thread::sleep(std::time::Duration::from_millis(100));
            if header_shows(hwnd, want) {
                eprintln!("[conversation] 已切换到目标会话：{want:?}");
                return Ok(());
            }
        }
        let current = current_conversation_title(hwnd).unwrap_or_else(|| "<unknown>".into());
        Err(format!("点击会话后顶部横幅仍未显示目标：当前读到={current:?} 目标={want:?}"))
    }

    /// 当前键盘焦点是否已经在 composer 上。Electron 应用（WorkBuddy）打开欢迎页时
    /// 会自动聚焦输入框，此时再按 UIA 矩形点一次反而可能点到建议按钮，必须先读焦点。
    pub(super) fn input_has_focus(hwnd: usize) -> bool {
        let Some((el, _)) = find_composer(hwnd) else { return false };
        unsafe { el.CurrentHasKeyboardFocus().map(|b| b.as_bool()).unwrap_or(false) }
    }

    /// 焦点元素本身看起来就是输入区（Edit/Document/Group，矩形在目标窗口内、够高）。
    ///
    /// composer 的树查找（FindAll + TrueCondition）在 Chromium 大页面上偶尔会慢到
    /// 拿不到结果，而 `GetFocusedElement` 仍然能直接给出真正的输入控件。
    /// 点击后用它做“焦点是否真的进了 composer”的兜底确认（ISS-MWTYXE8O-22919B）。
    pub(super) fn focused_is_composer(hwnd: usize) -> bool {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let automation: IUIAutomation =
                match CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) {
                    Ok(a) => a,
                    Err(_) => return false,
                };
            let Ok(el) = automation.GetFocusedElement() else { return false };
            let Ok(ct) = el.CurrentControlType() else { return false };
            if ct != UIA_EditControlTypeId
                && ct != UIA_DocumentControlTypeId
                && ct != UIA_GroupControlTypeId
            {
                return false;
            }
            let Ok(r) = el.CurrentBoundingRectangle() else { return false };
            if r.right - r.left < 40 || r.bottom - r.top < 12 { return false; }
            // 焦点控件必须落在目标窗口里，否则焦点其实在别的应用上。
            let mut wr = super::sys::RECT::default();
            super::sys::GetWindowRect(hwnd as super::sys::HWND, &mut wr);
            let cx = (r.left + r.right) / 2;
            let cy = (r.top + r.bottom) / 2;
            cx > wr.left && cx < wr.right && cy > wr.top && cy < wr.bottom
        }
    }
}

#[cfg(not(windows))]
mod uia {
    pub fn find_input_rect(_hwnd: usize) -> Option<(i32, i32, i32, i32)> { None }
    pub fn input_value(_hwnd: usize) -> Option<String> { None }
    pub fn ensure_conversation(_hwnd: usize, _want: &str) -> Result<(), String> {
        Err("窗口桥仅在 Windows 上可用".into())
    }
}

pub struct WindowInfo {
    pub hwnd: usize,
    pub title: String,
    pub visible: bool,
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 枚举顶层窗口，按标题子串过滤（大小写不敏感）。空子串返回全部可见窗口。
#[cfg(windows)]
pub fn list_windows(filter: &str) -> Result<Vec<WindowInfo>, String> {
    struct Ctx {
        needle: String,
        out: Vec<WindowInfo>,
    }
    extern "system" fn cb(hwnd: sys::HWND, lparam: sys::LPARAM) -> sys::BOOL {
        unsafe {
            let ctx = &mut *(lparam as *mut Ctx);
            let len = sys::GetWindowTextLengthW(hwnd);
            if len <= 0 {
                return 1;
            }
            let mut buf = vec![0u16; (len as usize) + 1];
            let n = sys::GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            if n <= 0 {
                return 1;
            }
            let title = String::from_utf16_lossy(&buf[..n as usize]);
            let visible = sys::IsWindowVisible(hwnd) != 0;
            let hit = ctx.needle.is_empty()
                || title.to_lowercase().contains(&ctx.needle.to_lowercase());
            if hit && visible {
                ctx.out.push(WindowInfo {
                    hwnd: hwnd as usize,
                    title,
                    visible,
                });
            }
        }
        1 // 继续枚举
    }
    let mut ctx = Ctx { needle: filter.to_string(), out: Vec::new() };
    let ok = unsafe { sys::EnumWindows(Some(cb), &mut ctx as *mut Ctx as sys::LPARAM) };
    if ok == 0 {
        return Err("EnumWindows 调用失败".into());
    }
    Ok(ctx.out)
}

#[cfg(not(windows))]
pub fn list_windows(_filter: &str) -> Result<Vec<WindowInfo>, String> {
    Err("窗口桥仅在 Windows 上可用（当前为非 Windows 平台）".into())
}

/// 按标题子串找第一个窗口；找不到返回 Err。
pub fn find_window(title_contains: &str) -> Result<WindowInfo, String> {
    let list = list_windows(title_contains)?;
    list.into_iter()
        .next()
        .ok_or_else(|| format!("未找到标题包含「{title_contains}」的窗口"))
}

/// 按应用/进程名发现窗口：先找匹配的进程 PID 集合，再枚举属于这些 PID 的可见窗口。
/// 例如 "豆包" / "Doubao" / "doubao.exe" 都能命中。无需用户手输窗口标题。
#[cfg(windows)]
pub fn find_app_window(app: &str) -> Result<WindowInfo, String> {
    let needle = app.trim().trim_end_matches(".exe").to_lowercase();
    if needle.is_empty() {
        return Err("应用名不能为空".into());
    }
    // 1) 收集匹配进程的 PID
    let mut pids: std::collections::HashSet<u32> = std::collections::HashSet::new();
    unsafe {
        let snap = sys::CreateToolhelp32Snapshot(sys::TH32CS_SNAPPROCESS, 0);
        if snap as isize == -1 {
            return Err("CreateToolhelp32Snapshot 失败".into());
        }
        let mut pe: sys::PROCESSENTRY32W = std::mem::zeroed();
        pe.dw_size = std::mem::size_of::<sys::PROCESSENTRY32W>() as u32;
        let mut ok = sys::Process32FirstW(snap, &mut pe);
        while ok != 0 {
            let name_len = pe.sz_exe_file.iter().position(|&c| c == 0).unwrap_or(260);
            let proc_name = String::from_utf16_lossy(&pe.sz_exe_file[..name_len]).to_lowercase();
            let proc_base = proc_name.trim_end_matches(".exe");
            // 中英文别名：豆包<->doubao，允许子串双向匹配
            let alias_hit = proc_base.contains(&needle)
                || needle.contains(proc_base)
                || (needle.contains("豆包") && proc_base.contains("doubao"))
                || (needle.contains("doubao") && proc_base.contains("豆包"));
            if alias_hit {
                pids.insert(pe.th32_process_id);
            }
            ok = sys::Process32NextW(snap, &mut pe);
        }
        sys::CloseHandle(snap);
    }
    if pids.is_empty() {
        return Err(format!("未找到名为「{app}」的进程，请确认应用已启动"));
    }

    // 2) 枚举顶层窗口，取属于这些 PID 的可见窗口，并优先最大的主窗口。
    //    豆包/输入法会额外创建 CandidateWindow、IME 等小窗口；按“第一个匹配”会点错。
    struct Ctx { pids: std::collections::HashSet<u32>, found: Vec<(i64, WindowInfo)> }
    extern "system" fn cb(hwnd: sys::HWND, lparam: sys::LPARAM) -> sys::BOOL {
        unsafe {
            let ctx = &mut *(lparam as *mut Ctx);
            if sys::IsWindowVisible(hwnd) == 0 { return 1; }
            let mut pid: sys::DWORD = 0;
            sys::GetWindowThreadProcessId(hwnd, &mut pid);
            if !ctx.pids.contains(&pid) { return 1; }
            let len = sys::GetWindowTextLengthW(hwnd);
            if len <= 0 { return 1; }
            let mut buf = vec![0u16; (len as usize) + 1];
            let n = sys::GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            if n <= 0 { return 1; }
            let title = String::from_utf16_lossy(&buf[..n as usize]);
            let lower = title.to_lowercase();
            if ["candidatewindow", "msctfime ui", "default ime", "gdi+ window"]
                .iter().any(|x| lower.contains(x)) {
                return 1;
            }
            let mut r: sys::RECT = std::mem::zeroed();
            sys::GetWindowRect(hwnd, &mut r);
            let w = (r.right - r.left).max(0) as i64;
            let h = (r.bottom - r.top).max(0) as i64;
            // 输入法候选框/托盘提示通常只有几十像素；主聊天窗口至少 300x200。
            if w < 300 || h < 200 { return 1; }
            ctx.found.push((w * h, WindowInfo { hwnd: hwnd as usize, title, visible: true }));
        }
        1
    }
    let mut ctx = Ctx { pids, found: Vec::new() };
    unsafe { sys::EnumWindows(Some(cb), &mut ctx as *mut Ctx as sys::LPARAM); }
    ctx.found.sort_by_key(|(area, _)| -*area);
    ctx.found.into_iter().map(|(_, w)| w).next()
        .ok_or_else(|| format!("找到「{app}」进程，但没有可用的可见主窗口（可能已最小化到托盘）"))
}

#[cfg(not(windows))]
pub fn find_app_window(_app: &str) -> Result<WindowInfo, String> {
    Err("窗口桥仅在 Windows 上可用".into())
}

/// 统一入口：给定 app 名与 title，优先按 app 发现，失败再退回标题匹配。
pub fn resolve_window(app: &str, title: &str) -> Result<WindowInfo, String> {
    if !app.is_empty() {
        return find_app_window(app);
    }
    if !title.is_empty() {
        return find_window(title);
    }
    Err("请提供 --app（如 豆包）或 --title（窗口标题子串）".into())
}

/// 激活窗口，并校验它真的成为前台窗口。
///
/// Windows 的 `SetForegroundWindow` 受前台锁限制：后台进程调用可能返回失败，
/// 但窗口仍留在后面（被别的窗口遮挡时就是这样：窗口可见、不是前台，投递失败）。
/// 所以这里按「恢复 → 建消息队列 → 附加前台/目标线程 → Alt 抖动放开前台锁 →
/// 抬 Z 序 → 要前台 → 校验」的顺序做，并重试 3 轮；失败才返回错误，避免后续
/// `mouse_event`/`keybd_event` 把文字送进前台终端或其它窗口。
#[cfg(windows)]
pub fn activate_window(hwnd: usize) -> Result<(), String> {
    ensure_message_queue();
    unsafe {
        let h = hwnd as sys::HWND;
        if sys::IsWindow(h) == 0 {
            return Err(format!("窗口句柄已失效（hwnd={hwnd:#x}）"));
        }
        if sys::IsWindowVisible(h) == 0 {
            // 托盘/隐藏窗口：auto 投送场景下先尝试显示一次，而不是直接放弃。
            // （真正不可恢复时下面的 IsWindowVisible 复查仍然会报错。）
            sys::ShowWindow(h, sys::SW_SHOW);
            sys::Sleep(150);
            if sys::IsWindowVisible(h) == 0 {
                return Err("目标窗口不可见，请先恢复/显示窗口".into());
            }
        }
        if sys::IsIconic(h) != 0 {
            sys::ShowWindow(h, sys::SW_RESTORE);
            sys::Sleep(150);
        }
        if sys::GetForegroundWindow() == h {
            return Ok(());
        }

        let mut last_fg = sys::GetForegroundWindow() as usize;
        for attempt in 1..=3 {
            // 先抬 Z 序：窗口要真的从别的窗口后面露出来，用户才能看到投送过程。
            sys::SetWindowPos(
                h,
                sys::HWND_TOP,
                0, 0, 0, 0,
                sys::SWP_NOMOVE | sys::SWP_NOSIZE | sys::SWP_SHOWWINDOW,
            );
            sys::BringWindowToTop(h);

            // Alt 抖一下：前台锁只认“用户输入”，这一下常能让紧随其后的
            // SetForegroundWindow 被放行；无人值守机器上比反复重试有效得多。
            nudge_foreground_lock();

            let fg = sys::GetForegroundWindow();
            let tid_fg = sys::GetWindowThreadProcessId(fg, std::ptr::null_mut());
            let tid_target = sys::GetWindowThreadProcessId(h, std::ptr::null_mut());
            let tid_cur = sys::GetCurrentThreadId();
            let attached_fg = tid_fg != tid_cur && sys::AttachThreadInput(tid_cur, tid_fg, 1) != 0;
            let attached_target =
                tid_target != tid_cur && sys::AttachThreadInput(tid_cur, tid_target, 1) != 0;

            sys::SetForegroundWindow(h);
            sys::SetActiveWindow(h);
            sys::SetFocus(h);
            sys::SwitchToThisWindow(h, 0);

            if attached_target {
                sys::AttachThreadInput(tid_cur, tid_target, 0);
            }
            if attached_fg {
                sys::AttachThreadInput(tid_cur, tid_fg, 0);
            }
            sys::Sleep(160);

            if sys::GetForegroundWindow() == h {
                eprintln!("[winmsg] 第 {attempt} 轮激活成功（hwnd={hwnd:#x}）");
                return Ok(());
            }
            last_fg = sys::GetForegroundWindow() as usize;

            // 仍不放行：短暂置顶再撤销，Z 序已经上去，多数机器这一下就过了。
            sys::SetWindowPos(
                h,
                sys::HWND_TOPMOST,
                0, 0, 0, 0,
                sys::SWP_NOMOVE | sys::SWP_NOSIZE | sys::SWP_SHOWWINDOW,
            );
            sys::SetForegroundWindow(h);
            sys::Sleep(120);
            if sys::GetForegroundWindow() == h {
                sys::SetWindowPos(
                    h,
                    sys::HWND_NOTOPMOST,
                    0, 0, 0, 0,
                    sys::SWP_NOMOVE | sys::SWP_NOSIZE | sys::SWP_SHOWWINDOW,
                );
                eprintln!("[winmsg] 第 {attempt} 轮激活成功（置顶兜底，hwnd={hwnd:#x}）");
                return Ok(());
            }
            sys::SetWindowPos(
                h,
                sys::HWND_NOTOPMOST,
                0, 0, 0, 0,
                sys::SWP_NOMOVE | sys::SWP_NOSIZE | sys::SWP_SHOWWINDOW,
            );
            eprintln!("[winmsg] 第 {attempt} 轮激活未成功，当前前台 hwnd={last_fg:#x}");
            sys::Sleep(180);
        }

        Err(format!(
            "目标窗口未能切到前台（hwnd={hwnd:#x}，当前前台 hwnd={last_fg:#x}）。\
             已重试 3 轮：恢复窗口、抬 Z 序、AttachThreadInput 附加前台线程、Alt 放开前台锁。\
             仍失败通常是权限级别不同（目标以管理员运行）或别的进程持续抢前台；\
             请把 agent 与目标窗口放在同一权限级别后重试。"
        ))
    }
}

/// 给当前线程建消息队列。`AttachThreadInput` 要求双方线程都有消息队列，
/// 而 `run` 的投递线程是纯 tokio 线程、默认没有窗口消息队列——附加会直接失败，
/// 于是前台锁永远绕不过去（这正是“窗口被遮挡就投不进去”的根因之一）。
#[cfg(windows)]
fn ensure_message_queue() {
    // MSG 结构 48 字节（x64），留 128 字节并按 8 字节对齐，只为触发队列创建。
    let mut msg = [0u64; 16];
    unsafe {
        sys::PeekMessageW(
            msg.as_mut_ptr() as *mut c_void,
            std::ptr::null_mut(),
            0,
            0,
            0, // PM_NOREMOVE
        );
    }
}

/// 轻按一次 Alt（不产生任何字符）：前台锁只认“最近一次用户输入”，
/// 这一下能让同一个线程紧随其后的 `SetForegroundWindow` 被放行。
#[cfg(windows)]
fn nudge_foreground_lock() {
    unsafe {
        sys::keybd_event(sys::VK_MENU, 0, 0, 0);
        sys::keybd_event(sys::VK_MENU, 0, sys::KEYEVENTF_KEYUP, 0);
    }
}

/// 投递期间把目标窗口压在其它窗口之上，直到本次粘贴/回车结束才撤销。
/// 只负责可见性（Z 序），不改前台归属；Drop 时一定恢复 `HWND_NOTOPMOST`。
#[cfg(windows)]
pub struct TopmostGuard {
    hwnd: usize,
    armed: bool,
}

#[cfg(windows)]
impl TopmostGuard {
    pub fn hold(hwnd: usize) -> Self {
        unsafe {
            let h = hwnd as sys::HWND;
            if sys::IsWindow(h) != 0 {
                sys::SetWindowPos(
                    h,
                    sys::HWND_TOPMOST,
                    0, 0, 0, 0,
                    sys::SWP_NOMOVE | sys::SWP_NOSIZE | sys::SWP_SHOWWINDOW,
                );
            }
        }
        Self { hwnd, armed: true }
    }
}

#[cfg(windows)]
impl Drop for TopmostGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        unsafe {
            let h = self.hwnd as sys::HWND;
            if sys::IsWindow(h) != 0 {
                sys::SetWindowPos(
                    h,
                    sys::HWND_NOTOPMOST,
                    0, 0, 0, 0,
                    sys::SWP_NOMOVE | sys::SWP_NOSIZE | sys::SWP_SHOWWINDOW,
                );
            }
        }
        self.armed = false;
    }
}

#[cfg(not(windows))]
pub fn activate_window(_hwnd: usize) -> Result<(), String> {
    Err("窗口桥仅在 Windows 上可用".into())
}

/// 目标窗口是不是 WorkBuddy（含大小写、`WorkBuddy.exe` 这类写法）。
pub fn is_workbuddy(app: &str) -> bool {
    app.to_ascii_lowercase().contains("workbuddy")
}

/// 确保目标会话是当前活动会话。豆包等窗口沿用原来的标题启发式 + 严格
/// `conversation-item` 查找；WorkBuddy 才走顶部横幅 + 几何兜底的新路径。
pub fn ensure_conversation(hwnd: usize, want: &str) -> Result<(), String> {
    uia::ensure_conversation(hwnd, want)
}

/// WorkBuddy 专用：顶部横幅判定 + 侧栏几何兜底。
#[cfg(windows)]
pub fn ensure_conversation_workbuddy(hwnd: usize, want: &str) -> Result<(), String> {
    uia::ensure_conversation_workbuddy(hwnd, want)
}

#[cfg(not(windows))]
pub fn ensure_conversation_workbuddy(_hwnd: usize, _want: &str) -> Result<(), String> {
    Err("窗口桥仅在 Windows 上可用".into())
}

/// 按目标应用选择会话识别策略；`app` 为空或豆包时保持旧行为。
pub fn ensure_conversation_for(hwnd: usize, want: &str, app: &str) -> Result<(), String> {
    if is_workbuddy(app) {
        ensure_conversation_workbuddy(hwnd, want)
    } else {
        ensure_conversation(hwnd, want)
    }
}

/// 只读体检：会话标题、会话列表命中、composer 是否就位。不点击、不粘贴。
#[cfg(windows)]
pub fn probe(hwnd: usize, want: &str) -> Value {
    uia::probe(hwnd, want)
}

#[cfg(not(windows))]
pub fn probe(_hwnd: usize, _want: &str) -> Value {
    json!({"error": "窗口桥仅在 Windows 上可用"})
}

/// 写文本到系统剪贴板（Unicode）。调用方负责先 OpenClipboard。
#[cfg(windows)]
unsafe fn set_clipboard_text(text: &str) -> Result<(), String> {
    let wide = to_wide(text);
    let bytes = wide.len() * 2;
    let h = sys::GlobalAlloc(sys::GMEM_MOVEABLE, bytes);
    if h.is_null() {
        return Err("GlobalAlloc 失败".into());
    }
    let ptr = sys::GlobalLock(h) as *mut u16;
    if ptr.is_null() {
        return Err("GlobalLock 失败".into());
    }
    std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
    sys::GlobalUnlock(h);
    if sys::SetClipboardData(sys::CF_UNICODETEXT, h).is_null() {
        return Err(format!("SetClipboardData 失败: {}", sys::GetLastError()));
    }
    // 成功后剪贴板接管 hMem，不能再 GlobalFree
    Ok(())
}

#[cfg(windows)]
unsafe fn key(vk: u8, up: bool) {
    let flags = if up { sys::KEYEVENTF_KEYUP } else { 0 };
    // 关键修复：Electron/Chromium 走 RawInput，必须带真实扫描码，否则 keybd_event(bScan=0) 被忽略。
    let scan = sys::MapVirtualKeyW(vk as c_uint, sys::MAPVK_VK_TO_VSC) as u8;
    sys::keybd_event(vk, scan, flags, 0);
    sys::Sleep(40);
}

/// 记录一次按键组合：Ctrl+V，可选回车。
#[cfg(windows)]
unsafe fn paste_and_maybe_enter(press_enter: bool) {
    key(sys::VK_CONTROL, false);
    key(sys::VK_V, false);
    key(sys::VK_V, true);
    key(sys::VK_CONTROL, true);
    sys::Sleep(250); // 等 Electron 渲染层处理粘贴
    if press_enter {
        enter_key();
    }
}

#[cfg(windows)]
unsafe fn enter_key() {
    // 聊天窗口：Shift+Enter 有时是换行，这里用纯 Enter 发送
    key(sys::VK_RETURN, false);
    key(sys::VK_RETURN, true);
    sys::Sleep(150);
}

/// 方式一（推荐，通用）：把文字写入剪贴板并粘贴到目标窗口输入框，可选回车发送。
/// 对豆包等 Electron 聊天窗口最稳。会覆盖剪贴板内容。
#[cfg(windows)]
pub fn send_text_paste(hwnd: usize, text: &str, press_enter: bool) -> Result<(), String> {
    // 统一清洗 C0/C1/ESC/双向控制符；服务端消息可能带 OSC/CSI，直接粘贴会执行终端控制序列。
    let text = &crate::ops::strip_control_chars(text);
    activate_window(hwnd)?;
    // 激活后先压在其它窗口之上：粘贴 + 回车这几百毫秒里若有别的窗口抢前台/盖住，
    // 消息就会落进错误窗口或看不见。Drop 时自动撤销置顶。
    let _top = TopmostGuard::hold(hwnd);
    unsafe {
        let h = hwnd as sys::HWND;
        if sys::GetForegroundWindow() != h {
            return Err("目标窗口不是前台窗口，已中止粘贴".into());
        }
        sys::Sleep(150);
        if sys::OpenClipboard(std::ptr::null_mut()) == 0 {
            return Err(format!("OpenClipboard 失败: {}", sys::GetLastError()));
        }
        sys::EmptyClipboard();
        let r = set_clipboard_text(text);
        sys::CloseClipboard();
        r?;
        sys::Sleep(80);
        if sys::GetForegroundWindow() != h {
            eprintln!("[winmsg] 写入剪贴板后目标窗口失去前台，重新激活后继续");
            activate_window(hwnd)?;
            if sys::GetForegroundWindow() != h {
                return Err("写入剪贴板后目标窗口失去前台，重新激活仍失败，已中止粘贴".into());
            }
        }
        paste_and_maybe_enter(press_enter);
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn send_text_paste(_hwnd: usize, _text: &str, _press_enter: bool) -> Result<(), String> {
    Err("窗口桥仅在 Windows 上可用".into())
}

/// 公开的 UIA 输入框探测，供 run 日志/诊断使用。
#[cfg(windows)]
pub fn find_input_rect(hwnd: usize) -> Option<(i32, i32, i32, i32)> {
    uia::find_input_rect(hwnd)
}

#[cfg(windows)]
pub fn composer_text(hwnd: usize) -> Option<String> {
    uia::composer_text(hwnd)
}

#[cfg(not(windows))]
pub fn composer_text(_hwnd: usize) -> Option<String> {
    None
}

#[cfg(windows)]
pub fn document_text(hwnd: usize) -> Option<String> {
    uia::document_text(hwnd)
}

#[cfg(not(windows))]
pub fn document_text(_hwnd: usize) -> Option<String> {
    None
}

#[cfg(windows)]
pub fn input_has_focus(hwnd: usize) -> bool {
    uia::input_has_focus(hwnd)
}

#[cfg(not(windows))]
pub fn input_has_focus(_hwnd: usize) -> bool {
    false
}

#[cfg(windows)]
pub fn foreground_hwnd() -> usize {
    unsafe { sys::GetForegroundWindow() as usize }
}

#[cfg(not(windows))]
pub fn foreground_hwnd() -> usize {
    0
}

#[cfg(windows)]
pub fn dump_uia(hwnd: usize) -> Vec<Value> {
    uia::dump(hwnd)
}

#[cfg(not(windows))]
pub fn dump_uia(_hwnd: usize) -> Vec<Value> {
    Vec::new()
}

#[cfg(not(windows))]
pub fn find_input_rect(_hwnd: usize) -> Option<(i32, i32, i32, i32)> {
    None
}

/// 单击 composer 一次：激活 → 校验前台 → 定位输入框 → 点击 → 再校验前台。
/// 点击会让 Windows 重新分配前台焦点，某些机器上会瞬时被其它窗口抢走；
/// 这里只负责一次尝试，重试策略由 `send_text_click_paste` 负责。
#[cfg(windows)]
fn click_composer_once(hwnd: usize, click_x_ratio: f64, click_y_ratio: f64) -> Result<(), String> {
    activate_window(hwnd)?;
    // 点击前临时置顶：目标成为前台窗口不等于没有被别的置顶/全屏窗口盖住。
    // 只 SetForegroundWindow 时 GetForegroundWindow 可能已经等于目标，但目标仍在
    // 遮挡窗口下面，WindowFromPoint 会把点击判给遮挡窗口。guard 在本轮点击结束自动撤销。
    let _top = TopmostGuard::hold(hwnd);
    unsafe {
        let h = hwnd as sys::HWND;
        // 再校验一次：activate_window 返回成功后，前台窗口仍可能被系统抢走。
        if sys::GetForegroundWindow() != h {
            return Err("目标窗口不是前台窗口，已中止点击，避免把文字发到其它窗口".into());
        }
        let mut rect: sys::RECT = std::mem::zeroed();
        sys::GetWindowRect(h, &mut rect);
        let w = (rect.right - rect.left) as f64;
        let hgt = (rect.bottom - rect.top) as f64;
        if w <= 0.0 || hgt <= 0.0 {
            return Err("窗口矩形无效".into());
        }
        // 优先用 UI Automation 找真正的输入控件；豆包、WorkBuddy 等 Electron
        // 窗口尺寸/滚动一变化，固定比例就会点到正文，所以比例只做兜底。
        let (cx, cy) = match uia::find_input_rect(hwnd) {
            Some((l, t, r, b)) if r > l && b > t => {
                eprintln!("[winmsg] UIA 输入框 rect=({l},{t},{r},{b})");
                let h = b - t;
                // 豆包的 doc_editor 可能把聊天正文和输入区都包进同一个矩形；
                // 点垂直中心会点到上方的消息气泡。输入区永远在底部，偏下点击。
                let cy = if h > 100 { b - 30 } else { (t + b) / 2 };
                (((l + r) / 2) as c_long, cy as c_long)
            }
            _ => {
                // 豆包当前窗口的 composer 在窗口底部（实测 hwnd 722318 时约 607-707，
                // 窗口高 723）；0.83 比例会点在上方的消息正文，输入框反而没有焦点。
                // 回退改成从窗口底边往上 80px，仍保留 x 比例给不同布局。
                eprintln!("[winmsg] UIA 未找到输入框，回退窗口底部输入区 (x_ratio={click_x_ratio}, y=bottom-80)");
                let fallback_cy = if hgt >= 240.0 {
                    rect.bottom - 80
                } else {
                    rect.top + (hgt * click_y_ratio) as c_long
                };
                (
                    rect.left + (w * click_x_ratio) as c_long,
                    fallback_cy,
                )
            }
        };
        // 关键：鼠标是全局的。如果目标窗口被终端等窗口挡住，单纯 SetCursorPos
        // 会把点击送给挡住它的窗口。点击前必须确认该坐标所属顶层窗口就是目标。
        let hit = sys::WindowFromPoint(sys::POINT { x: cx, y: cy });
        if hit.is_null() || sys::GetAncestor(hit, sys::GA_ROOT) != h {
            return Err(format!(
                "点击坐标被其它窗口遮挡（hit hwnd={:#x}）。已中止发送，避免把文字送进前台终端；请先把目标窗口切到前台。",
                hit as usize
            ));
        }
        sys::SetCursorPos(cx as c_int, cy as c_int);
        sys::Sleep(80);
        sys::mouse_event(sys::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
        sys::Sleep(50);
        sys::mouse_event(sys::MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
        sys::Sleep(200);
        if sys::GetForegroundWindow() != h {
            return Err("点击后目标窗口失去前台，已中止粘贴".into());
        }
    }
    Ok(())
}

/// 轮询确认 composer 真的拿到了键盘焦点。
/// 先问“当前焦点元素是不是输入控件”（便宜、不遍历树），再退到 composer 元素自己的
/// 焦点标志（需要树查找，慢一些）。任一成立就算就绪。
#[cfg(windows)]
fn wait_composer_focus(hwnd: usize, timeout_ms: u64) -> bool {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    loop {
        if uia::focused_is_composer(hwnd) || uia::input_has_focus(hwnd) {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(60));
    }
}

/// 点击 composer 并确认焦点就绪后才返回 Ok。焦点没拿到就报错、**不粘贴**。
///
/// 这是 ISS-MWTYXE8O-22919B 的核心修复点之一：旧实现在点击动作成功（鼠标落点对、
/// 前台仍是目标窗口）后就直接粘贴，实际上 composer 并没有拿到焦点，文字落空、
/// 校验失败，5 秒后再来一遍，同一条正文被反复粘贴。
#[cfg(windows)]
fn click_composer_until_ready(
    hwnd: usize, click_x_ratio: f64, click_y_ratio: f64,
) -> Result<(), String> {
    let mut last_err = String::new();
    for attempt in 1..=3 {
        match click_composer_once(hwnd, click_x_ratio, click_y_ratio) {
            Ok(()) => {
                if wait_composer_focus(hwnd, 700) {
                    return Ok(());
                }
                last_err = "点击后 composer 未获得键盘焦点".to_string();
            }
            Err(e) => last_err = e,
        }
        if attempt < 3 {
            eprintln!("[winmsg] composer 第 {attempt} 次点击未就绪：{last_err}");
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
    }
    if !last_err.is_empty() {
        return Err(format!("{last_err}（点击重试 3 次仍失败）"));
    }
    Ok(())
}

/// 点击 composer 的旧路径：只校验点击动作/前台，不额外确认键盘焦点。
/// 豆包窗口沿用这一路径，避免新增的焦点判定改变既有行为。
#[cfg(windows)]
fn click_composer_legacy(
    hwnd: usize, click_x_ratio: f64, click_y_ratio: f64,
) -> Result<(), String> {
    let mut last_err = String::new();
    for attempt in 1..=3 {
        match click_composer_once(hwnd, click_x_ratio, click_y_ratio) {
            Ok(()) => {
                last_err.clear();
                break;
            }
            Err(e) => {
                last_err = e;
                eprintln!("[winmsg] composer 点击第 {attempt} 次失败：{last_err}");
                if attempt < 3 {
                    std::thread::sleep(std::time::Duration::from_millis(250));
                }
            }
        }
    }
    if !last_err.is_empty() {
        return Err(format!("{last_err}（点击重试 3 次仍失败）"));
    }
    Ok(())
}

/// 增强发送：激活 → 点击窗口底部输入框区域取得键盘焦点 → 剪贴板粘贴 → 可选回车。
/// `workbuddy=true` 时点击后必须确认 composer 真的拿到焦点才粘贴；豆包走旧路径。
#[cfg(windows)]
fn send_text_click_paste_impl(
    hwnd: usize, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,
    workbuddy: bool,
) -> Result<(), String> {
    let text = &crate::ops::strip_control_chars(text);
    if workbuddy {
        click_composer_until_ready(hwnd, click_x_ratio, click_y_ratio)?;
    } else {
        click_composer_legacy(hwnd, click_x_ratio, click_y_ratio)?;
    }
    // 焦点已确认/点击已成功，粘贴前把窗口压在其它窗口之上，避免中途被遮挡抢走。
    let _top = TopmostGuard::hold(hwnd);
    unsafe {
        let h = hwnd as sys::HWND;
        if sys::GetForegroundWindow() != h {
            return Err("点击成功后目标窗口仍不是前台，已中止粘贴".into());
        }
        // 写剪贴板
        if sys::OpenClipboard(std::ptr::null_mut()) == 0 {
            return Err(format!("OpenClipboard 失败: {}", sys::GetLastError()));
        }
        sys::EmptyClipboard();
        let r = set_clipboard_text(text);
        sys::CloseClipboard();
        r?;
        sys::Sleep(120);
        paste_and_maybe_enter(press_enter);
    }
    Ok(())
}

/// 通用入口：默认保持豆包旧行为。
#[cfg(windows)]
pub fn send_text_click_paste(
    hwnd: usize, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,
) -> Result<(), String> {
    send_text_click_paste_impl(hwnd, text, press_enter, click_x_ratio, click_y_ratio, false)
}

/// WorkBuddy 专用入口：点击后确认 composer 焦点。
#[cfg(windows)]
pub fn send_text_click_paste_workbuddy(
    hwnd: usize, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,
) -> Result<(), String> {
    send_text_click_paste_impl(hwnd, text, press_enter, click_x_ratio, click_y_ratio, true)
}

/// 按目标应用选择点击粘贴策略；`app` 为空或豆包时保持旧行为。
#[cfg(windows)]
pub fn send_text_click_paste_for(
    hwnd: usize, app: &str, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,
) -> Result<(), String> {
    send_text_click_paste_impl(hwnd, text, press_enter, click_x_ratio, click_y_ratio, is_workbuddy(app))
}

#[cfg(not(windows))]
pub fn send_text_click_paste(
    _hwnd: usize, _text: &str, _press_enter: bool, _click_x_ratio: f64, _click_y_ratio: f64,
) -> Result<(), String> {
    Err("窗口桥仅在 Windows 上可用".into())
}

#[cfg(not(windows))]
pub fn send_text_click_paste_workbuddy(
    _hwnd: usize, _text: &str, _press_enter: bool, _click_x_ratio: f64, _click_y_ratio: f64,
) -> Result<(), String> {
    Err("窗口桥仅在 Windows 上可用".into())
}

#[cfg(not(windows))]
pub fn send_text_click_paste_for(
    _hwnd: usize, _app: &str, _text: &str, _press_enter: bool, _click_x_ratio: f64, _click_y_ratio: f64,
) -> Result<(), String> {
    Err("窗口桥仅在 Windows 上可用".into())
}

/// 粘贴决策。把“要不要再贴一次”的判断抽成纯函数，便于判据覆盖（ISS-MWTYXE8O-22919B）：
/// * `AlreadyDelivered`：聊天正文里已经有这条（正文计数 > 输入区计数），绝不再贴；
/// * `SubmitDraft`：正文里没有、输入区里正好有（上一轮贴成功但没提交），只提交不再贴；
/// * `Paste`：确实没进过，正常粘贴。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PastePlan {
    AlreadyDelivered,
    SubmitDraft,
    Paste,
}

/// `composer_len` 是输入区内容长度：容器级 doc_editor 会把整段聊天正文算进来，
/// 那种超长“输入区”不是草稿，按 Paste 处理由粘贴后校验裁决，不能当成草稿直接回车。
pub(crate) fn plan_paste(doc_count: usize, composer_count: usize, composer_len: usize) -> PastePlan {
    if doc_count > composer_count {
        PastePlan::AlreadyDelivered
    } else if doc_count == 0 && composer_count > 0 && composer_len < 4000 {
        PastePlan::SubmitDraft
    } else {
        PastePlan::Paste
    }
}

/// 发送并验证：先粘贴不回车，读 composer 的 ValuePattern，确认文本真的进了输入框，
/// 再按回车，并确认输入框被清空。返回 `true` 表示 ValuePattern 验证通过；
/// `false` 表示控件不支持 ValuePattern、只能确认粘贴动作已执行（日志会明确写“未验证”），
/// 不会把“只点了鼠标”冒充成已送达。
///
/// `workbuddy=true` 才启用“正文已上屏/草稿只提交”判决和焦点确认；
/// 豆包仍走原来的计数闸 + 旧点击路径，避免 WorkBuddy 的几何/焦点假设改变豆包投递。
#[cfg(windows)]
fn send_text_click_paste_checked_impl(
    hwnd: usize, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,
    workbuddy: bool,
) -> Result<bool, String> {
    // 去重标记取消息头部的方括号标签（如 [Synapse #551]），不要取前 24 个字符：
    // format_hub_message 会在标签后换行/拼接标题，按 24 字符截取会跨行，UIA 正文里
    // 往往匹配不到，重试时就会漏掉“已经上屏”的判断。
    let trimmed = text.trim();
    let marker: String = if let Some(end) = trimmed.find(']') {
        trimmed[..=end].trim().to_string()
    } else {
        trimmed.chars().take(24).collect()
    };
    if marker.is_empty() {
        return Err("待发送文本为空".into());
    }

    // 重试/崩溃恢复的第一道闸：正文里已经有这条 marker，就绝不再粘贴。
    // composer 里出现 marker 只算草稿，不能当成已上屏。
    let composer_now = uia::composer_text(hwnd).unwrap_or_default();
    let value_now = uia::input_value(hwnd).unwrap_or_default();
    // 这里不能用“composer 里有没有 marker”直接判草稿：豆包的聊天正文和输入区
    // 都可能被 UIA 归到同一个 doc_editor 容器里。用出现次数区分：
    // 正文次数 > 容器次数，说明至少有一条已经在聊天记录里，属于重复投递。
    let composer_count = composer_now.matches(&marker).count()
        .max(value_now.matches(&marker).count());
    let doc_before = uia::document_text(hwnd).or_else(|| {
        if workbuddy {
            // UIA 读不到正文（记事本、部分 Electron 页面）时退到“全选复制”读窗口文本。
            // 少了这一层，“这条是不是已经上屏”永远判不出来，重试就会把同一条再贴一遍。
            read_window_text_for(hwnd, true, workbuddy).ok()
        } else {
            None
        }
    });
    let doc_before_count = doc_before.as_deref()
        .map(|d| d.matches(&marker).count()).unwrap_or(0);
    let plan = if workbuddy {
        plan_paste(doc_before_count, composer_count, composer_now.chars().count())
    } else if doc_before_count > composer_count {
        PastePlan::AlreadyDelivered
    } else {
        PastePlan::Paste
    };
    if plan == PastePlan::AlreadyDelivered {
        eprintln!("[winmsg] 正文已含 {marker:?}（document={doc_before_count} > composer={composer_count}），判定已投递，跳过重复粘贴");
        return Ok(true);
    }

    let had_value = uia::input_value(hwnd);
    // 豆包/tiptap 这类没有 ValuePattern 的 composer，改用 UIA Text 子节点读输入区；
    // 不能用 Ctrl+A/C 读整页（回车后会把已发送的对话正文也选中，误判为没发出去）。
    let direct_text = uia::composer_text(hwnd).is_some();
    let already_focused = uia::input_has_focus(hwnd);
    eprintln!("[winmsg] composer 读取方式：value_pattern={} uia_text={} focused={}",
              had_value.is_some(), direct_text, already_focused);

    // WorkBuddy：正文已经在输入框里（上一轮粘贴成功，但没提交/没回车）时只提交，
    // 不再贴一遍；豆包不会进入这个分支（plan 只可能是 AlreadyDelivered/Paste）。
    if plan == PastePlan::SubmitDraft {
        eprintln!("[winmsg] 正文已在 composer（{marker:?}），跳过重复粘贴，直接提交");
    } else if already_focused {
        // WorkBuddy 欢迎页会自己把光标放进 composer；UIA 的矩形在部分 Electron
        // 页面是旧布局坐标，再点一次可能点到上方建议按钮，所以有焦点就直接粘贴。
        eprintln!("[winmsg] composer 已有键盘焦点，跳过点击，直接粘贴");
        send_text_paste(hwnd, text, false)?;
    } else if workbuddy {
        // WorkBuddy：点击后必须确认 composer 真的拿到焦点，确认不了就不贴。
        click_composer_until_ready(hwnd, click_x_ratio, click_y_ratio)?;
        send_text_paste(hwnd, text, false)?;
    } else {
        // 豆包：沿用原来“点击 + 粘贴 + TopmostGuard”一体化路径，不额外读焦点。
        send_text_click_paste_impl(hwnd, text, false, click_x_ratio, click_y_ratio, false)?;
    }
    let mut entered = false;
    if had_value.is_some() {
        for _ in 0..30 {
            if uia::input_value(hwnd).map(|v| v.contains(&marker)).unwrap_or(false) {
                entered = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    } else if direct_text {
        for _ in 0..20 {
            if uia::composer_text(hwnd).map(|t| t.contains(&marker)).unwrap_or(false) {
                entered = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
    } else {
        // 豆包 composer 是 Group，没有 ValuePattern；用“点击后 Ctrl+A/C”读 composer。
        // 如果点击落到了聊天正文，读到的正文不含本条 seq 标记，验证会失败，
        // 不会再把“只点了鼠标”当成已投递。
        for _ in 0..20 {
            if read_window_text_for(hwnd, true, workbuddy).map(|t| t.contains(&marker)).unwrap_or(false) {
                entered = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
    }
    if !entered {
        // 豆包实测：粘贴动作可能直接触发提交，composer 随即清空/收起，
        // 此时 input_value/composer_text 都读不到 marker，但正文已经多了一条。
        // 如果只看 composer 就会误判失败并重投，造成同一消息重复上屏。
        let doc_after_count = uia::document_text(hwnd)
            .map(|d| d.matches(&marker).count()).unwrap_or(0);
        if doc_after_count > doc_before_count {
            let composer_after = uia::composer_text(hwnd).unwrap_or_default();
            let value_after = uia::input_value(hwnd).unwrap_or_default();
            if !composer_after.contains(&marker) && !value_after.contains(&marker) {
                eprintln!("[winmsg] composer 读不到 {marker:?}，但正文新增了该标记，判定已上屏");
                return Ok(true);
            }
        }
        // WorkBuddy 走到这里说明焦点已确认、粘贴也执行了，但回读不到标记；
        // 豆包则可能是点击没把焦点送进 composer。错误文案分开，避免排障查错方向。
        return if workbuddy {
            Err("粘贴后输入框没有出现预期文本（焦点已确认、粘贴已执行，但回读不到标记）".into())
        } else {
            Err("粘贴后输入框没有出现预期文本：点击没有把焦点送进 composer".into())
        };
    }
    if !press_enter {
        return Ok(had_value.is_some() || direct_text);
    }

    // 回车前最后确认目标窗口仍是前台，避免把 Enter 送到别的窗口。
    unsafe {
        if sys::GetForegroundWindow() != hwnd as sys::HWND {
            eprintln!("[winmsg] 回车前目标窗口失去前台，重新激活后继续");
            activate_window(hwnd)?;
            if sys::GetForegroundWindow() != hwnd as sys::HWND {
                return Err("回车前目标窗口不是前台，重新激活仍失败，已中止发送".into());
            }
        }
        let _top = TopmostGuard::hold(hwnd);
        enter_key();
    }

    // 回车是提交动作。之后的回读只用于日志：如果回读失败还返回 Err，
    // 调用方会保留 WAL 并重试，结果就是同一条消息被再次粘贴/回车（真机已复现）。
    // 因此只要 Enter 已发出，就按“已提交”处理，宁可日志标为未确认，也不重复投递。
    let mut cleared = false;
    if had_value.is_some() {
        for _ in 0..30 {
            match uia::input_value(hwnd) {
                Some(v) if v.contains(&marker) => {
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
                _ => { cleared = true; break; }
            }
        }
    } else if direct_text {
        for _ in 0..20 {
            match uia::composer_text(hwnd) {
                Some(t) if t.contains(&marker) => {
                    std::thread::sleep(std::time::Duration::from_millis(150));
                }
                _ => { cleared = true; break; }
            }
        }
    } else {
        for _ in 0..20 {
            if read_window_text_for(hwnd, true, workbuddy).map(|t| !t.contains(&marker)).unwrap_or(false) {
                cleared = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
    }
    if !cleared {
        eprintln!("[winmsg] 已按回车，但回读未确认输入框清空；为避免重复投递，按已提交处理");
    }
    Ok(true)
}

/// 通用入口：默认保持豆包旧行为。
#[cfg(windows)]
pub fn send_text_click_paste_checked(
    hwnd: usize, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,
) -> Result<bool, String> {
    send_text_click_paste_checked_impl(hwnd, text, press_enter, click_x_ratio, click_y_ratio, false)
}

/// WorkBuddy 专用入口：去重/草稿判决 + 焦点确认。
#[cfg(windows)]
pub fn send_text_click_paste_checked_workbuddy(
    hwnd: usize, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,
) -> Result<bool, String> {
    send_text_click_paste_checked_impl(hwnd, text, press_enter, click_x_ratio, click_y_ratio, true)
}

/// 按目标应用选择发送策略；`app` 为空或豆包时保持旧行为。
#[cfg(windows)]
pub fn send_text_click_paste_checked_for(
    hwnd: usize, app: &str, text: &str, press_enter: bool, click_x_ratio: f64, click_y_ratio: f64,
) -> Result<bool, String> {
    send_text_click_paste_checked_impl(hwnd, text, press_enter, click_x_ratio, click_y_ratio, is_workbuddy(app))
}

#[cfg(not(windows))]
pub fn send_text_click_paste_checked(
    _hwnd: usize, _text: &str, _press_enter: bool, _click_x_ratio: f64, _click_y_ratio: f64,
) -> Result<bool, String> {
    Err("窗口桥仅在 Windows 上可用".into())
}

#[cfg(not(windows))]
pub fn send_text_click_paste_checked_workbuddy(
    _hwnd: usize, _text: &str, _press_enter: bool, _click_x_ratio: f64, _click_y_ratio: f64,
) -> Result<bool, String> {
    Err("窗口桥仅在 Windows 上可用".into())
}

#[cfg(not(windows))]
pub fn send_text_click_paste_checked_for(
    _hwnd: usize, _app: &str, _text: &str, _press_enter: bool, _click_x_ratio: f64, _click_y_ratio: f64,
) -> Result<bool, String> {
    Err("窗口桥仅在 Windows 上可用".into())
}

/// 方式二：WM_COPYDATA 给支持它的窗口发送 UTF-8 文本（结构化、不动剪贴板）。
/// 返回 SendMessageTimeout 的 LRESULT，0 通常表示目标未处理。
#[cfg(windows)]
pub fn send_text_copydata(hwnd: usize, text: &str, timeout_ms: u32) -> Result<isize, String> {
    let text = &crate::ops::strip_control_chars(text);
    let mut bytes = text.as_bytes().to_vec();
    bytes.push(0);
    let mut cds = sys::COPYDATASTRUCT {
        dw_data: 0x53595041, // "SYPA" 自定义标记
        cb_data: bytes.len() as u32,
        lp_data: bytes.as_mut_ptr() as *mut c_void,
    };
    let mut result: usize = 0;
    let r = unsafe {
        sys::SendMessageTimeoutW(
            hwnd as sys::HWND,
            sys::WM_COPYDATA,
            0,
            &mut cds as *mut sys::COPYDATASTRUCT as sys::LPARAM,
            sys::SMTO_ABORTIFHUNG,
            timeout_ms,
            &mut result,
        )
    };
    Ok(r)
}

#[cfg(not(windows))]
pub fn send_text_copydata(_hwnd: usize, _text: &str, _timeout_ms: u32) -> Result<isize, String> {
    Err("窗口桥仅在 Windows 上可用".into())
}

/// 读取剪贴板纯文本（Unicode）。
#[cfg(windows)]
unsafe fn get_clipboard_text() -> Option<String> {
    if sys::OpenClipboard(std::ptr::null_mut()) == 0 {
        return None;
    }
    let h = sys::GetClipboardData(sys::CF_UNICODETEXT);
    if h.is_null() {
        sys::CloseClipboard();
        return None;
    }
    let ptr = sys::GlobalLock(h) as *const u16;
    let out = if ptr.is_null() {
        None
    } else {
        let mut len = 0usize;
        while *ptr.add(len) != 0 {
            len += 1;
            if len > 1_000_000 {
                break;
            }
        }
        Some(String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len)))
    };
    sys::GlobalUnlock(h);
    sys::CloseClipboard();
    out
}

#[cfg(windows)]
unsafe fn set_clipboard_raw_text(text: &str) {
    if sys::OpenClipboard(std::ptr::null_mut()) == 0 {
        return;
    }
    sys::EmptyClipboard();
    let _ = set_clipboard_text(text);
    sys::CloseClipboard();
}

/// 抓取目标窗口的全文：激活 → 保存剪贴板 → Ctrl+A/Ctrl+C → 读剪贴板 → 还原剪贴板。
/// 尽力而为：部分自绘/非文本窗口会失败或返回空。
#[cfg(windows)]
fn read_window_text_impl(hwnd: usize, restore_clipboard: bool, strict: bool) -> Result<String, String> {
    activate_window(hwnd)?;
    unsafe {
        let h = hwnd as sys::HWND;
        if sys::GetForegroundWindow() != h {
            return Err("目标窗口不是前台窗口，已中止读取".into());
        }
        let seq_before = sys::GetClipboardSequenceNumber();
        let saved = get_clipboard_text();
        sys::Sleep(100);
        key(sys::VK_CONTROL, false);
        key(sys::VK_A, false);
        key(sys::VK_A, true);
        key(sys::VK_CONTROL, true);
        sys::Sleep(80);
        key(sys::VK_CONTROL, false);
        key(sys::VK_C, false);
        key(sys::VK_C, true);
        key(sys::VK_CONTROL, true);
        sys::Sleep(180);
        // 剪贴板序号没变说明 Ctrl+C 根本没发生（焦点不在正文、或窗口没接键盘）。
        // 这时剪贴板里很可能还是我们刚粘贴进去的正文，原样返回就会把“没送达”
        // 读成“已上屏”——这正是 ISS-MWTYXE8O-22919B 里要杜绝的假成功。
        if strict && sys::GetClipboardSequenceNumber() == seq_before {
            return Err("目标窗口没有响应复制（Ctrl+A/C 未产生新的剪贴板内容），读不到正文".into());
        }
        let grabbed = get_clipboard_text();
        if strict {
            // Ctrl+A 把整段正文留在“全选”状态；调用方紧接着按回车时，选中状态下回车
            // 会把正文替换成一个换行——消息看上去“发送成功”其实被删了（假成功）。
            // 复制完把插入点折叠到选区末尾（右键一次即取消选中并定位到末尾）。
            key(sys::VK_RIGHT, false);
            key(sys::VK_RIGHT, true);
            sys::Sleep(60);
        }
        if restore_clipboard && sys::GetClipboardSequenceNumber() != seq_before {
            if let Some(s) = saved {
                set_clipboard_raw_text(&s);
            }
        }
        grabbed.ok_or_else(|| "读取剪贴板失败".into())
    }
}

/// 通用读取：默认保持豆包旧行为（不额外校验剪贴板序号、不移动插入点）。
#[cfg(windows)]
pub fn read_window_text(hwnd: usize, restore_clipboard: bool) -> Result<String, String> {
    read_window_text_impl(hwnd, restore_clipboard, false)
}

/// WorkBuddy 专用：剪贴板没变化就判定读取失败，并把插入点折叠到选区末尾。
#[cfg(windows)]
pub fn read_window_text_workbuddy(hwnd: usize, restore_clipboard: bool) -> Result<String, String> {
    read_window_text_impl(hwnd, restore_clipboard, true)
}

#[cfg(windows)]
fn read_window_text_for(hwnd: usize, restore_clipboard: bool, workbuddy: bool) -> Result<String, String> {
    if workbuddy {
        read_window_text_workbuddy(hwnd, restore_clipboard)
    } else {
        read_window_text(hwnd, restore_clipboard)
    }
}

#[cfg(not(windows))]
pub fn read_window_text(_hwnd: usize, _restore_clipboard: bool) -> Result<String, String> {
    Err("窗口桥仅在 Windows 上可用".into())
}

#[cfg(not(windows))]
pub fn read_window_text_workbuddy(_hwnd: usize, _restore_clipboard: bool) -> Result<String, String> {
    Err("窗口桥仅在 Windows 上可用".into())
}

/// 对比两份文本，返回新增的行（简单差异：新行中不在旧行集合里的部分，保留出现顺序）。
/// 用于把「窗口全文」转成「新消息」。
pub fn diff_new_lines(old: &str, new: &str, stateful: bool) -> Vec<String> {
    use std::collections::HashSet;
    let old_lines: Vec<&str> = old.lines().collect();
    let old_set: HashSet<&str> = old_lines.iter().copied().collect();
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for line in new.lines() {
        let t = line.trim_end();
        if t.is_empty() {
            continue;
        }
        if stateful && old_set.contains(t) {
            continue;
        }
        if seen.insert(t.to_string()) {
            out.push(t.to_string());
        }
    }
    out
}

/// 便捷：查找 + 发送。app 为空则按 title 匹配；默认用「点击输入框+粘贴」方式（对 Electron 最稳）。
/// 返回 (目标窗口标题, 使用的方法)。
pub fn send_to_window(
    app: &str, title_contains: &str, text: &str, press_enter: bool, method: &str,
    click_x: f64, click_y: f64,
) -> Result<(String, String), String> {
    let w = resolve_window(app, title_contains)?;
    let used = if method == "click" || method.is_empty() {
        send_text_click_paste_for(w.hwnd, app, text, press_enter, click_x, click_y)?;
        "click-paste"
    } else if method == "copy" {
        send_text_copydata(w.hwnd, text, 2000).map(|_| ())?;
        "copydata"
    } else {
        send_text_paste(w.hwnd, text, press_enter)?;
        "paste"
    };
    Ok((w.title, used.to_string()))
}

/// 供 CLI 输出统一结构。
#[allow(dead_code)]
pub fn op_result(op: &str, ok: bool, extra: Value) -> Value {
    let mut v = json!({"module": "winmsg", "op": op, "ok": ok, "platform": std::env::consts::OS});
    if let Some(obj) = v.as_object_mut() {
        for (k, val) in extra.as_object().cloned().unwrap_or_default() {
            obj.insert(k, val);
        }
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 防重复粘贴判据（ISS-MWTYXE8O-22919B）：正文已有这条就绝不再贴。
    #[test]
    fn paste_plan_skips_when_already_on_screen() {
        assert_eq!(plan_paste(1, 0, 0), PastePlan::AlreadyDelivered);
        assert_eq!(plan_paste(2, 1, 120), PastePlan::AlreadyDelivered);
    }

    /// 正文已在输入框、但还没提交：只提交，不再贴一遍（否则草稿里会出现两份）。
    #[test]
    fn paste_plan_submits_draft_without_repasting() {
        assert_eq!(plan_paste(0, 1, 80), PastePlan::SubmitDraft);
        assert_eq!(plan_paste(0, 3, 3999), PastePlan::SubmitDraft);
    }

    /// 计数相同（容器把聊天正文也算进输入区）或输入区超长时不能判成草稿，
    /// 否则会在空输入框上回车，把“没送到”变成假成功。
    #[test]
    fn paste_plan_does_not_treat_container_text_as_draft() {
        assert_eq!(plan_paste(2, 2, 900), PastePlan::Paste);
        assert_eq!(plan_paste(0, 1, 5000), PastePlan::Paste);
    }

    /// 什么都没进过就是正常粘贴。
    #[test]
    fn paste_plan_pastes_when_absent() {
        assert_eq!(plan_paste(0, 0, 0), PastePlan::Paste);
    }

    /// 只有 WorkBuddy 走新路径；豆包必须继续走旧路径。
    #[test]
    fn only_workbuddy_uses_new_window_path() {
        assert!(is_workbuddy("WorkBuddy"));
        assert!(is_workbuddy("workbuddy.exe"));
        assert!(!is_workbuddy("豆包"));
        assert!(!is_workbuddy("Doubao"));
        assert!(!is_workbuddy(""));
        // 列表串只作为兜底判断；实际投递前 window_targets 会拆成单个 app。
        assert!(is_workbuddy("豆包,WorkBuddy"));
    }
}
