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
