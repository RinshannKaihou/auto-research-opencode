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

export type NodeListItem =
  | { kind: "main"; id: string; sessionId: string }
  | { kind: "node"; id: string; node: NodeRow; task: TaskRow | null; publications: string[]; sessionId: string | null }
  | { kind: "specialist"; id: string; spec: SpecialistRow; sessionId: string | null }

export type OutputListItem =
  | { kind: "pub_item"; ref: string; pub: PublicationRow; item: PublicationItem }
  | { kind: "knowledge"; ref: string; entry: KnowledgeRow }

export function flattenNodeItems(data: BoardNodesView): NodeListItem[] {
  const items: NodeListItem[] = []
  if (data.mainSessionId) items.push({ kind: "main", id: "main", sessionId: data.mainSessionId })
  for (const node of data.nodes) {
    items.push({
      kind: "node",
      id: node.id,
      node,
      task: node.latestTask,
      publications: node.publications,
      sessionId: node.latestTask?.sessionId ?? null,
    })
    for (const spec of node.specialists) {
      items.push({ kind: "specialist", id: spec.id, spec, sessionId: spec.sessionId })
    }
  }
  return items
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
