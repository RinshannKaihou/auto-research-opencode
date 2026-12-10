/**
 * Board Tab 3: Outputs & Knowledge — switches between Publications and Knowledge via Tab.
 * Selecting a publication item opens the full-screen Markdown reader on Enter.
 */
import type { Context } from "@opencode/plugin/tui/context"
import { TextAttributes, type ScrollBoxRenderable, type SyntaxStyle } from "@opentui/core"
import { For, Show } from "solid-js"
import { Markdown, Row, Section, boardColors, shortClock, statusGlyph, truncate } from "../theme"
import type { OutputListItem } from "./model"

export function OutputsTab(props: {
  context: Context
  subtab: "materials" | "knowledge"
  pubCount: number
  knowCount: number
  items: OutputListItem[]
  selected: number
  listWidth: number
  markdown: SyntaxStyle
  setListRef: (el: ScrollBoxRenderable) => void
}) {
  const c = boardColors(props.context)
  const current = () => props.items[props.selected]

  return (
    <box flexDirection="column" flexGrow={1} gap={1}>
      <text wrapMode="none">
        <span style={{ fg: props.subtab === "materials" ? c.base : c.muted, attributes: props.subtab === "materials" ? TextAttributes.BOLD : TextAttributes.NONE }}>
          {`[发布材料 ${props.pubCount}]`}
        </span>
        <span style={{ fg: c.rail }}>{"   "}</span>
        <span style={{ fg: props.subtab === "knowledge" ? c.base : c.muted, attributes: props.subtab === "knowledge" ? TextAttributes.BOLD : TextAttributes.NONE }}>
          {`[知识结论 ${props.knowCount}]`}
        </span>
        <span style={{ fg: c.muted }}>{"   (Tab 切换)"}</span>
      </text>

      <box flexDirection="row" flexGrow={1} gap={2}>
        <scrollbox ref={props.setListRef} width={props.listWidth} scrollX={false} scrollbarOptions={{ visible: false }}>
          <Show when={props.items.length > 0} fallback={<text fg={c.muted}>暂无条目。</text>}>
            <For each={props.items}>
              {(item, idx) => {
                if (item.kind === "pub_item") {
                  return (
                    <Row context={props.context} id={`out-row-${idx()}`} selected={idx() === props.selected}>
                      <span style={{ fg: item.pub.isDeliverable ? c.warning : c.link }}>
                        {item.pub.isDeliverable ? "★ " : "· "}
                      </span>
                      <span style={{ fg: c.base, attributes: TextAttributes.BOLD }}>{`${item.pub.id}#${item.item.itemId}`}</span>
                      <span style={{ fg: c.muted }}>{` ${truncate(item.pub.title || item.pub.summary, Math.max(10, props.listWidth - 18))}`}</span>
                    </Row>
                  )
                }
                const g = statusGlyph(item.entry.status)
                return (
                  <Row context={props.context} id={`out-row-${idx()}`} selected={idx() === props.selected}>
                    <span style={{ fg: c[g.tone] }}>{item.entry.status === "challenged" ? "⚠ " : `${g.glyph} `}</span>
                    <span style={{ fg: c.base, attributes: TextAttributes.BOLD }}>{`${item.entry.id}@${item.entry.rev}`}</span>
                    <span style={{ fg: c.muted }}>{` [${item.entry.kind}] ${truncate(item.entry.statement, Math.max(10, props.listWidth - 22))}`}</span>
                  </Row>
                )
              }}
            </For>
          </Show>
        </scrollbox>

        <scrollbox flexGrow={1} scrollX={false} scrollbarOptions={{ visible: false }}>
          <Show when={current()} keyed fallback={<text fg={c.muted}>选择条目查看详情。</text>}>
            {(item) => {
              if (item.kind === "pub_item") {
                return (
                  <box flexDirection="column">
                    <Section context={props.context} title={`${item.ref}（${item.pub.status}）`}>
                      <Show when={item.pub.title}>
                        <text fg={c.base} attributes={TextAttributes.BOLD}>{item.pub.title}</text>
                      </Show>
                      <text fg={c.muted}>{`来源节点：${item.pub.nodeId ?? "主协调"} · 大小：${item.item.bytes} 字节 · ${shortClock(item.pub.createdAt)}`}</text>
                      <text fg={c.muted}>{`SHA-256：${item.item.sha256.slice(0, 16)}…`}</text>
                      <Show when={item.pub.exportedTo}>
                        <text fg={c.link}>{`导出路径：${item.pub.exportedTo}`}</text>
                      </Show>
                      <Show when={item.pub.knowledgeRefs.length > 0 || item.item.knowledgeRefs.length > 0}>
                        <text fg={c.link}>{`关联主张：${[...new Set([...item.pub.knowledgeRefs, ...item.item.knowledgeRefs])].join(" · ")}`}</text>
                      </Show>
                      <text fg={c.link} marginTop={1}>按 Enter 打开全屏 Markdown 阅读器</text>
                    </Section>
                    <Section context={props.context} title="发布摘要">
                      <Markdown style={props.markdown} content={item.pub.summary} />
                    </Section>
                  </box>
                )
              }
              return (
                <box flexDirection="column">
                  <Section context={props.context} title={`${item.ref} · ${item.entry.kind}（${item.entry.status}）`}>
                    <Markdown style={props.markdown} content={item.entry.statement} />
                    <Show when={item.entry.conditions}>
                      <text fg={c.muted} marginTop={1}>{`适用条件：${item.entry.conditions}`}</text>
                    </Show>
                    <Show when={item.entry.evidenceRefs.length > 0}>
                      <text fg={c.link} marginTop={1}>{`依据引用：${item.entry.evidenceRefs.join(" · ")}`}</text>
                    </Show>
                    <Show when={item.entry.checks.length > 0}>
                      <text fg={item.entry.checks.some((ck) => ck.result === "inconsistent") ? c.error : c.success} marginTop={1}>
                        {`字段检查：${item.entry.checks.map((ck) => `${ck.ref}${ck.path} ${ck.op} ${JSON.stringify(ck.value)} → ${ck.result}`).join("；")}`}
                      </text>
                    </Show>
                    <Show when={item.entry.impactedBy.length > 0}>
                      <text fg={c.warning} marginTop={1}>
                        {`上游影响：${item.entry.impactedBy.map((t) => `${t.from}(${t.changeKind}/${t.via})`).join(" · ")}`}
                      </text>
                    </Show>
                    <text fg={c.muted} marginTop={1}>
                      {`来源：${item.entry.authorNodeId ?? "主协调"} · ${shortClock(item.entry.createdAt)}`}
                    </text>
                  </Section>
                </box>
              )
            }}
          </Show>
        </scrollbox>
      </box>
    </box>
  )
}
