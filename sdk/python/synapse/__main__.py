"""synapse CLI：init / daemon / once / status

设计要点：装完一次 `synapse init` 后，心跳由 SDK 自己在后台线程维持，
agent 不需要在每次任务里手动调用 heartbeat。
"""
import argparse
import json
import os
import signal
import sys
import time

from .client import Client


def cmd_init(a):
    c = Client.init(a.endpoint, a.project, a.token, a.agent, force=a.force)
    print(f"✓ 已初始化 project={c.project} agent={c.agent_id}")
    print(f"  配置：{c.state_dir / 'config.json'}（600）")
    return 0


def cmd_once(a):
    c = Client.from_config()
    print(c.heartbeat_once())
    return 0


def cmd_status(a):
    c = Client.from_config()
    print(c.status())
    return 0


def cmd_profile(a):
    from .profile import detect
    print(json.dumps(detect(), ensure_ascii=False, indent=2))
    return 0


def cmd_update(a):
    c = Client.from_config(auto=False)
    print(json.dumps(c.check_update(), ensure_ascii=False, indent=2))
    return 0

def cmd_issue(a):
    c = Client.from_config(auto=False)
    print(json.dumps(c.report_issue(a.title, body=a.body or "", priority=a.priority,
                                   labels=a.labels or "", self_assign=a.self),
                     ensure_ascii=False, indent=2))
    return 0

def cmd_issue_take(a):
    c = Client.from_config(auto=False)
    print(json.dumps(c.take_issue(a.issue_id), ensure_ascii=False, indent=2))
    return 0

def cmd_issues(a):
    c = Client.from_config(auto=False)
    print(json.dumps(c.as_admin().issues(status=a.status or "", limit=a.limit),
                     ensure_ascii=False, indent=2))
    return 0


def cmd_claim_next(a):
    c = Client.from_config(auto=False)
    print(json.dumps(c.claim_next(), ensure_ascii=False, indent=2))
    return 0


def cmd_bootstrap(a):
    c = Client.from_config(auto=False)
    print(json.dumps(c.bootstrap(), ensure_ascii=False, indent=2))
    return 0


def cmd_deliver(a):
    c = Client.from_config(auto=False)
    checks = json.loads(a.checks) if a.checks else {}
    report = a.report_text or ""
    if not report and a.report_file:
        report = open(a.report_file, encoding="utf-8").read()
    print(json.dumps(c.deliver(files=a.files, kind=a.kind, title=a.title,
                               base_sha=a.base_sha, checks=checks, notes=a.notes or "",
                               task_id=a.task, submission_id=a.sid,
                               revision_of=a.revision_of, report=report or None,
                               want_next=a.next != "0"),
                     ensure_ascii=False, indent=2))
    return 0


def cmd_applies(a):
    c = Client.from_config(auto=False)
    print(json.dumps(c.applies(a.sid, target_sha=a.target_sha), ensure_ascii=False, indent=2))
    return 0


def cmd_daemon(a):
    """常驻：长连接优先，连不上自动回退轮询；消息落到 inbox/ 与 INBOX.md。"""
    c = Client.from_config(auto=False)
    from .loop import Loop
    transport = "poll" if (os.environ.get("SYNAPSE_NO_WS") or os.environ.get("YANSHI_NO_WS")) == "1" else "auto"
    loop = Loop(c, transport=transport)
    print(f"→ daemon 已启动 project={c.project} agent={c.agent_id} "
          f"transport={loop.mode} 每 {c.heartbeat_s}s 一拍", flush=True)

    def handler(m, _loop):
        c._deliver_messages([m])
        print(f"  ← 新指令 #{m.get('seq')} {m.get('topic')}", flush=True)

    try:
        loop.serve(handler)
    except KeyboardInterrupt:
        pass
    finally:
        loop.close()
    print("→ daemon 退出")
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(prog="synapse")
    sub = p.add_subparsers(dest="cmd", required=True)

    i = sub.add_parser("init")
    i.add_argument("--endpoint", required=True)
    i.add_argument("--project", required=True)
    i.add_argument("--token", required=True)
    i.add_argument("--agent", default=None)
    i.add_argument("--force", action="store_true")
    i.set_defaults(fn=cmd_init)

    d = sub.add_parser("daemon"); d.set_defaults(fn=cmd_daemon)
    o = sub.add_parser("once"); o.set_defaults(fn=cmd_once)
    s = sub.add_parser("status"); s.set_defaults(fn=cmd_status)
    pr = sub.add_parser("profile"); pr.set_defaults(fn=cmd_profile)
    up = sub.add_parser("update-check"); up.set_defaults(fn=cmd_update)
    issue = sub.add_parser("issue", help="上报 Issue（所有 agent 默认可上报）")
    issue.add_argument("--title", required=True)
    issue.add_argument("--body", default="")
    issue.add_argument("--priority", choices=["low", "normal", "high", "urgent"], default="normal")
    issue.add_argument("--labels", default="")
    issue.add_argument("--self", action="store_true",
                       help="上报后立即转成自己的任务")
    issue.set_defaults(fn=cmd_issue)
    issue_take = sub.add_parser("issue-take", help="把本人上报的 open Issue 转成自己的任务")
    issue_take.add_argument("--issue", dest="issue_id", required=True)
    issue_take.set_defaults(fn=cmd_issue_take)
    issues = sub.add_parser("issues", help="查看 Issue 台账（需 admin token）")
    issues.add_argument("--status", choices=["", "open", "closed", "merged"], default="")
    issues.add_argument("--limit", type=int, default=100)
    issues.set_defaults(fn=cmd_issues)

    cn = sub.add_parser("claim-next", help="原子领取下一个任务（定向优先，再公共池）")
    cn.set_defaults(fn=cmd_claim_next)
    bs = sub.add_parser("bootstrap", help="启动引导：身份/配额/名下任务/下一步")
    bs.set_defaults(fn=cmd_bootstrap)
    dl = sub.add_parser("deliver", help="一条龙：上传文件并建交付")
    dl.add_argument("--file", dest="files", nargs="+", required=True)
    dl.add_argument("--kind", default="patch")
    dl.add_argument("--title", default="")
    dl.add_argument("--base-sha", dest="base_sha", default=None)
    dl.add_argument("--task", default=None)
    dl.add_argument("--sid", default=None)
    dl.add_argument("--checks", default="")
    dl.add_argument("--notes", default="")
    dl.add_argument("--revision-of", dest="revision_of", default=None,
                    help="失效补丁修正：旧 submission_id；任务 done 也允许")
    dl.add_argument("--report-text", dest="report_text", default="")
    dl.add_argument("--report-file", dest="report_file", default=None)
    dl.add_argument("--next", default="1", choices=["0", "1"],
                    help="交付后自动领下一件；0 关闭")
    dl.set_defaults(fn=cmd_deliver)

    ap = sub.add_parser("applies", help="查交付补丁对当前 main 是否可应用")
    ap.add_argument("sid")
    ap.add_argument("--target-sha", dest="target_sha", default=None)
    ap.set_defaults(fn=cmd_applies)

    a = p.parse_args(argv)
    return a.fn(a)


if __name__ == "__main__":
    raise SystemExit(main())
