/**
 * Pure list-flattening projections for the 3-view board (no OpenTUI imports).
 */
import type {
  BoardNodesView,
  BoardOutputsView,
  KnowledgeRow,
  NodeRow,
  PublicationItem,
  PublicationRow,
  SpecialistRow,
  TaskRow,
} from "../../core/types"

export interface NodeLinkRef {
  id: string
  status: NodeRow["status"]
  question: string
  via: "depends_on" | "parent"
}

export type NodeListItem =
  | { kind: "main"; id: string; sessionId: string }
  | {
      kind: "node"
      id: string
      node: NodeRow
      task: TaskRow | null
      publications: string[]
      sessionId: string | null
      rail: string
      column: number
      upstream: NodeLinkRef[]
      downstream: NodeLinkRef[]
    }
  | {
      kind: "specialist"
      id: string
      spec: SpecialistRow
      ownerNodeId: string
      sessionId: string | null
      rail: string
    }

export type NodeDisplayRow =
  | { kind: "link"; rail: string }
  | { kind: "item"; itemIndex: number }

export interface NodeDagView {
  items: NodeListItem[]
  rows: NodeDisplayRow[]
  railWidth: number
}

export type OutputListItem =
  | { kind: "pub_item"; ref: string; pub: PublicationRow; item: PublicationItem }
  | { kind: "knowledge"; ref: string; entry: KnowledgeRow }

/** Kahn topological order with ledger order as deterministic tie-break; appends remaining nodes if a cycle exists. */
function topoOrder(ids: string[], edges: { from: string; to: string }[]): string[] {
  const rank = new Map(ids.map((id, i) => [id, i]))
  const indegree = new Map(ids.map((id) => [id, 0]))
  const outgoing = new Map(ids.map((id) => [id, [] as string[]]))
  for (const e of edges) {
    if (!indegree.has(e.from) || !indegree.has(e.to) || e.from === e.to) continue
    outgoing.get(e.from)!.push(e.to)
    indegree.set(e.to, indegree.get(e.to)! + 1)
  }
  const ready = ids.filter((id) => indegree.get(id) === 0)
  const out: string[] = []
  while (ready.length) {
    const id = ready.shift()!
    out.push(id)
    for (const next of outgoing.get(id)!) {
      const deg = indegree.get(next)! - 1
      indegree.set(next, deg)
      if (deg === 0) {
        ready.push(next)
        ready.sort((a, b) => rank.get(a)! - rank.get(b)!)
      }
    }
  }
  if (out.length < ids.length) {
    const seen = new Set(out)
    for (const id of ids) if (!seen.has(id)) out.push(id)
  }
  return out
}

/** Transitive reduction: drop shortcut edges already implied by a longer path so the rail stays readable. */
function transitiveReduce(ids: string[], edges: { from: string; to: string }[]): Map<string, string[]> {
  const next = new Map(ids.map((id) => [id, [] as string[]]))
  for (const e of edges) {
    if (next.has(e.from) && next.has(e.to) && e.from !== e.to && !next.get(e.from)!.includes(e.to)) {
      next.get(e.from)!.push(e.to)
    }
  }
  const reachable = (start: string, target: string): boolean => {
    const stack = next.get(start)!.filter((id) => id !== target)
    const seen = new Set<string>()
    while (stack.length) {
      const cur = stack.pop()!
      if (cur === target) return true
      if (seen.has(cur)) continue
      seen.add(cur)
      stack.push(...next.get(cur)!)
    }
    return false
  }
  const reduced = new Map<string, string[]>()
  for (const [from, targets] of next) {
    reduced.set(from, targets.filter((to) => !reachable(from, to)))
  }
  return reduced
}

/**
 * Project nodes & specialists into a git-graph multi-lane DAG view.
 * Selectable `items` exclude decorative `link` rows so arrow-key navigation skips connector lines cleanly.
 */
export function buildNodeDagView(data: BoardNodesView): NodeDagView {
  const byId = new Map(data.nodes.map((n) => [n.id, n]))
  const rawIds = data.nodes.map((n) => n.id)
  const edges: { from: string; to: string; via: "depends_on" | "parent" }[] = []
  const upstreamMap = new Map<string, NodeLinkRef[]>(rawIds.map((id) => [id, []]))
  const downstreamMap = new Map<string, NodeLinkRef[]>(rawIds.map((id) => [id, []]))

  for (const n of data.nodes) {
    const seenUp = new Set<string>()
    const addUp = (fromId: string, via: "depends_on" | "parent") => {
      if (fromId === n.id || seenUp.has(fromId) || !byId.has(fromId)) return
      seenUp.add(fromId)
      edges.push({ from: fromId, to: n.id, via })
      const up = byId.get(fromId)!
      upstreamMap.get(n.id)!.push({ id: up.id, status: up.status, question: up.question, via })
      downstreamMap.get(up.id)!.push({ id: n.id, status: n.status, question: n.question, via })
    }
    for (const dep of n.dependsOn) addUp(dep, "depends_on")
    if (n.parentId) addUp(n.parentId, "parent")
  }

  const orderedIds = topoOrder(rawIds, edges)
  const successors = transitiveReduce(orderedIds, edges)
  // Order successors consistently with topological row order so main lane continues to nearest child.
  const rowRank = new Map(orderedIds.map((id, i) => [id, i]))
  for (const list of successors.values()) list.sort((a, b) => rowRank.get(a)! - rowRank.get(b)!)

  const items: NodeListItem[] = []
  const rows: NodeDisplayRow[] = []

  if (data.mainSessionId) {
    const idx = items.push({ kind: "main", id: "main", sessionId: data.mainSessionId }) - 1
    rows.push({ kind: "item", itemIndex: idx })
  }

  const lanes: (string | null)[] = []
  const idle = (): string[] => lanes.map((lane) => (lane ? "│ " : "  "))
  const makeJoin = (column: number, joined: number[], end: string, middle: string): string => {
    const last = joined[joined.length - 1]!
    const cells = idle()
    for (let lane = column; lane <= last; lane++) {
      if (lane === column) cells[lane] = "├─"
      else if (joined.includes(lane)) cells[lane] = lane === last ? `${end} ` : `${middle}─`
      else cells[lane] = lanes[lane] ? "┼─" : "──"
    }
    return cells.join("")
  }

  for (const id of orderedIds) {
    const entry = byId.get(id)!
    const waiting = lanes.flatMap((lane, at) => (lane === id ? [at] : []))
    let column = waiting[0] ?? lanes.indexOf(null)
    if (column < 0) column = lanes.push(null) - 1
    if (waiting.length > 1) {
      rows.push({ kind: "link", rail: makeJoin(column, waiting.slice(1), "╯", "┴") })
      for (const lane of waiting.slice(1)) lanes[lane] = null
    }

    const nodeCells = idle()
    nodeCells[column] = "● "
    const nodeRail = nodeCells.join("")

    const targets = successors.get(id) ?? []
    lanes[column] = targets[0] ?? null
    // Specialists nest cleanly under their owning node while preserving active parallel branch lanes.
    const specRail = idle().join("")

    const nodeIdx =
      items.push({
        kind: "node",
        id: entry.id,
        node: entry,
        task: entry.latestTask,
        publications: entry.publications,
        sessionId: entry.latestTask?.sessionId ?? null,
        rail: nodeRail,
        column: column * 2,
        upstream: upstreamMap.get(entry.id) ?? [],
        downstream: downstreamMap.get(entry.id) ?? [],
      }) - 1
    rows.push({ kind: "item", itemIndex: nodeIdx })

    for (const spec of entry.specialists) {
      const specIdx =
        items.push({
          kind: "specialist",
          id: spec.id,
          spec,
          ownerNodeId: entry.id,
          sessionId: spec.sessionId,
          rail: specRail,
        }) - 1
      rows.push({ kind: "item", itemIndex: specIdx })
    }

    const opened = targets.slice(1).map((target) => {
      let lane = lanes.findIndex((value, at) => value === null && at > column)
      if (lane < 0) lane = lanes.push(null) - 1
      lanes[lane] = target
      return lane
    })
    if (opened.length) {
      rows.push({ kind: "link", rail: makeJoin(column, opened.sort((a, b) => a - b), "╮", "┬") })
    }
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop()
  }

  // Normalize all rail strings to a single consistent column width.
  const railWidth = Math.max(
    0,
    ...rows.map((r) => (r.kind === "link" ? r.rail.trimEnd().length : 0)),
    ...items.map((it) => (it.kind === "node" || it.kind === "specialist" ? it.rail.trimEnd().length : 0)),
  )
  const padRail = (s: string) => s.slice(0, railWidth).padEnd(railWidth)
  for (const r of rows) {
    if (r.kind === "link") r.rail = padRail(r.rail)
  }
  for (const it of items) {
    if (it.kind === "node" || it.kind === "specialist") it.rail = padRail(it.rail)
  }

  return { items, rows, railWidth }
}

export function displayRowForItem(rows: NodeDisplayRow[], itemIndex: number): number {
  const idx = rows.findIndex((r) => r.kind === "item" && r.itemIndex === itemIndex)
  return idx >= 0 ? idx : 0
}

export function flattenNodeItems(data: BoardNodesView): NodeListItem[] {
  return buildNodeDagView(data).items
}

export interface ReaderSibling {
  ref: string
  title: string
}

export interface ReaderDoc {
  ref: string
  title: string
  text: string
  markdown: boolean
  loadedBytes: number
  totalBytes: number | null
  nextOffset: number | null
  siblings: ReaderSibling[]
  siblingIndex: number
}

export type BoardReaderFetcher = (ref: string, offset: number, limit: number) => Promise<any>

const READER_CHUNK_LIMIT = 32_768
const READER_BATCH_BYTES = 256_000

/**
 * Load a frozen artifact for the board reader.
 * - Resolves whole-publication refs (`pub/P-xxx`) to their primary item while preserving sibling refs.
 * - Tracks `nextOffset` and `totalBytes` so long reports can be continued interactively without silent truncation.
 */
export async function loadReaderDocument(
  fetchSlice: BoardReaderFetcher,
  ref: string,
  title?: string,
  siblings: ReaderSibling[] = [],
  siblingIndex = 0,
  maxBatchBytes = READER_BATCH_BYTES,
  chunkLimit = READER_CHUNK_LIMIT,
): Promise<ReaderDoc> {
  const first = await fetchSlice(ref, 0, chunkLimit)
  if (
    first?.publication &&
    Array.isArray(first.publication.items) &&
    first.publication.items.length > 0 &&
    typeof first.text !== "string"
  ) {
    const pub = first.publication as PublicationRow
    const pubSiblings: ReaderSibling[] = pub.items.map((item) => ({
      ref: `pub/${pub.id}#${item.itemId}`,
      title: `${pub.title ?? pub.id} · ${item.relPath}`,
    }))
    const primary = pubSiblings[0]!
    return loadReaderDocument(fetchSlice, primary.ref, title ?? primary.title, pubSiblings, 0, maxBatchBytes, chunkLimit)
  }

  let path = typeof first?.path === "string" ? first.path : ref
  const parts: string[] = [String(first?.text ?? "")]
  let loadedBytes = typeof first?.bytesRead === "number" ? first.bytesRead : Buffer.byteLength(parts[0]!, "utf8")
  let totalBytes = typeof first?.totalBytes === "number" ? first.totalBytes : null
  let nextOffset: number | null = typeof first?.nextOffset === "number" ? first.nextOffset : null

  while (nextOffset !== null && loadedBytes < maxBatchBytes) {
    const res = await fetchSlice(ref, nextOffset, chunkLimit)
    if (typeof res?.path === "string") path = res.path
    const chunk = String(res?.text ?? "")
    parts.push(chunk)
    const read = typeof res?.bytesRead === "number" ? res.bytesRead : Buffer.byteLength(chunk, "utf8")
    loadedBytes += read
    if (typeof res?.totalBytes === "number") totalBytes = res.totalBytes
    nextOffset = typeof res?.nextOffset === "number" ? res.nextOffset : null
    if (read === 0) break
  }

  return {
    ref,
    title: title ?? path,
    text: parts.join(""),
    markdown: /\.(?:md|markdown)$/i.test(path) || !/\.[a-z0-9]+$/i.test(path),
    loadedBytes,
    totalBytes,
    nextOffset,
    siblings,
    siblingIndex,
  }
}

/** Continue loading the next batch of bytes for a truncated long report. */
export async function loadMoreReader(
  fetchSlice: BoardReaderFetcher,
  doc: ReaderDoc,
  maxBatchBytes = READER_BATCH_BYTES,
  chunkLimit = READER_CHUNK_LIMIT,
): Promise<ReaderDoc> {
  if (doc.nextOffset === null) return doc
  const parts: string[] = [doc.text]
  let loadedBytes = doc.loadedBytes
  let totalBytes = doc.totalBytes
  let nextOffset: number | null = doc.nextOffset
  let batchBytes = 0

  while (nextOffset !== null && batchBytes < maxBatchBytes) {
    const res = await fetchSlice(doc.ref, nextOffset, chunkLimit)
    const chunk = String(res?.text ?? "")
    parts.push(chunk)
    const read = typeof res?.bytesRead === "number" ? res.bytesRead : Buffer.byteLength(chunk, "utf8")
    loadedBytes += read
    batchBytes += read
    if (typeof res?.totalBytes === "number") totalBytes = res.totalBytes
    nextOffset = typeof res?.nextOffset === "number" ? res.nextOffset : null
    if (read === 0) break
  }

  return {
    ...doc,
    text: parts.join(""),
    loadedBytes,
    totalBytes,
    nextOffset,
  }
}

export function flattenOutputItems(data: BoardOutputsView, subtab: "materials" | "knowledge"): OutputListItem[] {
  if (subtab === "knowledge") {
    return data.knowledge.map((entry) => ({
      kind: "knowledge",
      ref: `knowledge/${entry.id}@${entry.rev}`,
      entry,
    }))
  }
  const items: OutputListItem[] = []
  for (const pub of data.publications) {
    for (const item of pub.items) {
      items.push({ kind: "pub_item", ref: `pub/${pub.id}#${item.itemId}`, pub, item })
    }
  }
  return items
}
