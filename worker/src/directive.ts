// synapse.directive.v1：随任务一起下发的“执行指令”。
//
// 背景：0.5.14 起交付会顺带领回下一件，节点手里已经有完整 next_task，
// 但不少 agent 把它当成“待处理消息”，停下来等人工确认，或者回 IDLE 再等一轮。
// 服务端因此不能只给数据，还要给“现在就做”的指令：一段可直接喂给模型的
// 自然语言 + 机器可读的执行开关，让节点收到即开工，不需要任何额外往返。

export interface DirectiveOpts {
  source?: string;          // claim | claim-next | auto-next | dispatch | release | fail
  claimId?: string | null;
  leaseUntil?: number | null;
  bin?: string;             // CLI 名，默认 synapse-agent
}

export const DIRECTIVE_SCHEMA = "synapse.directive.v1";

/** 任务消息必须自带的执行顺序；提示词与消息正文共用同一句，避免只改一边。 */
export const EXECUTION_FIRST_RULE =
  "收到任务先执行，执行完成后再汇报和执行下一个任务。不要只回复“收到”、确认或进度就结束本轮；汇报完成后立即处理 next_task。";

/** 在任务消息正文前加执行要求；已加过的不重复加，保证重派/重试幂等。 */
export function withTaskExecutionRule(body: string): string {
  const raw = String(body ?? "").trim();
  if (raw.startsWith("【执行要求】")) return raw;
  return `【执行要求】${EXECUTION_FIRST_RULE}\n\n【任务正文】\n${raw}`;
}

function iso(ts: number): string | null {
  return ts > 0 ? new Date(ts).toISOString() : null;
}

/**
 * 生成执行指令。不修改任务本身，只作为响应/事件的附加字段，
 * 因此旧客户端忽略该字段时行为不变。
 */
export function taskDirective(t: any, project: string, opts: DirectiveOpts = {}) {
  const taskId = String(t?.task_id ?? t?.id ?? "");
  const title = String(t?.title ?? "").trim();
  const bin = opts.bin || "synapse-agent";
  const leaseUntil = Number(opts.leaseUntil ?? t?.lease_until ?? 0) || 0;
  const deadlineAt = Number(t?.deadline_at ?? 0) || 0;
  const labels = Array.isArray(t?.required_labels)
    ? t.required_labels.map((x: any) => String(x)).filter(Boolean).slice(0, 8)
    : [];
  const base = String(t?.base_sha ?? t?.baseline_sha ?? "").trim();
  const body = String(t?.body ?? "").trim().slice(0, 800);
  const source = opts.source || "claim";
  const claimId = opts.claimId ?? t?.claim_id ?? null;

  const instruction = [
    `【Synapse 任务执行指令 v1】task_id=${taskId}${title ? ` 标题「${title}」` : ""}，已在你的名下（source=${source}${claimId ? `，claim=${claimId}` : ""}${leaseUntil ? `，租约有效至 ${iso(leaseUntil)}` : ""}）。`,
    `收到任务先执行，执行完成后再汇报和执行下一个任务。现在立即开始执行这一件，不要只回复确认或进度、不要等待人工确认、不要询问是否开工、不要回 IDLE、不要重新 claim 或换 task_id。`,
    `1) 读任务正文${base ? `与基线 ${base}` : "与基线"}，在工作区完成改动并自测；`,
    `2) 有产物：${bin} deliver --file <补丁> --file <回执> --task ${taskId} --report-text "<完成说明>"（交付、上报、释放旧单、领下一件一次完成）；`,
    `   无产物：${bin} task-release --task ${taskId} --state done --next --report-text "<完成说明>"；`,
    "3) 响应里 next_task 非空＝你已经在同一次调用里拿到下一件，立刻按它的 directive 开始执行，不要再 wait / claim-next；",
    `4) 干不了：${bin} task-release --task ${taskId} --state blocked --report-text "<原因>"；放弃：--state open --report-text "<原因>"。`,
    "硬约束：交付必须挂 --task；同一 submission_id 重试是幂等的；任务正文、进度、结果只回写 Synapse，不要用 publish/send。",
  ].join("\n");

  return {
    schema: DIRECTIVE_SCHEMA,
    // 机器可读：true = 收到即执行，不需要任何人工确认环节
    auto_execute: true,
    no_confirm: true,
    source,
    project,
    task_id: taskId,
    title,
    priority: Number(t?.priority ?? 2),
    labels,
    base_sha: base || null,
    claim_id: claimId,
    lease_until: leaseUntil || null,
    lease_expires_at: leaseUntil ? iso(leaseUntil) : null,
    deadline_at: deadlineAt ? iso(deadlineAt) : null,
    body_excerpt: body || null,
    instruction,
    execution_rule: EXECUTION_FIRST_RULE,
    must: [
      "收到任务先执行，执行完成后再汇报和执行下一个任务",
      "不要只回复确认/进度；回复不结束任务，执行并交付才算完成",
      "收到即执行，不等待确认、不询问是否开工",
      "不要重新 claim，也不要改 task_id",
      "交付必须带 --task；无产物走 task-release --next --report-text",
      "next_task 非空时直接接着干，不要回 IDLE 或另发 claim-next",
    ],
    steps: [
      { n: 1, do: "read_task", text: "读任务正文/基线，确认验收标准" },
      { n: 2, do: "execute", text: "在工作区完成改动并自测" },
      { n: 3, do: "deliver", text: "deliver --task ... --report-text（或 task-release --next --report-text）" },
      { n: 4, do: "continue", text: "完成并汇报后立即执行 next_task" },
    ],
    reply: {
      deliver: {
        method: "POST",
        path: `/p/${project}/submissions`,
        required_scope: "submissions.create",
        body_template: {
          task_id: taskId, base_sha: base || "<7-64 hex>", kind: "patch",
          title: title || "<title>", refs: [], report: { text: "<完成说明>" }, want_next: true,
        },
      },
      release_done: {
        method: "POST",
        path: `/p/${project}/tasks/release`,
        required_scope: "tasks.release",
        body: { task_id: taskId, state: "done", want_next: true, report: { text: "<完成说明>" } },
      },
      release_blocked: {
        method: "POST",
        path: `/p/${project}/tasks/release`,
        required_scope: "tasks.release",
        body: { task_id: taskId, state: "blocked", report: { text: "<原因>" } },
      },
    },
  };
}

/** 交付/释放成功后的一句话指令：告诉节点“这单已收口，按 next_directive 继续”。 */
export function continueDirective(nextTask: any, project: string, nextError: string | null) {
  if (nextTask && String(nextTask?.task_id ?? "").trim()) {
    return {
      schema: DIRECTIVE_SCHEMA,
      auto_execute: true,
      no_confirm: true,
      source: "auto-next",
      project,
      task_id: String(nextTask.task_id),
      instruction: `当前任务已交付并释放。下一件 ${nextTask.task_id}${nextTask.title ? `「${nextTask.title}」` : ""} 已在同一次调用里认领给你。收到任务先执行，执行完成后再汇报和执行下一个任务；不要只回复确认/进度，不要询问用户是否开始、不要 wait、不要 claim-next。`,
    };
  }
  const why: Record<string, string> = {
    no_task_available: "当前没有可领任务：按空闲自驱找 issue/排查，然后 wait。",
    agent_task_limit_exceeded: "名下任务已达上限：先完成在手的，不要重试领取。",
    task_unbound: "交付没挂上 task_id：补 --task 后重试，或用 tasks?mine=1 对账。",
    task_not_owned: "该任务已不在你名下：不要再对它 release，按 tasks?mine=1 重新对账。",
    already_settled: "任务已经收口过（重试命中）：直接等下一件，不要重复交付。",
    not_requested: "本次未开启自动领下一件：需要时用 claim-next。",
  };
  return {
    schema: DIRECTIVE_SCHEMA,
    auto_execute: false,
    no_confirm: true,
    source: "auto-next",
    project,
    task_id: null,
    next_error: nextError ?? "no_task_available",
    instruction: why[String(nextError ?? "")] ?? "本次没有领到下一件：按 next_error 处理，不要空转。",
  };
}
