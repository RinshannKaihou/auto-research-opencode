/**
 * Persistent research status panel (sidebar) and composer status line inside research sessions.
 * Renders nothing for sessions outside a research project.
 */
import type { Context } from "@opencode/plugin/tui/context"
import { Show, createSignal, type Accessor, type Setter } from "solid-js"
import { ResearchRpc } from "../../rpc"
import type { SessionStatusView } from "../core/types"
import { pauseReasonLabel, roleLabel, runStateLabel } from "../runtime/commands"

export interface SessionStatusStore {
  state(sessionID: string): Accessor<SessionStatusView | null>
  refresh(sessionID: string): void
  dispose(): void
}

export function createSessionStatus(context: Context): SessionStatusStore {
  const rpc = context.client.rpc(ResearchRpc)
  const location = () => context.location ?? context.data.location.default()
  const states = new Map<string, [Accessor<SessionStatusView | null>, Setter<SessionStatusView | null>]>()

  async function load(sessionID: string) {
    try {
      const value = (await rpc.session({ sessionID }, { location: location() })) as SessionStatusView & { error?: string }
      states.get(sessionID)?.[1](value && !value.error ? value : null)
    } catch {
      // Keep last known state on transient failure.
    }
  }

  const stop = rpc.events.on("changed", () => {
    for (const sid of states.keys()) void load(sid)
  })

  return {
    state(sessionID) {
      if (!states.has(sessionID)) {
        states.set(sessionID, createSignal<SessionStatusView | null>(null))
        void load(sessionID)
      }
      return states.get(sessionID)![0]
    },
    refresh(sessionID) {
      if (states.has(sessionID)) void load(sessionID)
    },
    dispose: stop,
  }
}

function activityText(s: SessionStatusView): string {
  if (s.runState !== "running") return runStateLabel(s.runState)
  if (s.pauseReason) return pauseReasonLabel(s.pauseReason)
  return "自主推进中"
}

function workText(s: SessionStatusView): string {
  if (s.role === "node") return `负责节点 ${s.nodeId ?? "?"}`
  if (s.role === "specialist") return `节点 ${s.nodeId ?? "?"} 的专家（只读）`
  const t = s.tasks ?? { running: 0, queued: 0, finished: 0 }
  return `任务：运行 ${t.running} · 排队 ${t.queued} · 完成 ${t.finished}`
}

export function ResearchSidebar(props: { context: Context; state: () => SessionStatusView | null }) {
  const theme = props.context.theme
  const warn = (s: SessionStatusView) => Boolean(s.pauseReason && s.pauseReason !== "wait") || Boolean(s.counts?.challenged)
  return (
    <Show when={props.state()?.associated ? props.state() : null}>
      {(s) => (
        <box flexDirection="column" marginTop={1}>
          <text fg={theme.text.base}>Research</text>
          <text fg={theme.text.muted}>{roleLabel(s().role)}</text>
          <text fg={warn(s()) ? theme.text.feedback.warning.base : theme.text.muted}>{activityText(s())}</text>
          <text fg={theme.text.muted}>{workText(s())}</text>
          <Show when={s().pendingQuestion}>
            <text fg={theme.text.feedback.warning.base}>{`待回复：${s().pendingQuestion}`}</text>
          </Show>
          <Show when={s().warning}>
            <text fg={theme.text.feedback.warning.base}>{s().warning}</text>
          </Show>
          <text fg={theme.text.muted}>
            {`节点 ${s().counts?.nodes ?? 0} · 发布 ${s().counts?.publications ?? 0} · 知识 ${s().counts?.knowledge ?? 0}`}
          </text>
          <Show when={(s().counts?.challenged ?? 0) > 0}>
            <text fg={theme.text.feedback.error.base}>{`未决异议：${s().counts?.challenged}`}</text>
          </Show>
          <text fg={theme.text.muted} marginTop={1}>
            /research 看板
          </text>
          <text fg={theme.text.muted}>{s().runState === "running" ? "/research pause 暂停" : "/research auto 继续"}</text>
        </box>
      )}
    </Show>
  )
}

export function ResearchComposerLine(props: { context: Context; state: () => SessionStatusView | null }) {
  const theme = props.context.theme
  return (
    <Show when={props.state()?.associated ? props.state() : null}>
      {(s) => (
        <text fg={theme.text.muted} wrapMode="none" paddingLeft={1}>
          {`Research · ${roleLabel(s().role)} · ${activityText(s())} · ${workText(s())} · /research`}
        </text>
      )}
    </Show>
  )
}
