from __future__ import annotations
import os
import zipfile
from pathlib import Path
from typing import Any, Iterable
def _safe_extract(z: "zipfile.ZipFile", out: Path) -> None:
    root = out.resolve()
    for m in z.infolist():
        name = m.filename
        if name.startswith(("/", "\\")) or ".." in Path(name).parts: raise AdminError(f"交付物含非法路径：{name}")
        if (m.external_attr >> 16) & 0o170000 == 0o120000: raise AdminError(f"交付物含符号链接：{name}")
        target = (root / name).resolve()
        if not str(target).startswith(str(root) + os.sep) and target != root: raise AdminError(f"交付物越界：{name}")
        if name.endswith("/"):
            target.mkdir(parents=True, exist_ok=True)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        with z.open(m) as src, open(target, "wb") as dst:
            dst.write(src.read())
class AdminError(RuntimeError):
    """管理接口错误；message 里带服务端原话，便于直接定位权限问题。"""
class Admin:
    def __init__(self, client):
        self.c = client
        self.project = client.project
    def _p(self, suffix: str) -> str:
        return f"/x/admin/p/{self.project}{suffix}"
    def _get(self, suffix: str) -> dict:
        try:
            return self.c._get(self._p(suffix))
        except Exception as e: raise AdminError(f"GET {suffix} 失败：{e}") from e
    def _post(self, suffix: str, body: dict) -> dict:
        try:
            return self.c._post(self._p(suffix), body)
        except Exception as e: raise AdminError(f"POST {suffix} 失败：{e}") from e
    def agents(self) -> list[dict]:
        return self._get("/agents").get("agents", [])
    def stats(self) -> dict:
        return self.c._get("/x/admin/stats")
    def messages(self, limit: int = 50, desc: bool = True) -> list[dict]:
        q = f"/messages?limit={limit}" + ("&desc=1" if desc else "")
        return self._get(q).get("messages", [])
    def wsstat(self) -> int:
        return self.c._get(f"/p/{self.project}/wsstat").get("sockets", 0)
    def agent(self, agent_id: str) -> dict:
        return self._get(f"/agent/{agent_id}")
    def task_new(self, task_id: str | None = None, title: str = "", body: str = "", to: str | None = None, id_prefix: str = "T-") -> dict:
        payload: dict[str, Any] = {"title": title, "body": body, "to": to or None}
        if task_id: payload["task_id"] = task_id
        else: payload["id_prefix"] = id_prefix or "T-"
        return self._post("/tasks", payload)
    def allocate_task_id(self, prefix: str = "T-") -> dict:
        return self._post("/tasks/allocate-id", {"id_prefix": prefix or "T-"})
    def tasks(self) -> list[dict]:
        return self._get("/tasks").get("tasks", [])
    def task_close(self, task_id: str, reason: str = "") -> dict:
        return self._post("/tasks/close", {"task_id": task_id, "reason": reason})
    def task_reclaim(self, task_id: str, reason: str = "", force: bool = False) -> dict:
        payload = {"task_id": task_id, "reason": reason}
        if force: payload["force"] = True
        return self._post("/tasks/reclaim", payload)
    def issues(self, status: str = "", limit: int | None = None, offset: int | None = None) -> dict:
        from urllib.parse import urlencode
        q: dict[str, str] = {}
        if status: q["status"] = status
        if limit is not None: q["limit"] = str(limit)
        if offset is not None: q["offset"] = str(offset)
        suffix = f"/issues?{urlencode(q)}" if q else "/issues"
        return self._get(suffix)
    def issue_close(self, issue_id: str, reason: str = "管理员关闭") -> dict:
        return self._post(f"/issues/{issue_id}/close", {"reason": reason})
    def issue_reopen(self, issue_id: str) -> dict:
        return self._post(f"/issues/{issue_id}/reopen", {})
    def issue_merge(self, issue_id: str, into: str) -> dict:
        return self._post(f"/issues/{issue_id}/merge", {"into": into})
    def issue_dispatch(self, issue_id: str, to: str | None = None, task_id: str = "", body: str = "") -> dict:
        payload: dict[str, Any] = {"to": to or None, "task_id": task_id}
        if body: payload["body"] = body
        return self._post(f"/issues/{issue_id}/dispatch", payload)
    def task_reassign(self, task_id: str, to: str, reason: str = "", force: bool = False) -> dict:
        payload = {"task_id": task_id, "to": to, "reason": reason}
        if force: payload["force"] = True
        return self._post("/tasks/reassign", payload)
    def send(self, to: Iterable[str], title: str = "", body: str = "", ack: bool = True, kind: str = "task") -> dict:
        who = [x for x in (to or []) if x]
        if not who: return self.broadcast(title=title, body=body, ack=ack, kind=kind)
        return self._post("/send", {"to": who, "title": title or "(无标题)", "body": body, "kind": kind, "action_required": {"kind": kind, "ack_required": ack},})
    def broadcast(self, title: str, body: str = "", ack: bool = True, kind: str = "task", broadcast_id: str | None = None) -> dict:
        return self._post("/broadcast", {
            "broadcast_id": broadcast_id or f"bc-{int(__import__('time').time() * 1000)}",
            "title": title or "(无标题)", "body": body, "kind": kind,
            "action_required": {"kind": kind, "ack_required": ack},
        })
    def submissions(self, state: str | None = None) -> list[dict]:
        q = f"/submissions?state={state}" if state else "/submissions"
        r = self._get(q)
        return r if isinstance(r, list) else r.get("submissions", [])
    def download(self, submission_id: str | dict, to: str | Path = ".", unzip: bool = True) -> Path:
        if isinstance(submission_id, dict): submission_id = submission_id.get("submission_id", "")
        url = self.c.endpoint + self._p(f"/submissions/{submission_id}/bundle")
        r = self.c._sess.get(url, headers=self.c._headers(), timeout=90)
        if r.status_code == 404: raise AdminError(f"交付物不存在：{submission_id}")
        if r.status_code >= 400: raise AdminError(f"下载失败 HTTP {r.status_code}：{r.text[:120]}")
        dest = Path(to)
        if dest.suffix.lower() != ".zip": dest = dest / f"{submission_id}.zip"
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(r.content)
        if unzip:
            out = dest.with_suffix("")
            out.mkdir(parents=True, exist_ok=True)
            try:
                with zipfile.ZipFile(dest) as z:
                    _safe_extract(z, out)
            except zipfile.BadZipFile as e: raise AdminError(f"{submission_id} 不是合法 zip：{e}") from e
        return dest
    def revoke(self, agent_id: str) -> dict:
        return self.c._delete("/x/admin/agents", {"project": self.project, "agent_id": agent_id})
    def issue(self, agent_id: str, role: str = "agent", scopes: list[str] | None = None, ttl_days: int = 30, rotate: bool = True) -> dict:
        body: dict[str, Any] = {"project": self.project, "agent_id": agent_id, "role": role, "ttl_days": ttl_days, "rotate": rotate}
        if scopes: body["scopes"] = scopes
        return self.c._post("/x/admin/agents", body)
    def approve(self, enrollment_id: str, scopes: list[str] | None = None) -> dict:
        body = {"scopes": scopes} if scopes else {}
        return self.c._post(f"/admin/enrollments/{enrollment_id}/approve", body)
    def __repr__(self) -> str:
        return f"<Admin project={self.project} endpoint={self.c.endpoint}>"
