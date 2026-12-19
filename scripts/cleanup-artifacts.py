#!/usr/bin/env python3
"""删除指定项目中超过 N 天的 artifact（R2 对象 + D1 artifacts 记录）。

适合放进 crontab 定时执行；默认只做 dry-run，加 --apply 才真正删除。

用法:
  HUB=https://synapse.wangda.today HUB_ADMIN_TOKEN=<token> \
    scripts/cleanup-artifacts.py --project yeban --days 7 --apply

  ./scripts/cleanup-artifacts.py --endpoint https://... --project yeban \
    --days 7 --token-file ~/hub/client-test/admin_token --apply

定时任务示例（每天 04:30 清理 7 天前的 artifact）:
  30 4 * * * cd /path/to/synapse-agent-hub && \
    HUB=https://synapse.wangda.today HUB_ADMIN_TOKEN=$(cat /path/to/admin_token) \
    scripts/cleanup-artifacts.py --project yeban --days 7 --apply >> /var/log/synapse-cleanup.log 2>&1

说明:
  - 仅删除 artifacts 表中 created_at 早于 days 天的记录及其对应 R2 对象
    p/{project}/artifacts/{sha256}，不触碰较新的数据；
  - 服务端每次最多处理 limit 条（默认 300，最大 1000），本脚本自动循环直到清空；
  - 支持环境变量：HUB / SYNAPSE_ENDPOINT，SYNAPSE_PROJECT，HUB_ADMIN_TOKEN / SYNAPSE_ADMIN_TOKEN。
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request


def fail(msg: str, code: int = 1):
    print(f"✗ {msg}", file=sys.stderr)
    sys.exit(code)


def request_json(url: str, token: str, body: dict, timeout: int = 180) -> dict:
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST")
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("Content-Type", "application/json")
    req.add_header("User-Agent", "Mozilla/5.0 (compatible; synapse-cleanup/1.0)")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:500]
        if e.code == 403:
            fail(f"HTTP 403：admin token 无效或权限不足；{detail}")
        if e.code == 404:
            fail(f"HTTP 404：接口或项目不存在（服务端可能还是旧版 Worker）；{detail}")
        fail(f"HTTP {e.code}：{detail}")
    except urllib.error.URLError as e:
        fail(f"请求失败：{e}")
    return {}


def main():
    ap = argparse.ArgumentParser(description="清理超过 N 天的 artifact（R2 对象 + D1 记录）")
    ap.add_argument("--endpoint", default=os.environ.get("SYNAPSE_ENDPOINT") or os.environ.get("HUB") or "",
                    help="Hub 地址，例如 https://synapse.wangda.today（或 SYNAPSE_ENDPOINT / HUB）")
    ap.add_argument("--project", default=os.environ.get("SYNAPSE_PROJECT") or os.environ.get("PROJECT") or "",
                    help="项目 ID，例如 yeban（或 SYNAPSE_PROJECT）")
    ap.add_argument("--days", type=int, default=7, help="删除多少天前的数据，默认 7")
    ap.add_argument("--limit", type=int, default=300, help="单次请求处理条数（1..1000，默认 300）")
    ap.add_argument("--max-items", type=int, default=0, help="本次最多删除多少条，0 表示不限制")
    ap.add_argument("--token-file", default="", help="admin token 文件路径")
    ap.add_argument("--apply", action="store_true", help="真正执行删除；不加则只 dry-run 统计")
    ap.add_argument("--json", action="store_true", help="最终输出 JSON 汇总")
    args = ap.parse_args()

    endpoint = args.endpoint.strip().rstrip("/")
    project = args.project.strip()
    if not endpoint:
        fail("缺少 --endpoint，或设置 SYNAPSE_ENDPOINT / HUB")
    if not project:
        fail("缺少 --project，或设置 SYNAPSE_PROJECT")
    if args.days < 1 or args.days > 3650:
        fail("--days 必须是 1..3650 的整数")
    if args.limit < 1 or args.limit > 1000:
        fail("--limit 必须是 1..1000 的整数")
    token = ""
    if args.token_file:
        try:
            token = open(os.path.expanduser(args.token_file), encoding="utf-8").read().strip()
        except OSError as e:
            fail(f"读取 token 文件失败：{e}")
    if not token:
        token = (os.environ.get("SYNAPSE_ADMIN_TOKEN") or os.environ.get("HUB_ADMIN_TOKEN") or "").strip()
    if not token:
        fail("缺少 admin token：用 --token-file 或设置 SYNAPSE_ADMIN_TOKEN / HUB_ADMIN_TOKEN")

    url = f"{endpoint}/x/admin/p/{project}/artifacts/cleanup"
    dry_run = not args.apply
    first_limit = args.limit
    if args.max_items > 0:
        first_limit = min(first_limit, args.max_items)
    first = request_json(url, token, {"days": args.days, "limit": first_limit, "dry_run": dry_run})
    if not first.get("ok"):
        fail(f"服务端返回异常：{json.dumps(first, ensure_ascii=False)[:500]}")

    if dry_run:
        summary = {
            "ok": True,
            "dry_run": True,
            "project": project,
            "days": args.days,
            "eligible_count": first.get("eligible_count", 0),
            "eligible_mb": first.get("eligible_mb", 0),
            "total_count": first.get("total_count", 0),
            "total_mb": first.get("total_mb", 0),
            "sample": first.get("sample", []),
        }
        if args.json:
            print(json.dumps(summary, ensure_ascii=False, indent=2))
        else:
            print(f"[dry-run] {project}: 超过 {args.days} 天的可清理 artifact "
                  f"{summary['eligible_count']} 个 / {summary['eligible_mb']} MB；"
                  f"当前总计 {summary['total_count']} 个 / {summary['total_mb']} MB")
            print("加 --apply 才会真正删除")
        return

    deleted = 0
    deleted_bytes_mb = 0.0
    pages = 0
    res = first
    while True:
        pages += 1
        d = int(res.get("deleted", 0))
        dm = float(res.get("deleted_mb", 0))
        deleted += d
        deleted_bytes_mb += dm
        if not args.json:
            print(f"[{pages}] 已删除 {deleted} 个 / 累计释放约 {deleted_bytes_mb:.2f} MB；"
                  f"剩余待清理 {res.get('remaining_count', 0)} 个 / {res.get('remaining_mb', 0)} MB；"
                  f"当前总占用 {res.get('total_mb', 0)} MB（{res.get('total_count', 0)} 个）")
        if d <= 0 or not res.get("has_more"):
            break
        remaining_allowed = args.max_items - deleted if args.max_items > 0 else args.limit
        if remaining_allowed <= 0:
            break
        this_limit = min(args.limit, remaining_allowed)
        res = request_json(url, token, {"days": args.days, "limit": this_limit, "dry_run": False})
        if not res.get("ok"):
            fail(f"服务端返回异常：{json.dumps(res, ensure_ascii=False)[:500]}")
        time.sleep(0.2)

    summary = {
        "ok": True,
        "dry_run": False,
        "project": project,
        "days": args.days,
        "deleted": deleted,
        "deleted_mb": round(deleted_bytes_mb, 2),
        "pages": pages,
    }
    if args.json:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    else:
        print(f"✓ 清理完成：{project} 共删除 {deleted} 个 artifact，释放约 {deleted_bytes_mb:.2f} MB")


if __name__ == "__main__":
    main()