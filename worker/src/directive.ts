export interface DirectiveOpts { source?: string; claimId?: string | null; leaseUntil?: number | null; bin?: string; }
export const DIRECTIVE_SCHEMA = "synapse.directive.v1";
export const EXECUTION_FIRST_RULE = "【强制】收到任务立即开工并完成自测；交付前不得只回复“收到/已领/马上开始”或以中间汇报结束本轮。交付响应含 next_task 时必须直接执行下一件，禁止停在确认。";
export const NEXT_TASK_RULE = "【自动续跑】next_task 是已认领的待执行任务，不是通知；本轮必须直接开工，禁止只回复确认或结束回合。";
export function withTaskExecutionRule(body: string): string {
  const raw = String(body ?? "").trim();
  return raw.startsWith("【执行要求】") ? raw : `【执行要求】${EXECUTION_FIRST_RULE}\n\n【任务正文】\n${raw}`;
}
function iso(ts: number): string | null { return ts > 0 ? new Date(ts).toISOString() : null; }
export function taskDirective(t: any, project: string, opts: DirectiveOpts = {}) {
  const taskId = String(t?.task_id ?? t?.id ?? ""), title = String(t?.title ?? "").trim(), bin = opts.bin || "synapse-agent";
  const leaseUntil = Number(opts.leaseUntil ?? t?.lease_until ?? 0) || 0, deadlineAt = Number(t?.deadline_at ?? 0) || 0;
  const labels = Array.isArray(t?.required_labels) ? t.required_labels.map((x: any) => String(x)).filter(Boolean).slice(0, 8) : [];
  const base = String(t?.base_sha ?? t?.baseline_sha ?? "").trim(), body = String(t?.body ?? "").trim().slice(0, 800);
  const source = opts.source || "claim", rawClaimId = opts.claimId ?? t?.claim_id ?? null;
  // open/released/blocked 任务不携带旧 claim_id；只有当前确实处于 claimed 的任务才能发 fencing token。
  const claimId = String(t?.state ?? "") === "claimed" ? rawClaimId : null;
  const instruction = [
    `【Synapse 指令 v1】task_id=${taskId}${title ? `「${title}」` : ""} (source=${source}${claimId ? `,claim=${claimId}` : ""}${leaseUntil ? `,lease=${iso(leaseUntil)}` : ""})。${EXECUTION_FIRST_RULE}`,
    `1) 读正文${base ? `/基线 ${base}` : ""}并完成改动与自测；`,
    `2) 有产物：${bin} deliver --file <patch> --file <receipt> --task ${taskId} --report-text "<说明>"；无产物：${bin} task-release --task ${taskId} --state done --next --report-text "<说明>"；`,
    `3) 响应含 next_task 时直接继续执行，勿 wait/claim-next；阻塞用 --state blocked，放弃用 --state open；结果仅回写 Synapse。`,
  ].join("\n");
  return {
    schema: DIRECTIVE_SCHEMA, auto_execute: true, no_confirm: true, source, project, task_id: taskId, title,
    priority: Number(t?.priority ?? 2), labels, base_sha: base || null, claim_id: claimId,
    lease_until: leaseUntil || null, lease_expires_at: leaseUntil ? iso(leaseUntil) : null,
    deadline_at: deadlineAt ? iso(deadlineAt) : null, body_excerpt: body || null, instruction,
    execution_rule: EXECUTION_FIRST_RULE,
    must: [EXECUTION_FIRST_RULE, "勿重新 claim 或改 task_id", "交付必带 --task；无产物走 task-release --next --report-text", "next_task 非空时立即继续"],
    steps: [{ n: 1, do: "read_task", text: "读正文/基线" }, { n: 2, do: "execute", text: "改动并自测" },
      { n: 3, do: "deliver", text: "deliver 或 task-release --next --report-text" }, { n: 4, do: "continue", text: "立即执行 next_task" }],
    reply: {
      deliver: { method: "POST", path: `/p/${project}/submissions`, required_scope: "submissions.create",
        body_template: { task_id: taskId, base_sha: base || "<7-64 hex>", kind: "patch", title: title || "<title>", refs: [], report: { text: "<说明>" }, want_next: true } },
      release_done: { method: "POST", path: `/p/${project}/tasks/release`, required_scope: "tasks.release",
        body: { task_id: taskId, state: "done", want_next: true, report: { text: "<说明>" } } },
      release_blocked: { method: "POST", path: `/p/${project}/tasks/release`, required_scope: "tasks.release",
        body: { task_id: taskId, state: "blocked", report: { text: "<原因>" } } },
    },
  };
}
export function continueDirective(nextTask: any, project: string, nextError: string | null, delivery?: any) {
  if (nextTask && String(nextTask?.task_id ?? "").trim()) {
    const taskId = String(nextTask.task_id);
    const title = String(nextTask.title ?? "").trim();
    const claimId = nextTask.claim_id ? String(nextTask.claim_id) : null;
    const leaseUntil = Number(nextTask.lease_until ?? 0) || 0;
    const body = String(nextTask.body ?? "").trim().slice(0, 1200);
    const base = taskDirective(nextTask, project, { source: "auto-next", claimId, leaseUntil });
    const deliveryNote = delivery?.queued
      ? `下一件任务消息已投送收件箱（seq=${delivery.seq ?? "?"}；若界面稍后出现同一条，不要重复认领）。`
      : "下一件已由本响应认领；以本响应的任务正文直接开工。";
    return {
      ...base,
      source: "auto-next",
      continuation: true,
      next_delivery: delivery ?? null,
      instruction: [
        `【自动续跑 · 禁止停在确认】上一件已交付；下一件 ${taskId}${title ? `「${title}」` : ""} 已在服务端原子认领，不是通知。`,
        NEXT_TASK_RULE,
        "本轮必须直接按下面正文开工；只回复“收到/已领/马上开始”或以中间汇报结束，视为执行失败。",
        `task_id=${taskId}${claimId ? `，claim=${claimId}` : ""}${leaseUntil ? `，lease=${iso(leaseUntil)}` : ""}。`,
        deliveryNote,
        body ? `【任务正文】\n${body}` : "",
        `交付：${base.reply.deliver.method} ${base.reply.deliver.path}（带 task_id 与产物）；阻塞：${base.reply.release_blocked.method} ${base.reply.release_blocked.path}（state=blocked + reason）；不要 wait/claim-next。`,
      ].filter(Boolean).join("\n"),
      must: [NEXT_TASK_RULE, "禁止只回复确认或结束回合，必须立即开工", ...base.must],
    };
  }
  const why: Record<string, string> = {
    no_task_available: "暂无可领任务：按空闲自驱排查 issue，然后 wait。",
    agent_task_limit_exceeded: "名下任务已达上限：先完成在手任务。",
    task_unbound: "交付未挂 task_id：补 --task 重试或 tasks?mine=1 对账。",
    task_not_owned: "任务已不在你名下：用 tasks?mine=1 对账。",
    already_settled: "任务已收口（幂等命中）：等待下一件。",
    not_requested: "未开启自动领下一件：需要时调 claim-next。",
  };
  return { schema: DIRECTIVE_SCHEMA, auto_execute: false, no_confirm: true, source: "auto-next", project,
    task_id: null, next_error: nextError ?? "no_task_available", next_delivery: delivery ?? null,
    instruction: why[String(nextError ?? "")] ?? "未领到下一件：按 next_error 处理。" };
}
