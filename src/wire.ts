// Wire format of the skill <-> plugin contract (v1). Everything that comes from the server is
// untrusted: it is parsed and validated here before any other module sees it.
import { byteLength } from './util.ts'
import { DIRECTORY, parseGitUrl } from './addProject.ts'

export const PROTOCOL_VERSION = 1
export const MAX_MESSAGE_BYTES = 256 * 1024
export const MAX_PROMPT_BYTES = 16 * 1024
export const MAX_SEND_BYTES = 16 * 1024
export const MAX_TAIL_LINES = 400
export const MAX_TRANSCRIPT_ENTRIES = 200
export const DEFAULT_TRANSCRIPT_ENTRIES = 100
/** A history cursor: opaque base64url, at most 512 characters (contract §3). */
const CURSOR = /^[A-Za-z0-9_-]{1,512}$/
/** A history entry id: `<agent>:<session>~<position>~<index>`. */
const ENTRY_ID = /^(?:claude|codex|copilot|opencode):[A-Za-z0-9_-]{1,100}~[0-9A-Za-z:_-]{1,120}~\d{1,4}$/

export type ErrorCode =
  | 'forbidden'
  | 'not_found'
  | 'invalid_args'
  | 'limit_reached'
  | 'in_progress'
  | 'failed'
  | 'orca_unavailable'
  | 'cli_unavailable'
  | 'timeout'
  | 'needs_option'
  | 'has_changes'
  | 'agent_unavailable'
  | 'conflict'
  | 'transcript_disabled'
  | 'transcript_unavailable'
  | 'cursor_invalid'
  | 'internal'

export type JobState =
  | 'starting'
  | 'working'
  | 'waiting_user'
  | 'idle'
  | 'failed'
  | 'stopped'
  | 'unknown'

export type OrcaState = 'working' | 'blocked' | 'waiting' | 'done'

export interface ProjectRef {
  id: string
  name: string
  host_id: string
}

export type JobEvent =
  | {
      kind: 'job.status'
      job_id: string
      state: JobState
      orca_state: OrcaState
      outcome?: string
      excerpt?: string
      /** Numbered choices of the selector the agent shows (waiting_user only). */
      options?: { n: number; label: string }[]
      /** The job was `stopped` by mistake and its agent was found alive again (contract §4, dev#2518). Only if the skill announced `job.resume`. */
      resumed?: true
      at: number
    }
  | { kind: 'job.gone'; job_id: string; reason: string }

export interface Limits {
  /** The user's cap of simultaneous jobs of this link, from the skill. `0` is no limit; absent means the skill said nothing. */
  max_jobs?: number
  max_prompt_bytes?: number
}

export type CommandName =
  | 'start_job'
  | 'get_job'
  | 'read_output'
  | 'send'
  | 'stop'
  | 'remove_workspace'
  | 'add_project'
  | 'usage'
  | 'read_transcript'
  | 'read_transcript_entry'

export interface StartJobArgs {
  job_id: string
  project_id: string
  host_id?: string
  workspace_name: string
  base_branch?: string
  agent: string
  model?: string
  prompt: string
  /**
   * The https URL of the issue or PR the job works on (0.12.0), only for a job on one. A github.com issue/PR is looked
   * up with `gh` and its title comes back as `issue_title`; any other https URL is accepted and only skips the lookup.
   */
  issue_url?: string
}
export interface JobArgs {
  job_id: string
}
export interface ReadOutputArgs {
  job_id: string
  tail_lines: number
}
/** Exactly one of `text` (with `enter`) or `option` (a digit 1..9, sent alone, no Enter). */
export interface SendArgs {
  job_id: string
  text?: string
  enter?: boolean
  option?: number
}
/** Deletes the worktree the job created. `force` discards uncommitted changes. Only `job_id` selects what is removed. */
export interface RemoveWorkspaceArgs {
  job_id: string
  force: boolean
}
/**
 * Clones `url` into the clone folder the user configured on this computer and registers it in Orca (dev#2424).
 * `directory` is only the name of one folder inside that root (never a path); by default the repository's name.
 */
export interface AddProjectArgs {
  url: string
  directory?: string
}
/** A page of the job's history (contract §3, «Historial del job»). No `cursor`: from the end (`backward`) or the start. */
export interface ReadTranscriptArgs {
  job_id: string
  cursor?: string
  direction: 'backward' | 'forward'
  max_entries: number
}
/** The full content of one field of one history entry, from `offset` (characters). */
export interface ReadTranscriptEntryArgs {
  job_id: string
  entry_id: string
  field: 'text' | 'input' | 'output'
  offset: number
}
export interface CommandArgsMap {
  start_job: StartJobArgs
  get_job: JobArgs
  read_output: ReadOutputArgs
  send: SendArgs
  stop: JobArgs
  remove_workspace: RemoveWorkspaceArgs
  add_project: AddProjectArgs
  usage: Record<string, never>
  read_transcript: ReadTranscriptArgs
  read_transcript_entry: ReadTranscriptEntryArgs
}

export type ServerMessage =
  | {
      type: 'welcome'
      link_id: string
      /** Absent when the server does not send it: the plugin then keeps the label it already has. */
      bot_label?: string
      /** Optional name the user gave the link in CuriaBots. */
      link_name?: string
      limits: Limits
      /** What the skill accepts beyond contract v1 (`job.resume`, dev#2519). Absent from an older skill: none. */
      features: string[]
    }
  /** The user changed the cap while the plugin was connected: it replaces the one in `welcome`. */
  | { type: 'limits'; limits: Limits }
  /** The jobs of this link the skill has archived: they no longer occupy a slot. Always the complete set. */
  | { type: 'archived'; job_ids: string[] }
  /** The skill keeps this job closed (its own stop, deleted, worktree removed): a `resumed` was not applied (dev#2518). */
  | { type: 'resume_refused'; job_id: string }
  | { type: 'command'; id: string; name: string; args: unknown }
  | { type: 'ack'; seq: number }
  | { type: 'revoked'; reason: string }
  | { type: 'ping' }

export const LINK_ID = /^[A-Za-z0-9_-]{1,64}$/
export const JOB_ID = /^[A-Za-z0-9_-]{8,64}$/
const COMMAND_ID = /^[A-Za-z0-9_-]{1,64}$/
const AGENT = /^[a-z0-9][a-z0-9-]{0,31}$/
const BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}$/
// eslint-disable-next-line no-control-regex
const HAS_CONTROL = /[\u0000-\u001f\u007f]/
/** The longest `issue_url` (CuriaBots' own cap). */
export const MAX_ISSUE_URL = 500

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

/** One usage window of an agent account, as Orca measures it (`session` 5 h, `weekly`, `monthly`...). */
export interface UsageWindow {
  name: string
  /** 0..100 */
  used_percent: number
  window_minutes: number | null
  /** Epoch ms, or null. */
  resets_at: number | null
}

/** How much of its plan an agent account on this Orca has used: numbers only, never who the account is. */
export interface AgentUsage {
  /** Orca's provider key: `claude`, `codex`, `gemini`, `opencodeGo`, `cursor`... */
  provider: string
  plan: string | null
  windows: UsageWindow[]
}

export type Checked<T> = { ok: true; value: T } | { ok: false; message: string }
const bad = (message: string): { ok: false; message: string } => ({ ok: false, message })

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cleanLabel(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  // eslint-disable-next-line no-control-regex
  const label = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80)
  return label || fallback
}

function posInt(value: unknown, max: number): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? Math.min(value, max) : undefined
}

/** Most jobs a cap can ask for; `0` (no limit) is the way to ask for more. */
const MAX_JOBS_CAP = 1000
/** Most archived ids one `archived` message can carry. */
const MAX_ARCHIVED_IDS = 500

/** The `limits` object of `welcome` and of the `limits` message. `max_jobs: 0` is kept: it means no limit. */
function parseLimits(raw: unknown): Limits {
  const limits: Limits = {}
  if (!isObject(raw)) return limits
  const max = raw.max_jobs
  if (typeof max === 'number' && Number.isInteger(max) && max >= 0) limits.max_jobs = Math.min(max, MAX_JOBS_CAP)
  const maxPrompt = posInt(raw.max_prompt_bytes, MAX_PROMPT_BYTES)
  if (maxPrompt) limits.max_prompt_bytes = maxPrompt
  return limits
}

/** Parses one text frame from the skill; null means "ignore it". */
export function parseServerMessage(raw: unknown): ServerMessage | null {
  if (typeof raw !== 'string' || byteLength(raw) > MAX_MESSAGE_BYTES) return null
  let msg: unknown
  try {
    msg = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isObject(msg) || msg.v !== PROTOCOL_VERSION || typeof msg.type !== 'string') return null
  switch (msg.type) {
    case 'welcome': {
      if (typeof msg.link_id !== 'string' || !LINK_ID.test(msg.link_id)) return null
      const limits = parseLimits(msg.limits)
      const botLabel = cleanLabel(msg.bot_label, '')
      const linkName = cleanLabel(msg.link_name, '')
      return {
        type: 'welcome',
        link_id: msg.link_id,
        ...(botLabel ? { bot_label: botLabel } : {}),
        ...(linkName ? { link_name: linkName } : {}),
        limits,
        features: Array.isArray(msg.features)
          ? msg.features.filter((f): f is string => typeof f === 'string' && /^[a-z0-9._:-]{1,64}$/.test(f)).slice(0, 32)
          : []
      }
    }
    case 'limits':
      return { type: 'limits', limits: parseLimits(msg.limits) }
    case 'archived': {
      if (!Array.isArray(msg.job_ids)) return null
      const ids = msg.job_ids.filter((id): id is string => typeof id === 'string' && JOB_ID.test(id) && !RESERVED_KEYS.has(id)).slice(0, MAX_ARCHIVED_IDS)
      return { type: 'archived', job_ids: ids }
    }
    case 'resume_refused':
      if (typeof msg.job_id !== 'string' || !JOB_ID.test(msg.job_id) || RESERVED_KEYS.has(msg.job_id)) return null
      return { type: 'resume_refused', job_id: msg.job_id }
    case 'command':
      if (typeof msg.id !== 'string' || !COMMAND_ID.test(msg.id) || typeof msg.name !== 'string') return null
      return { type: 'command', id: msg.id, name: msg.name.slice(0, 40), args: msg.args }
    case 'ack':
      return typeof msg.seq === 'number' && Number.isSafeInteger(msg.seq) ? { type: 'ack', seq: msg.seq } : null
    case 'revoked':
      return { type: 'revoked', reason: cleanLabel(msg.reason, 'revoked') }
    case 'ping':
      return { type: 'ping' }
    default:
      return null
  }
}

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString', 'valueOf'])

function jobId(value: unknown): Checked<string> {
  // The id is used as an object key: names that exist on every object are refused.
  return typeof value === 'string' && JOB_ID.test(value) && !RESERVED_KEYS.has(value)
    ? { ok: true, value }
    : bad('invalid job_id')
}

function optionalString(
  value: unknown,
  name: string,
  max: number,
  pattern?: RegExp
): Checked<string | undefined> {
  if (value === undefined || value === null) return { ok: true, value: undefined }
  if (typeof value !== 'string' || value.length === 0 || value.length > max) return bad(`invalid ${name}`)
  if (HAS_CONTROL.test(value) || (pattern && !pattern.test(value))) return bad(`invalid ${name}`)
  return { ok: true, value }
}

export function validateArgs<N extends CommandName>(
  name: N,
  args: unknown,
  maxPromptBytes: number = MAX_PROMPT_BYTES
): Checked<CommandArgsMap[N]> {
  const result = validateAny(name, args, maxPromptBytes)
  return result as Checked<CommandArgsMap[N]>
}

function validateAny(name: CommandName, args: unknown, maxPromptBytes: number): Checked<unknown> {
  if (!isObject(args)) return bad('args must be an object')
  if (name === 'add_project') return validateAddProject(args)
  if (name === 'usage') return { ok: true, value: {} }
  const id = jobId(args.job_id)
  if (!id.ok) return id
  switch (name) {
    case 'get_job':
    case 'stop':
      return { ok: true, value: { job_id: id.value } }
    case 'remove_workspace': {
      if (args.force !== undefined && args.force !== null && typeof args.force !== 'boolean') return bad('invalid force')
      return { ok: true, value: { job_id: id.value, force: args.force === true } }
    }
    case 'read_transcript': {
      const cursor = args.cursor
      if (cursor !== undefined && cursor !== null && (typeof cursor !== 'string' || !CURSOR.test(cursor))) return bad('invalid cursor')
      const dir = args.direction ?? 'backward'
      if (dir !== 'backward' && dir !== 'forward') return bad('invalid direction')
      const n = args.max_entries ?? DEFAULT_TRANSCRIPT_ENTRIES
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) return bad('invalid max_entries')
      return {
        ok: true,
        value: { job_id: id.value, ...(typeof cursor === 'string' ? { cursor } : {}), direction: dir, max_entries: Math.min(n, MAX_TRANSCRIPT_ENTRIES) }
      }
    }
    case 'read_transcript_entry': {
      if (typeof args.entry_id !== 'string' || !ENTRY_ID.test(args.entry_id)) return bad('invalid entry_id')
      if (args.field !== 'text' && args.field !== 'input' && args.field !== 'output') return bad('invalid field')
      const offset = args.offset ?? 0
      if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) return bad('invalid offset')
      return { ok: true, value: { job_id: id.value, entry_id: args.entry_id, field: args.field, offset } }
    }
    case 'read_output': {
      const n = args.tail_lines
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) return bad('invalid tail_lines')
      return { ok: true, value: { job_id: id.value, tail_lines: Math.min(n, MAX_TAIL_LINES) } }
    }
    case 'send': {
      if (args.option !== undefined && args.option !== null) {
        if (args.text !== undefined && args.text !== null) return bad('send takes text or option, not both')
        const o = args.option
        if (typeof o !== 'number' || !Number.isInteger(o) || o < 1 || o > 9) return bad('invalid option')
        if (args.enter !== undefined && args.enter !== false) return bad('option is sent without enter')
        return { ok: true, value: { job_id: id.value, option: o } }
      }
      if (typeof args.text !== 'string' || args.text.length === 0) return bad('invalid text')
      if (byteLength(args.text) > MAX_SEND_BYTES || args.text.includes('\u0000')) return bad('invalid text')
      if (typeof args.enter !== 'boolean') return bad('invalid enter')
      return { ok: true, value: { job_id: id.value, text: args.text, enter: args.enter } }
    }
    case 'start_job': {
      const project = optionalString(args.project_id, 'project_id', 200)
      if (!project.ok || !project.value) return bad('invalid project_id')
      const host = optionalString(args.host_id, 'host_id', 200)
      if (!host.ok) return host
      const wsName = optionalString(args.workspace_name, 'workspace_name', 80)
      if (!wsName.ok || !wsName.value) return bad('invalid workspace_name')
      const base = optionalString(args.base_branch, 'base_branch', 200, BRANCH)
      if (!base.ok) return base
      if (base.value && (base.value.includes('..') || base.value.endsWith('/') || base.value.endsWith('.lock')))
        return bad('invalid base_branch')
      const agent = optionalString(args.agent, 'agent', 32, AGENT)
      if (!agent.ok || !agent.value) return bad('invalid agent')
      const model = optionalString(args.model, 'model', 100)
      if (!model.ok) return model
      if (typeof args.prompt !== 'string' || args.prompt.trim() === '') return bad('invalid prompt')
      if (byteLength(args.prompt) > maxPromptBytes) return bad('prompt too large')
      if (args.prompt.includes('\u0000')) return bad('invalid prompt')
      // An empty string is no issue, like an absent one.
      const issue = optionalString(args.issue_url === '' ? undefined : args.issue_url, 'issue_url', MAX_ISSUE_URL)
      if (!issue.ok) return issue
      if (issue.value !== undefined && !isHttpsUrl(issue.value)) return bad('invalid issue_url')
      return {
        ok: true,
        value: {
          job_id: id.value,
          project_id: project.value,
          host_id: host.value,
          workspace_name: wsName.value,
          base_branch: base.value,
          agent: agent.value,
          model: model.value,
          prompt: args.prompt,
          ...(issue.value !== undefined ? { issue_url: issue.value } : {})
        }
      }
    }
    default:
      return bad('unknown command')
  }
}

/** `add_project` takes no job: a URL (https or ssh only) and, optionally, one folder name. Paths are never accepted. */
function validateAddProject(args: Record<string, unknown>): Checked<AddProjectArgs> {
  if (!parseGitUrl(args.url)) return bad('invalid url: only https:// and ssh Git URLs without credentials are accepted')
  const dir = args.directory
  if (dir === undefined || dir === null || dir === '') return { ok: true, value: { url: args.url as string } }
  if (typeof dir !== 'string' || !DIRECTORY.test(dir) || dir.endsWith('.lock')) {
    return bad('invalid directory: one folder name (letters, digits, . _ -), never a path')
  }
  return { ok: true, value: { url: args.url as string, directory: dir } }
}

export const COMMAND_NAMES: readonly CommandName[] = [
  'start_job',
  'get_job',
  'read_output',
  'send',
  'stop',
  'remove_workspace',
  'add_project',
  'usage',
  'read_transcript',
  'read_transcript_entry'
]
export function isCommandName(name: string): name is CommandName {
  return (COMMAND_NAMES as readonly string[]).includes(name)
}

/** Maps Orca's agent state (and the outcome of a finished turn) to the job state of the contract. */
export function mapState(orca: OrcaState, outcome?: string): JobState {
  switch (orca) {
    case 'working':
      return 'working'
    case 'waiting':
    case 'blocked':
      return 'waiting_user'
    case 'done':
      return outcome === 'failure' ? 'failed' : 'idle'
    default:
      return 'unknown'
  }
}
