from __future__ import annotations
import queue
import threading
import time
from collections import deque
from contextlib import contextmanager
from .client import Client
from .ws import WSPump
class Loop:
    def __init__(self, client: Client, poll_s: float | None = None, ack_status: str = "done", transport: str = "auto", ws_probe_s: float = 4.0):
        self.c: Client = client
        self.transport = transport
        self.ws_probe_s = ws_probe_s
        self._ws: WSPump | None = None
        self._mode = "poll"
        self._need_catchup = False
        self.poll_s = poll_s
        self.ack_status = ack_status
        from .profile import detect
        self.profile = detect(getattr(client, "agent_id", None))
        if poll_s is None: poll_s = float(self.profile["poll_s"])
        self.poll_s = poll_s
        self._q: "queue.Queue[dict]" = queue.Queue()
        self._busy = False
        self._stop = threading.Event()
        self._catchup_lock = threading.Lock()
        self._poller: threading.Thread | None = None
        self._event_seen: set[int] = set()
        self._event_order: deque[int] = deque()
        self.c.start_heartbeat()
        if transport in ("auto", "ws"): self._probe_ws()
    def _probe_ws(self) -> None:
        try:
            self._ws = WSPump(self.c.endpoint, self.c.project, self.c.ws_ticket, on_msg=self._on_ws_msg, on_state=self._on_ws_state, on_event=self._on_ws_event)
            self._ws.start()
            if self._ws.connected_once.wait(timeout=self.ws_probe_s): self._mode = "ws"
        except Exception: self._ws = None
        if self.transport == "ws" and self._mode != "ws": raise RuntimeError("transport=ws 但长连接建立失败（换 auto 可自动回退轮询）")
    def _on_ws_state(self, st: str) -> None:
        if st == "ws:connected":
            self._need_catchup = True
            if self._mode != "ws": self._mode = "ws"
            self._catch_up()
    def _emit_event(self, event: dict) -> None:
        seq = int(event.get("seq") or 0)
        if seq:
            if seq in self._event_seen: return
            self._event_seen.add(seq)
            self._event_order.append(seq)
            if len(self._event_order) > 2000: self._event_seen.discard(self._event_order.popleft())
            self.c._event_cursor_save(max(seq, self.c._event_cursor_load()))
        self.c._dispatch_event(event)
    def _on_ws_event(self, event: dict) -> None:
        self._emit_event(event)
    def _poll_events(self) -> None:
        try:
            for e in self.c.poll_events(drain=True): self._emit_event(e)
        except Exception: pass
    def _on_ws_msg(self, m: dict) -> None:
        if not self.c.is_for_me(m): return
        seq = int(m.get("seq") or 0)
        if seq and seq <= self.c._cursor_load(): return
        if seq: self.c._cursor_save(seq)
        self._q.put(m)
        self._maybe_ack(m)
    def _catch_up(self) -> None:
        with self._catchup_lock:
            try:
                msgs = self.c.poll_inbox()
                if not msgs:
                    full = self.c._get(f"/p/{self.c.project}/inbox?since=0&limit=200&agent={self.c.agent_id}")
                    top = max((m["seq"] for m in full.get("messages", [])), default=0)
                    if top and top < self.c._cursor_load():
                        self.c._cursor_save(0)
                        msgs = self.c.poll_inbox()
                for m in msgs:
                    self._q.put(m)
                    self._maybe_ack(m)
                self._need_catchup = False
                self._poll_events()
            except Exception: pass
    @property
    def mode(self) -> str:
        return self._mode
    @property
    def state(self) -> str:
        return "busy" if self._busy else "idle"
    def _enter_busy(self, label: str = "") -> None:
        if self._busy: return
        self._busy = True
        self.c.work(state="busy", phase=label[:80])
        self.c.heartbeat_once()
        if self._mode == "ws": return
        self._stop.clear()
        self._poller = threading.Thread(target=self._collect, daemon=True, name="yanshi-inbox")
        self._poller.start()
    def _leave_busy(self) -> None:
        self._busy = False
        self._stop.set()
        if self._poller and self._poller.is_alive(): self._poller.join(timeout=2)
        self.c.work(state="idle", phase="等指令")
        self.c.heartbeat_once()
    def _collect(self) -> None:
        while not self._stop.is_set():
            try:
                for m in self.c.poll_inbox():
                    self._q.put(m)
                    self._maybe_ack(m)
            except Exception: pass
            self._poll_events()
            self._stop.wait(self.poll_s)
    def _maybe_ack(self, m: dict) -> None:
        if ((m.get("payload") or {}).get("action_required") or {}).get("ack_required"):
            try:
                self.c.ack(m["seq"], self.ack_status, {"note": "SDK 已自动回执"})
            except Exception: pass
    def check(self) -> list[dict]:
        out = []
        while True:
            try:
                out.append(self._q.get_nowait())
            except queue.Empty: return out
    @contextmanager
    def task(self, label: str = ""):
        self._enter_busy(label)
        try:
            yield self
        finally: self._leave_busy()
    def idle(self, timeout: float | None = None) -> dict | None:
        deadline = None if timeout is None else time.time() + timeout
        leftover = self.check()
        if leftover:
            for m in leftover[1:]: self._q.put(m)
            self._enter_busy("接任务")
            return leftover[0]
        if self._mode == "ws":
            while deadline is None or time.time() < deadline:
                if self._need_catchup: self._catch_up()
                try:
                    m = self._q.get(timeout=1.0)
                except queue.Empty: continue
                self._enter_busy("接任务")
                return m
            return None
        while deadline is None or time.time() < deadline:
            try:
                msgs = self.c.poll_inbox()
            except Exception: msgs = []
            self._poll_events()
            if msgs:
                self._enter_busy("接任务")
                for m in msgs[1:]:
                    self._q.put(m)
                    self._maybe_ack(m)
                self._maybe_ack(msgs[0])
                return msgs[0]
            time.sleep(min(self.poll_s, 2.0))
        return None
    def serve(self, handler, timeout: float | None = None) -> None:
        while True:
            t = self.idle(timeout=timeout)
            if t is None: return
            with self.task(t.get("payload", {}).get("title", "")):
                try:
                    handler(t, self)
                except Exception as e: self.c.publish("report", "report", {"title": "任务失败", "body": f"{type(e).__name__}: {e}"})
    def close(self) -> None:
        self._leave_busy()
        if self._ws: self._ws.stop()
        self.c.close()
