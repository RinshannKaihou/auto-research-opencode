/**
 * Shared OpenTUI theme helpers and small primitives for the 3-view board.
 * Kept as `.tsx` intentionally: OpenCode rewrites value imports of `@opentui/core`
 * to its host OpenTUI runtime only inside JSX-compiled `.tsx` files.
 */
import type { Context } from "@opencode/plugin/tui/context"
import { RGBA, SyntaxStyle, TextAttributes, type StyleDefinitionInput } from "@opentui/core"
import { For, Show, type JSX } from "solid-js"

export function boardColors(context: Context) {
  const theme = context.theme
  const dark = context.themeMode !== "light"
  const tone = (scale: unknown, step: number) => (scale as Record<number, RGBA>)[dark ? step : 1000 - step]!
  const fb = theme.text.feedback
  return {
    base: theme.text.base,
    muted: theme.text.muted,
    bg: theme.background.base,
    rail: theme.border.base,
    band: tone(theme.hue.accent, 800),
    marker: tone(theme.hue.accent, 300),
    tab: tone(theme.hue.accent, 600),
    link: tone(theme.hue.interactive, 200),
    info: fb.info.base,
    success: fb.success.base,
    warning: fb.warning.base,
    error: fb.error.base,
  }
}

export function statusGlyph(status: string): { glyph: string; tone: "muted" | "info" | "success" | "warning" | "error" } {
  switch (status) {
    case "running":
    case "starting":
      return { glyph: "●", tone: "info" }
    case "queued":
      return { glyph: "◌", tone: "info" }
    case "done":
    case "completed":
    case "answered":
      return { glyph: "✓", tone: "success" }
    case "failed":
    case "unresolved":
    case "challenged":
      return { glyph: "✗", tone: "error" }
    case "blocked":
    case "paused":
    case "partial":
    case "incomplete":
    case "unverified":
      return { glyph: "!", tone: "warning" }
    default:
      return { glyph: "○", tone: "muted" }
  }
}

type StyleFactory = { fromStyles(styles: Record<string, StyleDefinitionInput>, owner?: unknown): SyntaxStyle }

export function markdownStyle(context: Context): SyntaxStyle {
  const theme = context.theme
  const owner = (context.renderer as unknown as { nativeScene?: unknown }).nativeScene
  const heading = { fg: theme.markdown.heading, bold: true }
  const headings = Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`markup.heading.${n}`, heading]))
  return (SyntaxStyle as unknown as StyleFactory).fromStyles(
    {
      default: { fg: theme.markdown.text },
      conceal: { fg: theme.text.muted },
      "markup.heading": heading,
      ...headings,
      "markup.raw.block": { fg: theme.markdown.codeBlock },
      "markup.list.checked": { fg: theme.markdown.listItem },
      "markup.list.unchecked": { fg: theme.markdown.listItem },
      "markup.strong": { fg: theme.markdown.strong, bold: true },
      "markup.italic": { fg: theme.markdown.emphasis, italic: true },
      "markup.raw": { fg: theme.markdown.code },
      "markup.quote": { fg: theme.markdown.blockQuote, italic: true },
      "markup.list": { fg: theme.markdown.listItem },
      "markup.link": { fg: theme.markdown.link, underline: true },
      "markup.link.label": { fg: theme.markdown.linkText },
      "markup.link.url": { fg: theme.markdown.link, underline: true },
    },
    owner,
  )
}

export function Section(props: { context: Context; title: string; count?: number | string; children: JSX.Element }) {
  const c = boardColors(props.context)
  return (
    <box flexDirection="column" marginTop={1}>
      <text wrapMode="none">
        <span style={{ fg: c.base, attributes: TextAttributes.BOLD }}>{props.title}</span>
        <span style={{ fg: c.muted }}>{props.count !== undefined ? `  ${props.count}` : ""}</span>
      </text>
      <box flexDirection="column" paddingLeft={2}>
        {props.children}
      </box>
    </box>
  )
}

export function Row(props: { context: Context; id: string; selected: boolean; children: JSX.Element }) {
  const c = boardColors(props.context)
  return (
    <box id={props.id} backgroundColor={props.selected ? c.band : undefined}>
      <text wrapMode="none">
        <span style={{ fg: c.marker }}>{props.selected ? "▌" : " "}</span>
        {props.children}
      </text>
    </box>
  )
}

export function Markdown(props: { style: SyntaxStyle; content: string }) {
  return <markdown content={props.content} syntaxStyle={props.style} conceal />
}

export function KeyHints(props: { context: Context; hints: [string, string][] }) {
  const c = boardColors(props.context)
  return (
    <text wrapMode="none" flexShrink={0}>
      <For each={props.hints}>
        {([key, label], i) => (
          <>
            <Show when={i() > 0}>
              <span style={{ fg: c.rail }}>{"  "}</span>
            </Show>
            <span style={{ fg: c.base, attributes: TextAttributes.BOLD }}>{key}</span>
            <span style={{ fg: c.muted }}>{` ${label}`}</span>
          </>
        )}
      </For>
    </text>
  )
}

export function shortClock(value: string | null | undefined): string {
  if (!value) return "进行中"
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return value
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function truncate(text: string, max: number): string {
  const chars = Array.from(text.replace(/\s+/g, " ").trim())
  return chars.length <= max ? chars.join("") : `${chars.slice(0, Math.max(1, max - 1)).join("")}…`
}
