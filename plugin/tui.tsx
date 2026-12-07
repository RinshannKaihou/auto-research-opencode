/**
 * Terminal half of Auto Research v1: `/research` slash command,
 * 3-tab read-only board page, sidebar status panel, and composer status line.
 */
import { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import { ResearchRpc } from "./rpc"
import { errorText, parseResearchCommand } from "./src/runtime/commands"
import { sessionTitle } from "./src/runtime/guards"
import { ResearchBoard } from "./src/ui/board/Board"
import { showText } from "./src/ui/dialog"
import { ResearchComposerLine, ResearchSidebar, createSessionStatus } from "./src/ui/status"

const BOARD_ROUTE = "research-board"
const SESSION_OPENERS = new Set(["init", "auto"])

export default Plugin.define({
  id: "auto-research.tui",
  setup(context) {
    const [previous, setPrevious] = createSignal({ ...context.ui.router.current() })
    const location = () => context.location ?? context.data.location.default()
    const alert = (message: string) => showText(context, "Research", message)
    const status = createSessionStatus(context)

    const disposeRoute = context.ui.router.register({
      name: BOARD_ROUTE,
      render: ({ data }) => (
        <ResearchBoard
          context={context}
          sessionID={data?.sessionID}
          onClose={() => context.ui.router.navigate(previous())}
          openSession={(target) => context.ui.router.navigate({ type: "session", sessionID: target })}
        />
      ),
    })

    async function ensureSessionForOpener(
      action: string,
      currentSessionID: string | undefined,
      goal: string,
    ): Promise<string | undefined> {
      const directory = location().directory
      const overview = (await context.client
        .rpc(ResearchRpc)
        .board({ view: "overview", directory }, { location: location() })) as {
        project?: { goal?: string } | null
        error?: string
      }
      if (overview?.error) throw new Error(overview.error)
      if (action === "init" && overview?.project) {
        throw new Error(`${directory} 已有研究项目；请使用 /research auto 继续。`)
      }
      if (overview?.project) return currentSessionID
      if (!currentSessionID && !goal.trim()) {
        throw new Error("当前目录还没有研究项目。用法：/research auto <研究目标>")
      }
      if (currentSessionID) return currentSessionID
      const created = await context.client.session.create({
        title: sessionTitle(goal || "Research"),
        location: { directory },
      })
      context.ui.router.navigate({ type: "session", sessionID: created.id })
      return created.id
    }

    async function run(input?: string) {
      const route = context.ui.router.current()
      let sessionID = route.type === "session" ? route.sessionID : undefined
      const command = parseResearchCommand(input)
      if (command.kind === "error") return alert(command.message)
      if (command.kind === "board") {
        if (route.type === "plugin" && route.name === BOARD_ROUTE) return
        setPrevious({ ...route })
        context.ui.dialog.clear()
        context.ui.router.navigate({ type: "plugin", name: BOARD_ROUTE, data: { sessionID } })
        return
      }
      if (command.confirm) {
        const ok = await context.ui.dialog.confirm({ title: "Research", message: command.confirm })
        if (!ok) return
      }
      try {
        if (SESSION_OPENERS.has(command.action)) {
          sessionID = await ensureSessionForOpener(command.action, sessionID, String(command.args.goal ?? ""))
        }
        const selected = command.action === "auto" || command.action === "init" ? context.ui.model.current() : undefined
        const model = selected
          ? { id: selected.modelID, providerID: selected.providerID, ...(selected.variant ? { variant: selected.variant } : {}) }
          : undefined
        const result = (await context.client
          .rpc(ResearchRpc)
          .command(
            { action: command.action, sessionID, directory: location().directory, args: { ...command.args, ...(model ? { model } : {}) } },
            { location: location() },
          )) as { message?: string; error?: string; sessionID?: string }
        const shown = result?.sessionID ?? sessionID
        if (result?.sessionID && result.sessionID !== sessionID) {
          context.ui.router.navigate({ type: "session", sessionID: result.sessionID })
        }
        if (shown) status.refresh(shown)
        await alert(result?.error ?? result?.message ?? "完成")
      } catch (err) {
        await alert(errorText(err))
      }
    }

    const disposeCommand = context.ui.slot({
      append: "app",
      render() {
        context.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "auto-research.command",
              title: "Research",
              description: "研究项目：打开看板，或 auto / pause / stop / budget / retry / help",
              group: "Research",
              slash: { name: "research", arguments: true },
              palette: true,
              run,
            },
          ],
        }))
        return null
      },
    })

    const disposeSidebar = context.ui.slot({
      append: "sidebar.content",
      render: (input) => <ResearchSidebar context={context} state={() => status.state(input.sessionID)()} />,
    })
    const disposeLine = context.ui.slot({
      prepend: "session.composer.top",
      render: (input) => <ResearchComposerLine context={context} state={() => status.state(input.sessionID)()} />,
    })

    return () => {
      disposeLine()
      disposeSidebar()
      disposeCommand()
      disposeRoute()
      status.dispose()
    }
  },
})
