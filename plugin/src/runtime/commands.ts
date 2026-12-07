/**
 * Slash command parser and human-readable status formatting for `/research ...`.
 */
import type { Role, RunState } from "../core/types"

export type ParsedCommand =
  | { kind: "board" }
  | { kind: "error"; message: string }
  | { kind: "rpc"; action: string; args: Record<string, string | null>; confirm?: string }

export const USAGE = [
  "Auto Research 命令：",
  "  /research                          打开 3 视图只读看板（概览 / 节点 / 产物）",
  "  /research auto <研究目标>           建立并启动自主研究",
  "  /research auto --pause <研究目标>   仅建立项目暂不启动（适合先设预算）",
  "  /research auto [补充指令]           恢复已暂停的研究，或重开已停止/结项项目",
  "  /research pause                    软暂停：停止新轮次与新派发，当前轮自然收尾",
  "  /research stop                     停止研究并取消排队任务（需确认）",
  "  /research budget                   查看持久预算与已用量",
  "  /research budget <turns|nodes|seconds|cost> <正数|off> <原因>  修改预算上限",
  "  /research retry <节点或任务ID> <原因>  重新排队执行已结束或暂停的节点（需确认）",
  "  /research help                     显示本帮助",
].join("\n")

const STOP_CONFIRM = "停止自主研究？排队任务会被取消，运行中的会话会被请求中断；已有研究记录均会保留。"
const RETRY_CONFIRM = "重新执行该节点？将为其创建新的排队任务并保留历史记录。"

export function parseResearchCommand(raw: string | undefined): ParsedCommand {
  const input = (raw ?? "").trim()
  if (!input) return { kind: "board" }
  const [action = ""] = input.split(/\s+/)
  const tail = input.slice(action.length).trim()

  switch (action) {
    case "help":
    case "pause":
      return tail ? { kind: "error", message: `用法：/research ${action}` } : { kind: "rpc", action, args: {} }
    case "stop":
      return tail
        ? { kind: "error", message: "用法：/research stop" }
        : { kind: "rpc", action, args: {}, confirm: STOP_CONFIRM }
    case "auto": {
      if (/^--pause(?:\s|$)/.test(tail)) {
        const goal = tail.slice("--pause".length).trim()
        if (!goal) {
          return { kind: "error", message: "用法：/research auto --pause <研究目标>" }
        }
        return { kind: "rpc", action: "init", args: { goal } }
      }
      return { kind: "rpc", action: "auto", args: { goal: tail || null } }
    }
    case "budget": {
      if (!tail) return { kind: "rpc", action: "budget", args: {} }
      const match = /^(turns|nodes|seconds|cost)\s+(off|(?:0|[1-9]\d*)(?:\.\d+)?)\s+(.+)$/.exec(tail)
      if (!match) {
        return { kind: "error", message: "用法：/research budget <turns|nodes|seconds|cost> <正数|off> <原因>" }
      }
      const [, field, rawVal, reason] = match
      if (rawVal !== "off") {
        const num = Number(rawVal)
        if (!Number.isFinite(num) || num <= 0 || (field !== "cost" && !/^[1-9]\d*$/.test(rawVal!))) {
          return { kind: "error", message: "turns/nodes/seconds 须为正整数；cost 可为正小数" }
        }
      }
      return { kind: "rpc", action: "budget", args: { limit: field!, value: rawVal!, reason: reason! } }
    }
    case "retry": {
      const match = /^(\S+)\s+(.+)$/.exec(tail)
      if (!match) return { kind: "error", message: "用法：/research retry <节点或任务ID> <原因>" }
      return {
        kind: "rpc",
        action: "retry",
        args: { target_id: match[1]!, reason: match[2]! },
        confirm: RETRY_CONFIRM,
      }
    }
    default:
      return { kind: "error", message: `未知子命令：${action}\n\n${USAGE}` }
  }
}

export function roleLabel(role: Role | undefined): string {
  if (role === "main") return "主协调"
  if (role === "node") return "节点执行"
  if (role === "specialist") return "只读专家"
  return "未登记"
}

export function runStateLabel(state: RunState | string | undefined): string {
  switch (state) {
    case "idle":
      return "已建项（未启动）"
    case "running":
      return "运行中"
    case "paused":
      return "已暂停"
    case "stopped":
      return "已停止"
    case "concluded":
      return "已结项"
    default:
      return state ?? "未知"
  }
}

export function pauseReasonLabel(reason: string | null | undefined): string {
  switch (reason) {
    case "wait":
      return "等待节点结果"
    case "awaiting_user":
      return "等待用户回复"
    case "user_pause":
      return "用户已暂停"
    case "user_interrupt":
      return "用户中断了本轮"
    case "no_progress":
      return "连续几轮无研究进展"
    case "error_limit":
      return "连续出错已暂停"
    case "budget_exhausted":
      return "预算已到限"
    case "host_restarted":
      return "宿主重启后安全暂停"
    case "finished":
      return "本轮工作已结束"
    case "fault":
      return "执行故障已暂停"
    default:
      return reason ?? "已暂停"
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
