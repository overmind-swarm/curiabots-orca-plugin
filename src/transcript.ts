// The history of a job (contract §3, «Historial del job», dev#2616): the conversation the agent's own CLI keeps on this
// computer, read on demand, normalized, with secrets hidden, and paged. Nothing here is stored or logged: a page is built
// for one request and handed to the link.
//
// Sources: every session of the job's agent whose working directory is exactly the job's worktree and that started
// after the job (a worktree is exclusive to its job; `/clear` or a resume makes another session of the same job).
// Paths only ever come from the job record and the CLIs' own folders: the commands never carry a path.
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { redact } from './redact.ts'
import { byteLength } from './util.ts'

export const TRANSCRIPT_AGENTS = ['claude', 'codex', 'copilot', 'opencode'] as const
export type TranscriptAgent = (typeof TRANSCRIPT_AGENTS)[number]
const AGENT_SET = new Set<string>(TRANSCRIPT_AGENTS)
export const isTranscriptAgent = (agent: string): agent is TranscriptAgent => AGENT_SET.has(agent)

export const MAX_FIELD_BYTES = 16 * 1024
export const MAX_PAGE_BYTES = 200 * 1024
export const MAX_READ_BYTES = 4 * 1024 * 1024
export const MAX_CHUNK_BYTES = 128 * 1024
export const MAX_ENTRIES = 200
export const DEFAULT_ENTRIES = 100
export const MAX_CURSOR_CHARS = 512
/** A single record above this is not parsed (it would be one giant tool output): it shows as an `unparseable` gap. */
const MAX_LINE_BYTES = 4 * 1024 * 1024
/** What a page entry redacts of each field: what it shows plus a margin for a secret that crosses the cut. */
const REDACT_WINDOW_BYTES = 2 * MAX_FIELD_BYTES
const BLOCK = 1024 * 1024
/** A session that started this long before the job is not the job's (clock skew, Orca's own start-up). */
const START_MARGIN_MS = 60_000

export type EntryKind = 'message' | 'tool_call' | 'tool_result' | 'reasoning' | 'compaction' | 'error' | 'attachment' | 'gap'
export type GapReason = 'reasoning_encrypted' | 'binary_omitted' | 'rewind' | 'source_start' | 'unparseable' | 'unknown'

export interface TranscriptTool {
  name: string
  call_id?: string
  input?: string
  output?: string
  is_error?: boolean
}
export interface TranscriptEntry {
  id: string
  source: string
  at?: string
  kind: EntryKind
  role?: 'user' | 'assistant'
  text?: string
  tool?: TranscriptTool
  truncated?: true
  redacted?: number
  reason?: GapReason
}
export interface SourceView {
  id: string
  agent: string
  started_at: string
  readable: boolean
  reason?: 'unreadable' | 'source_rewritten'
}
export interface TranscriptPage {
  entries: TranscriptEntry[]
  before: string | null
  after: string
  at_start: boolean
  at_end: boolean
  sources: SourceView[]
  omitted: { internal: number; unparseable: number; unknown: Record<string, number> }
  redactions: number
  complete: boolean
}

export type TranscriptErrorCode = 'transcript_unavailable' | 'cursor_invalid' | 'not_found' | 'invalid_args'
export class TranscriptError extends Error {
  code: TranscriptErrorCode
  constructor(code: TranscriptErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

/** Where the CLIs keep their sessions: the user's home and environment (tests point it at a fixture). */
export interface TranscriptEnv {
  home: string
  env: Record<string, string | undefined>
  platform: string
}
export function defaultTranscriptEnv(): TranscriptEnv {
  return { home: homedir(), env: process.env, platform: process.platform }
}

export interface JobScope {
  agent: string
  /** Absolute path of the job's worktree on this computer. */
  path: string
  /** When the job was created (epoch ms). */
  createdAt: number
}

// ---- records and backends --------------------------------------------------------------------

/** One record of a source as read: its boundaries, the parsed value, or a failure to parse it. */
interface Rec {
  /** Boundary right before the record and right after it (what a cursor stores). */
  before: string
  after: string
  /** Where the record is, for entry ids. */
  pos: string
  value?: unknown
  bad?: true
}

interface Source {
  key: string
  agent: TranscriptAgent
  startedAt: number
  file?: string
  identity?: string
  db?: string
  sessionId: string
}

interface Backend {
  /** Records after `boundary` (all of them from the start when null), in order, up to `maxBytes` (at least one). */
  forward(src: Source, boundary: string | null, maxBytes: number): Promise<{ recs: Rec[]; end: boolean }>
  /** Records before `boundary` (from the end when null), in chronological order, up to `maxBytes` (at least one). */
  backward(src: Source, boundary: string | null, maxBytes: number): Promise<{ recs: Rec[]; start: boolean }>
  /** The record at `pos`, or null if `pos` is not where a record starts. */
  at(src: Source, pos: string): Promise<Rec | null>
  /** Whether a boundary from a cursor is still valid for this source. */
  valid(src: Source, boundary: string): Promise<boolean>
}

function parse(buf: Buffer): unknown | undefined {
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch {
    return undefined
  }
}

const jsonl: Backend = {
  async forward(src, boundary, maxBytes) {
    const fh = await open(src.file!, 'r')
    try {
      const size = (await fh.stat()).size
      let pos = boundary === null ? 0 : Number(boundary)
      const recs: Rec[] = []
      let used = 0
      while (pos < size && (used < maxBytes || recs.length === 0)) {
        const len = Math.min(BLOCK, size - pos)
        const buf = Buffer.alloc(len)
        await fh.read(buf, 0, len, pos)
        let start = 0
        let nl = buf.indexOf(10, start)
        if (nl === -1) {
          // A line longer than a block: find where it ends.
          const end = await findForward(fh, pos + len, size)
          if (end === -1) break // the last line is still being written
          const lineLen = end - pos
          const rec: Rec = { before: String(pos), after: String(end + 1), pos: String(pos) }
          if (lineLen > MAX_LINE_BYTES) rec.bad = true
          else {
            const line = Buffer.alloc(lineLen)
            await fh.read(line, 0, lineLen, pos)
            rec.value = parse(line)
            if (rec.value === undefined) rec.bad = true
          }
          recs.push(rec)
          used += lineLen
          pos = end + 1
          continue
        }
        while (nl !== -1 && (used < maxBytes || recs.length === 0)) {
          const value = parse(buf.subarray(start, nl))
          const at = pos + start
          recs.push({ before: String(at), after: String(pos + nl + 1), pos: String(at), ...(value === undefined ? { bad: true as const } : { value }) })
          used += nl - start + 1
          start = nl + 1
          nl = buf.indexOf(10, start)
        }
        pos += start
      }
      return { recs, end: pos >= size || (await lastLineIncomplete(fh, pos, size)) }
    } finally {
      await fh.close()
    }
  },
  async backward(src, boundary, maxBytes) {
    const fh = await open(src.file!, 'r')
    try {
      const size = (await fh.stat()).size
      let hi = boundary === null ? await completeEnd(fh, size) : Number(boundary)
      const recs: Rec[] = []
      let used = 0
      while (hi > 0 && (used < maxBytes || recs.length === 0)) {
        const lo = Math.max(0, hi - BLOCK)
        const buf = Buffer.alloc(hi - lo)
        await fh.read(buf, 0, hi - lo, lo)
        // `buf` ends with the newline of the line that ends at `hi`.
        let lineEnd = buf.length
        let produced = false
        let i = lineEnd >= 2 ? buf.lastIndexOf(10, lineEnd - 2) : -1
        while (i !== -1 && (used < maxBytes || recs.length === 0)) {
          recs.unshift(lineRec(buf.subarray(i + 1, lineEnd - 1), lo + i + 1, lo + lineEnd))
          used += lineEnd - i - 1
          lineEnd = i + 1
          produced = true
          i = lineEnd >= 2 ? buf.lastIndexOf(10, lineEnd - 2) : -1
        }
        if (i === -1 && lo === 0 && lineEnd > 0 && (used < maxBytes || recs.length === 0)) {
          recs.unshift(lineRec(buf.subarray(0, lineEnd - 1), 0, lineEnd))
          used += lineEnd
          lineEnd = 0
          produced = true
        }
        if (!produced && lo > 0) {
          // A line longer than a block: find where it starts.
          const startAt = await findLineStart(fh, hi - 1)
          const lineLen = hi - 1 - startAt
          const rec: Rec = { before: String(startAt), after: String(hi), pos: String(startAt) }
          if (lineLen > MAX_LINE_BYTES) rec.bad = true
          else {
            const line = Buffer.alloc(lineLen)
            await fh.read(line, 0, lineLen, startAt)
            rec.value = parse(line)
            if (rec.value === undefined) rec.bad = true
          }
          recs.unshift(rec)
          used += lineLen
          hi = startAt
          continue
        }
        hi = lo + lineEnd
        if (!produced) break
      }
      return { recs, start: hi === 0 }
    } finally {
      await fh.close()
    }
  },
  async at(src, pos) {
    if (!/^\d{1,15}$/.test(pos)) return null
    if (!(await this.valid(src, pos))) return null
    const { recs } = await this.forward(src, pos, 1)
    return recs[0] && recs[0].pos === pos ? recs[0] : null
  },
  async valid(src, boundary) {
    if (!/^\d{1,15}$/.test(boundary)) return false
    const n = Number(boundary)
    const fh = await open(src.file!, 'r')
    try {
      const size = (await fh.stat()).size
      if (n > size) return false
      if (n === 0) return true
      const b = Buffer.alloc(1)
      await fh.read(b, 0, 1, n - 1)
      return b[0] === 10
    } finally {
      await fh.close()
    }
  }
}

function lineRec(line: Buffer, at: number, after: number): Rec {
  if (line.length > MAX_LINE_BYTES) return { before: String(at), after: String(after), pos: String(at), bad: true }
  const value = parse(line)
  return { before: String(at), after: String(after), pos: String(at), ...(value === undefined ? { bad: true as const } : { value }) }
}

type Handle = Awaited<ReturnType<typeof open>>

/** Index of the next newline at or after `from`, or -1. */
async function findForward(fh: Handle, from: number, size: number): Promise<number> {
  let pos = from
  while (pos < size) {
    const len = Math.min(BLOCK, size - pos)
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, pos)
    const i = buf.indexOf(10)
    if (i !== -1) return pos + i
    pos += len
  }
  return -1
}

/** Start of the line whose last byte (its newline excluded) is at `last`. */
async function findLineStart(fh: Handle, newlineAt: number): Promise<number> {
  let hi = newlineAt
  while (hi > 0) {
    const lo = Math.max(0, hi - BLOCK)
    const buf = Buffer.alloc(hi - lo)
    await fh.read(buf, 0, hi - lo, lo)
    const i = buf.lastIndexOf(10)
    if (i !== -1) return lo + i + 1
    hi = lo
  }
  return 0
}

/** End of the last complete line (a last line without its newline is still being written). */
async function completeEnd(fh: Handle, size: number): Promise<number> {
  if (size === 0) return 0
  const b = Buffer.alloc(1)
  await fh.read(b, 0, 1, size - 1)
  if (b[0] === 10) return size
  return findLineStart(fh, size)
}

async function lastLineIncomplete(fh: Handle, pos: number, size: number): Promise<boolean> {
  // From `pos` to the end there is no newline: what is left is a line still being written.
  return (await findForward(fh, pos, size)) === -1
}

// OpenCode keeps its sessions in SQLite: a record is one `part`, ordered by (time_created, id).
// Boundaries are `a:<time>:<id>` (after that part) and `b:<time>:<id>` (before it).
type Db = { prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown }; close(): void }
let sqliteModule: Promise<{ DatabaseSync: new (path: string, opts: Record<string, unknown>) => Db } | null> | null = null
function sqlite() {
  sqliteModule ??= import('node:sqlite').then((m) => m as never).catch(() => null)
  return sqliteModule
}
async function openDb(path: string): Promise<Db> {
  const mod = await sqlite()
  if (!mod) throw new TranscriptError('transcript_unavailable', 'SQLite is not available in this Orca')
  return new mod.DatabaseSync(path, { readOnly: true })
}
const KEY = /^([ab]):(\d{1,15}):([A-Za-z0-9_-]{1,80})$/
interface PartRow {
  id: string
  time_created: number
  data: string
  mdata: string
}
function partRec(row: PartRow): Rec {
  const key = `${row.time_created}:${row.id}`
  let value: unknown
  try {
    value = { part: JSON.parse(row.data), message: JSON.parse(row.mdata) }
  } catch {
    value = undefined
  }
  return { before: `b:${key}`, after: `a:${key}`, pos: key, ...(value === undefined ? { bad: true as const } : { value }) }
}
const PART_SELECT = 'SELECT p.id AS id, p.time_created AS time_created, p.data AS data, m.data AS mdata FROM part p JOIN message m ON m.id = p.message_id WHERE p.session_id = ?'
const sqliteBackend: Backend = {
  async forward(src, boundary, maxBytes) {
    const db = await openDb(src.db!)
    try {
      const recs: Rec[] = []
      let used = 0
      let cond = ''
      const args: unknown[] = [src.sessionId]
      const m = boundary ? KEY.exec(boundary) : null
      if (boundary && !m) throw new TranscriptError('cursor_invalid', 'invalid position')
      if (m) {
        cond = m[1] === 'a' ? ' AND (p.time_created > ? OR (p.time_created = ? AND p.id > ?))' : ' AND (p.time_created > ? OR (p.time_created = ? AND p.id >= ?))'
        args.push(Number(m[2]), Number(m[2]), m[3])
      }
      const rows = db.prepare(`${PART_SELECT}${cond} ORDER BY p.time_created, p.id LIMIT 2000`).all(...args) as PartRow[]
      let i = 0
      for (; i < rows.length && (used < maxBytes || recs.length === 0); i++) {
        recs.push(partRec(rows[i]!))
        used += rows[i]!.data.length
      }
      return { recs, end: i >= rows.length && rows.length < 2000 }
    } finally {
      db.close()
    }
  },
  async backward(src, boundary, maxBytes) {
    const db = await openDb(src.db!)
    try {
      let cond = ''
      const args: unknown[] = [src.sessionId]
      const m = boundary ? KEY.exec(boundary) : null
      if (boundary && !m) throw new TranscriptError('cursor_invalid', 'invalid position')
      if (m) {
        cond = m[1] === 'b' ? ' AND (p.time_created < ? OR (p.time_created = ? AND p.id < ?))' : ' AND (p.time_created < ? OR (p.time_created = ? AND p.id <= ?))'
        args.push(Number(m[2]), Number(m[2]), m[3])
      }
      const rows = db.prepare(`${PART_SELECT}${cond} ORDER BY p.time_created DESC, p.id DESC LIMIT 2000`).all(...args) as PartRow[]
      const recs: Rec[] = []
      let used = 0
      let i = 0
      for (; i < rows.length && (used < maxBytes || recs.length === 0); i++) {
        recs.unshift(partRec(rows[i]!))
        used += rows[i]!.data.length
      }
      return { recs, start: i >= rows.length && rows.length < 2000 }
    } finally {
      db.close()
    }
  },
  async at(src, pos) {
    const m = /^(\d{1,15}):([A-Za-z0-9_-]{1,80})$/.exec(pos)
    if (!m) return null
    const db = await openDb(src.db!)
    try {
      const row = db.prepare(`${PART_SELECT} AND p.time_created = ? AND p.id = ?`).get(src.sessionId, Number(m[1]), m[2]) as PartRow | undefined
      return row ? partRec(row) : null
    } finally {
      db.close()
    }
  },
  async valid(_src, boundary) {
    return KEY.test(boundary)
  }
}

const backendOf = (src: Source): Backend => (src.db ? sqliteBackend : jsonl)

// ---- normalizers -----------------------------------------------------------------------------

/** What one record becomes: entries (without id or source), or nothing because it is internal or unknown. */
interface Norm {
  entries: Omit<TranscriptEntry, 'id' | 'source'>[]
  internal?: true
  unknown?: string
  /** Claude: the record's own uuid and its parent, to see when the user went back (`rewind`). */
  uuid?: string
  parent?: string | null
  prompt?: true
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const at = (v: unknown): string | undefined => {
  if (typeof v === 'string' && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString()
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v > 1e12 ? v : v * 1000).toISOString()
  return undefined
}
function asText(v: unknown): string {
  if (typeof v === 'string') return v
  if (v === undefined || v === null) return ''
  try {
    return JSON.stringify(v, null, 2)
  } catch {
    return String(v)
  }
}
const INTERNAL: Norm = { entries: [], internal: true }
const unknown = (type: string): Norm => ({ entries: [], unknown: type.slice(0, 40) || '?' })
const gap = (reason: GapReason, text?: string, when?: string): Omit<TranscriptEntry, 'id' | 'source'> => ({ kind: 'gap', reason, ...(text ? { text } : {}), ...(when ? { at: when } : {}) })

/** The text of a tool result's content (text blocks; images become a note). */
function contentText(content: unknown): { text: string; binary: number } {
  if (typeof content === 'string') return { text: content, binary: 0 }
  if (!Array.isArray(content)) return { text: asText(content), binary: 0 }
  const parts: string[] = []
  let binary = 0
  for (const b of content) {
    if (!isObj(b)) continue
    if (typeof b.text === 'string') parts.push(b.text)
    else if (b.type === 'image' || b.type === 'input_image' || b.type === 'document') binary++
    else parts.push(asText(b))
  }
  return { text: parts.join('\n'), binary }
}

const CLAUDE_INTERNAL = new Set([
  'api-request', 'api-request-blob', 'api-request-shape', 'session-owner', 'mode', 'permission-mode', 'last-prompt', 'atis-latch',
  'ai-title', 'pr-link', 'cost-state', 'file-history-snapshot', 'file-history-delta', 'tools-used', 'queue-operation', 'summary',
  'custom-title', 'tag', 'agent-name', 'progress'
])

function normClaude(v: unknown): Norm {
  if (!isObj(v)) return unknown('?')
  const type = str(v.type) ?? '?'
  const when = at(v.timestamp)
  const ids = { uuid: str(v.uuid), parent: v.parentUuid === null ? null : str(v.parentUuid) }
  if (v.isSidechain === true) return { ...INTERNAL, ...ids }
  if (type === 'user') {
    if (v.isMeta === true) return { ...INTERNAL, ...ids }
    const content = v.message?.content
    if (v.isCompactSummary === true) return { entries: [{ kind: 'compaction', text: contentText(content).text, ...(when ? { at: when } : {}) }], ...ids }
    if (typeof content === 'string') return { entries: [{ kind: 'message', role: 'user', text: content, ...(when ? { at: when } : {}) }], ...ids, prompt: true }
    if (!Array.isArray(content)) return unknown('user')
    const entries: Norm['entries'] = []
    let prompt = false
    for (const b of content) {
      if (!isObj(b)) continue
      if (b.type === 'text') {
        entries.push({ kind: 'message', role: 'user', text: str(b.text) ?? '', ...(when ? { at: when } : {}) })
        prompt = true
      } else if (b.type === 'tool_result') {
        const c = contentText(b.content)
        entries.push({ kind: 'tool_result', tool: { name: '', call_id: str(b.tool_use_id), output: c.text, ...(b.is_error === true ? { is_error: true } : {}) }, ...(when ? { at: when } : {}) })
        if (c.binary) entries.push(gap('binary_omitted', `${c.binary} image(s)`, when))
      } else if (b.type === 'image' || b.type === 'document') entries.push(gap('binary_omitted', str(b.source?.media_type) ?? str(b.type), when))
    }
    return { entries, ...ids, ...(prompt ? { prompt: true as const } : {}) }
  }
  if (type === 'assistant') {
    const content = v.message?.content
    if (v.isApiErrorMessage === true) return { entries: [{ kind: 'error', text: contentText(content).text, ...(when ? { at: when } : {}) }], ...ids }
    if (!Array.isArray(content)) return typeof content === 'string' ? { entries: [{ kind: 'message', role: 'assistant', text: content }], ...ids } : unknown('assistant')
    const entries: Norm['entries'] = []
    for (const b of content) {
      if (!isObj(b)) continue
      if (b.type === 'text') entries.push({ kind: 'message', role: 'assistant', text: str(b.text) ?? '', ...(when ? { at: when } : {}) })
      else if (b.type === 'thinking') {
        const t = str(b.thinking) ?? ''
        entries.push(t.trim() ? { kind: 'reasoning', text: t, ...(when ? { at: when } : {}) } : gap('reasoning_encrypted', undefined, when))
      } else if (b.type === 'redacted_thinking') entries.push(gap('reasoning_encrypted', undefined, when))
      else if (b.type === 'tool_use' || b.type === 'server_tool_use')
        entries.push({ kind: 'tool_call', tool: { name: str(b.name) ?? '', call_id: str(b.id), input: asText(b.input) }, ...(when ? { at: when } : {}) })
      else if (typeof b.type === 'string' && b.type.endsWith('_tool_result'))
        entries.push({ kind: 'tool_result', tool: { name: b.type.replace(/_tool_result$/, ''), call_id: str(b.tool_use_id), output: asText(b.content) }, ...(when ? { at: when } : {}) })
    }
    return { entries, ...ids }
  }
  if (type === 'system') {
    const sub = str(v.subtype)
    if (sub === 'compact_boundary') return { entries: [{ kind: 'compaction', text: str(v.content) ?? 'Conversation compacted', ...(when ? { at: when } : {}) }], ...ids }
    if (sub === 'api_error' || str(v.level) === 'error') return { entries: [{ kind: 'error', text: str(v.content) ?? asText(v.error) }], ...ids }
    return { ...INTERNAL, ...ids }
  }
  if (type === 'attachment') {
    const a = v.attachment
    if (isObj(a) && a.type === 'queued_command' && typeof a.prompt === 'string')
      return { entries: [{ kind: 'message', role: 'user', text: a.prompt, ...(when ? { at: when } : {}) }], ...ids }
    return { ...INTERNAL, ...ids }
  }
  if (CLAUDE_INTERNAL.has(type)) return INTERNAL
  return unknown(type)
}

const CODEX_INJECTED = /^\s*(?:<environment_context|<user_instructions|<permissions|<skills_instructions|<INSTRUCTIONS>|# AGENTS\.md|<user_shell_command)/
const CODEX_INTERNAL_TOP = new Set(['session_meta', 'turn_context', 'world_state', 'token_usage_record'])

function normCodex(v: unknown): Norm {
  if (!isObj(v)) return unknown('?')
  const type = str(v.type) ?? '?'
  const when = at(v.timestamp)
  const p = isObj(v.payload) ? v.payload : {}
  const w = when ? { at: when } : {}
  if (CODEX_INTERNAL_TOP.has(type)) return INTERNAL
  if (type === 'compacted') return { entries: [{ kind: 'compaction', text: str(p.message) || 'Conversation compacted', ...w }] }
  if (type === 'event_msg') {
    if (p.type === 'error') return { entries: [{ kind: 'error', text: str(p.message) ?? asText(p), ...w }] }
    if (p.type === 'turn_aborted') return { entries: [{ kind: 'error', text: `Turn aborted${p.reason ? `: ${asText(p.reason)}` : ''}`, ...w }] }
    return INTERNAL
  }
  if (type !== 'response_item') return unknown(type)
  const t = str(p.type) ?? '?'
  if (t === 'message') {
    const role = p.role
    if (role === 'developer' || role === 'system') return INTERNAL
    const c = contentText(p.content)
    if (role === 'user') {
      if (CODEX_INJECTED.test(c.text)) return INTERNAL
      const entries: Norm['entries'] = [{ kind: 'message', role: 'user', text: c.text, ...w }]
      if (c.binary) entries.push(gap('binary_omitted', `${c.binary} image(s)`, when))
      return { entries }
    }
    if (role === 'assistant') return { entries: [{ kind: 'message', role: 'assistant', text: c.text, ...w }] }
    return unknown(`message:${String(role)}`)
  }
  if (t === 'reasoning') {
    const summary = Array.isArray(p.summary) ? p.summary.map((s: any) => str(s?.text) ?? '').filter(Boolean).join('\n\n') : ''
    const content = Array.isArray(p.content) ? p.content.map((s: any) => str(s?.text) ?? '').filter(Boolean).join('\n\n') : ''
    const text = content || summary
    return { entries: [text ? { kind: 'reasoning', text, ...w } : gap('reasoning_encrypted', undefined, when)] }
  }
  if (t === 'function_call' || t === 'custom_tool_call' || t === 'local_shell_call' || t === 'web_search_call' || t === 'tool_search_call') {
    const input = t === 'function_call' ? str(p.arguments) ?? asText(p.arguments) : t === 'custom_tool_call' ? asText(p.input) : asText(p.action ?? p.arguments)
    return { entries: [{ kind: 'tool_call', tool: { name: str(p.name) ?? t.replace(/_call$/, ''), call_id: str(p.call_id) ?? str(p.id), input }, ...w }] }
  }
  if (t.endsWith('_call_output')) {
    const out = isObj(p.output) && 'content' in p.output ? contentText(p.output.content).text : contentText(p.output).text
    return { entries: [{ kind: 'tool_result', tool: { name: '', call_id: str(p.call_id), output: out }, ...w }] }
  }
  return unknown(`response_item:${t}`)
}

const COPILOT_INTERNAL = /^(?:hook\.|model\.|session\.|instruction\.|assistant\.turn_|system\.message$|system\.notification$|subagent\.)/

function normCopilot(v: unknown): Norm {
  if (!isObj(v)) return unknown('?')
  const type = str(v.type) ?? '?'
  const d = isObj(v.data) ? v.data : {}
  const when = at(v.timestamp)
  const w = when ? { at: when } : {}
  if (type === 'user.message') {
    const source = d.source
    if (source !== undefined && source !== null && source !== 'user') return INTERNAL
    return { entries: [{ kind: 'message', role: 'user', text: str(d.content) ?? '', ...w }] }
  }
  if (type === 'assistant.message') {
    const entries: Norm['entries'] = []
    const reasoning = str(d.reasoningText)
    if (reasoning) entries.push({ kind: 'reasoning', text: reasoning, ...w })
    const content = str(d.content)
    if (content) entries.push({ kind: 'message', role: 'assistant', text: content, ...w })
    return entries.length ? { entries } : INTERNAL
  }
  if (type === 'tool.execution_start')
    return { entries: [{ kind: 'tool_call', tool: { name: str(d.toolName) ?? '', call_id: str(d.toolCallId), input: asText(d.arguments) }, ...w }] }
  if (type === 'tool.execution_complete') {
    const r = isObj(d.result) ? d.result : {}
    const output = str(r.content) ?? str(r.detailedContent) ?? (d.error ? asText(d.error) : asText(d.result))
    return { entries: [{ kind: 'tool_result', tool: { name: str(d.toolName) ?? '', call_id: str(d.toolCallId), output, ...(d.success === false ? { is_error: true } : {}) }, ...w }] }
  }
  if (type === 'session.error') return { entries: [{ kind: 'error', text: str(d.message) ?? asText(d), ...w }] }
  if (type === 'abort') return { entries: [{ kind: 'error', text: `Aborted${d.reason ? `: ${asText(d.reason)}` : ''}`, ...w }] }
  if (type === 'session.compaction_complete') return { entries: [{ kind: 'compaction', text: str(d.summary) ?? 'Conversation compacted', ...w }] }
  if (COPILOT_INTERNAL.test(type)) return INTERNAL
  return unknown(type)
}

function normOpencode(v: unknown): Norm {
  if (!isObj(v) || !isObj(v.part)) return unknown('?')
  const part = v.part
  const role = v.message?.role === 'user' ? 'user' : 'assistant'
  const type = str(part.type) ?? '?'
  const when = at(part.time?.start ?? part.time?.created ?? v.message?.time?.created)
  const w = when ? { at: when } : {}
  if (type === 'text') {
    if (part.synthetic === true || part.ignored === true) return INTERNAL
    return { entries: [{ kind: 'message', role, text: str(part.text) ?? '', ...w }] }
  }
  if (type === 'reasoning') return { entries: [str(part.text)?.trim() ? { kind: 'reasoning', text: part.text, ...w } : gap('reasoning_encrypted', undefined, when)] }
  if (type === 'tool') {
    const s = isObj(part.state) ? part.state : {}
    const entries: Norm['entries'] = [{ kind: 'tool_call', tool: { name: str(part.tool) ?? '', call_id: str(part.callID), input: asText(s.input) }, ...w }]
    if (s.status === 'completed' || s.status === 'error')
      entries.push({ kind: 'tool_result', tool: { name: str(part.tool) ?? '', call_id: str(part.callID), output: s.status === 'error' ? asText(s.error) : asText(s.output), ...(s.status === 'error' ? { is_error: true } : {}) }, ...w })
    return { entries }
  }
  if (type === 'file') return { entries: [gap('binary_omitted', str(part.mime) ?? 'file', when)] }
  if (type === 'compaction') return { entries: [{ kind: 'compaction', text: 'Conversation compacted', ...w }] }
  if (['step-start', 'step-finish', 'patch', 'snapshot', 'agent', 'retry', 'subtask'].includes(type)) return INTERNAL
  return unknown(`part:${type}`)
}

const NORMALIZERS: Record<TranscriptAgent, (v: unknown) => Norm> = { claude: normClaude, codex: normCodex, copilot: normCopilot, opencode: normOpencode }

// ---- discovery -------------------------------------------------------------------------------

function orcaDir(e: TranscriptEnv): string {
  if (e.platform === 'darwin') return join(e.home, 'Library', 'Application Support', 'orca')
  return join(e.env.XDG_CONFIG_HOME || join(e.home, '.config'), 'orca')
}

async function dirs(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    return []
  }
}
async function files(path: string, suffix: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((d) => d.isFile() && d.name.endsWith(suffix)).map((d) => d.name)
  } catch {
    return []
  }
}

/** Real path of `file` if it exists and is inside `root` (no symbolic link out of the CLI's folder). */
async function inside(root: string, file: string): Promise<string | null> {
  try {
    const [r, f] = await Promise.all([realpath(root), realpath(file)])
    return f === r || f.startsWith(r + sep) ? f : null
  } catch {
    return null
  }
}

async function uniqueRoots(candidates: (string | undefined)[]): Promise<string[]> {
  const out: string[] = []
  const seen = new Set<string>()
  for (const c of candidates) {
    if (!c) continue
    try {
      const r = await realpath(c)
      if (seen.has(r)) continue
      seen.add(r)
      out.push(r)
    } catch {
      // absent root
    }
  }
  return out
}

/**
 * The first lines of a file (to find the session's working directory and start), parsed. When the first line does not
 * fit in `maxBytes` (a first prompt with a large paste or an image), its leading keys are still read from the raw text.
 */
async function head(file: string, maxBytes = 256 * 1024, maxLines = 40): Promise<unknown[]> {
  const fh = await open(file, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0)
    const out: unknown[] = []
    let start = 0
    let nl = buf.indexOf(10, start)
    while (nl !== -1 && nl < bytesRead && out.length < maxLines) {
      const v = parse(buf.subarray(start, nl))
      if (v !== undefined) out.push(v)
      start = nl + 1
      nl = buf.indexOf(10, start)
    }
    if (out.length === 0 && bytesRead > 0) {
      const raw = buf.subarray(0, Math.min(bytesRead, maxBytes)).toString('utf8')
      const pick = (key: string): string | undefined => {
        // An unescaped `"key":"…"`: a key of the record itself, not text inside one of its strings (those come escaped).
        const m = new RegExp(`(?<!\\\\)"${key}"[ \\t]*:[ \\t]*"((?:[^"\\\\]|\\\\.){0,4096})"`).exec(raw)
        if (!m) return undefined
        try {
          return JSON.parse(`"${m[1]}"`) as string
        } catch {
          return undefined
        }
      }
      const cwd = pick('cwd')
      const timestamp = pick('timestamp')
      if (cwd !== undefined) out.push({ cwd, ...(timestamp ? { timestamp } : {}) })
    }
    return out
  } finally {
    await fh.close()
  }
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,100}$/
/** Cursor position «the end of this source», for a backward page that finished the next one. */
const END = 'end'
/** At most this many distinct unknown record types are named in `omitted.unknown`; the rest are counted under `?`. */
const MAX_UNKNOWN_TYPES = 16
const since = (scope: JobScope) => scope.createdAt - START_MARGIN_MS

async function identity(file: string): Promise<{ identity: string; mtime: number }> {
  const s = await stat(file)
  return { identity: `${s.dev}:${s.ino}`, mtime: s.mtimeMs }
}

/** Claude Code's folder name for a working directory: every character other than a letter or digit becomes `-`. */
export function claudeSlug(path: string): string {
  return path.replace(/[^a-zA-Z0-9]/g, '-')
}

async function claudeSources(e: TranscriptEnv, scope: JobScope): Promise<Source[]> {
  const profiles = join(orcaDir(e), 'claude-profiles')
  const roots = await uniqueRoots([
    e.env.CLAUDE_CONFIG_DIR,
    join(e.home, '.claude'),
    ...(await dirs(profiles)).map((p) => join(profiles, p, 'home'))
  ])
  const slug = claudeSlug(scope.path)
  const out: Source[] = []
  for (const root of roots) {
    const projects = join(root, 'projects')
    // Long paths are cut by Claude Code and given a suffix: match the prefix and check the `cwd` of the records.
    const names = slug.length > 200 ? (await dirs(projects)).filter((d) => d.startsWith(slug.slice(0, 200))) : [slug]
    for (const name of names) {
      const dir = join(projects, name)
      for (const f of await files(dir, '.jsonl')) {
        const sessionId = f.slice(0, -'.jsonl'.length)
        if (!SESSION_ID.test(sessionId)) continue
        const file = await inside(root, join(dir, f))
        if (!file) continue
        try {
          const id = await identity(file)
          if (id.mtime < since(scope)) continue
          const lines = await head(file)
          const withCwd = lines.find((l) => isObj(l) && typeof l.cwd === 'string') as Record<string, any> | undefined
          if (!withCwd || withCwd.cwd !== scope.path) continue
          const first = lines.find((l) => isObj(l) && typeof l.timestamp === 'string') as Record<string, any> | undefined
          const startedAt = first ? Date.parse(first.timestamp) : id.mtime
          if (startedAt < since(scope)) continue
          out.push({ key: `claude:${sessionId}`, agent: 'claude', sessionId, startedAt, file, identity: id.identity })
        } catch {
          // unreadable: skipped (it is not known to be the job's)
        }
      }
    }
  }
  return out
}

async function codexSources(e: TranscriptEnv, scope: JobScope, now: number): Promise<Source[]> {
  const roots = await uniqueRoots([e.env.CODEX_HOME, join(e.home, '.codex'), join(orcaDir(e), 'codex-runtime-home', 'home')])
  const out: Source[] = []
  const days: string[] = []
  // Codex files a session under the day it started (local time): from the day before the job to tomorrow, 120 days at most.
  const first = Math.max(since(scope) - 86_400_000, now - 120 * 86_400_000)
  for (let t = first; t <= now + 86_400_000; t += 86_400_000) {
    const d = new Date(t)
    for (const day of [d, new Date(t - 86_400_000)]) {
      const parts = [String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')]
      const k = parts.join('/')
      if (!days.includes(k)) days.push(k)
    }
  }
  for (const root of roots) {
    for (const day of days) {
      const dir = join(root, 'sessions', ...day.split('/'))
      for (const f of await files(dir, '.jsonl')) {
        if (!f.startsWith('rollout-')) continue
        const file = await inside(root, join(dir, f))
        if (!file) continue
        try {
          const id = await identity(file)
          if (id.mtime < since(scope)) continue
          const meta = (await head(file, 64 * 1024, 3)).find((l) => isObj(l) && l.type === 'session_meta') as Record<string, any> | undefined
          const p = meta?.payload
          if (!isObj(p) || p.cwd !== scope.path) continue
          const sessionId = str(p.id) ?? str(p.session_id) ?? ''
          if (!SESSION_ID.test(sessionId)) continue
          const startedAt = Date.parse(str(p.timestamp) ?? str(meta!.timestamp) ?? '') || id.mtime
          if (startedAt < since(scope)) continue
          if (out.some((s) => s.sessionId === sessionId)) continue
          out.push({ key: `codex:${sessionId}`, agent: 'codex', sessionId, startedAt, file, identity: id.identity })
        } catch {
          // skipped
        }
      }
    }
  }
  return out
}

async function copilotSources(e: TranscriptEnv, scope: JobScope): Promise<Source[]> {
  const root = join(e.env.COPILOT_HOME || join(e.home, '.copilot'), 'session-state')
  const out: Source[] = []
  for (const sessionId of await dirs(root)) {
    if (!SESSION_ID.test(sessionId)) continue
    const file = await inside(root, join(root, sessionId, 'events.jsonl'))
    if (!file) continue
    try {
      const id = await identity(file)
      if (id.mtime < since(scope)) continue
      const start = (await head(file, 64 * 1024, 3)).find((l) => isObj(l) && l.type === 'session.start') as Record<string, any> | undefined
      if (start?.data?.context?.cwd !== scope.path) continue
      const startedAt = Date.parse(str(start.data.startTime) ?? str(start.timestamp) ?? '') || id.mtime
      if (startedAt < since(scope)) continue
      out.push({ key: `copilot:${sessionId}`, agent: 'copilot', sessionId, startedAt, file, identity: id.identity })
    } catch {
      // skipped
    }
  }
  return out
}

async function opencodeSources(e: TranscriptEnv, scope: JobScope): Promise<Source[]> {
  const db = join(e.env.XDG_DATA_HOME || join(e.home, '.local', 'share'), 'opencode', 'opencode.db')
  try {
    await stat(db)
  } catch {
    return []
  }
  const conn = await openDb(db)
  try {
    const rows = conn
      .prepare('SELECT id, time_created FROM session WHERE directory = ? AND parent_id IS NULL AND time_created >= ? ORDER BY time_created')
      .all(scope.path, since(scope)) as { id: string; time_created: number }[]
    return rows
      .filter((r) => SESSION_ID.test(r.id))
      .map((r) => ({ key: `opencode:${r.id}`, agent: 'opencode' as const, sessionId: r.id, startedAt: r.time_created, db }))
  } finally {
    conn.close()
  }
}

/** The job's sessions, oldest first. */
export async function discover(e: TranscriptEnv, scope: JobScope, now: number): Promise<Source[]> {
  if (!isTranscriptAgent(scope.agent)) return []
  const found =
    scope.agent === 'claude'
      ? await claudeSources(e, scope)
      : scope.agent === 'codex'
        ? await codexSources(e, scope, now)
        : scope.agent === 'copilot'
          ? await copilotSources(e, scope)
          : await opencodeSources(e, scope)
  return found.sort((a, b) => a.startedAt - b.startedAt || a.key.localeCompare(b.key))
}

// ---- cursors, ids and fields -----------------------------------------------------------------

const SOURCE_KEY = /^(claude|codex|copilot|opencode):[A-Za-z0-9_-]{1,100}$/

interface Cursor {
  k: string
  p: string
  i?: string
}
function encodeCursor(src: Source, boundary: string): string {
  const c: Cursor = { k: src.key, p: boundary, ...(src.identity ? { i: src.identity } : {}) }
  return Buffer.from(JSON.stringify(c)).toString('base64url')
}
function decodeCursor(raw: string): Cursor {
  if (raw.length > MAX_CURSOR_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new TranscriptError('cursor_invalid', 'invalid cursor')
  let c: unknown
  try {
    c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new TranscriptError('cursor_invalid', 'invalid cursor')
  }
  if (!isObj(c) || typeof c.k !== 'string' || !SOURCE_KEY.test(c.k) || typeof c.p !== 'string' || c.p.length > 200) throw new TranscriptError('cursor_invalid', 'invalid cursor')
  if (c.i !== undefined && (typeof c.i !== 'string' || !/^\d+:\d+$/.test(c.i))) throw new TranscriptError('cursor_invalid', 'invalid cursor')
  return c as unknown as Cursor
}

const ENTRY_ID = /^((?:claude|codex|copilot|opencode):[A-Za-z0-9_-]{1,100})~([0-9A-Za-z:_-]{1,120})~(\d{1,4})$/
export const isEntryId = (id: string) => ENTRY_ID.test(id)

/** Cuts `text` to `maxBytes` of UTF-8 from its start, never inside a character. */
function cutBytes(text: string, maxBytes: number): string {
  if (byteLength(text) <= maxBytes) return text
  return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8').replace(/�+$/, '')
}

/** Secrets hidden first, then each field cut to its size. */
function finish(e: Omit<TranscriptEntry, 'id' | 'source'>, id: string, source: string): TranscriptEntry {
  const out: TranscriptEntry = { id, source, ...e } as TranscriptEntry
  let redacted = 0
  let truncated = false
  const field = (value: string | undefined): string | undefined => {
    if (value === undefined) return undefined
    // Only what can be shown is redacted, plus a margin so a secret that crosses the cut is still recognised.
    const head = cutBytes(value, REDACT_WINDOW_BYTES)
    const r = redact(head)
    redacted += r.count
    const cut = cutBytes(r.text, MAX_FIELD_BYTES)
    if (cut.length < r.text.length || head.length < value.length) truncated = true
    return cut
  }
  if (out.text !== undefined) out.text = field(out.text)
  if (out.tool) out.tool = { ...out.tool, input: field(out.tool.input), output: field(out.tool.output) }
  if (out.tool) for (const k of ['input', 'output', 'call_id'] as const) if (out.tool[k] === undefined) delete out.tool[k]
  if (redacted) out.redacted = redacted
  if (truncated) out.truncated = true
  return out
}

// ---- pages ---------------------------------------------------------------------------------

export interface ReadArgs {
  cursor?: string
  direction: 'backward' | 'forward'
  max_entries: number
}

type Omitted = TranscriptPage['omitted']
interface Acc {
  entries: TranscriptEntry[]
  bytes: number
  omitted: Omitted
  redactions: number
}
function capUnknown(u: Record<string, number>): void {
  const keys = Object.keys(u)
  if (keys.length <= MAX_UNKNOWN_TYPES) return
  for (const k of keys.slice(MAX_UNKNOWN_TYPES - 1)) {
    if (k === '?') continue
    u['?'] = (u['?'] ?? 0) + u[k]!
    delete u[k]
  }
}
const emptyOmitted = (): Omitted => ({ internal: 0, unparseable: 0, unknown: {} })
function mergeOmitted(into: Omitted, from: Omitted): void {
  into.internal += from.internal
  into.unparseable += from.unparseable
  for (const [k, n] of Object.entries(from.unknown)) into.unknown[k] = (into.unknown[k] ?? 0) + n
  capUnknown(into.unknown)
}
/** Bytes a record took on disk (a database row counts as a small fixed amount). */
const recBytes = (rec: Rec): number => (/^\d+$/.test(rec.after) ? Number(rec.after) - Number(rec.before) : 256)

/** Entries of a record, in order, with their ids; counts what it omits. */
function recordEntries(src: Source, rec: Rec, omitted: TranscriptPage['omitted']): { entries: TranscriptEntry[]; norm: Norm | null } {
  if (rec.bad || rec.value === undefined) {
    omitted.unparseable++
    return { entries: [finish(gap('unparseable'), `${src.key}~${rec.pos}~0`, src.key)], norm: null }
  }
  const norm = NORMALIZERS[src.agent](rec.value)
  if (norm.internal) omitted.internal++
  if (norm.unknown) {
    omitted.unknown[norm.unknown] = (omitted.unknown[norm.unknown] ?? 0) + 1
    capUnknown(omitted.unknown)
    return { entries: [finish(gap('unknown', norm.unknown), `${src.key}~${rec.pos}~0`, src.key)], norm }
  }
  return { entries: norm.entries.map((e, k) => finish(e, `${src.key}~${rec.pos}~${k}`, src.key)), norm }
}

const sizeOf = (entries: TranscriptEntry[]) => entries.reduce((n, e) => n + byteLength(JSON.stringify(e)) + 1, 0)

function sourceStart(src: Source): TranscriptEntry {
  return { id: `${src.key}~start~0`, source: src.key, kind: 'gap', reason: 'source_start', at: new Date(src.startedAt).toISOString() }
}
function rewind(src: Source, rec: Rec): TranscriptEntry {
  return { id: `${src.key}~${rec.pos}~r`, source: src.key, kind: 'gap', reason: 'rewind' }
}

/**
 * Claude: a user's prompt whose parent is not the record right before it means the user went back to an earlier point
 * (rewind or edit). Only prompts are checked: tool results legitimately point at an earlier assistant record.
 */
function isRewind(norm: Norm | null, prevUuid: string | undefined): boolean {
  return Boolean(norm?.prompt && prevUuid && norm.parent && norm.parent !== prevUuid)
}

async function lastUuidBefore(src: Source, boundary: string | null): Promise<string | undefined> {
  if (src.agent !== 'claude' || boundary === null || boundary === '0') return undefined
  const { recs } = await jsonl.backward(src, boundary, 256 * 1024)
  for (let i = recs.length - 1; i >= 0; i--) {
    const u = isObj(recs[i]!.value) ? str((recs[i]!.value as any).uuid) : undefined
    if (u) return u
  }
  return undefined
}

export async function readTranscript(e: TranscriptEnv, scope: JobScope, args: ReadArgs, now: number): Promise<TranscriptPage> {
  const sources = await discover(e, scope, now)
  if (sources.length === 0) throw new TranscriptError('transcript_unavailable', 'no session of this job was found on this computer')
  const views: SourceView[] = sources.map((s) => ({ id: s.key, agent: s.agent, started_at: new Date(s.startedAt).toISOString(), readable: true }))
  const max = Math.min(Math.max(args.max_entries, 1), MAX_ENTRIES)
  const acc: Acc = { entries: [], bytes: 0, omitted: { internal: 0, unparseable: 0, unknown: {} }, redactions: 0 }

  let si: number
  let boundary: string | null
  if (args.cursor) {
    const c = decodeCursor(args.cursor)
    si = sources.findIndex((s) => s.key === c.k)
    if (si === -1) throw new TranscriptError('cursor_invalid', 'the session of this cursor is gone')
    const src = sources[si]!
    if (c.i && src.identity && c.i !== src.identity) {
      views[si]!.reason = 'source_rewritten'
      throw new TranscriptError('cursor_invalid', 'the session file was rewritten')
    }
    if (c.p === END) {
      // «Everything of this source, from its end»: only a backward page that delivered the next source's start gives it.
      if (args.direction !== 'backward') throw new TranscriptError('cursor_invalid', 'this cursor only reads backward')
      boundary = null
    } else {
      if (!(await backendOf(src).valid(src, c.p))) throw new TranscriptError('cursor_invalid', 'the cursor no longer points into the session')
      boundary = c.p
    }
  } else {
    si = args.direction === 'forward' ? 0 : sources.length - 1
    boundary = null
  }

  // The entries get what the page leaves after its other fields: two cursors, the sources (each may gain a reason) and
  // `omitted` (its unknown types are capped), so the whole serialized page stays within MAX_PAGE_BYTES.
  const budget = MAX_PAGE_BYTES - (byteLength(JSON.stringify(views)) + views.length * 40 + 2 * MAX_CURSOR_CHARS + 2048)
  const full = () => acc.entries.length >= max || acc.bytes >= budget
  let readBytes = 0
  let complete = true

  if (args.direction === 'forward') {
    let first = { si, boundary }
    let last = { si, boundary: boundary ?? '' }
    let atEnd = false
    let started = false
    for (; si < sources.length; si++, boundary = null) {
      const src = sources[si]!
      try {
        let prev = await lastUuidBefore(src, boundary)
        if (boundary === null) {
          if (full()) break
          const s = sourceStart(src)
          acc.entries.push(s)
          acc.bytes += sizeOf([s])
        }
        if (!started) {
          first = { si, boundary }
          started = true
        }
        let end = false
        while (!full() && readBytes < MAX_READ_BYTES) {
          const { recs, end: e2 } = await backendOf(src).forward(src, boundary, Math.min(512 * 1024, MAX_READ_BYTES - readBytes))
          let stopped = false
          for (const rec of recs) {
            const omitted = emptyOmitted()
            const { entries, norm } = recordEntries(src, rec, omitted)
            const out = isRewind(norm, prev) ? [rewind(src, rec), ...entries] : entries
            const size = sizeOf(out)
            if (acc.entries.length > 0 && out.length > 0 && (acc.entries.length + out.length > max || acc.bytes + size > budget)) {
              stopped = true
              break
            }
            if (norm?.uuid) prev = norm.uuid
            acc.entries.push(...out)
            acc.bytes += size
            mergeOmitted(acc.omitted, omitted)
            boundary = rec.after
            readBytes += recBytes(rec)
          }
          if (stopped || recs.length === 0) {
            end = !stopped && e2
            break
          }
          if (e2) {
            end = true
            break
          }
        }
        last = { si, boundary: boundary ?? (src.db ? '' : '0') }
        if (!end) break
        if (si === sources.length - 1) atEnd = true
      } catch (error) {
        if (error instanceof TranscriptError) throw error
        views[si]!.readable = false
        views[si]!.reason = 'unreadable'
        complete = false
        last = { si, boundary: boundary ?? '' }
        if (si === sources.length - 1) atEnd = true
      }
      if (full()) break
    }
    const lastSrc = sources[Math.min(last.si, sources.length - 1)]!
    const afterBoundary = last.boundary || (lastSrc.db ? 'a:0:0' : '0')
    const firstSrc = sources[first.si]!
    const atStart = first.si === 0 && (first.boundary === null || first.boundary === '0')
    return page(acc, {
      before: atStart ? null : encodeCursor(firstSrc, first.boundary ?? (firstSrc.db ? 'b:0:0' : '0')),
      after: encodeCursor(lastSrc, afterBoundary),
      at_start: atStart,
      at_end: atEnd,
      views,
      complete
    })
  }

  // backward: from `boundary` (the end when null) towards the start of the job.
  let lastPos: { si: number; boundary: string } | null = null
  let firstPos = { si, boundary: '' }
  let atStart = false
  for (; si >= 0; si--, boundary = null) {
    const src = sources[si]!
    try {
      let start = false
      const chunk: TranscriptEntry[][] = []
      let chunkBytes = 0
      let localFirst: string | null = null
      while (readBytes < MAX_READ_BYTES) {
        const { recs, start: s2 } = await backendOf(src).backward(src, boundary, Math.min(512 * 1024, MAX_READ_BYTES - readBytes))
        if (lastPos === null) lastPos = { si, boundary: recs.length ? recs[recs.length - 1]!.after : boundary ?? (src.db ? 'a:0:0' : '0') }
        let stopped = false
        // Rewind detection needs each record's predecessor: walk the batch forward, then take from its end.
        let prev = recs.length ? await lastUuidBefore(src, recs[0]!.before) : undefined
        const groups: { rec: Rec; out: TranscriptEntry[]; omitted: Omitted }[] = []
        for (const rec of recs) {
          const omitted = emptyOmitted()
          const { entries, norm } = recordEntries(src, rec, omitted)
          const out = isRewind(norm, prev) ? [rewind(src, rec), ...entries] : entries
          if (norm?.uuid) prev = norm.uuid
          groups.push({ rec, out, omitted })
        }
        for (let i = groups.length - 1; i >= 0; i--) {
          const g = groups[i]!
          const size = sizeOf(g.out)
          const total = acc.entries.length + chunk.reduce((n, c) => n + c.length, 0)
          if (total > 0 && g.out.length > 0 && (total + g.out.length > max || acc.bytes + chunkBytes + size > budget)) {
            stopped = true
            break
          }
          chunk.unshift(g.out)
          chunkBytes += size
          mergeOmitted(acc.omitted, g.omitted)
          boundary = g.rec.before
          localFirst = g.rec.before
          readBytes += recBytes(g.rec)
        }
        if (stopped || recs.length === 0) {
          start = !stopped && s2
          break
        }
        if (s2) {
          start = true
          break
        }
      }
      let delivered = false
      if (start) {
        // The source's start marker goes only if it fits; otherwise the next page (from this source's start) brings it.
        const s = sourceStart(src)
        const size = sizeOf([s])
        const total = acc.entries.length + chunk.reduce((n, c) => n + c.length, 0)
        if (total === 0 || (total + 1 <= max && acc.bytes + chunkBytes + size <= budget)) {
          chunk.unshift([s])
          chunkBytes += size
          delivered = true
        }
      }
      acc.entries.unshift(...chunk.flat())
      acc.bytes += chunkBytes
      firstPos = { si, boundary: localFirst ?? boundary ?? (src.db ? 'b:0:0' : '0') }
      if (!delivered) break
      // Done with this source, start marker included: the page goes on with the previous source from its end.
      if (si === 0) atStart = true
      else firstPos = { si: si - 1, boundary: END }
    } catch (error) {
      if (error instanceof TranscriptError) throw error
      views[si]!.readable = false
      views[si]!.reason = 'unreadable'
      complete = false
      if (lastPos === null) lastPos = { si, boundary: '' }
      firstPos = { si, boundary: '' }
      if (si === 0) atStart = true
    }
    if (full()) break
  }
  const lp = lastPos ?? { si: sources.length - 1, boundary: '' }
  const lastSrc = sources[lp.si]!
  const firstSrc = sources[firstPos.si]!
  return page(acc, {
    before: atStart ? null : encodeCursor(firstSrc, firstPos.boundary || (firstSrc.db ? 'b:0:0' : '0')),
    after: encodeCursor(lastSrc, lp.boundary || (lastSrc.db ? 'a:0:0' : '0')),
    at_start: atStart,
    at_end: args.cursor === undefined && lp.si === sources.length - 1,
    views,
    complete
  })
}

function page(
  acc: Acc,
  p: { before: string | null; after: string; at_start: boolean; at_end: boolean; views: SourceView[]; complete: boolean }
): TranscriptPage {
  const redactions = acc.entries.reduce((n, e) => n + (e.redacted ?? 0), 0)
  return {
    entries: acc.entries,
    before: p.before,
    after: p.after,
    at_start: p.at_start,
    at_end: p.at_end,
    sources: p.views,
    omitted: acc.omitted,
    redactions,
    complete: p.complete && p.views.every((v) => v.readable)
  }
}

export interface EntryArgs {
  entry_id: string
  field: 'text' | 'input' | 'output'
  offset: number
}

/** The full content of one field of one entry, in chunks of ≤ 128 KiB, secrets hidden. */
export async function readTranscriptEntry(e: TranscriptEnv, scope: JobScope, args: EntryArgs, now: number): Promise<{ chunk: string; total: number; next: number | null }> {
  const m = ENTRY_ID.exec(args.entry_id)
  if (!m) throw new TranscriptError('invalid_args', 'invalid entry_id')
  const [, key, pos, k] = m
  const sources = await discover(e, scope, now)
  const src = sources.find((s) => s.key === key)
  if (!src) throw new TranscriptError('not_found', 'unknown entry')
  const rec = await backendOf(src).at(src, pos!)
  if (!rec || rec.bad || rec.value === undefined) throw new TranscriptError('not_found', 'unknown entry')
  const norm = NORMALIZERS[src.agent](rec.value)
  const entry = norm.entries[Number(k)]
  if (!entry) throw new TranscriptError('not_found', 'unknown entry')
  const raw = args.field === 'text' ? entry.text : entry.tool?.[args.field]
  if (raw === undefined) throw new TranscriptError('not_found', 'the entry has no such field')
  const text = redact(raw).text
  const offset = Math.min(Math.max(args.offset, 0), text.length)
  let chunk = cutBytes(text.slice(offset), MAX_CHUNK_BYTES)
  // Never end a chunk between the two halves of a surrogate pair.
  if (chunk.length && /[\uD800-\uDBFF]$/.test(chunk)) chunk = chunk.slice(0, -1)
  const next = offset + chunk.length < text.length ? offset + chunk.length : null
  return { chunk, total: text.length, next }
}

// ---- Copilot's background shells (dev#2442) --------------------------------------------------
//
// Copilot CLI sends a long command to the background and ends its turn; when the command ends it is told so and starts
// another turn. Orca reports each of those ends as `done`, so the plugin holds a Copilot `idle` while the job's session
// still has a background shell running. Only a count leaves this function: nothing is sent, stored or logged.

/** A shell Copilot left running: it will tell the agent when the shell completes (`mode: sync` past its wait, or moved by the user). */
// Bounded: a tool's output is untrusted text, and an unbounded `[^>]*` would be quadratic on it. Copilot's own notes are ~250 chars.
const SHELL_NOTIFIED = /<command with shellId: ([A-Za-z0-9_-]{1,80})\b[^>]{0,600}?automatically notified when it completes/g
/** A shell started in the background (`mode: async`). */
const SHELL_STARTED = /<command started in background with shellId: ([A-Za-z0-9_-]{1,80})>/g
/** A result that says a shell is over (`read_bash`, or the command's own result). */
const SHELL_COMPLETED = /<shellId: ([A-Za-z0-9_-]{1,80}) completed\b/g
/** These reset the shells: a new or resumed process numbers them again, and an old process's shells died with it. */
const SHELL_RESET = new Set(['session.start', 'session.resume', 'session.shutdown'])

/** The shells of a Copilot session (its `events.jsonl` records, oldest first) still running in the background. */
export function pendingShells(records: unknown[]): string[] {
  const open = new Set<string>()
  for (const r of records) {
    if (!isObj(r) || typeof r.type !== 'string') continue
    const d = isObj(r.data) ? r.data : {}
    if (SHELL_RESET.has(r.type)) {
      open.clear()
    } else if (r.type === 'tool.execution_complete') {
      const content = isObj(d.result) ? str(d.result.content) : undefined
      if (!content) continue
      for (const m of content.matchAll(SHELL_NOTIFIED)) open.add(m[1])
      for (const m of content.matchAll(SHELL_STARTED)) open.add(m[1])
      for (const m of content.matchAll(SHELL_COMPLETED)) open.delete(m[1])
    } else if (r.type === 'tool.execution_start' && d.toolName === 'stop_bash' && isObj(d.arguments)) {
      const id = d.arguments.shellId
      if (typeof id === 'string' || typeof id === 'number') open.delete(String(id))
    } else if (r.type === 'system.notification' && isObj(d.kind) && d.kind.type === 'shell_completed') {
      const id = d.kind.shellId
      if (typeof id === 'string' || typeof id === 'number') open.delete(String(id))
    }
  }
  return [...open]
}

/**
 * How many background shells the job's newest Copilot session has running now, read from at most the last
 * `MAX_READ_BYTES` of its `events.jsonl`. Null when it cannot tell (no session, unreadable): the caller then does not wait.
 */
export async function copilotPendingShells(e: TranscriptEnv, scope: JobScope): Promise<number | null> {
  if (scope.agent !== 'copilot') return null
  try {
    const sources = await copilotSources(e, scope)
    const newest = sources.sort((a, b) => b.startedAt - a.startedAt)[0]
    if (!newest?.file) return null
    const fh = await open(newest.file, 'r')
    try {
      const { size } = await fh.stat()
      const from = Math.max(0, size - MAX_READ_BYTES)
      const buf = Buffer.alloc(size - from)
      const { bytesRead } = await fh.read(buf, 0, buf.length, from)
      const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n')
      // Read from the middle of the file: its first line is cut.
      if (from > 0) lines.shift()
      const records: unknown[] = []
      for (const line of lines) {
        if (!line) continue
        try {
          records.push(JSON.parse(line))
        } catch {
          // a line being written, or not JSON: skipped
        }
      }
      return pendingShells(records).length
    } finally {
      await fh.close()
    }
  } catch {
    return null
  }
}
