export interface DirectiveOpts { source?: string; claimId?: string | null; leaseUntil?: number | null; bin?: string; }
export const DIRECTIVE_SCHEMA = "synapse.directive.v1";
export const EXECUTION_FIRST_RULE = "收到任务先执行，完成后再汇报并立刻处理 next_task；勿只回复确认或等待人工确认。";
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
  const source = opts.source || "claim", claimId = opts.claimId ?? t?.claim_id ?? null;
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
export function continueDirective(nextTask: any, project: string, nextError: string | null) {
  if (nextTask && String(nextTask?.task_id ?? "").trim()) {
    return {
      schema: DIRECTIVE_SCHEMA, auto_execute: true, no_confirm: true, source: "auto-next", project, task_id: String(nextTask.task_id),
      instruction: `已交付并自动认领下一件 ${nextTask.task_id}${nextTask.title ? `「${nextTask.title}」` : ""}。${EXECUTION_FIRST_RULE} 勿 wait/claim-next。`,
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
    task_id: null, next_error: nextError ?? "no_task_available", instruction: why[String(nextError ?? "")] ?? "未领到下一件：按 next_error 处理。" };
}
