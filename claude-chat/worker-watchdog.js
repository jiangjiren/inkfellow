/**
 * ══════════════════════════════════════════════════════════════════════
 * WorkerWatchdog —— 后台 Worker 外部看门狗
 * ══════════════════════════════════════════════════════════════════════
 *
 * 桌面端主会话与后台并发 Worker 都支持超长 AI 任务（数小时均属正常），因此默认
 * 不再以「几分钟无新事件」猜它卡住。看门狗只盯真正确定性的异常：
 *   1. 工具连续报错死循环（error_loop）
 *   2. 越界修改工单范围外的文件（scope_violation）
 *   3. 底层执行器会话意外退出/失联却未正常结算（worker_lost，需提供 isWorkerAlive）
 * 若显式传入 stallTimeoutMs > 0，也会跳过正在运行长耗时工具的工单。
 */

import { isPathWithinScope, scopedWriteTarget } from "./write-scope-lock.js";

export const READ_ONLY_TOOLS = ["Read", "Glob", "Grep", "AskUserQuestion", "WebSearch", "WebFetch"];
export const WORKER_TOOLS = [...READ_ONLY_TOOLS, "Write", "Edit", "NotebookEdit"];

export function workerAllowedTools(ticket) {
  return ticket?.mandate?.allowBash === true ? [...WORKER_TOOLS, "Bash"] : WORKER_TOOLS;
}

export function workerToolDecision(
  ticket,
  toolName,
  input,
  vault,
  pinned = ticket.mandate.canonicalScopes,
  { allowOutsideVault = false } = {},
) {
  if (READ_ONLY_TOOLS.includes(toolName)) return {};
  if (toolName === "Bash") {
    return ticket?.mandate?.allowBash === true
      ? {}
      : { reason: "当前工单未开启命令行（allowBash）权限" };
  }
  if (ticket?.mandate?.allowExternalAction === true
    && typeof toolName === "string"
    && toolName.startsWith("mcp__")
    && !toolName.startsWith("mcp__orchestrator__")) {
    return {};
  }
  if (!WORKER_TOOLS.includes(toolName)) return { reason: "工单运行器未授权此工具" };
  const key = toolName === "NotebookEdit" ? "notebook_path" : "file_path";
  const target = input?.[key];
  if (typeof target !== "string" || !target.trim()) return { reason: "工单写入操作缺少目标文件" };
  const cwd = ticket.execution.cwd || vault;
  const effectiveScope = Array.isArray(pinned) && pinned.length > 0
    ? pinned
    : (ticket.mandate.writeScope || []);
  const path = scopedWriteTarget(target, effectiveScope, cwd, vault, {
    canonical: Array.isArray(pinned) && pinned.length > 0,
    allowOutsideVault,
  });
  return path ? { input: { ...input, [key]: path } } : { reason: `已拦截工单范围之外的写入：${target}` };
}

export function workerToolEvents(event) {
  const blocks = event.type === "assistant" || event.type === "user"
    ? (event.message?.content ?? event.content ?? [])
    : [event];
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap(block => {
    if (["tool_use", "server_tool_use", "mcp_tool_use"].includes(block?.type)) {
      return [{ phase: "start", id: block.id, name: block.name, input: block.input }];
    }
    const raw = block?.raw;
    if (["command_execution", "mcp_tool_call", "web_search", "file_change"].includes(raw?.type) && raw.id) {
      return [{
        phase: "result", id: raw.id,
        name: raw.type === "file_change" ? "apply_patch" : raw.type === "command_execution" ? "Bash" : raw.tool || raw.type,
        isError: raw.status === "failed" || raw.status === "declined" || Boolean(raw.error)
          || raw.result?.isError === true || (Number.isInteger(raw.exit_code ?? raw.exitCode) && (raw.exit_code ?? raw.exitCode) !== 0),
        input: raw.type === "file_change" ? { changes: raw.changes } : undefined,
      }];
    }
    if (block?.type === "tool_result" || block?.type === "mcp_tool_result") {
      return [{
        phase: "result", id: block.tool_use_id,
        isError: block.is_error === true || raw?.tool_info?.is_error === true || Boolean(raw?.tool_info?.error),
      }];
    }
    return [];
  });
}

export class WorkerWatchdog {
  constructor({
    ticketStore,
    onFlag,
    intervalMs = 30_000,
    stallTimeoutMs = 0,
    maxConsecutiveErrors = 4,
    livenessGraceMs = 60_000,
    now = () => Date.now(),
    activityAt = ticket => ticket.execution?.lastActivityAt,
    isWorkerAlive = null,
    hasActiveTools = null,
  } = {}) {
    if (!ticketStore) throw new TypeError("ticketStore is required");
    if (typeof onFlag !== "function") throw new TypeError("onFlag is required");
    this.ticketStore = ticketStore;
    this.onFlag = onFlag;
    this.intervalMs = intervalMs;
    this.stallTimeoutMs = Number(stallTimeoutMs) > 0 ? Number(stallTimeoutMs) : 0;
    this.maxConsecutiveErrors = maxConsecutiveErrors;
    this.livenessGraceMs = Math.max(0, Number(livenessGraceMs) || 0);
    this.now = now;
    this.activityAt = activityAt;
    this.isWorkerAlive = typeof isWorkerAlive === "function" ? isWorkerAlive : null;
    this.hasActiveTools = typeof hasActiveTools === "function" ? hasActiveTools : null;
    this._timer = null;
    this._flagged = new Set(); // ticketId:attempt 防止同一轮重复告警
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      try { this.checkOnce(); } catch { /* 巡检异常不崩主进程 */ }
    }, this.intervalMs);
    this._timer.unref?.();
  }

  stop() {
    if (!this._timer) return;
    clearInterval(this._timer);
    this._timer = null;
  }

  clearFlag(ticketId, attempt = null) {
    if (attempt != null) {
      this._flagged.delete(`${ticketId}:${attempt}`);
      return;
    }
    for (const key of [...this._flagged]) {
      if (key.startsWith(`${ticketId}:`)) this._flagged.delete(key);
    }
  }

  /** 即时校验工具写操作是否越界（超出 Ticket 声明的 writeScope）。 */
  checkWriteTool(ticket, toolName, input, cwd = "") {
    if (!ticket || !["Write", "Edit", "NotebookEdit"].includes(toolName)) return null;
    const writeScope = ticket.mandate?.writeScope || [];
    const targetPath = input?.file_path || input?.path || input?.notebook_path || "";
    if (!targetPath) return null;
    if (isPathWithinScope(targetPath, writeScope, cwd)) return null;
    const reason = `尝试修改工单范围之外的文件（${targetPath}，允许范围：${writeScope.join(", ")}）`;
    this._trigger(ticket, reason, { kind: "scope_violation", targetPath });
    return reason;
  }

  /** 单次全量巡检（也方便单测直接同步调用）。 */
  checkOnce() {
    const running = this.ticketStore.list({ status: ["running", "needs_attention"], limit: Infinity });
    const current = this.now();
    const flagged = [];
    for (const ticket of running) {
      const attempt = ticket.execution?.attempt ?? 0;
      const flagKey = `${ticket.id}:${attempt}`;
      if (this._flagged.has(flagKey)) continue;

      const consecutiveErrors = ticket.execution?.consecutiveErrors ?? 0;
      if (consecutiveErrors >= this.maxConsecutiveErrors) {
        const reason = `后台任务连续 ${consecutiveErrors} 次工具执行报错，可能陷入重试循环，请进入现场检查或中止。`;
        this._trigger(ticket, reason, { kind: "error_loop", consecutiveErrors });
        flagged.push({ ticketId: ticket.id, reason });
        continue;
      }

      const lastActivity = Number(this.activityAt(ticket) || 0);
      if (this.isWorkerAlive && ticket.status === "running") {
        const startedAt = Date.parse(ticket.execution?.startedAt || "") || lastActivity;
        if (startedAt > 0 && current - startedAt >= this.livenessGraceMs && !this.isWorkerAlive(ticket)) {
          const reason = "后台执行器已意外退出或失去连接，请进入现场查看已有进度或重试。";
          this._trigger(ticket, reason, { kind: "worker_lost" });
          flagged.push({ ticketId: ticket.id, reason });
          continue;
        }
      }

      if (this.stallTimeoutMs > 0 && lastActivity > 0 && current - lastActivity >= this.stallTimeoutMs) {
        if (this.hasActiveTools?.(ticket)) continue;
        const mins = Math.max(1, Math.round((current - lastActivity) / 60_000));
        const reason = `后台任务已超过 ${mins} 分钟无新进展，可能卡住，建议进入现场查看或中止。`;
        this._trigger(ticket, reason, { kind: "stalled", silentMs: current - lastActivity });
        flagged.push({ ticketId: ticket.id, reason });
      }
    }
    return flagged;
  }

  _trigger(ticket, reason, meta = {}) {
    const attempt = ticket.execution?.attempt ?? 0;
    const flagKey = `${ticket.id}:${attempt}`;
    if (this._flagged.has(flagKey)) return;
    this._flagged.add(flagKey);
    try {
      this.onFlag(ticket, reason, meta);
    } catch { /* 回调异常不阻塞其他工单巡检 */ }
  }
}
