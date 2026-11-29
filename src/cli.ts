// The Orca CLI, used only for `send`: the plugin API's terminal.sendText cannot reach terminals
// outside the active worktree. Always execFile (no shell), never with ELECTRON_RUN_AS_NODE.
import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import type { AgentUsage, UsageWindow } from './wire.ts'

export const CLI_TIMEOUT_MS = 30_000
/** Deleting a worktree can take a while (a big checkout); the skill waits 120 s for `remove_workspace`. */
export const WORKTREE_RM_TIMEOUT_MS = 100_000
// eslint-disable-next-line no-control-regex
const WORKTREE_SELECTOR = /^(identity|id):[^\u0000-\u001f\u007f]{1,2000}$/
// eslint-disable-next-line no-control-regex
const WORKTREE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}::[^\u0000-\u001f\u007f]{1,2000}$/

export interface ExecResult {
  stdout: string
  stderr: string
}
/** `env` adds to (or, with `undefined`, removes from) the environment the command runs with. */
export type ExecFn = (file: string, args: string[], timeoutMs: number, env?: Record<string, string | undefined>) => Promise<ExecResult>

export interface WorktreeInfo {
  /** Orca's exact id (`<repo-id>::<path>`), the only thing `worktree rm` is given. */
  id: string
  identityKey: string
  isMain: boolean
  /** `refs/heads/<name>` or null (detached). */
  branch: string | null
  /** Absolute path of the checkout, or null when Orca does not give one. */
  path: string | null
}

/** The little of the file system the orphan check reads (lstat and a small text file); tests replace it. */
export interface FsPort {
  lstat(path: string): Promise<{ isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }>
  readText(path: string): Promise<string>
}

export const defaultFs: FsPort = {
  lstat: (path) => lstat(path),
  readText: async (path) => (await readFile(path, 'utf8')).slice(0, 8192)
}

/**
 * What the orphan check concluded about a worktree folder Orca says Git no longer registers:
 * - `orphan`: the folder is the leftover of exactly this worktree (its `.git` file points into
 *   `<repo>/.git/worktrees/<name>`, that entry is gone and the repository's `.git` is still there);
 * - `gone`: there is no folder at all (only Orca's own records are left);
 * - `unsafe`: anything else; nothing may be deleted.
 */
export type OrphanState = 'orphan' | 'gone' | 'unsafe'

/** Why one CLI candidate was not usable (logged by the plugin; no paths, no output). */
export interface ProbeFailure {
  candidate: 'configured' | 'shim' | 'path'
  reason: 'not_orca' | 'exec_failed'
  error_code?: string
  signal?: string
}

export interface CliInfo {
  path: string
  orcaVersion: string | null
}

/**
 * Variables of the plugin host that must not reach the Orca CLI. The host is a Node child process with an IPC
 * channel: `NODE_CHANNEL_FD` makes the CLI (Electron/Node) try to open that channel and abort (SIGABRT), so the CLI
 * looks missing and `hello` announces no `send.cli`/`send.working`. `ELECTRON_RUN_AS_NODE` would run it as plain Node.
 */
const HOST_ONLY_ENV = ['ELECTRON_RUN_AS_NODE', 'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE', 'CRASHDUMP_SIGNAL_FD', 'CRASHPAD_HANDLER_PID']

/** The environment the Orca CLI runs with: the plugin host's, without what belongs to the host process. */
export function cliEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env }
  for (const key of HOST_ONLY_ENV) delete out[key]
  return out
}

export const defaultExec: ExecFn = (file, args, timeoutMs, extra) =>
  new Promise((resolve, reject) => {
    const env = cliEnv()
    for (const [key, value] of Object.entries(extra ?? {})) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
    execFile(
      file,
      args,
      { timeout: timeoutMs, env, maxBuffer: 1024 * 1024, windowsHide: true, shell: false },
      (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }))
        else resolve({ stdout, stderr })
      }
    )
  })

/** Candidate CLI paths, in the order of the contract (section 6). */
export function candidatePaths(configured: string | undefined, platform = process.platform): string[] {
  const out: string[] = []
  if (configured && isAbsolute(configured)) out.push(configured)
  // Only Linux is validated; macOS and Windows locations are pending.
  if (platform === 'linux') out.push(join(homedir(), '.config', 'orca', 'linux-orca-cli-shim', 'orca'))
  out.push('orca')
  return out
}

/** `<path> status --json` must answer ok:true with a runtime: a screen reader named orca will not. */
export function parseStatus(stdout: string): { ok: boolean; orcaVersion: string | null } {
  try {
    const parsed = JSON.parse(stdout) as { ok?: unknown; result?: { runtime?: { appVersion?: unknown } } }
    const runtime = parsed?.result?.runtime
    if (parsed?.ok !== true || !runtime || typeof runtime !== 'object') return { ok: false, orcaVersion: null }
    const version = runtime.appVersion
    return { ok: true, orcaVersion: typeof version === 'string' ? version.slice(0, 40) : null }
  } catch {
    return { ok: false, orcaVersion: null }
  }
}

/** What `orca terminal show` says about a job's terminal. */
export interface TerminalShown {
  agentIdentity: string | null
  connected: boolean
  writable: boolean
  /** Orca sees the agent showing a prompt (trust, permission, question): `agentWait.reason` is `agent-interactive-prompt`. */
  prompt: boolean
}

const isPromptWait = (wait: unknown): boolean =>
  typeof wait === 'object' && wait !== null && (wait as { reason?: unknown }).reason === 'agent-interactive-prompt'

const USAGE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/

/**
 * The usage windows of `orca account list --json` (`result.rateLimits`): only providers Orca read fine (`status: ok`)
 * and only windows with a percentage. Account ids, e-mails and organizations are never read out of it.
 */
export function parseUsage(stdout: string): AgentUsage[] {
  const limits = (JSON.parse(stdout) as { result?: { rateLimits?: unknown } }).result?.rateLimits
  if (typeof limits !== 'object' || limits === null) return []
  const out: AgentUsage[] = []
  for (const [provider, raw] of Object.entries(limits as Record<string, unknown>)) {
    if (!USAGE_KEY.test(provider) || typeof raw !== 'object' || raw === null) continue
    const p = raw as Record<string, unknown>
    if (p.status !== 'ok') continue
    const windows: UsageWindow[] = []
    for (const [name, w] of Object.entries(p)) {
      if (!USAGE_KEY.test(name) || typeof w !== 'object' || w === null) continue
      const used = (w as { usedPercent?: unknown }).usedPercent
      if (typeof used !== 'number' || !Number.isFinite(used)) continue
      const minutes = (w as { windowMinutes?: unknown }).windowMinutes
      const resets = (w as { resetsAt?: unknown }).resetsAt
      windows.push({
        name,
        used_percent: Math.max(0, Math.min(100, Math.round(used))),
        window_minutes: typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes) : null,
        resets_at: typeof resets === 'number' && Number.isFinite(resets) && resets > 0 ? Math.round(resets) : null
      })
    }
    if (!windows.length) continue
    const plan = typeof p.planType === 'string' && USAGE_KEY.test(p.planType) ? p.planType : null
    out.push({ provider, plan, windows: windows.slice(0, 8) })
  }
  return out.slice(0, 20)
}

export class OrcaCli {
  private cached: CliInfo | null = null
  private checkedAt = 0

  private configuredPath: () => Promise<string | undefined>
  private exec: ExecFn
  private now: () => number
  private platform: string

  private onProbeFailed: (info: ProbeFailure) => void
  private fs: FsPort

  constructor(
    configuredPath: () => Promise<string | undefined>,
    exec: ExecFn = defaultExec,
    now: () => number = Date.now,
    platform: string = process.platform,
    onProbeFailed: (info: ProbeFailure) => void = () => {},
    fs: FsPort = defaultFs
  ) {
    this.configuredPath = configuredPath
    this.exec = exec
    this.now = now
    this.platform = platform
    this.onProbeFailed = onProbeFailed
    this.fs = fs
  }

  private inflight: Promise<CliInfo | null> | null = null

  /**
   * The first candidate that passes the status probe; cached for a minute. Concurrent callers share the probe in
   * progress: before, a second caller during the first probe (the `hello` at start-up, racing the job reconcile) got
   * the empty cache at once and the link announced no `send.cli`/`send.working` until the next reconnect.
   */
  async resolve(force = false): Promise<CliInfo | null> {
    if (this.inflight) return this.inflight
    if (!force && this.now() - this.checkedAt < 60_000) return this.cached
    this.inflight = this.probe().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  private async probe(): Promise<CliInfo | null> {
    this.checkedAt = this.now()
    this.cached = null
    const paths = candidatePaths(await this.configuredPath(), this.platform as NodeJS.Platform)
    for (const [i, path] of paths.entries()) {
      const candidate = path === 'orca' ? 'path' : i === 0 && paths.length === 3 ? 'configured' : 'shim'
      try {
        const { stdout } = await this.exec(path, ['status', '--json'], CLI_TIMEOUT_MS)
        const status = parseStatus(stdout)
        if (status.ok) {
          this.cached = { path, orcaVersion: status.orcaVersion }
          break
        }
        this.onProbeFailed({ candidate, reason: 'not_orca' })
      } catch (error) {
        // Why a candidate failed, for the plugin log only: an error code, an exit code or a signal, never output.
        const e = error as { code?: unknown; signal?: unknown }
        this.onProbeFailed({
          candidate,
          reason: 'exec_failed',
          error_code: typeof e?.code === 'string' || typeof e?.code === 'number' ? String(e.code).slice(0, 40) : undefined,
          signal: typeof e?.signal === 'string' ? e.signal.slice(0, 20) : undefined
        })
      }
    }
    return this.cached
  }

  /** `orca terminal show`: what the runtime knows about a terminal. Throws `cli_unavailable` or `internal`. */
  async show(terminalId: string): Promise<TerminalShown> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(terminalId)) throw cliError('internal', 'bad terminal id')
    let info = await this.resolve()
    if (!info) info = await this.resolve(true)
    if (!info) throw cliError('cli_unavailable', 'the Orca CLI was not found')
    try {
      const { stdout } = await this.exec(info.path, ['terminal', 'show', '--terminal', terminalId, '--json'], CLI_TIMEOUT_MS)
      const t = (JSON.parse(stdout) as { ok?: unknown; result?: { terminal?: Record<string, unknown> } }).result?.terminal
      if (!t) throw new Error('no terminal')
      return {
        agentIdentity: typeof t.agentIdentity === 'string' ? t.agentIdentity : null,
        connected: t.connected === true,
        writable: t.writable === true,
        prompt: isPromptWait(t.agentWait)
      }
    } catch (error) {
      const e = error as { stdout?: unknown; stderr?: unknown; code?: string }
      if (e.code === 'internal' && e.stdout === undefined) throw cliError('internal', 'could not read the terminal from the Orca CLI')
      throw cliFailure(cliCodeOf(e.stdout, e.stderr))
    }
  }

  /** `orca account list --json`: how much each agent account on this Orca has used (parseUsage). Null when unreadable. */
  async agentUsage(): Promise<AgentUsage[] | null> {
    const info = await this.resolve()
    if (!info) return null
    try {
      const { stdout } = await this.exec(info.path, ['account', 'list', '--json'], CLI_TIMEOUT_MS)
      return parseUsage(stdout)
    } catch {
      return null
    }
  }

  /**
   * `orca agent installed --json`: the agent ids Orca can launch on this host (installed and enabled in its settings).
   * Null when it cannot be read; the caller then keeps its own error.
   */
  async installedAgents(): Promise<string[] | null> {
    const info = await this.resolve()
    if (!info) return null
    try {
      const { stdout } = await this.exec(info.path, ['agent', 'installed', '--json'], CLI_TIMEOUT_MS)
      const agents = (JSON.parse(stdout) as { result?: { agents?: unknown } }).result?.agents
      if (!Array.isArray(agents)) return null
      return agents
        .map((x) => (x as { id?: unknown })?.id)
        .filter((id): id is string => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id))
        .slice(0, 100)
    } catch {
      return null
    }
  }

  /**
   * `orca terminal close --terminal <id>`: the fallback of `stop` for a terminal the plugin API refuses to
   * close (one this plugin no longer owns, for example after an update or a reinstall). Same error
   * mapping as `send`; a terminal that no longer exists is not an error for the caller to decide here:
   * it throws `not_found`.
   */
  async close(terminalId: string): Promise<void> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(terminalId)) throw cliError('internal', 'bad terminal id')
    let info = await this.resolve()
    if (!info) info = await this.resolve(true)
    if (!info) throw cliError('cli_unavailable', 'the Orca CLI was not found')
    let out: ExecResult
    try {
      out = await this.exec(info.path, ['terminal', 'close', '--terminal', terminalId, '--json'], CLI_TIMEOUT_MS)
    } catch (error) {
      const e = error as { killed?: boolean; signal?: string; stdout?: unknown; stderr?: unknown }
      if (e.killed || e.signal === 'SIGTERM') throw cliError('timeout', 'the Orca CLI timed out')
      const code = cliCodeOf(e.stdout, e.stderr)
      if (!code) this.checkedAt = 0
      throw cliFailure(code)
    }
    try {
      if ((JSON.parse(out.stdout) as { ok?: unknown }).ok === false) throw cliFailure(cliCodeOf(out.stdout, out.stderr))
    } catch (error) {
      if (error instanceof SyntaxError) return // not JSON: exit status 0 is enough
      throw error
    }
  }

  /**
   * `orca worktree show --worktree <selector> --json`: the one worktree Orca resolves for an exact selector.
   * Throws `not_found` when Orca knows no such worktree (`selector_not_found`), else the usual mapped errors.
   */
  async worktreeShow(selector: string): Promise<WorktreeInfo> {
    if (!WORKTREE_SELECTOR.test(selector)) throw cliError('internal', 'bad worktree selector')
    const parsed = await this.runJson(['worktree', 'show', '--worktree', selector, '--json'], CLI_TIMEOUT_MS)
    const w = (parsed as { result?: { worktree?: Record<string, unknown> } }).result?.worktree
    const identity = w?.identity as { key?: unknown } | undefined
    if (!w || typeof w.id !== 'string' || typeof identity?.key !== 'string') {
      throw cliError('failed', 'Orca returned an unexpected answer for the worktree')
    }
    return {
      id: w.id,
      identityKey: identity.key,
      isMain: w.isMainWorktree !== false, // anything but an explicit "not main" is treated as main
      branch: typeof w.branch === 'string' ? w.branch : null,
      path: typeof w.path === 'string' && w.path.startsWith('/') && !/[\u0000-\u001f\u007f]/.test(w.path) ? w.path : null
    }
  }

  /**
   * Whether a worktree has uncommitted changes (tracked or untracked), the same ones `worktree rm` refuses without
   * `--force`: `git status --porcelain`, run without a shell and without repository hooks (`core.fsmonitor` off).
   * Null when it cannot tell (no git, not a checkout, timeout): the caller then keeps its old order.
   */
  async worktreeHasChanges(path: string): Promise<boolean | null> {
    if (!path.startsWith('/') || /[\u0000-\u001f\u007f]/.test(path)) return null
    try {
      const { stdout } = await this.exec(
        'git',
        ['-C', path, '-c', 'core.fsmonitor=false', '--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal'],
        CLI_TIMEOUT_MS
      )
      return stdout.trim().length > 0
    } catch {
      return null
    }
  }

  /**
   * `orca worktree rm --worktree id:<exact id> --delete-branch [--force] --json`. Semantics of Orca 1.4.277:
   * without `--force` it refuses a worktree with uncommitted changes (a `runtime_error` that lists the
   * files: normalised to `has_changes`, without the file names), and `--delete-branch` keeps a branch
   * Orca cannot prove integrated and says so with `preservedBranch`. `not_found` when the worktree is gone.
   */
  async worktreeRemove(worktreeId: string, force: boolean, deleteBranch = true): Promise<{ preservedBranch: string | null }> {
    if (!WORKTREE_ID.test(worktreeId)) throw cliError('internal', 'bad worktree id')
    const args = ['worktree', 'rm', '--worktree', `id:${worktreeId}`]
    if (deleteBranch) args.push('--delete-branch')
    if (force) args.push('--force')
    args.push('--json')
    const parsed = (await this.runJson(args, WORKTREE_RM_TIMEOUT_MS)) as { result?: { preservedBranch?: { branchName?: unknown } } }
    const kept = parsed.result?.preservedBranch
    if (kept && typeof kept === 'object') {
      return { preservedBranch: typeof kept.branchName === 'string' && kept.branchName ? kept.branchName : '' }
    }
    return { preservedBranch: null }
  }

  /**
   * Checks, on this computer and before anything is deleted, that the folder of a worktree Orca says Git no longer
   * registers is that worktree's leftover and nothing else (see `OrphanState`). `worktreeId` is Orca's exact id
   * (`<repo-id>::<path>`): its path must be `path`, so the folder is the one of the job's own worktree.
   */
  async worktreeOrphanState(worktreeId: string, path: string): Promise<OrphanState> {
    // eslint-disable-next-line no-control-regex
    if (!path.startsWith('/') || path.endsWith('/') || /[\u0000-\u001f\u007f]/.test(path) || normalize(path) !== path) return 'unsafe'
    if (!WORKTREE_ID.test(worktreeId) || !worktreeId.endsWith(`::${path}`)) return 'unsafe'
    // Never a root, a top-level folder or the home folder itself.
    if (path.split('/').filter(Boolean).length < 2 || path === homedir()) return 'unsafe'
    const missing = (error: unknown) => {
      const code = (error as { code?: unknown })?.code
      return code === 'ENOENT' || code === 'ENOTDIR'
    }
    try {
      const st = await this.fs.lstat(path)
      if (st.isSymbolicLink() || !st.isDirectory()) return 'unsafe'
    } catch (error) {
      return missing(error) ? 'gone' : 'unsafe'
    }
    try {
      // The worktree's `.git` is a plain file (a directory would be a repository of its own).
      const gitFile = join(path, '.git')
      const st = await this.fs.lstat(gitFile)
      if (st.isSymbolicLink() || !st.isFile()) return 'unsafe'
      const line = (await this.fs.readText(gitFile)).split(/\r?\n/, 1)[0]!.trim()
      const m = /^gitdir:\s*(.+)$/i.exec(line)
      if (!m) return 'unsafe'
      const gitdir = resolve(path, m[1]!.trim())
      // `<repo>/.git/worktrees/<name>`, outside the folder being deleted.
      const worktrees = dirname(gitdir)
      const repoGit = dirname(worktrees)
      if (basename(worktrees) !== 'worktrees' || basename(repoGit) !== '.git' || !basename(gitdir)) return 'unsafe'
      if (gitdir.startsWith(path + '/') || dirname(repoGit) === path) return 'unsafe'
      // The repository is still there...
      if (!(await this.fs.lstat(repoGit)).isDirectory()) return 'unsafe'
      // ...and its entry for this worktree is not: Git really no longer registers it.
      try {
        await this.fs.lstat(gitdir)
        return 'unsafe'
      } catch (error) {
        return missing(error) ? 'orphan' : 'unsafe'
      }
    } catch {
      return 'unsafe'
    }
  }

  /**
   * `orca repo add --path <abs> --kind git --json` (dev#2424). Orca 1.4.277 answers `result.repo` with `id`, `path`,
   * `displayName` and `kind`; a path that is already a project is not an error: it answers the same repo again.
   */
  async repoAdd(path: string): Promise<{ id: string; path: string; name: string }> {
    // eslint-disable-next-line no-control-regex
    if (!isAbsolute(path) || /[\u0000-\u001f\u007f]/.test(path) || path.length > 4000) throw cliError('internal', 'bad project path')
    const parsed = (await this.runJson(['repo', 'add', '--path', path, '--kind', 'git', '--json'], CLI_TIMEOUT_MS, repoFailure)) as {
      result?: { repo?: Record<string, unknown> }
    }
    const repo = parsed.result?.repo
    if (!repo || typeof repo.id !== 'string' || !repo.id || (repo.kind !== undefined && repo.kind !== 'git')) {
      throw cliError('failed', 'Orca returned an unexpected answer when adding the project')
    }
    return {
      id: repo.id.slice(0, 200),
      path: typeof repo.path === 'string' ? repo.path : path,
      name: typeof repo.displayName === 'string' && repo.displayName ? repo.displayName.slice(0, 200) : ''
    }
  }

  /** Runs the CLI (resolved path, no shell) and returns its JSON answer; failures become errors of the contract. */
  private async runJson(args: string[], timeoutMs: number, failure: (code: string | null, message: string) => Error = worktreeFailure): Promise<object> {
    let info = await this.resolve()
    if (!info) info = await this.resolve(true)
    if (!info) throw cliError('cli_unavailable', 'the Orca CLI was not found')
    let out: ExecResult
    try {
      out = await this.exec(info.path, args, timeoutMs)
    } catch (error) {
      const e = error as { killed?: boolean; signal?: string; stdout?: unknown; stderr?: unknown }
      if (e.killed || e.signal === 'SIGTERM') throw cliError('timeout', 'the Orca CLI timed out')
      const code = cliCodeOf(e.stdout, e.stderr)
      if (!code) this.checkedAt = 0
      throw failure(code, cliMessageOf(e.stdout))
    }
    let parsed: { ok?: unknown } | null = null
    try {
      parsed = JSON.parse(out.stdout) as { ok?: unknown }
    } catch {
      throw cliError('failed', 'the Orca CLI answered something that is not JSON')
    }
    if (!parsed || typeof parsed !== 'object') throw cliError('failed', 'the Orca CLI answered something unexpected')
    if (parsed.ok === false) throw failure(cliCodeOf(out.stdout, out.stderr), cliMessageOf(out.stdout))
    return parsed
  }

  /**
   * `orca terminal send`: `text` (optionally followed by Enter). Throws an error whose `code` is already
   * a code of the contract (`cli_unavailable`, `timeout`, `needs_option`, `forbidden`...) and whose
   * `cliCode` is the CLI's own, for logs.
   */
  async send(terminalId: string, text: string, enter: boolean): Promise<void> {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(terminalId)) throw cliError('internal', 'bad terminal id')
    let info = await this.resolve()
    if (!info) info = await this.resolve(true)
    if (!info) throw cliError('cli_unavailable', 'the Orca CLI was not found')
    // `--text=<value>` keeps a text that starts with "-" from being read as an option.
    const args = ['terminal', 'send', '--terminal', terminalId, `--text=${text}`]
    if (enter) args.push('--enter')
    args.push('--json')
    let out: ExecResult
    try {
      out = await this.exec(info.path, args, CLI_TIMEOUT_MS)
    } catch (error) {
      const e = error as { killed?: boolean; signal?: string; stdout?: unknown; stderr?: unknown }
      if (e.killed || e.signal === 'SIGTERM') throw cliError('timeout', 'the Orca CLI timed out')
      const code = cliCodeOf(e.stdout, e.stderr)
      if (!code) this.checkedAt = 0 // a failure with no code may mean the CLI itself is gone: probe it again
      throw cliFailure(code)
    }
    let parsed: { ok?: unknown } | null = null
    try {
      parsed = JSON.parse(out.stdout) as { ok?: unknown }
    } catch {
      /* not JSON: exit status 0 is enough */
    }
    if (parsed?.ok === false) throw cliFailure(cliCodeOf(out.stdout, out.stderr))
  }
}

/** The CLI's error code from its JSON (`{ok:false,error:{code}}` or `{code}`), else a known token in its text. */
export function cliCodeOf(...outputs: unknown[]): string | null {
  for (const raw of outputs) {
    if (typeof raw !== 'string' || raw === '') continue
    const text = raw.slice(0, 20_000)
    try {
      const v = JSON.parse(text) as { code?: unknown; error?: { code?: unknown } | string }
      const code = typeof v.error === 'object' && v.error ? v.error.code : (v.code ?? (typeof v.error === 'string' ? v.error : undefined))
      if (typeof code === 'string' && /^[A-Za-z0-9_.:-]{1,60}$/.test(code)) return code.toLowerCase()
    } catch {
      /* plain text */
    }
    const known = /\b(agent_prompt_blocked|terminal_not_found|not_writable|runtime_unavailable|invalid_argument|timeout)\b/.exec(text)
    if (known) return known[1]!
  }
  return null
}

/** Maps a CLI error code to an error of the contract with a message the user can act on. */
export function cliFailure(cliCode: string | null): Error {
  const done = (code: string, message: string) => Object.assign(cliError(code, message), { cliCode: cliCode ?? undefined })
  if (!cliCode) return done('internal', 'the Orca CLI failed without an error code')
  if (cliCode === 'agent_prompt_blocked') {
    return done('needs_option', 'the agent shows a selector: answer with the number of an option')
  }
  if (/not_found|no_such|unknown_terminal/.test(cliCode)) return done('not_found', 'the terminal no longer exists in Orca')
  if (/timeout/.test(cliCode)) return done('timeout', 'the Orca CLI timed out')
  if (/invalid|bad_|usage|missing/.test(cliCode)) return done('invalid_args', `the Orca CLI rejected the request (${cliCode})`)
  if (/not_writable|read_only|readonly|forbidden|permission|denied|blocked|trust|not_agent/.test(cliCode)) {
    return done('forbidden', `Orca does not allow writing to this terminal now (${cliCode})`)
  }
  if (/unavailable|not_running|runtime|connection|econn/.test(cliCode)) {
    return done('orca_unavailable', `Orca is not available (${cliCode})`)
  }
  return done('internal', `the Orca CLI refused the request with an unknown code (${cliCode})`)
}

function cliError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/** The CLI's `error.message` from its JSON, bounded and without control characters. */
export function cliMessageOf(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  try {
    const v = JSON.parse(raw.slice(0, 20_000)) as { error?: { message?: unknown } }
    // eslint-disable-next-line no-control-regex
    return typeof v.error?.message === 'string' ? v.error.message.slice(0, 4000).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ') : ''
  } catch {
    return ''
  }
}

// What `orca worktree rm` says when git refuses for uncommitted changes: the porcelain status lines.
const DIRTY = /^Failed to delete worktree at [\s\S]*?\. ([ MADRCUT?!]{1,2} \S[^\n]*(?:\n[ MADRCUT?!]{2} \S[^\n]*)*)\s*$/

/** Local paths and file names stay on this computer: an absolute path in a CLI message becomes `<path>`. */
const scrub = (text: string, max: number): string =>
  text.replace(/(?:[A-Za-z]:\\|\/)[^\s'"]+/g, '<path>').replace(/\s+/g, ' ').trim().slice(0, max)

// What `orca worktree rm` (Orca 1.4.277) says, without `--force`, for a worktree Git no longer registers: its folder
// is still there, or it is gone and only Orca's records are left. Orca removes either with `--force` (and then never
// touches the branch) after proving the folder is that worktree's leftover.
const ORPHANED = /^Worktree is no longer registered with Git (?:but its directory remains|and its directory is already gone)\.?$/

/** Error mapping of the worktree commands: never a mute `internal`. */
export function worktreeFailure(cliCode: string | null, message: string): Error {
  const done = (code: string, text: string) => Object.assign(cliError(code, text), { cliCode: cliCode ?? undefined })
  if (cliCode === 'selector_not_found') return done('not_found', 'the worktree no longer exists in Orca')
  if (ORPHANED.test(message.trim())) {
    // Internal to the plugin: `remove_workspace` handles it, anything else reports it as `failed`.
    return done('orphaned', 'the worktree is no longer registered with Git, but Orca still lists it')
  }
  if (cliCode === 'runtime_error') {
    const dirty = DIRTY.exec(message)
    if (dirty) {
      const files = dirty[1]!.split('\n').length
      return done('has_changes', `the worktree has uncommitted changes (${files} file${files === 1 ? '' : 's'})`)
    }
    return done('failed', `Orca could not remove the worktree: ${scrub(message, 300) || 'no details'}`)
  }
  const mapped = cliFailure(cliCode) as Error & { code?: string }
  if (mapped.code === 'internal' && cliCode) {
    return done('failed', `Orca refused the request (${cliCode})${message ? `: ${scrub(message, 200)}` : ''}`)
  }
  return mapped
}

/** Error mapping of `orca repo add`: never a mute `internal`, never a local path. */
export function repoFailure(cliCode: string | null, message: string): Error {
  const done = (code: string, text: string) => Object.assign(cliError(code, text), { cliCode: cliCode ?? undefined })
  const mapped = cliFailure(cliCode) as Error & { code?: string }
  if (cliCode && (mapped.code === 'internal' || /runtime_error|not_a_git|invalid/.test(cliCode))) {
    return done('failed', `Orca could not add the project (${cliCode})${message ? `: ${scrub(message, 200)}` : ''}`)
  }
  return mapped
}
