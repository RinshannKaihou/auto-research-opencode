/**
 * Immutable content-addressed artifact store, node workspace isolation,
 * atomic verified export (`export_to`), and UTF-8 safe byte-sliced reads.
 */
import { createHash, randomUUID } from "node:crypto"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { canonicalPath } from "./registry"
import { LEDGER_DIR, ResearchError } from "./types"

const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024
const MAX_READ_LIMIT = 65_536

export interface StoredObject {
  sha256: string
  bytes: number
  mime: string
  objectPath: string
}

export interface SliceResult {
  text: string
  offset: number
  limit: number
  bytesRead: number
  totalBytes: number
  nextOffset: number | null
  sha256: string
}

export interface ExportResult {
  ref: string
  targetPath: string
  sha256: string
  bytes: number
}

export interface StageResult {
  ref: string
  workspacePath: string
  path: string
  sha256: string
  bytes: number
}

export function objectsDir(root: string): string {
  return join(root, LEDGER_DIR, "objects")
}

export function objectPathFor(root: string, sha256: string): string {
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new ResearchError("invalid_sha256", `Invalid object hash: ${sha256}`)
  }
  return join(objectsDir(root), sha256.slice(0, 2), sha256)
}

export function ensureNodeWorkspace(root: string, nodeId: string): string {
  if (!/^X-\d+$/.test(nodeId)) {
    throw new ResearchError("invalid_node_id", `Invalid node ID: ${nodeId}`)
  }
  const dir = join(root, "workspaces", nodeId)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function sha256Bytes(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}

export function guessMime(path: string): string {
  switch (extname(path).toLowerCase()) {
    case ".md":
    case ".markdown":
      return "text/markdown"
    case ".json":
    case ".jsonl":
      return "application/json"
    case ".csv":
      return "text/csv"
    case ".txt":
    case ".log":
      return "text/plain"
    case ".py":
    case ".ts":
    case ".tsx":
    case ".js":
    case ".sh":
      return "text/plain"
    default:
      return "application/octet-stream"
  }
}

/** Resolve a relative path strictly inside `baseDir`, rejecting traversal and symlinks escaping `baseDir`. */
export function resolveInside(baseDir: string, rawPath: string): string {
  if (!rawPath || typeof rawPath !== "string") {
    throw new ResearchError("invalid_path", "File path is required")
  }
  if (rawPath.includes("\0")) {
    throw new ResearchError("invalid_path", "File path contains null byte")
  }
  const base = canonicalPath(baseDir)
  const escapes = (r: string) => r === ".." || r.startsWith(`..${sep}`) || isAbsolute(r)
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(base, rawPath)
  const rel = relative(base, candidate)
  if (escapes(rel)) {
    throw new ResearchError("path_outside_root", `Path escapes allowed directory: ${rawPath}`)
  }
  if (existsSync(candidate)) {
    const real = canonicalPath(candidate)
    const realRel = relative(base, real)
    if (escapes(realRel)) {
      throw new ResearchError("path_outside_root", `Symlink escapes allowed directory: ${rawPath}`)
    }
  }
  return candidate
}

/** Freeze raw bytes into `<root>/.research/objects/<aa>/<sha256>` with read-only permissions. */
export function storeBytes(root: string, data: Buffer, mime = "text/plain"): StoredObject {
  if (data.byteLength > MAX_ARTIFACT_BYTES) {
    throw new ResearchError("artifact_too_large", `Artifact exceeds ${MAX_ARTIFACT_BYTES} bytes`)
  }
  const sha256 = sha256Bytes(data)
  const dest = objectPathFor(root, sha256)
  if (!existsSync(dest)) {
    mkdirSync(dirname(dest), { recursive: true })
    const tmp = `${dest}.tmp.${randomUUID()}`
    try {
      writeFileSync(tmp, data, { mode: 0o600 })
      chmodSync(tmp, 0o444)
      renameSync(tmp, dest)
    } catch (error) {
      try {
        unlinkSync(tmp)
      } catch {}
      if (!existsSync(dest)) throw error
    }
  }
  return { sha256, bytes: data.byteLength, mime, objectPath: dest }
}

/** Freeze an existing file located inside `allowedBase` (project root or node workspace). */
export function freezeFile(root: string, allowedBase: string, filePath: string): StoredObject {
  const full = resolveInside(allowedBase, filePath)
  if (!existsSync(full)) {
    throw new ResearchError("file_not_found", `File not found: ${filePath}`)
  }
  const st = lstatSync(full)
  if (st.isSymbolicLink()) {
    const real = canonicalPath(full)
    resolveInside(allowedBase, real)
  }
  const realSt = statSync(full)
  if (!realSt.isFile()) {
    throw new ResearchError("not_a_file", `Path is not a regular file: ${filePath}`)
  }
  if (realSt.size > MAX_ARTIFACT_BYTES) {
    throw new ResearchError("artifact_too_large", `File exceeds ${MAX_ARTIFACT_BYTES} bytes: ${filePath}`)
  }
  const data = readFileSync(full)
  return storeBytes(root, data, guessMime(full))
}

/** Verify that a stored object still exists and matches its recorded SHA-256. */
export function verifyObject(root: string, sha256: string): Buffer {
  const path = objectPathFor(root, sha256)
  if (!existsSync(path)) {
    throw new ResearchError("artifact_missing", `Stored object missing: ${sha256}`)
  }
  const data = readFileSync(path)
  if (sha256Bytes(data) !== sha256) {
    throw new ResearchError("artifact_corrupted", `Stored object hash mismatch: ${sha256}`)
  }
  return data
}

function assertNotReservedPath(root: string, candidatePath: string, allowRoot: boolean, originalTarget: string): string {
  const rel = relative(canonicalPath(root), candidatePath)
  if (!rel) {
    if (!allowRoot) {
      throw new ResearchError("invalid_export_path", `Cannot export inside root: ${originalTarget}`)
    }
    return rel
  }
  const badSegment = rel.split(sep).find((seg) => seg === LEDGER_DIR || seg === ".git")
  if (badSegment) {
    throw new ResearchError("invalid_export_path", `Cannot export inside ${badSegment}: ${originalTarget}`)
  }
  return rel
}

/**
 * Normalize a node workspace path, transparently stripping a redundant leading
 * `workspaces/<selfNodeId>/` prefix (since native read/write/edit use project-root paths
 * while research_publish/copy_to resolve inside the node's own workspace).
 */
export function normalizeNodeWorkspacePath(
  root: string,
  workspacePath: string,
  rawPath: string,
  options: { forWrite?: boolean } = {},
): string {
  if (!rawPath || typeof rawPath !== "string") {
    throw new ResearchError("invalid_path", "File path is required")
  }
  if (rawPath.includes("\0")) {
    throw new ResearchError("invalid_path", "File path contains null byte")
  }
  const trimmed = rawPath.trim()
  if (!trimmed) throw new ResearchError("invalid_path", "File path is required")
  if (isAbsolute(trimmed)) return trimmed

  const wsRel = relative(canonicalPath(root), canonicalPath(workspacePath)).split(sep).join("/")
  const norm = trimmed.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "")
  if (wsRel && (norm === wsRel || norm.startsWith(`${wsRel}/`))) {
    // For reads/publish, preserve a literal nested file only when the path has no `..` traversal segments.
    if (!options.forWrite && !norm.split("/").includes("..")) {
      try {
        if (existsSync(resolveInside(workspacePath, trimmed))) return trimmed
      } catch {}
    }
    const stripped = norm === wsRel ? "" : norm.slice(wsRel.length + 1)
    if (!stripped) {
      throw new ResearchError("invalid_path", `Path points to node workspace directory itself: ${rawPath}`)
    }
    return stripped
  }
  if (options.forWrite && (norm === "workspaces" || norm.startsWith("workspaces/"))) {
    throw new ResearchError("path_outside_root", `copy_to must stay inside this node workspace (${wsRel}/): ${rawPath}`)
  }
  return trimmed
}

function atomicWriteVerified(
  root: string,
  baseDir: string,
  sha256: string,
  target: string,
  originalTarget: string,
  mismatchCode: string,
  rejectSymlinkTarget: boolean,
): Buffer {
  let targetStat: ReturnType<typeof lstatSync> | null = null
  try {
    targetStat = lstatSync(target)
  } catch {}
  if (targetStat) {
    if (rejectSymlinkTarget && targetStat.isSymbolicLink()) {
      throw new ResearchError("path_outside_root", `Cannot overwrite symlink via copy_to: ${originalTarget}`)
    }
    if (!targetStat.isSymbolicLink() && statSync(target).isDirectory()) {
      throw new ResearchError("not_a_file", `Target path is a directory: ${originalTarget}`)
    }
  }
  // Verify the nearest existing ancestor directory stays inside baseDir and outside reserved dirs before creating subdirectories.
  let ancestor = dirname(target)
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor)
    if (parent === ancestor) break
    ancestor = parent
  }
  const realAncestor = canonicalPath(ancestor)
  resolveInside(baseDir, realAncestor)
  assertNotReservedPath(baseDir, realAncestor, true, originalTarget)
  const data = verifyObject(root, sha256)
  mkdirSync(dirname(target), { recursive: true })
  const realParent = canonicalPath(dirname(target))
  resolveInside(baseDir, realParent)
  assertNotReservedPath(baseDir, realParent, true, originalTarget)
  const tmp = `${target}.tmp.${randomUUID()}`
  try {
    writeFileSync(tmp, data)
    renameSync(tmp, target)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {}
    throw error
  }
  const written = readFileSync(target)
  if (sha256Bytes(written) !== sha256) {
    throw new ResearchError(mismatchCode, `Write verification failed for ${originalTarget}`)
  }
  return data
}

/** Atomically export a verified frozen object to a relative path inside the project root (not inside `.research/` or `.git/`). */
export function exportObject(root: string, ref: string, sha256: string, targetRelPath: string): ExportResult {
  if (!targetRelPath || isAbsolute(targetRelPath)) {
    throw new ResearchError("invalid_export_path", `export_to must be a relative path inside project root: ${targetRelPath}`)
  }
  const target = resolveInside(root, targetRelPath)
  const relFromRoot = assertNotReservedPath(root, target, false, targetRelPath)
  const data = atomicWriteVerified(root, root, sha256, target, targetRelPath, "export_hash_mismatch", false)
  return { ref, targetPath: relFromRoot.split(sep).join("/"), sha256, bytes: data.byteLength }
}

/** Atomically copy a verified frozen object byte-for-byte into a node's own workspace directory. */
export function stageObjectToWorkspace(
  root: string,
  workspacePath: string,
  ref: string,
  sha256: string,
  targetRelPath: string,
): StageResult {
  const normalized = normalizeNodeWorkspacePath(root, workspacePath, targetRelPath, { forWrite: true })
  if (isAbsolute(normalized)) {
    throw new ResearchError("invalid_path", `copy_to must be a relative path inside your node workspace: ${targetRelPath}`)
  }
  const target = resolveInside(workspacePath, normalized)
  const relFromWs = assertNotReservedPath(workspacePath, target, false, targetRelPath)
  const data = atomicWriteVerified(root, workspacePath, sha256, target, targetRelPath, "stage_hash_mismatch", true)
  const relFromRoot = relative(canonicalPath(root), target).split(sep).join("/")
  return {
    ref,
    workspacePath: relFromWs.split(sep).join("/"),
    path: relFromRoot,
    sha256,
    bytes: data.byteLength,
  }
}

/**
 * Read a UTF-8 byte-bounded slice from a frozen object without splitting multi-byte characters.
 */
export function readObjectSlice(root: string, sha256: string, offset = 0, limit = 8192): SliceResult {
  const safeOffset = Math.max(0, Math.floor(offset))
  const safeLimit = Math.max(256, Math.min(MAX_READ_LIMIT, Math.floor(limit)))
  const path = objectPathFor(root, sha256)
  if (!existsSync(path)) {
    throw new ResearchError("artifact_missing", `Stored object missing: ${sha256}`)
  }
  const totalBytes = statSync(path).size
  if (safeOffset >= totalBytes) {
    return { text: "", offset: safeOffset, limit: safeLimit, bytesRead: 0, totalBytes, nextOffset: null, sha256 }
  }
  const want = Math.min(safeLimit, totalBytes - safeOffset)
  const buf = Buffer.alloc(want)
  const fd = openSync(path, "r")
  let n = 0
  try {
    n = readSync(fd, buf, 0, want, safeOffset)
  } finally {
    closeSync(fd)
  }
  let end = n
  // Back off partial trailing UTF-8 sequence when more bytes follow.
  if (safeOffset + end < totalBytes && end > 0) {
    let lead = end - 1
    while (lead > 0 && end - lead < 4 && (buf[lead]! & 0xc0) === 0x80) lead--
    const b = buf[lead]!
    const seqLen = b < 0x80 ? 1 : (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1
    if (lead + seqLen > end) end = lead
  }
  const slice = buf.subarray(0, end)
  if (slice.includes(0)) {
    throw new ResearchError("binary_artifact", "Binary artifact cannot be read as UTF-8 text")
  }
  const nextOffset = safeOffset + end < totalBytes ? safeOffset + end : null
  return {
    text: slice.toString("utf8"),
    offset: safeOffset,
    limit: safeLimit,
    bytesRead: end,
    totalBytes,
    nextOffset,
    sha256,
  }
}

export interface ParsedRef {
  kind: "pub" | "knowledge" | "spec"
  id: string
  itemId?: string
  rev?: number
}

/** Parse `pub/P-001`, `pub/P-001#report`, `knowledge/K-001@2`, or `spec/S-001`. */
export function parseRef(ref: string): ParsedRef {
  const trimmed = ref.trim()
  const pubMatch = /^pub\/(P-\d+)(?:#([^#\s]+))?$/.exec(trimmed)
  if (pubMatch) {
    return { kind: "pub", id: pubMatch[1]!, ...(pubMatch[2] ? { itemId: pubMatch[2] } : {}) }
  }
  const knowMatch = /^knowledge\/(K-\d+)(?:@(\d+))?$/.exec(trimmed)
  if (knowMatch) {
    return { kind: "knowledge", id: knowMatch[1]!, ...(knowMatch[2] ? { rev: Number(knowMatch[2]) } : {}) }
  }
  const specMatch = /^spec\/(S-[A-Za-z0-9_-]+)$/.exec(trimmed)
  if (specMatch) {
    return { kind: "spec", id: specMatch[1]! }
  }
  throw new ResearchError("invalid_ref", `Unsupported reference format: ${ref}`)
}
