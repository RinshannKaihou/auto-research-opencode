/**
 * Full-screen read-only 3-tab Research Board (`1 概览 / 2 节点 / 3 产物`)
 * with integrated full-screen Markdown reader for frozen artifacts.
 */
import type { Context } from "@opencode/plugin/tui/context"
import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { For, Match, Show, Switch, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { ResearchRpc } from "../../../rpc"
import type { BoardNodesView, BoardOutputsView, BoardOverview } from "../../core/types"
import { errorText } from "../../runtime/commands"
import { KeyHints, Markdown, boardColors, markdownStyle } from "../theme"
import { NodesTab } from "./Nodes"
import { OutputsTab } from "./Outputs"
import { OverviewTab } from "./Overview"
import {
  buildNodeDagView,
  displayRowForItem,
  flattenOutputItems,
  loadMoreReader,
  loadReaderDocument,
  type ReaderDoc,
  type ReaderSibling,
} from "./model"

type BoardTab = "overview" | "nodes" | "outputs"
const TAB_ITEMS: { id: BoardTab; key: string; label: string }[] = [
  { id: "overview", key: "1", label: "概览" },
  { id: "nodes", key: "2", label: "节点" },
  { id: "outputs", key: "3", label: "产物" },
]

export function ResearchBoard(props: {
  context: Context
  sessionID?: string
  onClose(): void
  openSession?(sessionID: string): void
}) {
  const c = boardColors(props.context)
  const markdown = markdownStyle(props.context)
  onCleanup(() => markdown.destroy())

  const rpc = props.context.client.rpc(ResearchRpc)
  const location = () => props.context.location ?? props.context.data.location.default()
  const dimensions = useTerminalDimensions()

  const [tab, setTab] = createSignal<BoardTab>("overview")
  const [outSubtab, setOutSubtab] = createSignal<"materials" | "knowledge">("materials")
  const [overview, setOverview] = createSignal<BoardOverview | null>(null)
  const [nodesView, setNodesView] = createSignal<BoardNodesView>({ nodes: [], mainSessionId: null })
  const [outputsView, setOutputsView] = createSignal<BoardOutputsView>({ publications: [], knowledge: [] })
  const [selected, setSelected] = createSignal(0)
  const [reader, setReader] = createSignal<ReaderDoc | null>(null)
  const [error, setError] = createSignal("")

  let listBox: ScrollBoxRenderable | undefined
  let readerBox: ScrollBoxRenderable | undefined
  let readerSeq = 0

  const nodeDag = createMemo(() => buildNodeDagView(nodesView()))
  const nodeItems = createMemo(() => nodeDag().items)
  const outputItems = createMemo(() => flattenOutputItems(outputsView(), outSubtab()))
  const listWidth = () => Math.max(28, Math.floor((dimensions().width - 6) * 0.45))

  async function rpcBoard(view: string, fields: Record<string, unknown> = {}): Promise<any> {
    const res: any = await rpc.board(
      { view, sessionID: props.sessionID, directory: location().directory, fields },
      { location: location() },
    )
    if (res && typeof res.error === "string") throw new Error(res.error)
    return res
  }

  async function refresh(): Promise<void> {
    try {
      setError("")
      const current = tab()
      if (current === "overview") setOverview(await rpcBoard("overview"))
      else if (current === "nodes") setNodesView(await rpcBoard("nodes"))
      else setOutputsView(await rpcBoard("outputs"))
    } catch (err) {
      setError(errorText(err))
    }
  }

  const fetchReaderSlice = (ref: string, offset: number, limit: number) => rpcBoard("read", { ref, offset, limit })

  function closeReader(): void {
    readerSeq++
    setReader(null)
  }

  async function openRef(ref: string, title?: string, siblings: ReaderSibling[] = [], siblingIndex = 0): Promise<void> {
    const seq = ++readerSeq
    try {
      setError("")
      const doc = await loadReaderDocument(fetchReaderSlice, ref, title, siblings, siblingIndex)
      if (seq !== readerSeq) return
      setReader(doc)
    } catch (err) {
      if (seq !== readerSeq) return
      setError(errorText(err))
    }
  }

  async function loadMore(): Promise<void> {
    const cur = reader()
    if (!cur || cur.nextOffset === null) return
    const seq = ++readerSeq
    try {
      setError("")
      const next = await loadMoreReader(fetchReaderSlice, cur)
      if (seq !== readerSeq) return
      setReader(next)
    } catch (err) {
      if (seq !== readerSeq) return
      setError(errorText(err))
    }
  }

  function switchSibling(delta: number): void {
    const cur = reader()
    if (!cur || cur.siblings.length <= 1) return
    const nextIdx = (cur.siblingIndex + delta + cur.siblings.length) % cur.siblings.length
    const next = cur.siblings[nextIdx]!
    void openRef(next.ref, next.title, cur.siblings, nextIdx)
  }

  function switchTab(next: BoardTab) {
    closeReader()
    setTab(next)
    setSelected(0)
    void refresh()
  }

  function move(delta: number) {
    if (reader()) {
      readerBox?.scrollBy(delta)
      return
    }
    const len = tab() === "nodes" ? nodeItems().length : tab() === "outputs" ? outputItems().length : 0
    if (!len) return
    const next = Math.max(0, Math.min(len - 1, selected() + delta))
    setSelected(next)
    const visualRow = tab() === "nodes" ? displayRowForItem(nodeDag().rows, next) : next
    listBox?.scrollTo(Math.max(0, visualRow - 4))
  }

  function activate() {
    if (reader()) return
    if (tab() === "overview") {
      const ov = overview()
      const targetRef =
        ov?.conclusion?.finalRef ??
        ov?.project?.deliverableRef ??
        (ov?.deliverable?.items.length ? `pub/${ov.deliverable.id}#${ov.deliverable.items[0]!.itemId}` : null)
      if (targetRef) void openRef(targetRef, ov?.deliverable?.title ?? targetRef)
      return
    }
    if (tab() === "nodes") {
      const item = nodeItems()[selected()]
      if (item?.sessionId) props.openSession?.(item.sessionId)
      return
    }
    const item = outputItems()[selected()]
    if (item?.kind === "pub_item") {
      void openRef(item.ref, item.pub.title ?? item.item.relPath)
    }
  }

  props.context.keymap.layer(() => ({
    mode: "global",
    priority: 2,
    commands: [
      { bind: "escape", run: () => { if (reader()) closeReader(); else props.onClose() } },
      { bind: "q", run: () => { if (reader()) closeReader(); else props.onClose() } },
      { bind: "1", run: () => switchTab("overview") },
      { bind: "2", run: () => switchTab("nodes") },
      { bind: "3", run: () => switchTab("outputs") },
      {
        bind: "tab",
        run: () => {
          if (reader()) {
            switchSibling(1)
            return
          }
          if (tab() === "outputs") {
            setOutSubtab((cur) => (cur === "materials" ? "knowledge" : "materials"))
            setSelected(0)
          }
        },
      },
      { bind: "n", run: () => void loadMore() },
      { bind: "up", run: () => move(-1) },
      { bind: "k", run: () => move(-1) },
      { bind: "down", run: () => move(1) },
      { bind: "j", run: () => move(1) },
      { bind: "pageup", run: () => readerBox?.scrollBy(-0.8, "viewport") },
      { bind: "pagedown", run: () => readerBox?.scrollBy(0.8, "viewport") },
      { bind: "return", run: activate },
      { bind: "r", run: () => void refresh() },
    ],
  }))

  onMount(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), 5_000)
    const unsub = rpc.events.on("changed", () => void refresh())
    onCleanup(() => {
      readerSeq++
      clearInterval(timer)
      unsub()
    })
  })

  return (
    <box flexDirection="column" width="100%" height="100%" paddingX={2} paddingY={1} gap={1} backgroundColor={c.bg}>
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text wrapMode="none">
          <span style={{ fg: c.marker, attributes: TextAttributes.BOLD }}>Auto Research</span>
          <span style={{ fg: c.rail }}>{"   "}</span>
          <For each={TAB_ITEMS}>
            {(item, i) => (
              <>
                <Show when={i() > 0}>
                  <span style={{ fg: c.rail }}>{"  "}</span>
                </Show>
                <span
                  style={{
                    fg: tab() === item.id ? c.base : c.muted,
                    bg: tab() === item.id ? c.tab : undefined,
                    attributes: tab() === item.id ? TextAttributes.BOLD : TextAttributes.NONE,
                  }}
                >
                  {` ${item.key} ${item.label} `}
                </span>
              </>
            )}
          </For>
        </text>
        <text fg={c.muted} wrapMode="none">
          {(() => {
            const r = reader()
            if (!r) return "只读看板"
            const sib = r.siblings.length > 1 ? ` [${r.siblingIndex + 1}/${r.siblings.length}]` : ""
            const more =
              r.nextOffset !== null
                ? ` · 已读 ${Math.round(r.loadedBytes / 1024)}/${Math.round((r.totalBytes ?? r.loadedBytes) / 1024)}KB (按 n 续读)`
                : ""
            return `阅读器 · ${r.ref}${sib}${more}`
          })()}
        </text>
      </box>

      <Show when={error()}>
        <text fg={c.error}>{`错误：${error()}`}</text>
      </Show>

      <Show
        when={!reader()}
        fallback={
          <scrollbox ref={(el: ScrollBoxRenderable) => (readerBox = el)} flexGrow={1} scrollX={false}>
            <Show when={reader()!.markdown} fallback={<text fg={c.base}>{reader()!.text}</text>}>
              <Markdown style={markdown} content={reader()!.text} />
            </Show>
          </scrollbox>
        }
      >
        <box flexDirection="column" flexGrow={1}>
          <Switch>
            <Match when={tab() === "overview" && overview()}>
              {(data) => (
                <OverviewTab
                  context={props.context}
                  data={data()}
                  markdown={markdown}
                  width={dimensions().width - 4}
                  onOpenDeliverable={activate}
                />
              )}
            </Match>
            <Match when={tab() === "nodes"}>
              <NodesTab
                context={props.context}
                dag={nodeDag()}
                selected={selected()}
                listWidth={listWidth()}
                markdown={markdown}
                setListRef={(el) => (listBox = el)}
              />
            </Match>
            <Match when={tab() === "outputs"}>
              <OutputsTab
                context={props.context}
                subtab={outSubtab()}
                pubCount={outputsView().publications.reduce((n, p) => n + p.items.length, 0)}
                knowCount={outputsView().knowledge.length}
                items={outputItems()}
                selected={selected()}
                listWidth={listWidth()}
                markdown={markdown}
                setListRef={(el) => (listBox = el)}
              />
            </Match>
          </Switch>
        </box>
      </Show>

      <KeyHints
        context={props.context}
        hints={
          reader()
            ? [
                ["↑↓/PgUp/PgDn", "滚动"],
                ...(reader()!.nextOffset !== null ? ([["n", "加载后续"]] as [string, string][]) : []),
                ...(reader()!.siblings.length > 1 ? ([["Tab", "切换文件"]] as [string, string][]) : []),
                ["Esc", "返回列表"],
              ]
            : tab() === "outputs"
              ? [
                  ["1-3", "切页"],
                  ["Tab", "材料/知识"],
                  ["↑↓", "选择"],
                  ["Enter", "阅读"],
                  ["r", "刷新"],
                  ["Esc", "关闭"],
                ]
              : [
                  ["1-3", "切页"],
                  ["↑↓", "选择"],
                  ["Enter", tab() === "nodes" ? "打开会话" : "阅读成稿"],
                  ["r", "刷新"],
                  ["Esc", "关闭"],
                ]
        }
      />
    </box>
  )
}
