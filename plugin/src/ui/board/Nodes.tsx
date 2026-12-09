/**
 * Board Tab 2: Nodes & Sessions — git-graph multi-lane DAG rail + nested specialists on the left,
 * selected details (upstream/downstream DAG links, checkpoint, publications, session jump) on the right.
 */
import type { Context } from "@opencode/plugin/tui/context"
import { TextAttributes, type ScrollBoxRenderable, type SyntaxStyle } from "@opentui/core"
import { For, Show, createMemo } from "solid-js"
import { Markdown, Row, Section, boardColors, shortClock, statusGlyph, truncate } from "../theme"
import type { NodeDagView } from "./model"

export function NodesTab(props: {
  context: Context
  dag: NodeDagView
  selected: number
  listWidth: number
  markdown: SyntaxStyle
  setListRef: (el: ScrollBoxRenderable) => void
}) {
  const c = boardColors(props.context)
  const current = () => props.dag.items[props.selected]
  const related = createMemo(() => {
    const cur = current()
    if (!cur || cur.kind !== "node") return { up: new Set<string>(), down: new Set<string>() }
    return {
      up: new Set(cur.upstream.map((u) => u.id)),
      down: new Set(cur.downstream.map((d) => d.id)),
    }
  })

  return (
    <box flexDirection="row" flexGrow={1} gap={2}>
      <scrollbox ref={props.setListRef} width={props.listWidth} scrollX={false} scrollbarOptions={{ visible: false }}>
        <Show when={props.dag.rows.length > 0} fallback={<text fg={c.muted}>暂无研究节点或会话。</text>}>
          <For each={props.dag.rows}>
            {(row) => {
              if (row.kind === "link") {
                return (
                  <text wrapMode="none">
                    <span style={{ fg: c.rail }}>{` ${row.rail}`}</span>
                  </text>
                )
              }
              const idx = row.itemIndex
              const item = props.dag.items[idx]!
              if (item.kind === "main") {
                return (
                  <Row context={props.context} id={`node-row-${idx}`} selected={idx === props.selected}>
                    <span style={{ fg: c.info }}>{"◆ "}</span>
                    <span style={{ fg: c.base, attributes: TextAttributes.BOLD }}>主协调会话</span>
                  </Row>
                )
              }
              if (item.kind === "node") {
                const g = statusGlyph(item.node.status)
                const tag = item.node.routeTag ? ` [${item.node.routeTag}]` : ""
                const mark = related().up.has(item.node.id) ? " ↑" : related().down.has(item.node.id) ? " ↓" : ""
                const titleAvail = Math.max(10, props.listWidth - props.dag.railWidth - item.node.id.length - tag.length - mark.length - 5)
                return (
                  <Row context={props.context} id={`node-row-${idx}`} selected={idx === props.selected}>
                    <span style={{ fg: c.rail }}>{item.rail.slice(0, item.column)}</span>
                    <span style={{ fg: c[g.tone] }}>{g.glyph}</span>
                    <span style={{ fg: c.rail }}>{`${item.rail.slice(item.column + 1)} `}</span>
                    <span style={{ fg: c.base, attributes: TextAttributes.BOLD }}>{item.node.id}</span>
                    <span style={{ fg: c.muted }}>{`${tag} ${truncate(item.node.question, titleAvail)}`}</span>
                    <Show when={mark}>
                      <span style={{ fg: c.link }}>{mark}</span>
                    </Show>
                  </Row>
                )
              }
              const g = statusGlyph(item.spec.status)
              const modeTag = item.spec.mode === "blind" ? "盲评" : "专家"
              const labelAvail = Math.max(8, props.listWidth - props.dag.railWidth - 11)
              return (
                <Row context={props.context} id={`node-row-${idx}`} selected={idx === props.selected}>
                  <span style={{ fg: c.rail }}>{`${item.rail} └ `}</span>
                  <span style={{ fg: c[g.tone] }}>{`${g.glyph} `}</span>
                  <span style={{ fg: c.muted }}>{`${modeTag}·${truncate(item.spec.label, labelAvail)}`}</span>
                </Row>
              )
            }}
          </For>
        </Show>
      </scrollbox>

      <scrollbox flexGrow={1} scrollX={false} scrollbarOptions={{ visible: false }}>
        <Show when={current()} keyed fallback={<text fg={c.muted}>选中节点或专家查看详情。</text>}>
          {(item) => {
            if (item.kind === "main") {
              return (
                <Section context={props.context} title="主协调会话">
                  <text fg={c.muted}>{`会话 ID：${item.sessionId}`}</text>
                  <text fg={c.link}>按 Enter 直接跳转到主协调会话</text>
                </Section>
              )
            }
            if (item.kind === "node") {
              return (
                <box flexDirection="column">
                  <Section context={props.context} title={`${item.node.id}（${item.node.status}）`}>
                    <text fg={c.base}>{item.node.question}</text>
                    <Show when={item.node.routeTag}>
                      <text fg={c.muted}>{`分支标签：${item.node.routeTag}`}</text>
                    </Show>
                    <Show when={item.node.workspacePath}>
                      <text fg={c.muted}>{`工作目录：${item.node.workspacePath}`}</text>
                    </Show>
                    <Show when={item.task}>
                      {(t) => (
                        <text fg={c.muted}>
                          {`最近任务：${t().id}（${t().status}，${shortClock(t().startedAt)} → ${shortClock(t().endedAt)}）`}
                        </text>
                      )}
                    </Show>
                    <Show when={item.sessionId}>
                      <text fg={c.link}>按 Enter 打开该节点执行会话</text>
                    </Show>
                  </Section>
                  <Show when={item.upstream.length > 0}>
                    <Section context={props.context} title="上游依赖" count={item.upstream.length}>
                      <For each={item.upstream}>
                        {(u) => {
                          const ug = statusGlyph(u.status)
                          const viaLabel = u.via === "parent" ? " [父节点]" : ""
                          return (
                            <text wrapMode="none">
                              <span style={{ fg: c[ug.tone] }}>{`${ug.glyph} `}</span>
                              <span style={{ fg: c.link }}>{u.id}</span>
                              <span style={{ fg: c.muted }}>{`${viaLabel} ${truncate(u.question, 60)}`}</span>
                            </text>
                          )
                        }}
                      </For>
                    </Section>
                  </Show>
                  <Show when={item.downstream.length > 0}>
                    <Section context={props.context} title="下游衍生" count={item.downstream.length}>
                      <For each={item.downstream}>
                        {(d) => {
                          const dg = statusGlyph(d.status)
                          const viaLabel = d.via === "parent" ? " [子节点]" : " [依赖]"
                          return (
                            <text wrapMode="none">
                              <span style={{ fg: c[dg.tone] }}>{`${dg.glyph} `}</span>
                              <span style={{ fg: c.link }}>{d.id}</span>
                              <span style={{ fg: c.muted }}>{`${viaLabel} ${truncate(d.question, 60)}`}</span>
                            </text>
                          )
                        }}
                      </For>
                    </Section>
                  </Show>
                  <Show when={item.node.summary}>
                    <Section context={props.context} title="节点摘要">
                      <Markdown style={props.markdown} content={item.node.summary!} />
                    </Section>
                  </Show>
                  <Show when={item.node.checkpoint}>
                    <Section context={props.context} title={`检查点 v${item.node.checkpointVer}`}>
                      <text fg={c.muted}>{item.node.checkpoint}</text>
                    </Section>
                  </Show>
                  <Show when={item.publications.length > 0}>
                    <Section context={props.context} title="已发布材料">
                      <text fg={c.link}>{item.publications.join(" · ")}</text>
                    </Section>
                  </Show>
                </box>
              )
            }
            return (
              <box flexDirection="column">
                <Section context={props.context} title={`${item.spec.id} · ${item.spec.label}（${item.spec.status}）`}>
                  <text fg={c.muted}>{`所属节点：${item.ownerNodeId} · 模式：${item.spec.mode} · 退出已核实：${item.spec.exitVerified ? "是" : "否"}`}</text>
                  <Show when={item.spec.error}>
                    <text fg={c.warning}>{`说明：${item.spec.error}`}</text>
                  </Show>
                  <Show when={item.spec.reportSha256}>
                    <text fg={c.link}>{`归档报告：spec/${item.spec.id}（Enter 跳转会话）`}</text>
                  </Show>
                </Section>
                <Show when={item.spec.reportPreview}>
                  <Section context={props.context} title="报告预览">
                    <Markdown style={props.markdown} content={item.spec.reportPreview!} />
                  </Section>
                </Show>
              </box>
            )
          }}
        </Show>
      </scrollbox>
    </box>
  )
}
