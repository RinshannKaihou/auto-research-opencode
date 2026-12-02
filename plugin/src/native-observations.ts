import { randomUUID } from 'node:crypto'
import type { Research } from './research'
import type { Observations } from './observations'

interface TokenCounts {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

interface RecordedTotals {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  cost: number
}

interface AggregateSnapshot {
  eventID: string
  tokens: TokenCounts
  cost: number | null
}

function zeroTotals(): RecordedTotals {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function parseTokens(raw: any): TokenCounts | null {
  if (!raw || typeof raw !== 'object') return null
  const cache = raw.cache && typeof raw.cache === 'object' ? raw.cache : {}
  return {
    input: asNumber(raw.input),
    output: asNumber(raw.output),
    reasoning: asNumber(raw.reasoning),
    cache: {
      read: asNumber(cache.read),
      write: asNumber(cache.write),
    },
  }
}

function tokenSum(tokens: TokenCounts): number {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
}

export class NativeObservations {
  private auxiliary = new Map<string, string[]>()
  private seen = new Map<string, Set<string>>()
  private seenSteps = new Map<string, Set<string>>()
  private recorded = new Map<string, RecordedTotals>()
  private inFlightPrimary = new Map<string, number>()
  private pendingAggregate = new Map<string, AggregateSnapshot>()
  constructor(private research: Research, private log: Observations) {}

  forget(session: string): void {
    this.seen.delete(session)
    this.seenSteps.delete(session)
    this.recorded.delete(session)
    this.inFlightPrimary.delete(session)
    this.pendingAggregate.delete(session)
    for (const key of this.auxiliary.keys()) if (key.startsWith(session + ':')) this.auxiliary.delete(key)
  }

  private addRecorded(session: string, tokens: TokenCounts | null, cost: unknown): void {
    const totals = this.recorded.get(session) ?? zeroTotals()
    if (tokens) {
      totals.input += tokens.input
      totals.output += tokens.output
      totals.reasoning += tokens.reasoning
      totals.cacheRead += tokens.cache.read
      totals.cacheWrite += tokens.cache.write
    }
    if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) {
      totals.cost += cost
    }
    this.recorded.set(session, totals)
  }

  private nextPendingAux(session: string): { kind: string; requestKey: string } | null {
    // Prioritize compaction queue first, then any other open auxiliary kind for this session.
    const preferred = `${session}:compaction`
    const keys = [preferred, ...[...this.auxiliary.keys()].filter(k => k.startsWith(session + ':') && k !== preferred)]
    for (const queueKey of keys) {
      const queue = this.auxiliary.get(queueKey)
      if (!queue?.length) continue
      const requestKey = queue.shift()!
      if (!queue.length) this.auxiliary.delete(queueKey)
      return { kind: queueKey.slice(session.length + 1), requestKey }
    }
    return null
  }

  private reconcileAggregate(session: string): void {
    if ((this.inFlightPrimary.get(session) ?? 0) > 0) return
    const snapshot = this.pendingAggregate.get(session)
    if (!snapshot) return
    const totals = this.recorded.get(session) ?? zeroTotals()
    const delta: TokenCounts = {
      input: Math.max(0, snapshot.tokens.input - totals.input),
      output: Math.max(0, snapshot.tokens.output - totals.output),
      reasoning: Math.max(0, snapshot.tokens.reasoning - totals.reasoning),
      cache: {
        read: Math.max(0, snapshot.tokens.cache.read - totals.cacheRead),
        write: Math.max(0, snapshot.tokens.cache.write - totals.cacheWrite),
      },
    }
    if (tokenSum(delta) <= 0) {
      this.pendingAggregate.delete(session)
      return
    }
    const aux = this.nextPendingAux(session)
    if (!aux) return
    const seen = this.seen.get(session) ?? new Set<string>()
    const dedupKey = `agg:${snapshot.eventID}`
    if (seen.has(dedupKey)) {
      this.pendingAggregate.delete(session)
      return
    }
    seen.add(dedupKey)
    this.seen.set(session, seen)
    this.pendingAggregate.delete(session)
    const deltaCost = snapshot.cost !== null ? Math.max(0, snapshot.cost - totals.cost) : null
    this.addRecorded(session, delta, deltaCost)
    void this.save(
      session,
      {
        phase: 'completed',
        source_key: `aux-agg:${snapshot.eventID}`,
        kind: aux.kind,
        request_key: aux.requestKey,
        tokens: delta,
        cost: deltaCost,
      },
      dedupKey,
    )
  }

  private async save(session: string, fields: Record<string, unknown>, id: string): Promise<void> {
    const root = this.research.rootOf(session)!
    this.log.append(root, { ...fields, phase: 'native_usage', usage_phase: fields.phase, session_id: session, event_id: id })
    await this.research.call('runtime_native_event', session, { fields }, `native:${id}`).catch(error => {
      this.log.append(root, {
        phase: 'coverage_gap', source: 'native_usage', session_id: session, event_id: id,
        error_code: error.code ?? 'storage_unavailable',
      })
    })
  }

  modelRequest(request: any): void {
    const session = request.sessionID
    const root = this.research.rootOf(session)
    if (!root || !this.research.inScope(root)) return
    this.log.append(root, { phase: 'model_request', session_id: session, kind: request.kind, model: request.model })
    if (request.kind === 'primary') return
    const key = `aux:${session}:${request.kind}:${randomUUID()}`
    const queueKey = `${session}:${request.kind}`
    this.auxiliary.set(queueKey, [...(this.auxiliary.get(queueKey) ?? []), key])
    void this.save(session, { phase: 'started', source_key: key, kind: request.kind, model: request.model }, key)
  }

  event(event: any): void {
    const { type, data } = event
    const session = data?.sessionID
    if (!session || !this.research.isAssociated(session)) return
    const root = this.research.rootOf(session)!
    if (type === 'session.step.started') {
      this.inFlightPrimary.set(session, (this.inFlightPrimary.get(session) ?? 0) + 1)
      this.research.checkpoints.stepStarted(session, data.assistantMessageID)
      this.research.evidenceDelivery.stepStarted(session, data.assistantMessageID)
    }
    if (type === 'session.step.ended') {
      void this.research.confirmMaterialDelivery(session, data.assistantMessageID).catch(error => {
        this.log.append(root, {
          phase: 'coverage_gap', source: 'material_delivery', session_id: session,
          error_code: error.code ?? 'delivery_unconfirmed',
        })
      })
      this.research.evidenceDelivery.stepFinished(session, data.assistantMessageID)
    }
    if (type === 'session.step.failed') this.research.evidenceDelivery.stepFailed(session, data.assistantMessageID)
    if (type === 'session.step.ended' || type === 'session.step.failed') {
      const next = Math.max(0, (this.inFlightPrimary.get(session) ?? 0) - 1)
      if (next === 0) this.inFlightPrimary.delete(session)
      else this.inFlightPrimary.set(session, next)
    }
    if (!event.id) return
    if (type === 'session.step.started') {
      void this.save(session, { phase: 'started', source_key: `step:${session}:${data.assistantMessageID}`, model: data.model }, event.id)
    } else if (type === 'session.step.ended' || type === 'session.step.failed') {
      const stepKey = `step:${session}:${data.assistantMessageID}`
      const seenSteps = this.seenSteps.get(session) ?? new Set<string>()
      if (!seenSteps.has(stepKey)) {
        seenSteps.add(stepKey)
        this.seenSteps.set(session, seenSteps)
        this.addRecorded(session, parseTokens(data.tokens), data.cost ?? null)
      }
      void this.save(session, {
        phase: type.endsWith('failed') ? 'failed' : 'completed',
        source_key: stepKey, tokens: data.tokens ?? null, cost: data.cost ?? null,
      }, event.id)
      this.reconcileAggregate(session)
    } else if (type === 'session.usage.recorded') {
      const seen = this.seen.get(session) ?? new Set<string>()
      if (seen.has(event.id)) return
      seen.add(event.id)
      this.seen.set(session, seen)
      const request_key = this.auxiliary.get(`${session}:${data.source}`)?.shift()
      if (!this.auxiliary.get(`${session}:${data.source}`)?.length) this.auxiliary.delete(`${session}:${data.source}`)
      this.addRecorded(session, parseTokens(data.tokens), data.cost ?? null)
      void this.save(session, {
        phase: 'completed', source_key: `aux-event:${event.id}`, kind: data.source,
        ...(request_key ? { request_key } : {}), tokens: data.tokens, cost: data.cost,
      }, event.id)
    } else if (type === 'session.usage.updated') {
      this.log.append(root, { phase: 'native_aggregate', session_id: session, event_id: event.id, tokens: data.tokens, cost: data.cost })
      const parsed = parseTokens(data.tokens)
      if (parsed) {
        const cost = typeof data.cost === 'number' && Number.isFinite(data.cost) && data.cost >= 0 ? data.cost : null
        this.pendingAggregate.set(session, { eventID: String(event.id), tokens: parsed, cost })
        this.reconcileAggregate(session)
      }
    }
  }
}
