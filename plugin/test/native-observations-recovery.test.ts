import { describe, expect, test } from "bun:test"
import { NativeObservations } from "../src/native-observations"

describe("NativeObservations cold-recovery buffering", () => {
  test("defers recovery_pending compaction start + aggregate events and flushes in FIFO order when controller is ready", async () => {
    const calls: Array<{ method: string; fields: any; op: string }> = []
    const gaps: any[] = []
    let ready = false

    const research: any = {
      rootOf: () => "/proj",
      inScope: () => true,
      isAssociated: () => true,
      call: async (method: string, _session: string, payload: any, op: string) => {
        if (!ready) {
          throw Object.assign(new Error("recovery pending"), { code: "research_control_recovery_pending" })
        }
        calls.push({ method, fields: payload.fields, op })
        return { aggregate_reconcile: "recorded" }
      },
    }
    const log: any = {
      append: (_root: string, entry: any) => {
        if (entry.phase === "coverage_gap") gaps.push(entry)
      },
    }

    const obs = new NativeObservations(research, log)
    obs.modelRequest({ sessionID: "ses_1", kind: "compaction", model: { id: "m", providerID: "p" } })
    obs.event({
      id: "agg-1",
      type: "session.usage.updated",
      data: { sessionID: "ses_1", tokens: { input: 1100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 1.1 },
    })

    await Bun.sleep(25)
    expect(calls.length).toBe(0)
    expect(gaps.length).toBe(0)

    ready = true
    obs.markRootReady("/proj")
    await Bun.sleep(25)

    expect(calls.length).toBe(2)
    expect(calls[0]!.fields.phase).toBe("started")
    expect(calls[1]!.fields.phase).toBe("completed")
    expect(calls[1]!.fields.source_key).toBe("aux-agg:agg-1")
    expect(calls[1]!.fields.aggregate_tokens.input).toBe(1100)
    expect(gaps.length).toBe(0)
  })

  test("preserves started-before-completed order even when markRootReady fires while started rejection is in flight", async () => {
    const saved: any[] = []
    let enter!: () => void
    let rejectLate!: (err: Error) => void
    const arrived = new Promise<void>(ok => { enter = ok })
    let first = true
    const research: any = {
      rootOf: () => "/p",
      inScope: () => true,
      isAssociated: () => true,
      call: async (_m: string, _s: string, p: any) => {
        if (first) {
          first = false
          enter()
          await new Promise<void>((_ok, err) => { rejectLate = err })
        }
        saved.push(p.fields)
        return { aggregate_reconcile: "recorded" }
      },
    }
    const obs = new NativeObservations(research, { append() {} } as any)
    obs.modelRequest({ sessionID: "ses_main", kind: "compaction", model: { id: "m", providerID: "p" } })
    obs.event({
      id: "agg1",
      type: "session.usage.updated",
      data: { sessionID: "ses_main", tokens: { input: 1100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 1.1 },
    })
    await arrived
    obs.markRootReady("/p")
    rejectLate(Object.assign(new Error("recovery pending"), { code: "research_control_recovery_pending" }))
    await Bun.sleep(30)
    expect(saved.map(f => f.phase)).toEqual(["started", "completed"])
  })
})
