/**
 * Board Tab 1: Overview — goal, run state & budget, latest/final deliverable,
 * unresolved challenges, open gaps, and pending user question.
 */
import type { Context } from "@opencode/plugin/tui/context"
import { TextAttributes, type SyntaxStyle } from "@opentui/core"
import { For, Show } from "solid-js"
import type { BoardOverview } from "../../core/types"
import { pauseReasonLabel, runStateLabel } from "../../runtime/commands"
import { Markdown, Section, boardColors, statusGlyph } from "../theme"

const OUTCOME_LABEL: Record<string, string> = {
  answered: "已回答",
  partial: "部分完成",
  unresolved: "尚未解决",
}

export function OverviewTab(props: {
  context: Context
  data: BoardOverview
  markdown: SyntaxStyle
  width: number
  onOpenDeliverable: () => void
}) {
  const c = boardColors(props.context)
  const proj = () => props.data.project
  const conc = () => props.data.conclusion
  const deliv = () => props.data.deliverable
  const twoCol = () => props.width >= 100

  const deliverableBox = () => (
    <box flexDirection="column" flexGrow={1}>
      <Section context={props.context} title={conc() ? "最终结项报告" : "最新成稿 / 发布"}>
        <Show when={conc()}>
          {(conclusion) => {
            const g = statusGlyph(conclusion().outcome)
            return (
              <box flexDirection="column" marginBottom={1}>
                <text>
                  <span style={{ fg: c[g.tone], attributes: TextAttributes.BOLD }}>
                    {`${g.glyph} ${OUTCOME_LABEL[conclusion().outcome] ?? conclusion().outcome}`}
                  </span>
                  <span style={{ fg: c.muted }}>{`  审阅：${conclusion().reviewStatus}  引用：${conclusion().finalRef}`}</span>
                </text>
                <Show when={conclusion().exportedTo}>
                  <text fg={c.link}>{`已导出至：${conclusion().exportedTo}`}</text>
                </Show>
                <Markdown style={props.markdown} content={conclusion().summary} />
              </box>
            )
          }}
        </Show>
        <Show when={deliv()} fallback={<text fg={c.muted}>尚未发布材料。</text>}>
          {(pub) => (
            <box flexDirection="column">
              <text>
                <span style={{ fg: c.base, attributes: TextAttributes.BOLD }}>
                  {`${pub().isDeliverable ? "★ " : ""}pub/${pub().id}`}
                </span>
                <Show when={pub().title}>
                  <span style={{ fg: c.base }}>{` · ${pub().title}`}</span>
                </Show>
              </text>
              <text fg={c.muted}>{pub().summary}</text>
              <text fg={c.link} onMouseUp={() => props.onOpenDeliverable()}>
                {"[Enter 打开 Markdown 全屏阅读]"}
              </text>
            </box>
          )}
        </Show>
      </Section>
    </box>
  )

  const attentionBox = () => (
    <box flexDirection="column" flexGrow={1}>
      <Section context={props.context} title="待关注与进度">
        <Show when={proj()?.pendingQuestion}>
          <text fg={c.warning}>{`? [等待回复] ${proj()!.pendingQuestion}`}</text>
        </Show>
        <Show when={props.data.challenged.length > 0}>
          <For each={props.data.challenged}>
            {(item) => <text fg={c.error}>{`⚠ [异议] ${item.id}@${item.rev}: ${item.statement}`}</text>}
          </For>
        </Show>
        <Show when={props.data.openGaps.length > 0}>
          <For each={props.data.openGaps.slice(0, 6)}>
            {(gap) => <text fg={c.warning}>{`· [缺口] ${gap}`}</text>}
          </For>
        </Show>
        <Show when={!proj()?.pendingQuestion && !props.data.challenged.length && !props.data.openGaps.length}>
          <text fg={c.muted}>当前无未决异议或待回复问题。</text>
        </Show>
        <text fg={c.muted} marginTop={1}>
          {`进度：节点 ${props.data.counts.done}/${props.data.counts.nodes} 完成 · 运行 ${props.data.counts.running} · 排队 ${props.data.counts.queued} · 专家 ${props.data.counts.specialists}`}
        </text>
        <Show when={props.data.budget}>
          {(b) => (
            <text fg={c.muted}>
              {`预算（第 ${b().generation} 代）：轮次 ${b().usedTurns}/${b().maxTurns ?? "∞"} · 节点 ${b().usedNodes}/${b().maxNodes ?? "∞"} · 费用 $${b().usedCost.toFixed(3)}/${b().maxCost ?? "∞"}`}
            </text>
          )}
        </Show>
      </Section>
    </box>
  )

  return (
    <Show when={proj()} fallback={<text fg={c.muted}>当前目录尚未建立研究项目。输入 /research auto &lt;目标&gt; 开始。</text>}>
      {(p) => (
        <box flexDirection="column" gap={1}>
          <box flexDirection="column">
            <text>
              <span style={{ fg: c.base, attributes: TextAttributes.BOLD }}>目标：</span>
              <span style={{ fg: c.base }}>{p().goal}</span>
            </text>
            <text fg={c.muted}>
              {`状态：${runStateLabel(p().state)}${p().pauseReason ? `（${pauseReasonLabel(p().pauseReason)}）` : ""} · 第 ${p().generation} 代`}
            </text>
          </box>
          <box flexDirection={twoCol() ? "row" : "column"} gap={2}>
            {deliverableBox()}
            {attentionBox()}
          </box>
        </box>
      )}
    </Show>
  )
}
