/**
 * Machine-verifiable JSON field checks against immutable frozen artifacts (RFC 6901 JSON Pointer).
 * Checks verify declared numeric/scalar fields against frozen bytes; they flag mismatches early
 * and block `answered` conclusions on inconsistency, without claiming proof of scientific truth.
 */
import { verifyObject } from "./artifacts"
import {
  ResearchError,
  type FieldCheckOp,
  type FieldCheckResult,
  type FieldCheckSpec,
  type KnowledgeKind,
} from "./types"

const NUMERIC_OPS = new Set<FieldCheckOp>(["approx", "lt", "le", "gt", "ge"])
const ALL_OPS = new Set<FieldCheckOp>(["eq", "approx", "lt", "le", "gt", "ge"])
const ALLOWED_FIELDS = new Set(["ref", "path", "op", "value", "tolerance"])

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function scalarKind(value: unknown): "null" | "boolean" | "number" | "string" | "container" {
  if (value === null) return "null"
  if (typeof value === "boolean") return "boolean"
  if (typeof value === "number") return "number"
  if (typeof value === "string") return "string"
  return "container"
}

/** Resolve an RFC 6901 JSON Pointer against a parsed JSON document. */
export function resolveJsonPointer(document: unknown, pointer: string): { present: boolean; value: unknown } {
  if (pointer === "") return { present: true, value: document }
  let current: unknown = document
  for (const raw of pointer.slice(1).split("/")) {
    const token = raw.replaceAll("~1", "/").replaceAll("~0", "~")
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(token)) return { present: false, value: undefined }
      const idx = Number(token)
      if (idx >= current.length) return { present: false, value: undefined }
      current = current[idx]
    } else if (current && typeof current === "object") {
      if (!Object.prototype.hasOwnProperty.call(current, token)) return { present: false, value: undefined }
      current = (current as Record<string, unknown>)[token]
    } else {
      return { present: false, value: undefined }
    }
  }
  return { present: true, value: current }
}

/** Validate declared check specs and evaluate them once against verified frozen artifact bytes. */
export function evaluateFieldChecks(
  root: string,
  kind: KnowledgeKind,
  specs: unknown,
  resolveSha: (ref: string) => { sha256: string },
): FieldCheckResult[] {
  if (specs === undefined || specs === null) return []
  if (!Array.isArray(specs)) throw new ResearchError("invalid_checks", "checks 必须是数组")
  if (!specs.length) return []
  if (kind !== "claim" && kind !== "observation") {
    throw new ResearchError("checks_kind_not_checkable", `仅 claim / observation 支持字段检查（当前：${kind}）`)
  }

  const normalized: { spec: FieldCheckSpec; sha256: string }[] = []
  for (let i = 0; i < specs.length; i++) {
    const raw = specs[i]
    const fail = (reason: string): never => {
      throw new ResearchError("invalid_checks", `checks[${i}]: ${reason}`)
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("must be an object")
    const obj = raw as Record<string, unknown>
    for (const key of Object.keys(obj)) {
      if (!ALLOWED_FIELDS.has(key)) fail(`unknown_field (${key})`)
    }
    const ref = typeof obj.ref === "string" ? obj.ref.trim() : ""
    if (!ref || (!ref.startsWith("pub/") && !ref.startsWith("spec/"))) fail("not_frozen")
    const resolved = resolveSha(ref)

    const rawPath = obj.path
    if (typeof rawPath !== "string" || (rawPath !== "" && !rawPath.startsWith("/")) || /~(?![01])/.test(rawPath)) {
      fail("bad_pointer")
    }
    const path = rawPath as string
    const op = obj.op as FieldCheckOp
    if (typeof op !== "string" || !ALL_OPS.has(op)) fail("bad_op")
    if (!("value" in obj)) fail("invalid_value")
    const value = obj.value
    const vKind = scalarKind(value)
    if (vKind === "container" || (vKind === "number" && !isFiniteNumber(value))) fail("invalid_value")
    if (NUMERIC_OPS.has(op) && !isFiniteNumber(value)) fail("invalid_value")

    let tolerance: number | undefined
    if (op === "approx") {
      if (!("tolerance" in obj)) fail("tolerance_required")
      const rawTol = obj.tolerance
      if (!isFiniteNumber(rawTol)) fail("invalid_tolerance")
      const tol = rawTol as number
      if (tol < 0) fail("negative_tolerance")
      tolerance = tol
    } else if ("tolerance" in obj && obj.tolerance !== undefined) {
      fail("tolerance_not_allowed")
    }

    normalized.push({
      spec: {
        ref,
        path,
        op,
        value: value as FieldCheckSpec["value"],
        ...(tolerance !== undefined ? { tolerance } : {}),
      },
      sha256: resolved.sha256,
    })
  }

  const parsedDocs = new Map<string, { ok: true; doc: unknown } | { ok: false }>()
  return normalized.map(({ spec, sha256 }) => {
    let cached = parsedDocs.get(sha256)
    if (!cached) {
      try {
        const bytes = verifyObject(root, sha256)
        cached = { ok: true, doc: JSON.parse(bytes.toString("utf8")) }
      } catch {
        cached = { ok: false }
      }
      parsedDocs.set(sha256, cached)
    }
    if (!cached.ok) {
      return { ...spec, result: "not_checkable", reason: "unsupported_format", observed: null, sha256 }
    }
    const ptr = resolveJsonPointer(cached.doc, spec.path)
    if (!ptr.present) {
      return { ...spec, result: "not_checkable", reason: "missing_value", observed: null, sha256 }
    }
    const observedText = JSON.stringify(ptr.value)?.slice(0, 200) ?? "null"
    const oKind = scalarKind(ptr.value)
    if (oKind === "container") {
      return { ...spec, result: "not_checkable", reason: "not_a_scalar", observed: observedText, sha256 }
    }
    if (NUMERIC_OPS.has(spec.op) || (spec.op === "eq" && typeof spec.value === "number")) {
      if (oKind === "number" && !isFiniteNumber(ptr.value)) {
        return { ...spec, result: "not_checkable", reason: "invalid_number", observed: observedText, sha256 }
      }
      if (NUMERIC_OPS.has(spec.op) && !isFiniteNumber(ptr.value)) {
        return { ...spec, result: "not_checkable", reason: "invalid_number", observed: observedText, sha256 }
      }
    }
    if (spec.op === "eq") {
      if (oKind !== scalarKind(spec.value)) {
        return { ...spec, result: "inconsistent", reason: "type_mismatch", observed: observedText, sha256 }
      }
      const holds = ptr.value === spec.value
      return { ...spec, result: holds ? "consistent" : "inconsistent", reason: holds ? null : "value_mismatch", observed: observedText, sha256 }
    }
    const obsNum = ptr.value as number
    const targetNum = spec.value as number
    const holds =
      spec.op === "approx"
        ? Math.abs(obsNum - targetNum) <= spec.tolerance!
        : spec.op === "lt"
          ? obsNum < targetNum
          : spec.op === "le"
            ? obsNum <= targetNum
            : spec.op === "gt"
              ? obsNum > targetNum
              : obsNum >= targetNum
    return { ...spec, result: holds ? "consistent" : "inconsistent", reason: holds ? null : "value_mismatch", observed: observedText, sha256 }
  })
}
