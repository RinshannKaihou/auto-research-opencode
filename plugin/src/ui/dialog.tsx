/**
 * Scrollable read-only dialog for `/research` command messages.
 */
import type { Context } from "@opencode/plugin/tui/context"
import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createSignal, onMount } from "solid-js"

export function showText(context: Context, title: string, message: string): Promise<void> {
  return new Promise((resolve) => {
    context.ui.dialog.show(() => <TextDialog context={context} title={title} message={message} />, () => resolve())
  })
}

export function TextDialog(props: { context: Context; title: string; message: string }) {
  const theme = props.context.theme
  const dialog = props.context.ui.dialog
  const dimensions = useTerminalDimensions()
  let body: ScrollBoxRenderable | undefined
  const [textHeight, setTextHeight] = createSignal(props.message.split("\n").length)
  const room = () => Math.max(3, dimensions().height - Math.floor(dimensions().height / 4) - 7)

  onMount(() => dialog.set({ size: "large" }))
  props.context.keymap.layer(() => ({
    mode: "global",
    priority: 1,
    commands: [
      { bind: "return", run: () => dialog.clear() },
      { bind: "up", run: () => body?.scrollBy(-1) },
      { bind: "k", run: () => body?.scrollBy(-1) },
      { bind: "down", run: () => body?.scrollBy(1) },
      { bind: "j", run: () => body?.scrollBy(1) },
      { bind: "pageup", run: () => body?.scrollBy(-0.8, "viewport") },
      { bind: "pagedown", run: () => body?.scrollBy(0.8, "viewport") },
    ],
  }))

  return (
    <box flexDirection="column" paddingX={3} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
          {props.title}
        </text>
        <text fg={theme.text.muted} onMouseUp={() => dialog.clear()}>
          esc
        </text>
      </box>
      <scrollbox
        ref={(box: ScrollBoxRenderable) => {
          body = box
          box.content.on("resize", () => setTextHeight(box.content.height))
        }}
        height={Math.min(textHeight(), room())}
        scrollX={false}
        contentOptions={{ minHeight: 0 }}
        scrollbarOptions={{ visible: false }}
      >
        <text fg={theme.text.muted}>{props.message}</text>
      </scrollbox>
      <text fg={theme.text.muted}>↑↓ 滚动 · enter/esc 关闭</text>
    </box>
  )
}
