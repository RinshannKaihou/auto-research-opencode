/**
 * Ten orthogonal research tools, JSON-Schema parameter validation, and role-based tool filtering.
 * Replaces the legacy 27-tool surface while preserving full coordinator/node/specialist capability.
 */
import type { Role } from "../core/types"

export type Spec = {
  type?: "string" | "number" | "boolean" | "array" | "object"
  required?: boolean
  enum?: readonly unknown[]
  description?: string
  items?: Spec
  properties?: Record<string, Spec>
  additionalProperties?: boolean
}

export interface ToolDef {
  name: string
  description: string
  roles: readonly Role[]
  writes: boolean
  parameters: Record<string, Spec>
}

export const COORDINATOR_NATIVE_READS = new Set(["read", "glob", "grep"])
const BLOCKED_IN_RESEARCH = new Set(["subagent", "question"])

export function jsonSchema(spec: Spec): Record<string, unknown> {
  const { required: _req, properties, items, ...rest } = spec
  const out: Record<string, unknown> = { ...rest }
  if (spec.type === "object") {
    out.properties = Object.fromEntries(
      Object.entries(properties ?? {}).map(([k, v]) => [k, jsonSchema(v)]),
    )
    const req = Object.entries(properties ?? {})
      .filter(([, v]) => v.required)
      .map(([k]) => k)
    if (req.length) out.required = req
  }
  if (spec.type === "array" && items) out.items = jsonSchema(items)
  return out
}

export function parameters(specs: Record<string, Spec>): Record<string, unknown> {
  return jsonSchema({ type: "object", additionalProperties: false, properties: specs })
}

function validateValue(value: unknown, spec: Spec, path: string): void {
  if (value === undefined) {
    if (spec.required) throw new Error(`${path} is required`)
    return
  }
  if (spec.type === "string" && typeof value !== "string") throw new Error(`${path} must be text`)
  if (spec.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
    throw new Error(`${path} must be a finite number`)
  }
  if (spec.type === "boolean" && typeof value !== "boolean") throw new Error(`${path} must be boolean`)
  if (spec.type === "array") {
    if (!Array.isArray(value)) throw new Error(`${path} must be an array`)
    value.forEach((item, i) => validateValue(item, spec.items ?? {}, `${path}[${i}]`))
  }
  if (spec.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${path} must be an object`)
    const obj = value as Record<string, unknown>
    const props = spec.properties ?? {}
    if (spec.additionalProperties !== true && spec.properties) {
      for (const k of Object.keys(obj)) {
        if (!(k in props)) throw new Error(`${path}.${k} is not an allowed parameter`)
      }
    }
    for (const [k, child] of Object.entries(props)) {
      validateValue(obj[k], child, `${path}.${k}`)
    }
  }
  if (spec.enum && !spec.enum.includes(value)) throw new Error(`${path} must be one of ${spec.enum.join(", ")}`)
}

export function validateArgs(args: unknown, specs: Record<string, Spec>): Record<string, any> {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error("tool arguments must be an object")
  }
  const obj = args as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!(key in specs)) throw new Error(`Unknown parameter: ${key}`)
  }
  for (const [name, spec] of Object.entries(specs)) {
    validateValue(obj[name], spec, name)
  }
  return obj
}

const SPECIALIST_TASK_SPEC: Spec = {
  type: "object",
  properties: {
    label: { type: "string", required: true, description: "Short label for this specialist review" },
    question: { type: "string", required: true, description: "Focused question for the specialist" },
    purpose: { type: "string", description: "Purpose (e.g. verify, critique, audit)" },
    inputs: { type: "array", items: { type: "string" }, description: "Frozen refs (pub/P-…#item or spec/S-…)" },
    context_mode: { type: "string", enum: ["research", "blind"], description: "research (default) or blind" },
    tool_scope: { type: "array", items: { type: "string" }, description: "Optional narrower read-only tool allowlist" },
    deliverable: { type: "string" },
    completion_criteria: { type: "string" },
    report_requirements: { type: "string" },
  },
}

export const TOOLS: readonly ToolDef[] = [
  {
    name: "research_propose",
    description:
      "Propose a new research node or close an inactive node (action='close'). After any node in the current generation finishes, attach follow-ups via parent_id (non-blocking lineage: refine/review/revise/retry/branch) or depends_on (blocking until done), or pass root=true for an independent branch.",
    roles: ["main"],
    writes: true,
    parameters: {
      action: { type: "string", enum: ["propose", "close"], description: "Default: propose" },
      question: { type: "string", description: "Research question for the new node (required when proposing)" },
      parent_id: {
        type: "string",
        description:
          "Parent node ID for follow-up/review/revision/retry/branch lineage (non-blocking; allowed even if parent is blocked/failed/running)",
      },
      depends_on: {
        type: "array",
        items: { type: "string" },
        description: "Hard prerequisite node IDs that must all finish 'done' before dispatch (e.g. merge/synthesis)",
      },
      route_tag: { type: "string", description: "Optional route/branch tag for multi-route comparison" },
      root: {
        type: "boolean",
        description: "Set true only to explicitly open a new independent root branch after earlier nodes have finished",
      },
      node_id: { type: "string", description: "Target node ID when action='close'" },
      reason: { type: "string", description: "Reason when closing a node" },
    },
  },
  {
    name: "research_dispatch",
    description: "Enqueue a proposed research node for execution in its own isolated session and workspace.",
    roles: ["main"],
    writes: true,
    parameters: {
      node_id: { type: "string", required: true, description: "Node ID to dispatch (e.g. X-001)" },
    },
  },
  {
    name: "research_wait",
    description:
      "Pause the coordinator until dispatched nodes finish, OR pass ask_user to pause and request a human decision on goal ambiguity or major tradeoffs.",
    roles: ["main"],
    writes: true,
    parameters: {
      task_ids: { type: "array", items: { type: "string" }, description: "Optional task IDs to wait for" },
      ask_user: { type: "string", description: "Question to ask the user (pauses main session as awaiting_user)" },
      options: { type: "array", items: { type: "string" }, description: "Optional candidate choices when asking user" },
    },
  },
  {
    name: "research_conclude",
    description:
      "Conclude the current research generation with a complete frozen final_ref, outcome, remaining gaps, and explicit review declaration. Optional export_to atomically copies final_ref with SHA-256 verification.",
    roles: ["main"],
    writes: true,
    parameters: {
      summary: { type: "string", required: true },
      final_ref: { type: "string", required: true, description: "Frozen ref (pub/P-…#item) from a complete publication" },
      outcome: { type: "string", required: true, enum: ["answered", "partial", "unresolved"] },
      gaps: { type: "array", required: true, items: { type: "string" }, description: "Remaining unresolved gaps (required for partial/unresolved)" },
      review: {
        type: "object",
        required: true,
        properties: {
          status: { type: "string", required: true, enum: ["unreviewed", "partial", "reviewed"] },
          refs: { type: "array", required: true, items: { type: "string" } },
          limitations: { type: "array", required: true, items: { type: "string" } },
        },
      },
      export_to: { type: "string", description: "Optional project-relative export path (e.g. answer.md)" },
    },
  },
  {
    name: "research_finish",
    description: "Finish this node's execution turn and hand summary + published materials back to the coordinator.",
    roles: ["node"],
    writes: true,
    parameters: {
      state: { type: "string", required: true, enum: ["done", "blocked", "failed"] },
      summary: { type: "string", required: true, description: "Concise evidence-backed summary of results or blocker" },
    },
  },
  {
    name: "research_delegate",
    description:
      "Delegate one read-only/blind specialist (pass label + question) or a parallel batch (pass tasks array). Use sparingly for high-leverage substantive verification (typically 1–2 focused reviews per node; avoid mechanical byte-slice diffs or repeated full re-audits). Blind mode requires non-empty inputs[].",
    roles: ["node"],
    writes: true,
    parameters: {
      ...SPECIALIST_TASK_SPEC.properties,
      label: { type: "string", description: "Short label (required for single delegation)" },
      question: { type: "string", description: "Focused question (required for single delegation)" },
      tasks: { type: "array", items: SPECIALIST_TASK_SPEC, description: "Batch of 1..fanout specialist tasks" },
    },
  },
  {
    name: "research_publish",
    description:
      "Freeze workspace files or inline text into immutable SHA-256 artifacts (pub/P-…#item). Bind claims via knowledge_refs (top-level or per-item); optional is_deliverable marks the project deliverable; export_to atomically copies the first item.",
    roles: ["main", "node"],
    writes: true,
    parameters: {
      status: { type: "string", required: true, enum: ["complete", "partial"] },
      summary: { type: "string", required: true },
      title: { type: "string" },
      knowledge_refs: { type: "array", items: { type: "string" }, description: "Knowledge refs (knowledge/K-xxx@rev) supported or reported by this publication" },
      items: {
        type: "array",
        required: true,
        items: {
          type: "object",
          properties: {
            item_id: { type: "string", required: true },
            path: {
              type: "string",
              description: "Path relative to your node workspace (leading workspaces/<nodeId>/ is also accepted for nodes; project-relative for main)",
            },
            content: { type: "string", description: "Inline UTF-8 text content when not publishing an existing file" },
            mime: { type: "string" },
            knowledge_refs: { type: "array", items: { type: "string" }, description: "Optional knowledge refs bound to this item" },
          },
        },
      },
      is_deliverable: { type: "boolean" },
      export_to: { type: "string", description: "Optional project-relative export path" },
    },
  },
  {
    name: "research_record",
    description:
      "Record verifiable research state: action='knowledge' (with optional JSON field checks[]), 'revise' (with change_kind retract/correct/narrow/reword & downstream impact propagation), 'relate' (grounded_in vs motivated_by + optional review_kind/result/limitations), 'checkpoint', or 'note'.",
    roles: ["main", "node"],
    writes: true,
    parameters: {
      action: { type: "string", required: true, enum: ["knowledge", "revise", "relate", "checkpoint", "note"] },
      kind: { type: "string", enum: ["observation", "claim", "lesson", "hypothesis", "decision", "open_question"] },
      statement: { type: "string" },
      conditions: { type: "string" },
      evidence_refs: { type: "array", items: { type: "string" } },
      checks: {
        type: "array",
        description: "Optional machine-verifiable JSON field checks (claim/observation only)",
        items: {
          type: "object",
          properties: {
            ref: { type: "string", required: true, description: "Frozen ref (pub/P-…#item or spec/S-…)" },
            path: { type: "string", required: true, description: "RFC 6901 JSON Pointer (e.g. /metrics/p95)" },
            op: { type: "string", required: true, enum: ["eq", "approx", "lt", "le", "gt", "ge"] },
            value: { description: "Expected scalar value (string, finite number, boolean, or null)" },
            tolerance: { type: "number", description: "Non-negative tolerance (required when op='approx')" },
          },
        },
      },
      ref: { type: "string", description: "Target knowledge/K-xxx@rev for action='revise'" },
      status: { type: "string", enum: ["active", "challenged", "retracted"] },
      change_kind: { type: "string", enum: ["retract", "correct", "narrow", "reword"], description: "Change semantics for action='revise'" },
      affected_scope_mode: { type: "string", enum: ["versions", "none", "unknown"], description: "Which prior versions are invalidated on revise" },
      affected_scope: { type: "array", items: { type: "string" }, description: "Exact versions (knowledge/K-xxx@rev) when affected_scope_mode='versions'" },
      reason: { type: "string" },
      source_ref: { type: "string" },
      target_ref: { type: "string" },
      label: {
        type: "string",
        enum: ["grounded_in", "motivated_by", "answers", "complements", "supports", "challenges", "supersedes", "depends_on"],
      },
      review_kind: {
        type: "string",
        enum: ["citation_scope", "semantic_inference", "recompute", "reimplementation", "adversarial_test"],
      },
      result: { type: "string", enum: ["supports", "challenges", "inconclusive"] },
      limitations: { type: "array", items: { type: "string" } },
      note: { type: "string" },
      state: { type: "string", description: "Checkpoint state text for action='checkpoint'" },
      expected_version: { type: "number", description: "Optional optimistic lock version for checkpoint" },
      text: { type: "string", description: "Freeform text for action='note'" },
    },
  },
  {
    name: "research_query",
    description:
      "Read frozen publications/specialist reports by `ref` (UTF-8 byte paginated with offset/limit), copy a frozen pub/spec artifact byte-for-byte into your node workspace via `copy_to` (node-only), or browse ledger collections (`summary`, `nodes`, `tasks`, `publications`, `knowledge`, `specialists`, `relations`, `events`).",
    roles: ["main", "node", "specialist"],
    writes: false,
    parameters: {
      ref: { type: "string", description: "Specific ref: pub/P-001#report, knowledge/K-001@1, or spec/S-001" },
      copy_to: {
        type: "string",
        description:
          "Node-only with `ref`: atomically copy a frozen pub/spec artifact byte-for-byte into your node workspace (workspace-relative path, e.g. answer.md) for direct editing without manual transcription",
      },
      collection: {
        type: "string",
        enum: ["summary", "nodes", "tasks", "publications", "knowledge", "specialists", "relations", "events"],
      },
      node_id: { type: "string" },
      kind: { type: "string" },
      status: { type: "string" },
      offset: { type: "number" },
      limit: { type: "number" },
    },
  },
  {
    name: "research_read_input",
    description: "Specialist-only paginated reader for assigned materials (`input-1`, `input-2`, ...).",
    roles: ["specialist"],
    writes: false,
    parameters: {
      input: { type: "string", required: true, description: "Assigned input slot such as input-1" },
      offset: { type: "number" },
      limit: { type: "number" },
    },
  },
]

export const TOOL_MAP = new Map<string, ToolDef>(TOOLS.map((t) => [t.name, t]))
export const TOOL_NAMES = new Set<string>(TOOLS.map((t) => t.name))

/** Decide whether `toolName` stays visible/callable in a request for the given session role. */
export function keepsTool(
  toolName: string,
  associated: boolean,
  role: Role | undefined,
  specialistTools: readonly string[] = [],
): boolean {
  const def = TOOL_MAP.get(toolName)
  if (!associated) return !def
  if (role === "specialist") return specialistTools.includes(toolName)
  if (role === "main") {
    if (def) return def.roles.includes("main")
    return COORDINATOR_NATIVE_READS.has(toolName)
  }
  if (role === "node") {
    if (def) return def.roles.includes("node")
    return !BLOCKED_IN_RESEARCH.has(toolName)
  }
  // Unrecognized role fails closed to read-only.
  return COORDINATOR_NATIVE_READS.has(toolName) || toolName === "research_query"
}
