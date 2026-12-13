// Jobs: the five commands of the contract, strictly scoped to the link that started each job, and
// the stabilised job.status events that come from Orca's agent status changes.
import type { OrcaCli, OrphanState, WorktreeInfo } from './cli.ts'
import { M } from './methods.ts'
import type { HostPort } from './host.ts'
import { logLine } from './host.ts'
import type { JobRecord, Store } from './store.ts'
import { boundLines, errorCode, errorMessage } from './util.ts'
import { buildExcerpt, normalizeExcerpt } from './excerpt.ts'
import { readSelector } from './options.ts'
import type { ScreenOption, ScreenSelector } from './options.ts'
import type { CommandResult } from './link.ts'
import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { ErrorCode, JobEvent, JobState, Limits, OrcaState } from './wire.ts'
import { MAX_PROMPT_BYTES, isCommandName, mapState, validateArgs } from './wire.ts'
import type { ReadTranscriptArgs, ReadTranscriptEntryArgs } from './wire.ts'
import { TranscriptError, copilotPendingShells, defaultTranscriptEnv, isTranscriptAgent, readTranscript, readTranscriptEntry } from './transcript.ts'
import type { TranscriptEnv } from './transcript.ts'

/**
 * What a link is capped at when the skill told nothing (no `max_jobs` in `welcome`): the value CuriaBots has always
 * used. Once the skill says a number, that number rules, `0` (no limit) included: the user sets it in CuriaBots.
 */
export const DEFAULT_MAX_JOBS_PER_LINK = 5
const EXCERPT_STATES = new Set<JobState>(['waiting_user', 'idle', 'failed', 'stopped'])
const ORCA_STATES = new Set(['working', 'blocked', 'waiting', 'done'])
/**
 * Agents that take a message mid-turn (contract §1), as if the user typed it and pressed Enter: their CLI decides whether
 * in this turn (Codex) or right after (Claude Code, OpenCode). Only verified ones, live on 2026-11-28: their
 * commands run with no terminal (`tty`: not a tty, stdin /dev/null), so no command reads what is typed, and Orca refuses
 * Enter on their trust or permission prompts. Not Gemini CLI or Qwen Code: their interactive shell takes typed text once
 * focused. Not Copilot CLI (dev#2443, Orca 1.4.308, Copilot CLI 1.0.125): on its folder-trust prompt Orca takes
 * `--text … --enter` and reports `agentWait.reason: agent-trust-workspace`, so Enter would answer the prompt. Others
 * (aider runs commands interactively, for one) stay out until verified. `hello` announces the list.
 */
export const WORKING_SEND_AGENTS = ['claude', 'codex', 'opencode'] as const
const WORKING_SEND_SET = new Set<string>(WORKING_SEND_AGENTS)

export interface JobTiming {
  stabilizeMs: number
  reconcileMs: number
  /** Jobs younger than this are not reconciled (Orca may not list their terminal yet). */
  graceMs: number
  /**
   * For this long after the worker starts no terminal is taken for closed (dev#2518): right after Orca starts, its
   * runtime may not answer yet, or not list every terminal it is still restoring. Absent: 0.
   */
  startupGraceMs?: number
  /** How long the selector gets to redraw after a key, before the screen is read again (dev#2608). Absent: 400. */
  optionSettleMs?: number
  /**
   * A Copilot `idle` is held while its session has background shells running (dev#2442): it is looked at again this
   * often. Absent: 15 s.
   */
  backgroundRecheckMs?: number
  /** And held at most this long since the agent went `done`, so a shell that never reports cannot hide the end. Absent: 30 min. */
  backgroundMaxHoldMs?: number
}
export const DEFAULT_JOB_TIMING: JobTiming = {
  stabilizeMs: 5000,
  reconcileMs: 60_000,
  graceMs: 15_000,
  startupGraceMs: 60_000,
  optionSettleMs: 400,
  backgroundRecheckMs: 15_000,
  backgroundMaxHoldMs: 30 * 60_000
}

/** Arrow up: moves a Claude Code selector's cursor out of its free-text field, where digits are typed (dev#2608). */
const CURSOR_UP = '\u001b[A'

/** One agent of `agents.list` (host API): its terminal handle, its kind (`claude`...), its state and its session. */
interface OrcaAgent {
  terminalId: string | null
  agent?: string | null
  state: string
  sessionId?: string | null
}

/**
 * Where the job's agent is now, in the job's own worktree (dev#2518). Orca gives every terminal a NEW handle when it
 * restarts or reconnects its terminals, while the agent goes on in the same process, with the same session.
 * - `terminal`: the handle the job has is still listed for an agent.
 * - `session`: another handle runs the agent session this job last reported (the strong proof).
 * - `kind`: no session matches, but the worktree runs exactly one agent of the job's kind (the worktree is the job's).
 */
type AgentLookup =
  | { found: OrcaAgent & { terminalId: string }; how: 'terminal' | 'session' | 'kind' }
  | { found: null; why: 'none' | 'ambiguous' | 'unknown' }

export interface AgentStatusPayload {
  terminalId?: string
  state?: string
  sessionId?: string
  mainAgent?: { state?: string; outcome?: string }
}

export interface JobManagerDeps {
  host: HostPort
  /**
   * The skill announced `job.resume` for this link (contract §4, dev#2519): it accepts a `job.status` with `resumed`
   * that takes a job back out of `stopped`. Without it a job closed by mistake is never resumed (the skill would ignore
   * the event and the plugin would follow a job the skill holds as stopped). Absent: never.
   */
  canResume?: (linkId: string) => boolean
  store: Store
  cli: OrcaCli
  timing: JobTiming
  now: () => number
  /** Git projects Orca lists now (not hidden); used by links with "allow all projects". */
  eligibleProjects: () => Promise<{ id: string; name: string; host_id: string }[]>
  publish: (linkId: string, event: JobEvent) => void
  changed: () => void
  /** The title of the issue an `issue_url` names, or null (no lookup possible, or it failed). Never throws. */
  issueTitle?: (issueUrl: string) => Promise<string | null>
  /** The user allowed CuriaBots to read the history of this link's jobs (contract §3, «Historial del job»). Absent: never. */
  transcriptAllowed?: (linkId: string) => boolean
  /** Where the agents' CLIs keep their sessions; tests point it at a fixture. Absent: this user's home. */
  transcriptEnv?: TranscriptEnv
}

/** A leftover folder of a worktree Git no longer registers: Git cannot tell what in it was never committed. */
const ORPHAN_NEEDS_FORCE =
  'the worktree is no longer registered with Git and its leftover folder may hold work that was never committed: nothing was removed; force deletes the folder'

const fail = (code: ErrorCode, message: string, details?: Record<string, unknown>): CommandResult => ({
  ok: false,
  error: details ? { code, message, details } : { code, message }
})

function mapHostError(error: unknown): CommandResult {
  const code = errorCode(error)
  const message = errorMessage(error)
  switch (code) {
    case 'unavailable':
    case 'capability_denied':
    case 'consent_required':
    case 'not_permitted':
    case 'unknown_method':
      return fail('orca_unavailable', message)
    case 'timeout':
      return fail('timeout', message)
    case 'invalid_params':
    case 'invalid_request':
      return fail('invalid_args', message)
    case 'cli_unavailable':
      return fail('cli_unavailable', message)
    // Already codes of the contract (thrown by the CLI wrapper with a message that helps).
    case 'forbidden':
    case 'not_found':
    case 'orca_unavailable':
    case 'invalid_args':
    case 'needs_option':
    case 'has_changes':
    case 'failed':
    case 'in_progress':
      return fail(code, message)
    // An unregistered worktree outside `remove_workspace`'s own handling.
    case 'orphaned':
      return fail('failed', message)
    default:
      return fail('internal', message)
  }
}

export class JobManager {
  private byTerminal = new Map<string, { linkId: string; jobId: string }>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Per job, the selector the last option answered (its key) and that option, until the agent leaves `waiting`. */
  private answered = new Map<string, { key: string; n: number }>()
  /** Per job, since when its Copilot `idle` is held for background shells (dev#2442). Memory only. */
  private heldSince = new Map<string, number>()
  private inflight = new Map<string, Promise<CommandResult>>()
  private reconcileTimer: ReturnType<typeof setInterval> | null = null
  /**
   * Per job, the local worktree path its history is read from (issue #33): resolving it asks Orca for every worktree
   * (`git worktree list`, hundreds of ms with ~100 worktrees) and it does not change while the job lives. Memory only;
   * used only while the job keeps that workspace and the folder still exists, dropped when the worktree is removed.
   */
  private worktrees = new Map<string, { workspaceId: string; path: string }>()
  private startedAt = 0

  private d: JobManagerDeps

  constructor(d: JobManagerDeps) {
    this.d = d
  }

  init(): void {
    this.startedAt = this.d.now()
    for (const link of this.d.store.links) {
      for (const job of Object.values(this.d.store.jobsOf(link.link_id))) {
        if (job.phase === 'running' && job.terminal_id) {
          this.byTerminal.set(job.terminal_id, { linkId: link.link_id, jobId: job.job_id })
        }
      }
    }
    this.reconcileTimer = setInterval(() => void this.reconcile(), this.d.timing.reconcileMs)
  }

  dispose(): void {
    if (this.reconcileTimer) clearInterval(this.reconcileTimer)
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
  }

  /** Forgets a link's jobs locally (the agents keep running in Orca). */
  forgetLink(linkId: string): void {
    this.archived.delete(linkId)
    for (const [terminal, ref] of [...this.byTerminal]) if (ref.linkId === linkId) this.byTerminal.delete(terminal)
    for (const job of Object.values(this.d.store.jobsOf(linkId))) {
      const t = this.timers.get(job.job_id)
      if (t) clearTimeout(t)
      this.timers.delete(job.job_id)
      this.worktrees.delete(job.job_id)
    }
  }

  /**
   * The jobs the skill has archived, per link: they are still running in Orca (an `idle` job nobody touched for days
   * is archived by CuriaBots, the agent stays), but the user no longer sees them, so they do not occupy a slot. The
   * skill sends the complete set after `welcome` and whenever it changes; memory only, the skill resends it.
   */
  private archived = new Map<string, Set<string>>()

  setArchived(linkId: string, jobIds: string[]): void {
    this.archived.set(linkId, new Set(jobIds))
  }

  /**
   * Jobs that occupy a slot: being created or running (starting, working, waiting for the user, idle) and not
   * archived by the skill. Stopped, gone and failed jobs never do.
   */
  activeCount(linkId?: string): number {
    let n = 0
    for (const link of this.d.store.links) {
      if (linkId && link.link_id !== linkId) continue
      const archived = this.archived.get(link.link_id)
      for (const job of Object.values(this.d.store.jobsOf(link.link_id))) {
        if ((job.phase === 'creating' || job.phase === 'running') && !archived?.has(job.job_id)) n++
      }
    }
    return n
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    logLine(this.d.host, event, fields)
  }

  // ---- commands -----------------------------------------------------------------------------

  async handle(linkId: string, name: string, rawArgs: unknown, limits: Limits): Promise<CommandResult> {
    if (!isCommandName(name)) return fail('invalid_args', 'unknown command')
    const maxPrompt = Math.min(limits.max_prompt_bytes ?? MAX_PROMPT_BYTES, MAX_PROMPT_BYTES)
    const checked = validateArgs(name, rawArgs, maxPrompt)
    if (!checked.ok) return fail('invalid_args', checked.message)
    this.log('command', { link_id: linkId, name })
    switch (name) {
      case 'start_job':
        return this.startJob(linkId, checked.value as any, limits)
      case 'get_job':
        return this.getJob(linkId, (checked.value as any).job_id)
      case 'read_output':
        return this.readOutput(linkId, (checked.value as any).job_id, (checked.value as any).tail_lines)
      case 'send':
        return this.send(linkId, checked.value as any)
      case 'stop':
        return this.stop(linkId, (checked.value as any).job_id)
      case 'remove_workspace':
        return this.removeWorkspace(linkId, checked.value as { job_id: string; force: boolean })
      case 'add_project':
        // Not a job command: the plugin routes it before it gets here (Plugin.addProject).
        return fail('internal', 'add_project is not a job command')
      case 'usage':
        // Not a job command either: Plugin.usage answers it.
        return fail('internal', 'usage is not a job command')
      case 'read_transcript':
      case 'read_transcript_entry':
        return this.transcript(linkId, name, checked.value as ReadTranscriptArgs | ReadTranscriptEntryArgs)
    }
  }

  /** The job, only if `linkId` started it. */
  private own(linkId: string, jobId: string): { job: JobRecord } | { error: CommandResult } {
    const jobs = this.d.store.jobsOf(linkId)
    if (Object.hasOwn(jobs, jobId)) return { job: jobs[jobId]! }
    for (const link of this.d.store.links) {
      if (link.link_id !== linkId && Object.hasOwn(this.d.store.jobsOf(link.link_id), jobId)) {
        this.log('forbidden', { link_id: linkId })
        return { error: fail('forbidden', 'the job belongs to another link') }
      }
    }
    return { error: fail('not_found', 'unknown job') }
  }

  private async startJob(linkId: string, a: any, limits: Limits): Promise<CommandResult> {
    const link = this.d.store.link(linkId)
    if (!link) return fail('forbidden', 'unknown link')
    const matches = (p: { id: string; host_id: string }) =>
      p.id === a.project_id && (a.host_id === undefined || p.host_id === a.host_id)
    let allowed: { id: string; host_id: string } | undefined
    if (link.allow_all_projects === true) {
      // Always checked against Orca's live list: any project it lists, nothing it does not.
      try {
        allowed = (await this.d.eligibleProjects()).find(matches)
      } catch (error) {
        this.log('start_job.rejected', { link_id: linkId, reason: 'list_failed' })
        return mapHostError(error)
      }
    } else {
      allowed = link.allowed_projects.find(matches)
    }
    if (!allowed) {
      this.log('start_job.rejected', { link_id: linkId, reason: 'project_not_allowed' })
      return fail('forbidden', 'the project is not allowed for this link')
    }
    const key = `${linkId}:${a.job_id}`
    if (this.inflight.has(key)) return fail('in_progress', 'this job is still being started')
    const run = this.runStart(linkId, a, allowed.host_id, limits).finally(() => this.inflight.delete(key))
    this.inflight.set(key, run)
    return run
  }

  private async runStart(linkId: string, a: any, hostId: string, limits: Limits): Promise<CommandResult> {
    const own = this.own(linkId, a.job_id)
    if ('job' in own) {
      const job = own.job
      if (job.phase === 'creating') {
        // In progress in this very run, or left by a previous run of the worker that died mid-way:
        // never guess whether the worktree exists, never create a second one.
        if (this.inflight.has(`${linkId}:${job.job_id}`)) return fail('in_progress', 'this job is still being started')
        job.phase = 'failed'
        job.updated_at = this.d.now()
        await this.d.store.saveJobs(linkId)
        return fail('failed', 'a previous start of this job was interrupted')
      }
      if (job.phase === 'failed') return fail('failed', 'this job failed to start; use a new job_id')
      return { ok: true, data: startData(job) }
    }
    if (own.error.ok === false && own.error.error.code === 'forbidden') return own.error

    // The user's cap, from the skill: 0 is no limit. Lowering it never touches a running job; it only refuses this one.
    const maxPerLink = limits.max_jobs ?? DEFAULT_MAX_JOBS_PER_LINK
    if (maxPerLink > 0 && this.activeCount(linkId) >= maxPerLink) {
      this.log('start_job.rejected', { link_id: linkId, reason: 'limit' })
      return fail('limit_reached', 'too many active jobs')
    }

    const now = this.d.now()
    const job: JobRecord = {
      job_id: a.job_id,
      link_id: linkId,
      project_id: a.project_id,
      host_id: hostId,
      workspace_id: null,
      terminal_id: null,
      session_id: null,
      phase: 'creating',
      orca_state: null,
      outcome: null,
      last_emitted: null,
      last_hash: null,
      agent: a.agent,
      created_at: now,
      updated_at: now
    }
    const jobs = this.d.store.jobsOf(linkId)
    jobs[job.job_id] = job
    await this.d.store.saveJobs(linkId)
    // Read while Orca creates the worktree: it bounds itself (gh's timeout) and never fails the start.
    const title: Promise<string | null> =
      a.issue_url && this.d.issueTitle ? this.d.issueTitle(a.issue_url).catch(() => null) : Promise.resolve(null)
    try {
      const params: Record<string, unknown> = {
        projectId: a.project_id,
        hostId,
        name: a.workspace_name,
        agent: a.agent,
        prompt: a.prompt
      }
      if (a.base_branch) params.baseBranch = a.base_branch
      // `model` has no counterpart in workspace.create (host API 1.10): the agent uses its own default.
      const created = (await this.d.host.call(M.workspaceCreate, params)) as {
        workspaceId?: string
        terminalId?: string
      }
      if (!created?.workspaceId || !created.terminalId) {
        job.phase = 'failed'
        await this.d.store.saveJobs(linkId)
        return fail('internal', 'Orca did not start the agent')
      }
      job.workspace_id = created.workspaceId
      job.terminal_id = created.terminalId
      job.phase = 'running'
      job.updated_at = this.d.now()
      this.byTerminal.set(created.terminalId, { linkId, jobId: job.job_id })
      await this.d.store.saveJobs(linkId)
      this.log('job.started', { link_id: linkId, job_id: job.job_id, prompt_bytes: Buffer.byteLength(a.prompt) })
      this.d.changed()
    } catch (error) {
      job.phase = 'failed'
      job.updated_at = this.d.now()
      await this.d.store.saveJobs(linkId)
      this.log('job.start_failed', { link_id: linkId, job_id: job.job_id, error_code: errorCode(error), error: errorMessage(error) })
      // Orca answers a disabled or missing agent with a bare `action_failed`: ask the CLI which agents it can launch.
      if (errorCode(error) === 'action_failed') {
        const launchable = await this.d.cli.installedAgents()
        if (launchable && !launchable.some((id) => id.toLowerCase() === a.agent.toLowerCase())) {
          return fail('agent_unavailable', `${a.agent} is not enabled or installed in Orca: enable it in Orca's settings, or use another agent`, {
            agents: launchable
          })
        }
      }
      return mapHostError(error)
    }
    // Only now, with the job running, followed and saved: a slow gh (its own 10 s cap) never leaves an agent without
    // an owner or loses its first status events. The answer waits for it so the service gets the title in one go.
    const issueTitle = await title
    if (issueTitle) {
      job.issue_title = issueTitle
      // A failed save keeps the title in memory for this run's replies; the job itself is already safe.
      await this.d.store.saveJobs(linkId).catch(() => undefined)
    }
    return { ok: true, data: startData(job) }
  }

  /** The state Orca reports now for the job's agent, or null when it cannot be read. */
  private async liveAgentState(job: JobRecord): Promise<OrcaState | null> {
    if (!job.workspace_id) return null
    try {
      const { agents } = (await this.d.host.call(M.agentsList, { workspaceId: job.workspace_id })) as {
        agents: { terminalId: string | null; state: string }[]
      }
      const mine = agents.find((x) => x.terminalId === job.terminal_id)
      return mine && ORCA_STATES.has(mine.state) ? (mine.state as OrcaState) : null
    } catch {
      return null
    }
  }

  private async currentOrcaState(job: JobRecord): Promise<OrcaState | null> {
    if (job.phase !== 'running' || !job.workspace_id) return job.orca_state
    try {
      const { agents } = (await this.d.host.call(M.agentsList, { workspaceId: job.workspace_id })) as {
        agents: { terminalId: string | null; state: string }[]
      }
      const mine = agents.find((x) => x.terminalId === job.terminal_id)
      if (mine && ORCA_STATES.has(mine.state)) return mine.state as OrcaState
    } catch {
      /* fall back to the last known state */
    }
    return job.orca_state
  }

  private async readScreen(
    job: JobRecord
  ): Promise<{ excerpt: string; options: ScreenOption[]; selector: ScreenSelector | null } | undefined> {
    if (!job.terminal_id) return undefined
    try {
      const { lines } = (await this.d.host.call(M.terminalRead, { terminalId: job.terminal_id, maxLines: 400 })) as {
        lines: string[]
      }
      const selector = readSelector(lines)
      return { excerpt: buildExcerpt(lines), options: selector?.options ?? [], selector }
    } catch {
      return undefined
    }
  }

  private async readExcerpt(job: JobRecord): Promise<string | undefined> {
    return (await this.readScreen(job))?.excerpt
  }

  private async getJob(linkId: string, jobId: string): Promise<CommandResult> {
    const own = this.own(linkId, jobId)
    if ('error' in own) return own.error
    const job = own.job
    let orca = await this.currentOrcaState(job)
    const closed = job.phase === 'stopped' || job.phase === 'gone' || job.phase === 'failed'
    let state: JobState =
      job.phase === 'failed' ? 'failed' : closed ? 'stopped' : orca ? mapState(orca, job.outcome ?? undefined) : 'unknown'
    // A stopped job is answered from Orca, not from this record (dev#2399): `stopped` only if its terminal is really
    // gone. A terminal that lives (closed by someone else's undo, a stop that did not take) reports what the agent does;
    // one that cannot be checked is `unknown`, which the skill never takes for a confirmed stop.
    if (job.phase === 'stopped' && job.terminal_id) {
      const presence = await this.terminalPresence(job)
      if (presence !== 'absent') {
        const live = presence === 'present' ? await this.liveAgentState(job) : null
        state = live ? mapState(live, undefined) : 'unknown'
        orca = live
      }
    }
    const screen = !closed || (job.phase === 'stopped' && state !== 'stopped') ? await this.readScreen(job) : undefined
    const excerpt = screen?.excerpt ?? ''
    const data: Record<string, unknown> = {
      state,
      orca_state: orca ?? 'unknown',
      excerpt,
      updated_at: job.updated_at
    }
    if (job.outcome) data.outcome = job.outcome
    if (job.issue_title) data.issue_title = job.issue_title
    if (state === 'waiting_user' && screen?.options.length) data.options = screen.options
    return { ok: true, data }
  }

  private async readOutput(linkId: string, jobId: string, tail: number): Promise<CommandResult> {
    const own = this.own(linkId, jobId)
    if ('error' in own) return own.error
    const job = own.job
    if (job.phase !== 'running' || !job.terminal_id) return fail('not_found', 'the job is not running')
    try {
      const out = (await this.d.host.call(M.terminalRead, { terminalId: job.terminal_id, maxLines: tail })) as {
        lines: string[]
        truncated: boolean
      }
      const bounded = boundLines(out.lines.slice(-tail))
      return { ok: true, data: { lines: bounded.lines, truncated: Boolean(out.truncated) || bounded.truncated } }
    } catch (error) {
      return mapHostError(error)
    }
  }

  /**
   * A page of the job's history, or one field of an entry in full (contract §3, «Historial del job»): read on demand
   * from the agent CLI's own files, secrets hidden, never stored or logged here. Only with the user's consent for this
   * link, only for this link's jobs, and only from the job's own worktree on this computer.
   */
  private async transcript(
    linkId: string,
    name: 'read_transcript' | 'read_transcript_entry',
    a: ReadTranscriptArgs | ReadTranscriptEntryArgs
  ): Promise<CommandResult> {
    const started = this.d.now()
    const own = this.own(linkId, a.job_id)
    if ('error' in own) return own.error
    const job = own.job
    if (this.d.transcriptAllowed?.(linkId) !== true)
      return fail('transcript_disabled', 'reading job history is off for this link: turn it on in the CuriaBots panel in Orca')
    if (!isTranscriptAgent(job.agent)) return fail('transcript_disabled', 'there is no history reader for this agent')
    if (job.phase === 'creating' || !job.workspace_id) return fail('transcript_unavailable', 'the job has no worktree yet')
    const where = await this.worktreePath(job)
    const resolved = this.d.now()
    // Durations only (issue #33): never the content, the cursor or a path.
    const timing = (end = this.d.now()) => ({
      path_ms: Math.round(resolved - started),
      read_ms: Math.round(end - resolved),
      total_ms: Math.round(end - started),
      path_cached: 'cached' in where ? where.cached : undefined
    })
    if ('error' in where) {
      this.log('transcript.failed', { link_id: linkId, job_id: job.job_id, error_code: 'worktree', ...timing() })
      return where.error
    }
    const scope = { agent: job.agent, path: where.path, createdAt: job.created_at }
    const env = this.d.transcriptEnv ?? defaultTranscriptEnv()
    try {
      if (name === 'read_transcript') {
        const page = await readTranscript(env, scope, a as ReadTranscriptArgs, this.d.now())
        this.log('transcript.page', { link_id: linkId, job_id: job.job_id, entries: page.entries.length, sources: page.sources.length, redactions: page.redactions, ...timing() })
        return { ok: true, data: page }
      }
      const entry = await readTranscriptEntry(env, scope, a as ReadTranscriptEntryArgs, this.d.now())
      this.log('transcript.entry', { link_id: linkId, job_id: job.job_id, chars: entry.chunk.length, ...timing() })
      return { ok: true, data: entry }
    } catch (error) {
      const code = error instanceof TranscriptError ? error.code : (errorCode(error) ?? 'error')
      this.log('transcript.failed', { link_id: linkId, job_id: job.job_id, error_code: code, ...timing() })
      if (error instanceof TranscriptError) return fail(error.code, error.message)
      return fail('transcript_unavailable', 'the history could not be read on this computer')
    }
  }

  /**
   * The job's worktree on this computer: remembered from an earlier page while the job keeps that workspace and the
   * folder still exists; else from Orca's workspace list, or its CLI. Another host's worktree is refused (never cached).
   */
  private async worktreePath(job: JobRecord): Promise<{ path: string; cached: boolean } | { error: CommandResult }> {
    const workspaceId = job.workspace_id!
    const known = this.worktrees.get(job.job_id)
    if (known) {
      if (known.workspaceId === workspaceId && (await isDirectory(known.path))) return { path: known.path, cached: true }
      this.worktrees.delete(job.job_id)
    }
    const found = await this.resolveWorktreePath(job)
    if ('path' in found) this.worktrees.set(job.job_id, { workspaceId, path: found.path })
    return 'path' in found ? { path: found.path, cached: false } : found
  }

  private async resolveWorktreePath(job: JobRecord): Promise<{ path: string } | { error: CommandResult }> {
    const remote = () => ({ error: fail('transcript_unavailable', 'the job runs on another host: its history is on that computer') })
    try {
      const listed = (await this.d.host.call(M.workspaceList, {})) as { workspaces?: { id: string; path?: string; hostId?: string | null }[] }
      const w = listed.workspaces?.find((x) => x.id === job.workspace_id)
      if (w) {
        if (w.hostId && w.hostId !== 'local') return remote()
        if (typeof w.path === 'string' && w.path.startsWith('/')) return { path: w.path }
      }
    } catch {
      // fall back to the CLI
    }
    if (job.host_id && job.host_id !== 'local') return remote()
    const selector = worktreeSelectorOf(job.workspace_id!)
    if (selector) {
      try {
        const info = await this.d.cli.worktreeShow(selector)
        if (info.path) return { path: info.path }
      } catch {
        // below
      }
    }
    return { error: fail('transcript_unavailable', 'the job\'s worktree was not found') }
  }

  private async send(linkId: string, a: { job_id: string; text?: string; enter?: boolean; option?: number }): Promise<CommandResult> {
    const own = this.own(linkId, a.job_id)
    if ('error' in own) return own.error
    const job = own.job
    if (job.phase !== 'running' || !job.terminal_id) return fail('not_found', 'the job is not running')
    // Writing into a user's terminal from the cloud is the delicate operation: prove it is safe.
    // A question (waiting) or a finished turn (done) takes the text. A turn in progress (working) takes it too, for the
    // verified agents (WORKING_SEND_AGENTS): text and Enter, and their CLI decides this turn or the next. Contract §1.
    // A permission prompt (blocked) never does: only the user resolves it, in Orca.
    const orca = await this.currentOrcaState(job)
    if (orca !== 'waiting' && orca !== 'done' && orca !== 'working') {
      this.log('send.refused', { link_id: linkId, job_id: job.job_id, reason: orca ?? 'unknown_state' })
      return fail(
        'forbidden',
        orca === 'blocked'
          ? 'the agent asks for a permission: resolve it in Orca'
          : 'could not tell what the agent is doing, so nothing was typed'
      )
    }
    if (a.option !== undefined && orca !== 'waiting') {
      // A digit answers a question the agent asks. In a turn in progress the only selector likely on screen is a
      // permission prompt Orca has not reported as blocked yet: a digit there would approve it.
      this.log('send.refused', { link_id: linkId, job_id: job.job_id, reason: 'option_not_waiting' })
      return fail('forbidden', 'an option only answers a question the agent is asking; nothing was typed')
    }
    if (orca === 'working' && a.option === undefined && a.enter !== true) {
      // Only `--text … --enter` is refused by the CLI on a selector (agent_prompt_blocked). Text without Enter would be
      // typed into a permission prompt drawn after the last check, and a digit there approves it.
      this.log('send.refused', { link_id: linkId, job_id: job.job_id, reason: 'working_without_enter' })
      return fail('forbidden', 'while the agent works a message is always sent with Enter; nothing was typed')
    }
    if (orca === 'working' && !WORKING_SEND_SET.has(String(job.agent ?? '').toLowerCase())) {
      this.log('send.refused', { link_id: linkId, job_id: job.job_id, reason: 'working_agent_unverified' })
      return fail('forbidden', 'this agent does not take a message while it works; wait until it asks or finishes its turn')
    }
    try {
      const shown = await this.d.cli.show(job.terminal_id)
      if (shown.agentIdentity?.toLowerCase() !== String(job.agent ?? '').toLowerCase() || !shown.connected || !shown.writable) {
        this.log('send.refused', { link_id: linkId, job_id: job.job_id, reason: 'terminal_not_agent' })
        return fail(
          'forbidden',
          orca === 'working'
            ? "the terminal is not running the job's agent (it may be running another program), so nothing was typed"
            : "the terminal is not running the job's agent"
        )
      }
      // Orca also sees prompts it has not reported as a state yet (a trust or permission dialog): mid-turn, never type.
      if (orca === 'working' && shown.prompt) {
        this.log('send.refused', { link_id: linkId, job_id: job.job_id, reason: 'prompt_on_screen' })
        return fail('forbidden', 'the agent shows a prompt: resolve it in Orca; nothing was typed')
      }
    } catch (error) {
      if (errorCode(error) === 'cli_unavailable') return mapHostError(error)
      return fail('forbidden', 'could not verify the terminal')
    }
    if (orca === 'working') {
      // The state may have changed while the terminal was checked: a permission prompt never takes a message.
      const again = await this.currentOrcaState(job)
      if (again === 'blocked') {
        this.log('send.refused', { link_id: linkId, job_id: job.job_id, reason: 'blocked' })
        return fail('forbidden', 'the agent asks for a permission: resolve it in Orca')
      }
      // A selector on screen takes only an option, never text (the CLI refuses it too; this stops it before typing).
      if (a.option === undefined) {
        const options = (await this.readScreen(job))?.options ?? []
        if (options.length) {
          this.log('send.refused', { link_id: linkId, job_id: job.job_id, reason: 'selector_on_screen' })
          return fail('needs_option', 'the agent shows a selector: answer with the number of an option', { options })
        }
      }
    }
    if (a.option !== undefined) return this.sendOption(linkId, job, a.option)
    try {
      await this.d.cli.send(job.terminal_id, a.text ?? '', a.enter === true)
      // A reply starts a new turn: its stable end is worth a notice even if it equals the last one.
      job.last_emitted = null
      job.last_hash = null
      void this.d.store.saveJobs(linkId)
      this.log('send', { link_id: linkId, job_id: job.job_id, text_bytes: Buffer.byteLength(a.text ?? '') })
      return { ok: true, data: { accepted: true } }
    } catch (error) {
      const cliCode = (error as { cliCode?: unknown }).cliCode
      if (typeof cliCode === 'string') this.log('send.cli_error', { link_id: linkId, job_id: job.job_id, error_code: cliCode })
      if (errorCode(error) === 'needs_option') {
        // Typing into a selector is not reliable and is not retried: say which numbers it takes.
        const options = (await this.readScreen(job))?.options ?? []
        return fail('needs_option', 'the agent shows a selector: answer with the number of an option', { options })
      }
      return mapHostError(error)
    }
  }

  /**
   * Picks option `n` of the selector on screen: its digit alone, never followed by Enter (dev#2608).
   *
   * In Claude Code a digit picks a choice only while the cursor is outside the free-text row ("Type something."): the
   * digit of that row moves the cursor into its text field, and from there every digit is typed as text. So:
   * - the free-text row is never an option, and if the cursor is in that field it first leaves it (arrow up);
   * - after the digit, a cursor in the field means it was not picked: the cursor leaves it and that is reported;
   * - the same selector still on screen after an accepted option means that option did not take: a second digit would
   *   only repeat the loop, so it is refused and the user answers in Orca.
   */
  private async sendOption(linkId: string, job: JobRecord, n: number): Promise<CommandResult> {
    const terminal = job.terminal_id!
    const refuse = (reason: string, code: ErrorCode, message: string, details?: Record<string, unknown>) => {
      this.log('send.refused', { link_id: linkId, job_id: job.job_id, reason })
      return fail(code, message, details)
    }
    try {
      let selector = (await this.readScreen(job))?.selector ?? null
      if (selector?.editing) {
        await this.d.cli.send(terminal, CURSOR_UP, false)
        this.log('send.left_text_field', { link_id: linkId, job_id: job.job_id })
        await this.settleScreen()
        selector = (await this.readScreen(job))?.selector ?? null
        if (selector?.editing) {
          return refuse('text_field', 'forbidden', "the agent's selector is in its text field and did not leave it; nothing was chosen: answer it in Orca")
        }
      }
      // A digit typed where no selector shows it would sit in the input box and corrupt the next reply.
      const options = selector?.options ?? []
      if (!selector || !options.some((o) => o.n === n)) {
        return refuse('option_not_on_screen', 'invalid_args', `the screen shows no option ${n}`, { options })
      }
      const last = this.answered.get(job.job_id)
      if (last && last.key === selector.key) {
        return refuse(
          'selector_stuck',
          'forbidden',
          `the agent's selector did not take option ${last.n}, sent before, and asks the same; nothing was typed: answer it in Orca`,
          { options }
        )
      }
      await this.d.cli.send(terminal, String(n), false)
      await this.settleScreen()
      const after = (await this.readScreen(job))?.selector ?? null
      if (after?.editing) {
        await this.d.cli.send(terminal, CURSOR_UP, false)
        return refuse('option_opened_text_field', 'forbidden', `option ${n} opened the selector's text field instead of picking a choice; nothing was chosen`, {
          options: after.options
        })
      }
      this.answered.set(job.job_id, { key: selector.key, n })
      // A reply starts a new turn: its stable end is worth a notice even if it equals the last one.
      job.last_emitted = null
      job.last_hash = null
      void this.d.store.saveJobs(linkId)
      this.log('send', { link_id: linkId, job_id: job.job_id, text_bytes: 0, option: n })
      return { ok: true, data: { accepted: true } }
    } catch (error) {
      const cliCode = (error as { cliCode?: unknown }).cliCode
      if (typeof cliCode === 'string') this.log('send.cli_error', { link_id: linkId, job_id: job.job_id, error_code: cliCode })
      if (errorCode(error) === 'needs_option') return fail('forbidden', 'the agent did not accept the option')
      return mapHostError(error)
    }
  }

  private settleScreen(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, this.d.timing.optionSettleMs ?? 400))
  }

  private async stop(linkId: string, jobId: string): Promise<CommandResult> {
    const own = this.own(linkId, jobId)
    if ('error' in own) return own.error
    const job = own.job
    if (job.phase === 'stopped' && job.terminal_id) {
      // Recorded as stopped, but get_job asks Orca (dev#2399): if the terminal still lives, stop closes it again.
      // Only a terminal Orca says is gone makes this the idempotent no-op.
      if ((await this.terminalPresence(job)) === 'absent') return { ok: true, data: { stopped: true } }
      const refused = await this.closeTerminal(linkId, job)
      if (refused) return refused
      this.log('stop.retried', { link_id: linkId, job_id: job.job_id })
      return { ok: true, data: { stopped: true } }
    }
    if (job.phase !== 'running' || !job.terminal_id) return { ok: true, data: { stopped: true } }
    const excerpt = await this.readExcerpt(job)
    const refused = await this.closeTerminal(linkId, job)
    if (refused) return refused
    this.close(job, 'stopped', 'stop')
    this.emitStatus(job, 'stopped', excerpt)
    await this.d.store.saveJobs(linkId)
    this.d.changed()
    return { ok: true, data: { stopped: true } }
  }

  /**
   * Closes the job's terminal for real. Returns null when it is closed (or was already), or the error
   * result to give back when it is alive and could not be closed (the caller then changes nothing).
   */
  private async closeTerminal(linkId: string, job: JobRecord): Promise<CommandResult | null> {
    if (!job.terminal_id) return null
    try {
      await this.d.host.call(M.terminalClose, { terminalId: job.terminal_id })
    } catch (error) {
      if (errorCode(error) !== 'action_failed') return mapHostError(error)
      // `action_failed` means "closed already" OR "not a terminal this plugin owns" (Orca only lets a
      // plugin close the terminals it opened, and forgets them when the plugin is updated, disabled or
      // removed). Never take it for success: look at what Orca really has.
      const presence = await this.terminalPresence(job)
      if (presence !== 'absent') {
        this.log('stop.cli_fallback', { link_id: linkId, job_id: job.job_id, presence })
        try {
          await this.d.cli.close(job.terminal_id)
        } catch (cliError) {
          if (errorCode(cliError) !== 'not_found') {
            this.log('stop.failed', { link_id: linkId, job_id: job.job_id, error_code: errorCode(cliError) })
            const cli = mapHostError(cliError)
            // The terminal is alive and could not be closed: say so, keep the job running.
            return cli.ok === false && cli.error.code === 'internal'
              ? fail('forbidden', 'Orca does not let this plugin close the terminal now: close it in Orca')
              : cli
          }
        }
      }
    }
    return null
  }

  /**
   * Deletes the worktree this job created, and only that one: the target is read from the stored job of
   * this link (the arguments carry no path or id), resolved through Orca's CLI by its exact identity,
   * never the repository's main worktree. The agent is stopped first, with the guarantees of `stop`.
   */
  private async removeWorkspace(linkId: string, a: { job_id: string; force: boolean }): Promise<CommandResult> {
    const own = this.own(linkId, a.job_id)
    if ('error' in own) return own.error
    const job = own.job
    if (this.inflight.has(`${linkId}:${job.job_id}`)) return fail('in_progress', 'this job is still being started')
    const key = `rm:${linkId}:${job.job_id}`
    if (this.inflight.has(key)) return fail('in_progress', 'this job is already being removed')
    const run = this.runRemove(linkId, job, a.force).finally(() => this.inflight.delete(key))
    this.inflight.set(key, run)
    return run
  }

  private async runRemove(linkId: string, job: JobRecord, force: boolean): Promise<CommandResult> {
    const base = { link_id: linkId, job_id: job.job_id, force }
    this.log('remove_workspace', base)
    const goneData = (): CommandResult => ({ ok: true, data: { removed: true, branch_deleted: false, already_gone: true } })
    // The job never got a worktree (the start failed or was interrupted): nothing exists to remove.
    if (!job.workspace_id) return goneData()

    let stoppedExcerpt: string | undefined
    let stoppedNow = false
    // Stops the agent (if it runs) right before removing: a refused removal must leave the job as it was.
    const stopAgent = async (): Promise<CommandResult | undefined> => {
      if (job.phase !== 'running' || !job.terminal_id) return undefined
      stoppedExcerpt = await this.readExcerpt(job)
      const refused = await this.closeTerminal(linkId, job)
      if (refused) return refused
      this.close(job, 'stopped', 'stop')
      stoppedNow = true
      return undefined
    }
    // The agent is stopped but the worktree stays: the skill must know the job stopped.
    const keepStopped = async (result: CommandResult): Promise<CommandResult> => {
      if (stoppedNow) {
        this.emitStatus(job, 'stopped', stoppedExcerpt)
        await this.d.store.saveJobs(linkId)
        this.d.changed()
      }
      return result
    }
    const goneNow = async (): Promise<CommandResult> => {
      const refused = await stopAgent()
      if (refused) return refused
      return this.finishRemoved(job, goneData())
    }

    const selector = worktreeSelectorOf(job.workspace_id)
    if (!selector) {
      this.log('remove_workspace.refused', { ...base, reason: 'no_selector' })
      return fail('forbidden', 'cannot identify the job\'s worktree')
    }
    let entry: WorktreeInfo
    try {
      entry = await this.d.cli.worktreeShow(selector)
    } catch (error) {
      if (errorCode(error) === 'not_found') return goneNow()
      return mapHostError(error)
    }
    // It must be exactly the job's worktree, and never the repository's own checkout.
    const sameWorktree = entry.id === job.workspace_id || `identity:${entry.identityKey}` === job.workspace_id
    if (!sameWorktree || entry.isMain) {
      this.log('remove_workspace.refused', { ...base, reason: entry.isMain ? 'main_worktree' : 'identity_mismatch' })
      return fail('forbidden', 'the job\'s worktree cannot be removed')
    }
    // A worktree Git no longer registers, whose leftover folder is proven on disk (only reads; anything else is
    // `unsafe` here and takes the normal path, where Orca decides).
    const orphanNow: OrphanState = entry.path ? await this.d.cli.worktreeOrphanState(entry.id, entry.path) : 'unsafe'
    if (!force && entry.path) {
      // Git cannot look into that folder: what it holds may never have been committed, so only force deletes it
      // (the same consent as discarding changes). Said before stopping anything.
      if (orphanNow === 'orphan') {
        this.log('remove_workspace.refused', { ...base, reason: 'orphan_needs_force' })
        return fail('has_changes', ORPHAN_NEEDS_FORCE)
      }
      // Without force, uncommitted changes refuse the removal: say so before stopping anything (null: cannot tell).
      if ((await this.d.cli.worktreeHasChanges(entry.path)) === true) {
        this.log('remove_workspace.refused', { ...base, reason: 'has_changes' })
        return fail('has_changes', 'uncommitted changes: nothing was removed or stopped; force discards them')
      }
    }
    const refusedStop = await stopAgent()
    if (refusedStop) return refusedStop
    const branch = entry.branch ? entry.branch.replace(/^refs\/heads\//, '') : undefined
    // The worktree had already left Git: its leftover folder (`orphan`) or only Orca's records (`gone`) are removed
    // now, without `--delete-branch`: the branch is kept.
    const finish = (orphan: OrphanState): Promise<CommandResult> => {
      this.log('remove_workspace.done', { ...base, orphan, branch_deleted: false })
      const data = orphan === 'orphan' ? { removed: true, branch_deleted: false, orphan_cleaned: true } : { removed: true, branch_deleted: false, already_gone: true }
      return this.finishRemoved(job, { ok: true, data })
    }
    // With force, a proven orphan goes straight to its own removal: never `--delete-branch`, and an honest result.
    if (orphanNow === 'orphan') return this.removeOrphan(base, job, entry, force, finish, keepStopped, orphanNow)
    try {
      const out = await this.d.cli.worktreeRemove(entry.id, force)
      const kept = out.preservedBranch !== null
      const shown = kept ? out.preservedBranch || branch : branch
      const data: Record<string, unknown> = { removed: true, branch_deleted: !kept && Boolean(branch) }
      if (shown) data.branch = shown
      if (kept) data.branch_kept_reason = 'not_integrated'
      this.log('remove_workspace.done', { ...base, branch_deleted: data.branch_deleted })
      return this.finishRemoved(job, { ok: true, data })
    } catch (error) {
      if (errorCode(error) === 'not_found') return this.finishRemoved(job, goneData())
      if (errorCode(error) === 'orphaned') return this.removeOrphan(base, job, entry, force, finish, keepStopped)
      const cliCode = (error as { cliCode?: unknown }).cliCode
      this.log('remove_workspace.failed', { ...base, error_code: errorCode(error), cli_code: typeof cliCode === 'string' ? cliCode : undefined })
      return keepStopped(mapHostError(error))
    }
  }

  /**
   * Git no longer registers the job's worktree but Orca still lists it, with or without a leftover folder (an
   * earlier removal that could not finish, a `git worktree prune`...). There is nothing left for Git to protect, so
   * the user's delete must not get stuck: once this computer proves the folder is that worktree's leftover and
   * nothing else, Orca is asked again with `--force` (and without `--delete-branch`), which for an unregistered
   * worktree deletes only the leftover folder (after its own checks) and its records. Anything unproven deletes
   * nothing. A leftover folder may hold work that was never committed and Git can no longer check it: without the
   * user's force it is `has_changes`; only when nothing but Orca's records is left (`gone`) is no consent needed.
   */
  private async removeOrphan(
    base: Record<string, unknown>,
    job: JobRecord,
    entry: WorktreeInfo,
    force: boolean,
    finish: (orphan: OrphanState) => Promise<CommandResult>,
    keepStopped: (result: CommandResult) => Promise<CommandResult>,
    known?: OrphanState
  ): Promise<CommandResult> {
    const state: OrphanState = known ?? (entry.path ? await this.d.cli.worktreeOrphanState(entry.id, entry.path) : 'unsafe')
    if (state === 'unsafe') {
      this.log('remove_workspace.refused', { ...base, reason: 'orphan_unproven' })
      return keepStopped(
        fail('failed', 'the job\'s worktree is no longer registered with Git and its folder could not be proven to be that worktree: nothing was deleted')
      )
    }
    if (state === 'orphan' && !force) {
      this.log('remove_workspace.refused', { ...base, reason: 'orphan_needs_force' })
      return keepStopped(fail('has_changes', ORPHAN_NEEDS_FORCE))
    }
    try {
      await this.d.cli.worktreeRemove(entry.id, true, false)
    } catch (error) {
      if (errorCode(error) === 'not_found') return finish(state)
      const cliCode = (error as { cliCode?: unknown }).cliCode
      this.log('remove_workspace.failed', { ...base, orphan: state, error_code: errorCode(error), cli_code: typeof cliCode === 'string' ? cliCode : undefined })
      if (errorCode(error) === 'orphaned') {
        // Orca proved and tried, but the folder is still there: files it cannot delete (another owner, in use...).
        return keepStopped(
          fail('failed', 'the job\'s worktree is no longer registered with Git, but Orca could not delete its leftover folder (some files may belong to another user or be in use); delete that folder by hand and delete the job again')
        )
      }
      return keepStopped(mapHostError(error))
    }
    return finish(state)
  }

  private async finishRemoved(job: JobRecord, result: CommandResult): Promise<CommandResult> {
    // Closes the job here, before Orca's own `workspace.removed` event can call it "workspace_removed".
    if (job.phase !== 'gone') this.markGone(job, 'removed_by_user')
    await this.d.store.saveJobs(job.link_id)
    return result
  }

  // ---- events from Orca ----------------------------------------------------------------------

  /**
   * `stop_reason` (dev#2518) says why a job is `stopped`: `stop` (the skill's stop or removal) never comes back;
   * `terminal_lost` (the plugin no longer found its agent) may, if that very agent session turns up alive again.
   */
  private close(job: JobRecord, phase: 'stopped' | 'gone', reason?: 'stop' | 'terminal_lost'): void {
    job.phase = phase
    if (phase === 'gone') this.worktrees.delete(job.job_id)
    if (phase === 'stopped' && reason) job.stop_reason = reason
    job.updated_at = this.d.now()
    this.heldSince.delete(job.job_id)
    const t = this.timers.get(job.job_id)
    if (t) clearTimeout(t)
    this.timers.delete(job.job_id)
    if (job.terminal_id) this.byTerminal.delete(job.terminal_id)
    this.d.store.pruneJobs(job.link_id)
  }

  private emitStatus(job: JobRecord, state: JobState, excerpt?: string, options: ScreenOption[] = [], resumed = false): void {
    job.last_emitted = state
    job.last_hash = excerptHash(state, job.orca_state, excerpt, options)
    const event: JobEvent = {
      kind: 'job.status',
      job_id: job.job_id,
      state,
      orca_state: (job.orca_state ?? 'done') as OrcaState,
      at: this.d.now()
    }
    if (job.outcome) event.outcome = job.outcome
    if (excerpt && EXCERPT_STATES.has(state)) event.excerpt = excerpt
    if (state === 'waiting_user' && options.length) event.options = options
    if (resumed) event.resumed = true
    this.log('job.status', { link_id: job.link_id, job_id: job.job_id, state, ...(resumed ? { resumed: true } : {}) })
    this.d.publish(job.link_id, event)
  }

  onAgentStatus(payload: AgentStatusPayload): void {
    let ref = payload.terminalId ? this.byTerminal.get(payload.terminalId) : undefined
    // A handle we do not know running the agent session of one of our jobs: Orca gave its terminal a new handle
    // (a restart, a reconnect). Follow it there (dev#2518). Only a running job, only by its exact session.
    if (!ref && payload.terminalId && payload.sessionId) {
      const job = this.runningJobWithSession(payload.sessionId)
      if (job) {
        this.rebind(job, payload.terminalId, 'event')
        ref = { linkId: job.link_id, jobId: job.job_id }
      }
    }
    if (!ref) return // not one of ours: agents opened by hand are never exposed
    const job = this.d.store.jobsOf(ref.linkId)[ref.jobId]
    if (!job || job.phase !== 'running') return
    if (typeof payload.state !== 'string' || !ORCA_STATES.has(payload.state)) return
    if (payload.sessionId) job.session_id = payload.sessionId
    const outcome = payload.state === 'done' ? (payload.mainAgent?.outcome ?? null) : null
    this.observe(job, payload.state as OrcaState, outcome)
  }

  private observe(job: JobRecord, orca: OrcaState, outcome: string | null): void {
    // Out of `waiting` the agent took an answer (or dropped the question): the same question asked again is a new one.
    if (orca !== 'waiting') this.answered.delete(job.job_id)
    // Back to work (or a question): the next end of turn is a new one. A repeated `done` keeps the hold's start.
    if (orca !== 'done') this.heldSince.delete(job.job_id)
    job.orca_state = orca
    job.outcome = outcome
    job.updated_at = this.d.now()
    const previous = this.timers.get(job.job_id)
    if (previous) clearTimeout(previous)
    this.timers.set(
      job.job_id,
      setTimeout(() => void this.settle(job.link_id, job.job_id), this.d.timing.stabilizeMs)
    )
    void this.d.store.saveJobs(job.link_id)
  }

  private async settle(linkId: string, jobId: string): Promise<void> {
    this.timers.delete(jobId)
    const job = this.d.store.jobsOf(linkId)[jobId]
    if (!job || job.phase !== 'running' || !job.orca_state) return
    const state = mapState(job.orca_state, job.outcome ?? undefined)
    if (state === 'idle' && (await this.holdForBackground(job))) return
    const screen = EXCERPT_STATES.has(state) ? await this.readScreen(job) : undefined
    const excerpt = screen?.excerpt
    const options = state === 'waiting_user' ? (screen?.options ?? []) : []
    // The state may have moved while the terminal was read.
    if (job.phase !== 'running' || this.timers.has(jobId)) return
    if (mapState(job.orca_state ?? 'done', job.outcome ?? undefined) !== state) return
    // Dedupe by (state, Orca state, normalized excerpt): a new question is a new event; the same
    // screen with other timers or spinner frames is not. A state change is always reported, so the
    // skill's view of the job never goes stale.
    if (state === job.last_emitted && excerptHash(state, job.orca_state, excerpt, options) === job.last_hash) return
    this.emitStatus(job, state, excerpt, options)
    await this.d.store.saveJobs(linkId)
    this.d.changed()
  }

  /**
   * A Copilot end of turn while its background shells still run is not the end of the work: the agent starts another
   * turn when they complete (dev#2442). True when the `idle` is held, with another look scheduled. Only on links that
   * allow reading the job's history; every doubt (no consent, no session, unreadable, another host, past the cap)
   * reports it as before.
   */
  private async holdForBackground(job: JobRecord): Promise<boolean> {
    // The session is the job's history: without the user's consent it is not read at all, not even for a count.
    if (this.d.transcriptAllowed?.(job.link_id) !== true) return false
    if (job.agent !== 'copilot' || !job.workspace_id) return false
    const now = this.d.now()
    const since = this.heldSince.get(job.job_id) ?? now
    const maxHold = this.d.timing.backgroundMaxHoldMs ?? DEFAULT_JOB_TIMING.backgroundMaxHoldMs!
    if (now - since >= maxHold) {
      this.heldSince.delete(job.job_id)
      this.log('job.status.hold_expired', { link_id: job.link_id, job_id: job.job_id, held_ms: now - since })
      return false
    }
    const where = await this.worktreePath(job)
    if ('error' in where) return false
    const env = this.d.transcriptEnv ?? defaultTranscriptEnv()
    const pending = await copilotPendingShells(env, { agent: job.agent, path: where.path, createdAt: job.created_at })
    // The state may have moved while the session was read: that event already scheduled its own settle.
    if (job.phase !== 'running' || this.timers.has(job.job_id) || job.orca_state !== 'done') return true
    if (!pending) {
      this.heldSince.delete(job.job_id)
      return false
    }
    this.heldSince.set(job.job_id, since)
    this.log('job.status.held', { link_id: job.link_id, job_id: job.job_id, shells: pending, held_ms: now - since })
    this.timers.set(
      job.job_id,
      setTimeout(() => void this.settle(job.link_id, job.job_id), this.d.timing.backgroundRecheckMs ?? DEFAULT_JOB_TIMING.backgroundRecheckMs!)
    )
    return true
  }

  onWorkspaceRemoved(payload: { workspaceId?: string; workspaceListId?: string }): void {
    for (const link of this.d.store.links) {
      for (const job of Object.values(this.d.store.jobsOf(link.link_id))) {
        if (job.workspace_id && (job.workspace_id === payload.workspaceListId || job.workspace_id === payload.workspaceId)) {
          this.worktrees.delete(job.job_id)
        }
        if (job.phase !== 'running' || !job.workspace_id) continue
        if (job.workspace_id === payload.workspaceListId || job.workspace_id === payload.workspaceId) {
          this.markGone(job, 'workspace_removed')
        }
      }
    }
  }

  private markGone(job: JobRecord, reason: string): void {
    // The removal this plugin is carrying out makes the worktree vanish on purpose: only its own `removed_by_user` is reported.
    if (reason !== 'removed_by_user' && this.inflight.has(`rm:${job.link_id}:${job.job_id}`)) return
    this.close(job, 'gone')
    this.log('job.gone', { link_id: job.link_id, job_id: job.job_id, reason })
    this.d.publish(job.link_id, { kind: 'job.gone', job_id: job.job_id, reason })
    void this.d.store.saveJobs(job.link_id)
    this.d.changed()
  }

  /**
   * Is the job's agent alive in Orca? Correlates inside the job's own worktree: by its terminal handle, and else by
   * its agent session or as the only agent of its kind there (Orca hands out new handles when it restarts, dev#2518).
   * A running job found under another handle is rebound to it. `absent` only when Orca answered both lists in full,
   * neither names the job's terminal nor holds an agent that fits, and the worker is past its start-up grace; any
   * failure, truncation or ambiguity is `unknown`.
   */
  private async terminalPresence(job: JobRecord): Promise<'present' | 'absent' | 'unknown'> {
    if (!job.workspace_id || !job.terminal_id) return 'unknown'
    let truncated = false
    try {
      const out = (await this.d.host.call(M.terminalList, { workspaceId: job.workspace_id })) as {
        terminals: { id: string }[]
        truncated?: boolean
      }
      if (out.terminals.some((t) => t.id === job.terminal_id)) return 'present'
      truncated = out.truncated === true
    } catch {
      return 'unknown'
    }
    const lookup = await this.findAgent(job)
    if (lookup.found) {
      if (lookup.how === 'terminal') return 'present'
      // A stopped job is only taken back by `reconcile`, which proves the session and tells the skill.
      if (job.phase !== 'running') return 'unknown'
      this.rebind(job, lookup.found.terminalId, lookup.how)
      return 'present'
    }
    if (lookup.why !== 'none' || truncated) return 'unknown'
    if (this.d.now() - this.startedAt < (this.d.timing.startupGraceMs ?? 0)) return 'unknown'
    return 'absent'
  }

  /** The job's agent in its worktree (see AgentLookup). Never guesses: two candidates are `ambiguous`. */
  private async findAgent(job: JobRecord): Promise<AgentLookup> {
    if (!job.workspace_id) return { found: null, why: 'unknown' }
    let agents: OrcaAgent[]
    try {
      ;({ agents } = (await this.d.host.call(M.agentsList, { workspaceId: job.workspace_id })) as { agents: OrcaAgent[] })
      if (!Array.isArray(agents)) return { found: null, why: 'unknown' }
    } catch {
      return { found: null, why: 'unknown' }
    }
    const live = agents.filter((a): a is OrcaAgent & { terminalId: string } => typeof a?.terminalId === 'string' && a.terminalId.length > 0)
    const same = live.find((a) => a.terminalId === job.terminal_id)
    if (same) return { found: same, how: 'terminal' }
    if (job.session_id) {
      const bySession = live.filter((a) => a.sessionId === job.session_id)
      if (bySession.length === 1) return { found: bySession[0]!, how: 'session' }
    }
    // By kind only when nothing contradicts it: an agent that reports another session is another agent (one the user
    // opened by hand, say), never the job's.
    const kind = job.agent.toLowerCase()
    const ofKind = live.filter(
      (a) => typeof a.agent === 'string' && a.agent.toLowerCase() === kind && !(job.session_id && a.sessionId && a.sessionId !== job.session_id)
    )
    if (ofKind.length === 1) return { found: ofKind[0]!, how: 'kind' }
    return { found: null, why: ofKind.length > 1 ? 'ambiguous' : 'none' }
  }

  /**
   * The skill keeps this job closed (it stopped it itself, deleted it, or Orca removed its worktree): stop following
   * it, for good. Nothing is emitted: the skill already holds it as stopped.
   */
  async onResumeRefused(linkId: string, jobId: string): Promise<void> {
    const job = this.d.store.jobsOf(linkId)[jobId]
    if (!job || job.phase !== 'running') return
    this.close(job, 'stopped', 'stop')
    this.log('job.resume_refused', { link_id: linkId, job_id: jobId })
    await this.d.store.saveJobs(linkId)
    this.d.changed()
  }

  /** Follows a job's agent under the handle Orca gives its terminal now. */
  private rebind(job: JobRecord, terminalId: string, how: 'session' | 'kind' | 'event'): void {
    if (job.terminal_id === terminalId) return
    if (job.terminal_id) this.byTerminal.delete(job.terminal_id)
    job.terminal_id = terminalId
    job.updated_at = this.d.now()
    if (job.phase === 'running') this.byTerminal.set(terminalId, { linkId: job.link_id, jobId: job.job_id })
    this.log('job.rebound', { link_id: job.link_id, job_id: job.job_id, how })
    // Never rejects (a failed write is logged by the store); not awaited so a lookup never waits on storage.
    void this.d.store.saveJobs(job.link_id).catch(() => undefined)
  }

  private runningJobWithSession(sessionId: string): JobRecord | undefined {
    for (const link of this.d.store.links) {
      for (const job of Object.values(this.d.store.jobsOf(link.link_id))) {
        if (job.phase === 'running' && job.session_id === sessionId && job.workspace_id) return job
      }
    }
    return undefined
  }

  /**
   * Takes back a job this plugin closed as `stopped` because it lost its terminal, when the very same agent session
   * runs again in the job's worktree (dev#2518; contract §4, «Reanudación»). Only for a link whose skill announced
   * `job.resume`, never after a stop this plugin recorded as the skill's (`stop_reason: stop`), and only on the
   * session: the strong proof that it is the same agent. The skill is told with a `job.status` that carries
   * `resumed: true`. A record older than 0.13.0 has no `stop_reason`: only the skill knows whether it stopped that job
   * itself, so it decides, and answers `resume_refused` when it keeps the job closed (onResumeRefused).
   */
  private async resume(job: JobRecord): Promise<void> {
    if (job.phase !== 'stopped' || job.stop_reason === 'stop' || !job.session_id || !job.workspace_id) return
    if (!this.d.canResume?.(job.link_id)) return
    const lookup = await this.findAgent(job)
    if (!lookup.found || (lookup.how !== 'session' && lookup.how !== 'terminal') || job.phase !== 'stopped') return
    if (lookup.how === 'terminal' && lookup.found.sessionId !== job.session_id) return
    if (!ORCA_STATES.has(lookup.found.state)) return
    job.phase = 'running'
    delete job.stop_reason
    this.rebind(job, lookup.found.terminalId, 'session')
    // rebind() returns early when the handle did not change (the old terminal still lives): register it here either way.
    this.byTerminal.set(lookup.found.terminalId, { linkId: job.link_id, jobId: job.job_id })
    const orca = lookup.found.state as OrcaState
    job.orca_state = orca
    job.outcome = null
    job.updated_at = this.d.now()
    const state = mapState(orca, undefined)
    const screen = EXCERPT_STATES.has(state) ? await this.readScreen(job) : undefined
    const options = state === 'waiting_user' ? (screen?.options ?? []) : []
    this.log('job.resumed', { link_id: job.link_id, job_id: job.job_id, state })
    this.emitStatus(job, state, screen?.excerpt, options, true)
    await this.d.store.saveJobs(job.link_id)
    this.d.changed()
  }

  /**
   * Catches what happened while the worker was down (an update restarts it) or an event was missed.
   * Orca is the source of truth: a job is `gone` only if its workspace no longer exists, `stopped` only
   * if its terminal no longer exists, and otherwise it is followed again from the agent's current state.
   * Whatever cannot be checked (a failed or truncated list) is left as it is: never guess.
   */
  async reconcile(): Promise<void> {
    const pending = this.d.store.links.some((link) =>
      Object.values(this.d.store.jobsOf(link.link_id)).some(
        (j) => (j.phase === 'running' && j.workspace_id && j.terminal_id) || (j.phase === 'stopped' && j.stop_reason !== 'stop' && j.session_id && j.workspace_id && this.d.canResume?.(link.link_id))
      )
    )
    if (!pending) return
    let workspaces: Set<string>
    let complete: boolean
    try {
      const listed = (await this.d.host.call(M.workspaceList, {})) as { workspaces: { id: string }[]; truncated?: boolean }
      workspaces = new Set(listed.workspaces.map((w) => w.id))
      // A truncated list proves nothing about a workspace that is missing from it.
      complete = listed.truncated !== true
    } catch (error) {
      this.log('reconcile.workspace_list_failed', { error_code: errorCode(error) })
      return
    }
    for (const link of [...this.d.store.links]) {
      for (const job of Object.values(this.d.store.jobsOf(link.link_id))) {
        if (job.phase === 'stopped' && job.workspace_id && workspaces.has(job.workspace_id)) {
          await this.resume(job)
          continue
        }
        if (job.phase !== 'running' || !job.workspace_id || !job.terminal_id) continue
        if (this.d.now() - job.created_at < this.d.timing.graceMs) continue
        if (!workspaces.has(job.workspace_id)) {
          if (complete) this.markGone(job, 'workspace_missing')
          continue
        }
        const presence = await this.terminalPresence(job)
        if (presence === 'unknown' || job.phase !== 'running') continue
        if (presence === 'absent') {
          this.close(job, 'stopped', 'terminal_lost')
          this.emitStatus(job, 'stopped')
          this.log('job.stopped_terminal_closed', { link_id: job.link_id, job_id: job.job_id })
          await this.d.store.saveJobs(job.link_id)
          this.d.changed()
          continue
        }
        const orca = await this.currentOrcaState(job)
        if (orca && job.phase === 'running') {
          const outcome = orca === 'done' ? job.outcome : null
          if (mapState(orca, outcome ?? undefined) !== job.last_emitted && !this.timers.has(job.job_id)) {
            this.observe(job, orca, outcome)
          }
        }
      }
    }
  }
}

/** The Orca selector of the worktree a job created: `workspace_id` is Orca's `identity:<key>` or its full `<repo>::<path>` id. */
function worktreeSelectorOf(workspaceId: string): string | null {
  if (/^identity:\S{1,400}$/.test(workspaceId)) return workspaceId
  if (workspaceId.includes('::') && !workspaceId.includes('\n')) return `id:${workspaceId}`
  return null
}

function startData(job: JobRecord): Record<string, unknown> {
  const data: Record<string, unknown> = { workspace_id: job.workspace_id, terminal_id: job.terminal_id }
  if (job.session_id) data.session_id = job.session_id
  if (job.issue_title) data.issue_title = job.issue_title
  return data
}

/** Identity of a report: state, Orca's own state (a permission is not a question), the excerpt and the options. */
function excerptHash(state: string, orca: string | null, excerpt: string | undefined, options: ScreenOption[] = []): string {
  return createHash('sha256').update(`${state}\n${orca ?? ''}\n${EXCERPT_STATES.has(state as JobState) ? normalizeExcerpt(excerpt ?? '') : ''}\n${options.map((o) => `${o.n}:${o.label}`).join('|')}`).digest('hex').slice(0, 16)
}

/** The folder is still there (a remembered worktree path is used only then). */
async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}
