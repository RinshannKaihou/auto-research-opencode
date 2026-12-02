import { randomUUID } from 'node:crypto'
import type { Research } from './research'
import type { Observations } from './observations'

interface TokenCounts {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

interface AggregateSnapshot {
  eventID: string
  tokens: TokenCounts
  cost: number | null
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

interface DeferredUsage {
  session: string
  fields: Record<string, unknown>
  id: string
  aux?: { queueKey: string; requestKey: string }
}

const MAX_DEFERRED_PER_ROOT = 64

function isRecoveryPending(error: any): boolean {
  return error?.code === 'research_control_recovery_pending'
}

export class NativeObservations {
  private auxiliary = new Map<string, string[]>()
  private seen = new Map<string, Set<string>>()
  private inFlightPrimary = new Map<string, number>()
  private pendingAggregate = new Map<string, AggregateSnapshot>()
  private saveQueue = new Map<string, Promise<void>>()
  private deferred = new Map<string, DeferredUsage[]>()
  private readyRoots = new Set<string>()
  constructor(private research: Research, private log: Observations) {}

  forget(session: string): void {
    this.seen.delete(session)
    this.inFlightPrimary.delete(session)
    this.pendingAggregate.delete(session)
    this.saveQueue.delete(session)
    for (const key of this.auxiliary.keys()) if (key.startsWith(session + ':')) this.auxiliary.delete(key)
    for (const [root, items] of this.deferred) {
      const kept = items.filter(item => item.session !== session)
      if (kept.length) this.deferred.set(root, kept)
      else this.deferred.delete(root)
    }
  }

  markRootReady(root: string): void {
    this.readyRoots.add(root)
    const queued = this.deferred.get(root)
    if (!queued?.length) return
    this.deferred.delete(root)
    for (const item of queued) {
      void this.enqueue(item.session, () => this.persist(root, item, false))
    }
  }

  private defer(root: string, item: DeferredUsage): void {
    if (this.readyRoots.has(root)) {
      void this.enqueue(item.session, () => this.persist(root, item, false))
      return
    }
    const list = this.deferred.get(root) ?? []
    if (list.length < MAX_DEFERRED_PER_ROOT) {
      list.push(item)
      this.deferred.set(root, list)
    }
  }

  private async persist(root: string, item: DeferredUsage, allowDefer: boolean): Promise<void> {
    try {
      const res: any = await this.research.call('runtime_native_event', item.session, { fields: item.fields }, `native:${item.id}`)
      if (item.aux && res?.aggregate_reconcile !== 'zero_delta') {
        this.consumePendingAux(item.aux.queueKey, item.aux.requestKey)
      }
    } catch (error: any) {
      if (allowDefer && isRecoveryPending(error)) {
        this.defer(root, item)
        return
      }
      this.log.append(root, {
        phase: 'coverage_gap', source: 'native_usage', session_id: item.session, event_id: item.id,
        error_code: error?.code ?? 'storage_unavailable',
      })
    }
  }

  private peekPendingAux(session: string): { queueKey: string; kind: string; requestKey: string } | null {
    // Prioritize compaction queue first, then any other open auxiliary kind for this session.
    const preferred = `${session}:compaction`
    const keys = [preferred, ...[...this.auxiliary.keys()].filter(k => k.startsWith(session + ':') && k !== preferred)]
    for (const queueKey of keys) {
      const queue = this.auxiliary.get(queueKey)
      if (!queue?.length) continue
      return { queueKey, kind: queueKey.slice(session.length + 1), requestKey: queue[0]! }
    }
    return null
  }

  private consumePendingAux(queueKey: string, requestKey: string): void {
    const queue = this.auxiliary.get(queueKey)
    if (!queue?.length) return
    const idx = queue.indexOf(requestKey)
    if (idx !== -1) queue.splice(idx, 1)
    if (!queue.length) this.auxiliary.delete(queueKey)
  }

  private enqueue(session: string, work: () => Promise<void>): Promise<void> {
    const prior = this.saveQueue.get(session) ?? Promise.resolve()
    const next = prior.then(work)
    const tracked = next.finally(() => {
      if (this.saveQueue.get(session) === tracked) this.saveQueue.delete(session)
    })
    this.saveQueue.set(session, tracked)
    return tracked
  }

  private reconcileAggregate(session: string): void {
    if ((this.inFlightPrimary.get(session) ?? 0) > 0) return
    const snapshot = this.pendingAggregate.get(session)
    if (!snapshot) return
    if (!this.peekPendingAux(session)) return
    const seen = this.seen.get(session) ?? new Set<string>()
    const dedupKey = `agg:${snapshot.eventID}`
    if (seen.has(dedupKey)) {
      this.pendingAggregate.delete(session)
      return
    }
    seen.add(dedupKey)
    this.seen.set(session, seen)
    this.pendingAggregate.delete(session)
    // Run inside the serialized per-session queue so earlier step.ended/aux:started writes
    // are committed first, and only pop the aux entry if Python actually settled it (never on zero_delta).
    void this.enqueue(session, async () => {
      const aux = this.peekPendingAux(session)
      if (!aux) return
      const root = this.research.rootOf(session)
      if (!root) return
      const fields = {
        phase: 'completed',
        source_key: `aux-agg:${snapshot.eventID}`,
        kind: aux.kind,
        request_key: aux.requestKey,
        aggregate_tokens: snapshot.tokens,
        aggregate_cost: snapshot.cost,
      }
      this.log.append(root, { ...fields, phase: 'native_usage', usage_phase: fields.phase, session_id: session, event_id: dedupKey })
      await this.persist(root, { session, fields, id: dedupKey, aux }, true)
    })
  }

  private save(session: string, fields: Record<string, unknown>, id: string): Promise<void> {
    const root = this.research.rootOf(session)!
    this.log.append(root, { ...fields, phase: 'native_usage', usage_phase: fields.phase, session_id: session, event_id: id })
    return this.enqueue(session, () => this.persist(root, { session, fields, id }, true))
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
