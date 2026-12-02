// The connector itself: links, their sockets, pairing, and what the panel and status bar show.
// worker.ts is the thin Orca-facing shell around this class.
import { OrcaCli, defaultExec } from './cli.ts'
import { lookupIssueTitle } from './issueTitle.ts'
import type { ExecFn, FsPort } from './cli.ts'
import { cloneInto, defaultGit, directoryFor, insideRoot, inspectDestination, parseGitUrl, resolveRoot } from './addProject.ts'
import type { AddFailure, GitFn } from './addProject.ts'
import type { CommandResult } from './link.ts'
import { resolveEndpoints } from './endpoints.ts'
import { M } from './methods.ts'
import type { HostPort } from './host.ts'
import { logLine } from './host.ts'
import { JobManager, WORKING_SEND_AGENTS } from './jobs.ts'
import type { AgentStatusPayload, JobTiming } from './jobs.ts'
import { LinkConnection } from './link.ts'
import type { LinkStatus, SocketLike, Timing } from './link.ts'
import { Store, TokenVault, toProjectRefs } from './store.ts'
import type { AllowedProject, LinkRecord } from './store.ts'
import { errorCode, errorMessage } from './util.ts'
import { TRANSCRIPT_AGENTS } from './transcript.ts'
import type { TranscriptEnv } from './transcript.ts'
import { isAbsolute, join, sep } from 'node:path'
import { LINK_ID, validateArgs } from './wire.ts'
import type { ErrorCode, ProjectRef } from './wire.ts'

/** Capability `hello` announces when this link accepts `add_project` (dev#2424): switch on, clone folder valid, CLI found. */
export const ADD_PROJECT_CAPABILITY = 'project.add'
/** Capability `hello` announces when this link answers `usage` (the agent accounts' usage on this Orca). */
export const USAGE_CAPABILITY = 'usage'
/** `start_job` takes `issue_url` and answers `issue_title` when `gh` can read it (0.12.0). Needs no Orca CLI. */
export const ISSUE_TITLE_CAPABILITY = 'start_job.issue_title'
/**
 * Capability `hello` announces next to `project.add` when a project this link adds is allowed for jobs as soon as the
 * user confirms it in CuriaBots ("Allow added projects automatically", on by default). The card says so.
 */
export const ADD_PROJECT_AUTO_ALLOW_CAPABILITY = 'project.add.auto_allow'
/** Feature a skill announces in `welcome` when it accepts a `job.status` with `resumed` (contract §4, dev#2519). */
export const RESUME_FEATURE = 'job.resume'

export interface PluginDeps {
  host: HostPort
  pluginVersion: string
  platform: string
  hostname: string
  newId: () => string
  newSocket: (url: string) => SocketLike
  fetchFn: typeof fetch
  exec?: ExecFn
  /** What the orphan-worktree check reads from disk; tests replace it. */
  fs?: FsPort
  /** Runs git (clone only); tests replace it. */
  git?: GitFn
  /** Where the agents' CLIs keep their sessions (job history); tests point it at a fixture. */
  transcriptEnv?: TranscriptEnv
  timing: Timing
  jobTiming: JobTiming
  random: () => number
  now: () => number
  postState: (state: PanelState) => void
}

export type LinkView = {
  link_id: string
  bot_label: string
  host_label: string
  status: LinkStatus
  last_error: string | null
  active_jobs: number
  projects: AllowedProject[]
  /** "Allow all projects" is on: `projects` is then not the limit. */
  allow_all_projects: boolean
  /** The service may ask to clone and add a Git repository here (off by default). */
  allow_add_projects: boolean
  /** A project this link adds is allowed for jobs when the user confirms it in CuriaBots (on by default). */
  auto_allow_added_projects: boolean
  /** CuriaBots may read the history of this link's jobs when the user opens it (off by default, dev#2616). */
  allow_transcript: boolean
  link_name: string | null
  token_in_storage: boolean
}

export interface PanelState {
  protection: 'os-keyring' | 'unavailable'
  allow_without_keyring: boolean
  /** At least one token sits in `storage` because there is no OS key store. */
  token_without_keyring: boolean
  cli: { available: boolean; path: string | null }
  /** The clone folder of the settings: set at all, and usable (an absolute path to an existing folder). Never the path. */
  clone_root: { configured: boolean; valid: boolean }
  /** Projects `add_project` added that wait for the user's approval before "allow all projects" includes them. */
  added_projects: { id: string; name: string; host_id: string }[]
  service_url: string
  service_url_valid: boolean
  installation: string
  plugin_version: string
  default_host_label: string
  links: LinkView[]
}

export type PairError =
  | 'invalid_code'
  | 'already_linked'
  | 'rate_limited'
  | 'network'
  | 'server_error'
  | 'keyring_unavailable'
  | 'bad_service_url'
  | 'bad_input'
  | 'storage_failed'

export type PairResult = { ok: true; link_id: string } | { ok: false; error: PairError }

const MAX_RESPONSE = 64 * 1024
/** Most projects announced to the service in one message. */
export const MAX_ANNOUNCED_PROJECTS = 500

export class Plugin {
  readonly store: Store
  readonly vault: TokenVault
  readonly cli: OrcaCli
  readonly jobs: JobManager
  private conns = new Map<string, LinkConnection>()
  private notifyQueued = false
  private projectsTimer: ReturnType<typeof setInterval> | null = null
  private refreshing = false
  private refreshAgain = false
  /** What each link was last told (as JSON), so "allow all" only re-sends on a real change. */
  private announced = new Map<string, string>()
  /** Links whose skill announced `job.resume` in its last `welcome`. */
  private resumeLinks = new Set<string>()
  private disposed = false
  /** One `add_project` at a time on this Orca: two clones into the same folder must not race. */
  private adding = false
  /**
   * Projects `add_project` registered that the user has not approved yet: "allow all projects" leaves them out, so a
   * repository the bot asked for never becomes runnable without a decision of the user in the panel (or a tick in a
   * link's explicit list). Persisted in `storage` as `added_projects`.
   */
  private quarantine: { id: string; host_id: string }[] = []
  /**
   * Projects inside the clone folder that the user approved (`trusted_projects`). Everything else inside the clone
   * folder is treated as quarantined too, so losing or resetting the plugin's storage never exposes a pending project
   * to "allow all projects": it fails closed and asks for approval again.
   */
  private trusted: { id: string; host_id: string }[] = []
  /** The clone folder as configured and as resolved, refreshed before each quarantine decision. */
  private rootPrefixes: string[] = []

  private d: PluginDeps

  constructor(d: PluginDeps) {
    this.d = d
    this.store = new Store(d.host)
    this.vault = new TokenVault(d.host, async () => (await this.settings()).allowTokenWithoutKeyring === true)
    this.cli = new OrcaCli(
      async () => {
        const p = (await this.settings()).orcaCliPath
        return typeof p === 'string' && p.trim() ? p.trim() : undefined
      },
      d.exec,
      d.now,
      undefined,
      (info) => logLine(d.host, 'cli.probe_failed', { ...info }),
      d.fs
    )
    this.jobs = new JobManager({
      host: d.host,
      store: this.store,
      cli: this.cli,
      timing: d.jobTiming,
      now: d.now,
      canResume: (linkId) => this.resumeLinks.has(linkId),
      transcriptAllowed: (linkId) => this.store.link(linkId)?.allow_transcript === true,
      ...(d.transcriptEnv ? { transcriptEnv: d.transcriptEnv } : {}),
      eligibleProjects: () => this.eligibleProjects(),
      publish: (linkId, event) => this.publish(linkId, event),
      changed: () => this.changed(),
      issueTitle: async (issueUrl) => {
        const r = await lookupIssueTitle(issueUrl, d.exec ?? defaultExec)
        // Only the outcome: never the URL or the title.
        logLine(d.host, 'issue_title', r.ok ? { found: true } : { found: false, reason: r.reason, ...(r.error_code ? { error_code: r.error_code } : {}) })
        return r.ok ? r.title : null
      }
    })
  }

  private async settings(): Promise<Record<string, unknown>> {
    try {
      return await this.d.host.settings.get()
    } catch {
      return {}
    }
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    logLine(this.d.host, event, fields)
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  async start(): Promise<void> {
    await this.store.load(this.d.newId)
    const refs = (raw: unknown) =>
      Array.isArray(raw)
        ? (raw as unknown[]).filter((p): p is { id: string; host_id: string } => typeof (p as any)?.id === 'string' && typeof (p as any)?.host_id === 'string').slice(0, 500)
        : []
    this.quarantine = refs(await this.d.host.storage.get('added_projects'))
    this.trusted = refs(await this.d.host.storage.get('trusted_projects'))
    this.jobs.init()
    for (const link of this.store.links) if (!link.revoked) await this.connect(link)
    this.changed()
    void this.jobs.reconcile()
    this.projectsTimer = setInterval(() => void this.refreshAllProjects(), this.d.timing.projectsPollMs)
  }

  dispose(): void {
    this.disposed = true
    if (this.projectsTimer) clearInterval(this.projectsTimer)
    this.projectsTimer = null
    for (const c of this.conns.values()) c.stop(false)
    this.conns.clear()
    this.jobs.dispose()
  }

  // ---- connections ---------------------------------------------------------------------------

  private async connect(link: LinkRecord): Promise<void> {
    const token = await this.vault.get(link)
    const endpoints = resolveEndpoints(link.service_url)
    if (!token || !endpoints) {
      this.log('link.cannot_connect', { link_id: link.link_id, reason: token ? 'bad_url' : 'no_token' })
      return
    }
    const conn = new LinkConnection({
      linkId: link.link_id,
      wsUrl: endpoints.wsUrl,
      token,
      host: this.d.host,
      store: this.store,
      timing: this.d.timing,
      random: this.d.random,
      newSocket: this.d.newSocket,
      pluginVersion: this.d.pluginVersion,
      platform: this.d.platform,
      helloInfo: async () => {
        const cli = await this.cli.resolve()
        const capabilities = cli ? ['send.cli', 'send.working', ...WORKING_SEND_AGENTS.map((agent) => `send.working:${agent}`), USAGE_CAPABILITY] : []
        if (cli && (await this.canAddProjects(link.link_id))) {
          capabilities.push(ADD_PROJECT_CAPABILITY)
          if (this.store.link(link.link_id)?.auto_allow_added_projects !== false) capabilities.push(ADD_PROJECT_AUTO_ALLOW_CAPABILITY)
        }
        capabilities.push(ISSUE_TITLE_CAPABILITY)
        // The history of the jobs, only with the user's consent for this link (dev#2616). It does not need the CLI.
        if (this.store.link(link.link_id)?.allow_transcript === true) capabilities.push(...TRANSCRIPT_AGENTS.map((agent) => `transcript.read:${agent}`))
        return { orca_version: cli?.orcaVersion ?? 'unknown', capabilities }
      },
      projectRefs: () => this.projectRefsOf(link.link_id),
      onWelcome: (info) => this.onWelcome(link.link_id, info),
      onCommand: (name, args, limits) =>
        name === 'add_project' ? this.addProject(link.link_id, args) : name === 'usage' ? this.usage(link.link_id) : this.jobs.handle(link.link_id, name, args, limits),
      onArchived: (jobIds) => this.jobs.setArchived(link.link_id, jobIds),
      onResumeRefused: (jobId) => void this.jobs.onResumeRefused(link.link_id, jobId),
      onChange: () => this.changed(),
      onRevoked: (reason) => void this.onRevoked(link.link_id, reason)
    })
    this.conns.set(link.link_id, conn)
    conn.start()
  }

  private async onRevoked(linkId: string, _reason: string): Promise<void> {
    const link = this.store.link(linkId)
    if (!link) return
    this.conns.delete(linkId)
    this.jobs.forgetLink(linkId)
    await this.vault.delete(linkId)
    link.revoked = true
    link.token_in_storage = false
    this.store.clearOutbox(linkId)
    await this.store.saveLinks()
    this.changed()
  }

  private publish(linkId: string, event: Parameters<LinkConnection['publish']>[0]): void {
    const conn = this.conns.get(linkId)
    if (conn) conn.publish(event)
    else this.store.enqueue(linkId, event)
  }

  // ---- panel API -----------------------------------------------------------------------------

  async getState(): Promise<PanelState> {
    const settings = await this.settings()
    const endpoints = resolveEndpoints(typeof settings.serviceUrl === 'string' ? settings.serviceUrl : undefined)
    const cli = await this.cli.resolve()
    const root = typeof settings.cloneRoot === 'string' ? settings.cloneRoot.trim() : ''
    const links: LinkView[] = this.store.links.map((l) => ({
      link_id: l.link_id,
      bot_label: l.bot_label,
      host_label: l.host_label,
      status: l.revoked ? 'revoked' : (this.conns.get(l.link_id)?.status ?? 'no_token'),
      last_error: this.conns.get(l.link_id)?.lastError ?? null,
      active_jobs: this.jobs.activeCount(l.link_id),
      projects: l.allowed_projects,
      allow_all_projects: l.allow_all_projects === true,
      allow_add_projects: l.allow_add_projects === true,
      auto_allow_added_projects: l.auto_allow_added_projects !== false,
      allow_transcript: l.allow_transcript === true,
      link_name: l.link_name ?? null,
      token_in_storage: Boolean(l.token_in_storage)
    }))
    return {
      protection: await this.vault.protection(),
      allow_without_keyring: settings.allowTokenWithoutKeyring === true,
      token_without_keyring: this.store.links.some((l) => l.token_in_storage && !l.revoked),
      cli: { available: Boolean(cli), path: cli?.path ?? null },
      clone_root: { configured: root !== '', valid: root !== '' && (await resolveRoot(root)).ok },
      added_projects: await this.pendingAdded(),
      service_url: endpoints?.base ?? '',
      service_url_valid: Boolean(endpoints),
      installation: this.store.installationId.slice(0, 8),
      plugin_version: this.d.pluginVersion,
      default_host_label: this.d.hostname.slice(0, 80),
      links
    }
  }

  /** Coalesces bursts of changes into one push to the panel and one status bar update. */
  changed(): void {
    if (this.notifyQueued || this.disposed) return
    this.notifyQueued = true
    setTimeout(() => {
      this.notifyQueued = false
      void this.pushState()
    }, 20)
  }

  private async pushState(): Promise<void> {
    if (this.disposed) return
    try {
      const state = await this.getState()
      this.d.postState(state)
      await this.updateStatusBar(state)
    } catch (error) {
      this.log('state.push_failed', { error: errorMessage(error) })
    }
  }

  private async updateStatusBar(state: PanelState): Promise<void> {
    const live = state.links.filter((l) => l.status !== 'revoked')
    const online = live.filter((l) => l.status === 'online').length
    let text = 'CuriaBots'
    let tone = 'neutral'
    let tooltip = 'CuriaBots: no agent linked. Open the CuriaBots panel to link one.'
    if (live.length > 0) {
      if (online === live.length) {
        text = 'CuriaBots: online'
        tone = 'success'
        tooltip = `CuriaBots: ${online} link(s) online.`
      } else if (live.every((l) => l.status === 'connecting')) {
        text = 'CuriaBots: linked'
        tone = 'accent'
        tooltip = 'CuriaBots: linked, connecting.'
      } else {
        text = online > 0 ? `CuriaBots: ${online}/${live.length} online` : 'CuriaBots: offline'
        tone = 'warning'
        tooltip = `CuriaBots: ${online} of ${live.length} link(s) online.`
      }
    }
    let icon = 'bot'
    if (state.token_without_keyring) {
      text += ' · token without keyring'
      tone = 'warning'
      icon = 'warning'
      tooltip += ' Token stored without an OS keyring (opt-in setting).'
    }
    try {
      await this.d.host.call(M.statusBarUpdate, { id: 'curiabots', text, tone, icon, tooltip })
    } catch {
      /* the status bar is cosmetic */
    }
  }

  async pair(codeInput: string, hostLabelInput?: string): Promise<PairResult> {
    const code = typeof codeInput === 'string' ? codeInput.replace(/\s+/g, '') : ''
    if (!/^[A-Za-z0-9_-]{4,32}$/.test(code)) return { ok: false, error: 'bad_input' }
    const settings = await this.settings()
    const endpoints = resolveEndpoints(typeof settings.serviceUrl === 'string' ? settings.serviceUrl : undefined)
    if (!endpoints) return { ok: false, error: 'bad_service_url' }
    // Check before spending the one-time code: a link we cannot store safely is not worth making.
    if ((await this.vault.protection()) !== 'os-keyring' && settings.allowTokenWithoutKeyring !== true) {
      return { ok: false, error: 'keyring_unavailable' }
    }
    const hostLabel =
      (typeof hostLabelInput === 'string' ? hostLabelInput : '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80) ||
      this.d.hostname.slice(0, 80) ||
      'Orca'
    const cli = await this.cli.resolve()
    let response: Response
    let body: string
    try {
      response = await this.d.fetchFn(endpoints.pairUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          code,
          installation_id: this.store.installationId,
          plugin_version: this.d.pluginVersion,
          orca_version: cli?.orcaVersion ?? 'unknown',
          host_label: hostLabel
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000)
      })
      body = (await response.text()).slice(0, MAX_RESPONSE)
    } catch (error) {
      this.log('pair.network_error', { error: errorMessage(error) })
      return { ok: false, error: 'network' }
    }
    this.log('pair.response', { status: response.status })
    if (response.status === 400) return { ok: false, error: 'invalid_code' }
    if (response.status === 409) return { ok: false, error: 'already_linked' }
    if (response.status === 429) return { ok: false, error: 'rate_limited' }
    if (response.status !== 200) return { ok: false, error: 'server_error' }
    let data: { link_id?: unknown; token?: unknown; bot_label?: unknown }
    try {
      data = JSON.parse(body)
    } catch {
      return { ok: false, error: 'server_error' }
    }
    const linkId = data.link_id
    const token = data.token
    if (
      typeof linkId !== 'string' ||
      !LINK_ID.test(linkId) ||
      typeof token !== 'string' ||
      !/^[A-Za-z0-9_-]{16,512}$/.test(token) ||
      this.store.link(linkId)
    ) {
      return { ok: false, error: 'server_error' }
    }
    let inStorage: boolean
    try {
      inStorage = (await this.vault.save(linkId, token)).inStorage
    } catch (error) {
      this.log('pair.store_failed', { error_code: errorCode(error) })
      return { ok: false, error: errorCode(error) === 'keyring_unavailable' ? 'keyring_unavailable' : 'storage_failed' }
    }
    const botLabel =
      typeof data.bot_label === 'string'
        ? data.bot_label.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80) || 'CuriaBots'
        : 'CuriaBots'
    const link: LinkRecord = {
      link_id: linkId,
      bot_label: botLabel,
      host_label: hostLabel,
      service_url: endpoints.base,
      allowed_projects: [],
      created_at: this.d.now(),
      ...(inStorage ? { token_in_storage: true } : {})
    }
    await this.store.addLink(link)
    this.log('link.created', { link_id: linkId, token_in_storage: inStorage })
    await this.connect(link)
    this.changed()
    return { ok: true, link_id: linkId }
  }

  async unlink(linkId: string): Promise<boolean> {
    const link = this.store.link(linkId)
    if (!link) return false
    const conn = this.conns.get(linkId)
    this.conns.delete(linkId)
    if (conn && !link.revoked) conn.stop(true)
    this.jobs.forgetLink(linkId)
    this.announced.delete(linkId)
    await this.vault.delete(linkId)
    await this.store.removeLink(linkId)
    this.log('link.removed', { link_id: linkId })
    this.changed()
    return true
  }

  /** Git projects Orca lists, local and SSH (hidden ones included: the panel lets you pick them). */
  async listProjects(): Promise<{ id: string; name: string; host_id: string; path: string; hidden: boolean }[]> {
    const res = (await this.d.host.call(M.projectList, {})) as {
      projects: { id: string; name: string; kind: string; hostId: string | null; path: string; hidden?: boolean }[]
    }
    return res.projects
      .filter((p) => p.kind === 'git' && typeof p.id === 'string' && typeof p.name === 'string')
      .map((p) => ({ id: p.id, name: p.name, host_id: p.hostId ?? 'local', path: p.path, hidden: p.hidden === true }))
  }

  /**
   * The projects "allow all" covers: every Git project in `project.list` that is not hidden. A project
   * the user hid in Orca stays out (hiding is the user's own "I do not work here"); it is still
   * reachable through the explicit list. Never anything that `project.list` does not return.
   */
  async eligibleProjects(): Promise<{ id: string; name: string; host_id: string }[]> {
    await this.refreshRoots()
    return (await this.listProjects())
      .filter((p) => !p.hidden && !this.isQuarantined(p))
      .slice(0, MAX_ANNOUNCED_PROJECTS)
      .map((p) => ({ id: p.id, name: p.name, host_id: p.host_id }))
  }

  /** Pending approval: added by `add_project`, or anywhere inside the clone folder and not approved by the user. */
  private isQuarantined(p: { id: string; host_id: string; path?: string }): boolean {
    const same = (q: { id: string; host_id: string }) => q.id === p.id && q.host_id === p.host_id
    if (this.quarantine.some(same)) return true
    if (p.host_id !== 'local' || typeof p.path !== 'string' || this.trusted.some(same)) return false
    return this.rootPrefixes.some((root) => p.path === root || p.path!.startsWith(root.endsWith(sep) ? root : root + sep))
  }

  private async refreshRoots(): Promise<void> {
    const configured = (await this.settings()).cloneRoot
    const raw = typeof configured === 'string' ? configured.trim().replace(/[\\/]+$/, '') : ''
    const resolved = await resolveRoot(configured)
    this.rootPrefixes = [...new Set([raw && isAbsolute(raw) ? raw : '', resolved.ok ? resolved.root : ''].filter(Boolean))]
  }

  private async saveQuarantine(): Promise<void> {
    for (const [key, value] of [['added_projects', this.quarantine], ['trusted_projects', this.trusted]] as const) {
      try {
        await this.d.host.storage.set(key, value)
      } catch (error) {
        this.log('storage.write_failed', { key, error: errorMessage(error) })
      }
    }
  }

  /** Approves a project: out of the explicit quarantine, and trusted if it lives inside the clone folder. */
  private approve(p: { id: string; host_id: string }): void {
    this.quarantine = this.quarantine.filter((q) => !(q.id === p.id && q.host_id === p.host_id))
    if (!this.trusted.some((t) => t.id === p.id && t.host_id === p.host_id)) {
      this.trusted.push({ id: p.id, host_id: p.host_id })
      if (this.trusted.length > 500) this.trusted.splice(0, this.trusted.length - 500)
    }
  }

  /** The quarantined projects Orca still lists, with their names, for the panel. */
  private async pendingAdded(): Promise<{ id: string; name: string; host_id: string }[]> {
    try {
      await this.refreshRoots()
      return (await this.listProjects()).filter((p) => this.isQuarantined(p)).map((p) => ({ id: p.id, name: p.name, host_id: p.host_id }))
    } catch {
      return []
    }
  }

  /** The user approves a project `add_project` added: "allow all projects" may include it from now on. */
  async trustProject(id: string, hostId: string): Promise<boolean> {
    await this.refreshRoots()
    const known = (await this.listProjects().catch(() => [])).find((p) => p.id === id && p.host_id === hostId)
    if (!this.isQuarantined(known ?? { id, host_id: hostId })) return false
    this.approve({ id, host_id: hostId })
    await this.saveQuarantine()
    this.log('projects.trusted', {})
    void this.refreshAllProjects()
    this.changed()
    return true
  }

  /** What to tell the service for a link: the explicit list, or Orca's whole list in "allow all" mode. */
  private async projectRefsOf(linkId: string): Promise<ProjectRef[]> {
    const link = this.store.link(linkId)
    if (!link) return []
    if (link.allow_all_projects !== true) return toProjectRefs(link.allowed_projects)
    let refs: ProjectRef[]
    try {
      refs = toProjectRefs(await this.eligibleProjects())
    } catch (error) {
      // Orca refused the listing for a moment: repeat the last list rather than drop the link or send none.
      this.log('projects.list_failed', { link_id: linkId, error: errorMessage(error) })
      const last = this.announced.get(linkId)
      return last ? (JSON.parse(last) as ProjectRef[]) : []
    }
    this.announced.set(linkId, JSON.stringify(refs))
    return refs
  }

  /**
   * "Allow all" keeps the service's list current: a new `projects` message goes out whenever Orca's
   * list differs from what the link was last told. Runs on `workspace.created` / `workspace.removed`
   * and every `projectsPollMs` (a project added without a workspace raises no event), and `start_job`
   * always re-reads the list itself, so a stale announcement never widens what can be started.
   */
  async refreshAllProjects(): Promise<void> {
    if (this.disposed) return
    if (this.refreshing) {
      this.refreshAgain = true
      return
    }
    this.refreshing = true
    try {
      do {
        this.refreshAgain = false
        for (const link of this.store.links) {
          if (link.allow_all_projects !== true || link.revoked) continue
          const conn = this.conns.get(link.link_id)
          if (!conn?.isOnline) continue
          let refs: ProjectRef[]
          try {
            refs = toProjectRefs(await this.eligibleProjects())
          } catch (error) {
            this.log('projects.list_failed', { link_id: link.link_id, error: errorMessage(error) })
            continue
          }
          const signature = JSON.stringify(refs)
          if (this.announced.get(link.link_id) === signature) continue
          if (await conn.sendProjects()) this.log('projects.refreshed', { link_id: link.link_id, count: refs.length })
        }
      } while (this.refreshAgain && !this.disposed)
    } finally {
      this.refreshing = false
    }
  }

  private onWelcome(linkId: string, info: { bot_label?: string; link_name?: string; features?: string[] }): void {
    const link = this.store.link(linkId)
    if (!link) return
    // dev#2518: a skill that accepts resumptions can take back the jobs closed by mistake; look for them now.
    const resume = info.features?.includes(RESUME_FEATURE) === true
    if (resume !== this.resumeLinks.has(linkId)) {
      if (resume) this.resumeLinks.add(linkId)
      else this.resumeLinks.delete(linkId)
    }
    if (resume) void this.jobs.reconcile()
    const nextLabel = info.bot_label ?? link.bot_label
    if (nextLabel === link.bot_label && info.link_name === link.link_name) return
    link.bot_label = nextLabel
    if (info.link_name) link.link_name = info.link_name
    else delete link.link_name
    void this.store.saveLinks()
    this.changed()
  }

  /** Turns "allow all projects" on or off for a link. Off goes back to the explicit list, kept as it was. */
  async setAllowAll(linkId: string, on: boolean): Promise<boolean> {
    const link = this.store.link(linkId)
    if (!link || link.revoked) return false
    link.allow_all_projects = on === true
    await this.store.saveLinks()
    this.announced.delete(linkId)
    void this.conns.get(linkId)?.sendProjects()
    this.log('projects.allow_all', { link_id: linkId, on: link.allow_all_projects })
    this.changed()
    return true
  }

  /**
   * Turns "Allow adding projects" on or off for a link (off by default). The link reconnects so that its `hello`
   * announces the change (`project.add`); a command in flight on that link at that moment is lost, like on any drop.
   */
  async setAllowAddProjects(linkId: string, on: boolean): Promise<boolean> {
    const link = this.store.link(linkId)
    if (!link || link.revoked) return false
    if ((link.allow_add_projects === true) === (on === true)) return true
    link.allow_add_projects = on === true
    await this.store.saveLinks()
    this.log('projects.allow_add', { link_id: linkId, on: link.allow_add_projects })
    const conn = this.conns.get(linkId)
    if (conn) {
      this.conns.delete(linkId)
      conn.stop(false)
      await this.connect(link)
    }
    this.changed()
    return true
  }

  /**
   * Turns "Allow CuriaBots to read job history" on or off for a link (off by default, dev#2616). The link reconnects so
   * that its `hello` announces it (`transcript.read:<agent>`) or stops announcing it; the skill follows `hello`.
   */
  async setAllowTranscript(linkId: string, on: boolean): Promise<boolean> {
    const link = this.store.link(linkId)
    if (!link || link.revoked) return false
    if ((link.allow_transcript === true) === (on === true)) return true
    link.allow_transcript = on === true
    await this.store.saveLinks()
    this.log('transcript.allow', { link_id: linkId, on: link.allow_transcript })
    const conn = this.conns.get(linkId)
    if (conn) {
      this.conns.delete(linkId)
      conn.stop(false)
      await this.connect(link)
    }
    this.changed()
    return true
  }

  /**
   * Turns "Allow added projects automatically" on or off for a link (on by default). Like "Allow adding projects", the
   * link reconnects so that its `hello` announces it (`project.add.auto_allow`) and the card in CuriaBots says it.
   */
  async setAutoAllowAdded(linkId: string, on: boolean): Promise<boolean> {
    const link = this.store.link(linkId)
    if (!link || link.revoked) return false
    if ((link.auto_allow_added_projects !== false) === (on === true)) return true
    link.auto_allow_added_projects = on === true
    await this.store.saveLinks()
    this.log('projects.auto_allow_added', { link_id: linkId, on: link.auto_allow_added_projects })
    const conn = this.conns.get(linkId)
    if (conn && link.allow_add_projects === true) {
      this.conns.delete(linkId)
      conn.stop(false)
      await this.connect(link)
    }
    this.changed()
    return true
  }

  /** Whether this link may add projects now: its switch is on and the clone folder of the settings is usable. */
  private async canAddProjects(linkId: string): Promise<boolean> {
    const link = this.store.link(linkId)
    if (!link || link.revoked || link.allow_add_projects !== true) return false
    return (await resolveRoot((await this.settings()).cloneRoot)).ok
  }

  /**
   * `add_project` (dev#2424): clones a Git repository into the clone folder of the settings and adds it to Orca with
   * `orca repo add`. Everything is decided here: the link's switch, the folder (one name inside the root, never a path,
   * no link on the way), the transports (https and ssh) and the time. With "Allow added projects automatically" on (the
   * default) the project is allowed for this link at once; off, it waits in quarantine until the user allows it in the
   * panel. Local paths never go back to the service.
   */
  /**
   * `usage`: how much each agent account on this Orca has used, from `orca account list --json` (Orca reads it from the
   * providers). Numbers only; who the account is never leaves the machine.
   */
  async usage(linkId: string): Promise<CommandResult> {
    this.log('command', { link_id: linkId, name: 'usage' })
    const agents = await this.cli.agentUsage()
    if (!agents) return { ok: false, error: { code: 'cli_unavailable', message: 'could not read the agent usage from the Orca CLI' } }
    return { ok: true, data: { agents } }
  }

  async addProject(linkId: string, rawArgs: unknown): Promise<CommandResult> {
    const fail = (f: AddFailure | { code: string; message: string }): CommandResult => {
      this.log('add_project.refused', { link_id: linkId, reason: f.code })
      return { ok: false, error: { code: f.code as ErrorCode, message: f.message } }
    }
    const checked = validateArgs('add_project', rawArgs)
    if (!checked.ok) return fail({ code: 'invalid_args', message: checked.message })
    const link = this.store.link(linkId)
    if (!link || link.revoked) return fail({ code: 'forbidden', message: 'unknown link' })
    if (link.allow_add_projects !== true) {
      return fail({ code: 'forbidden', message: 'adding projects is off for this link: the user can turn it on in the CuriaBots panel of Orca' })
    }
    const root = await resolveRoot((await this.settings()).cloneRoot)
    if (!root.ok) return fail(root.failure)
    const url = parseGitUrl(checked.value.url)!
    const directory = directoryFor(url, checked.value.directory)
    if (!directory) return fail({ code: 'invalid_args', message: 'the repository name is not a valid folder name: pass `directory`' })
    if (!(await this.cli.resolve()) && !(await this.cli.resolve(true))) {
      return fail({ code: 'cli_unavailable', message: 'the Orca CLI was not found: it is needed to add the project' })
    }
    if (this.adding) return fail({ code: 'in_progress', message: 'another project is being added on this Orca; try again when it ends' })
    this.adding = true
    try {
      this.log('add_project.start', { link_id: linkId, transport: url.kind })
      const dest = join(root.root, directory)
      const found = await inspectDestination(dest, url.url)
      if (typeof found === 'object') return fail(found)
      let cloned = false
      if (found === 'absent') {
        const r = await cloneInto(this.d.git ?? defaultGit, root.root, dest, url.url)
        if (!r.ok) return fail(r.failure)
        cloned = true
      }
      if (!(await insideRoot(root.root, dest))) return fail({ code: 'forbidden', message: 'the destination is not inside the clone folder' })
      let before: Awaited<ReturnType<Plugin['listProjects']>> = []
      try {
        before = await this.listProjects()
      } catch {
        /* only tells whether it was there already */
      }
      const alreadyRegistered = before.some((p) => p.host_id === 'local' && p.path === dest)
      let repo: { id: string; path: string; name: string }
      try {
        repo = await this.cli.repoAdd(dest)
      } catch (error) {
        // The clone stays in the clone folder: a retry finds it and only registers it.
        return fail({ code: errorCode(error) ?? 'failed', message: errorMessage(error) })
      }
      let listed: { id: string; name: string; host_id: string; path: string; hidden: boolean } | undefined
      try {
        listed = (await this.listProjects()).find((p) => p.host_id === 'local' && (p.path === dest || p.path === repo.path))
      } catch {
        listed = undefined
      }
      const project = listed
        ? { id: listed.id, name: listed.name, host_id: listed.host_id }
        : { id: repo.id, name: repo.name || directory, host_id: 'local' }
      await this.refreshRoots()
      // "Allow added projects automatically" (on by default): the user confirmed this very repository in the card, so
      // it is approved like the panel's "Allow" button, and ticked in this link's explicit list when "allow all
      // projects" is off (that list is left untouched while it is on). Only this link's list changes.
      // A project still waiting in the quarantine that this call did not clone (another link, with the switch off, added
      // it) keeps waiting: the approval is global, so it stays the user's decision in the panel. So does one Orca does
      // not list right now (the listing failed or lags): it could not be ticked, so it fails closed and the panel shows it.
      const pendingBefore = this.quarantine.some((q) => q.id === project.id && q.host_id === project.host_id)
      const autoAllow = link.auto_allow_added_projects !== false && listed !== undefined && (cloned || !pendingBefore)
      if (autoAllow) {
        this.approve({ id: project.id, host_id: project.host_id })
        await this.saveQuarantine()
        if (link.allow_all_projects !== true && !link.allowed_projects.some((p) => p.id === project.id && p.host_id === project.host_id)) {
          link.allowed_projects = [...link.allowed_projects, { id: project.id, host_id: project.host_id, name: project.name }]
          await this.store.saveLinks()
        }
        // The new list goes out before the answer (same socket, in order): a start_job right after it finds the project.
        this.announced.delete(linkId)
        await this.conns.get(linkId)?.sendProjects()
      } else if (!alreadyRegistered && !this.quarantine.some((q) => q.id === project.id && q.host_id === project.host_id)) {
        // Off: a project Orca did not have before waits for the user's approval, even with "allow all projects".
        this.quarantine.push({ id: project.id, host_id: project.host_id })
        if (this.quarantine.length > 500) this.quarantine.splice(0, this.quarantine.length - 500)
        await this.saveQuarantine()
      }
      const allowed =
        (link.allow_all_projects === true && listed !== undefined && !listed.hidden && !this.isQuarantined({ ...project, path: listed.path })) ||
        link.allowed_projects.some((p) => p.id === project.id && p.host_id === project.host_id)
      this.log('add_project.done', { link_id: linkId, cloned, already_registered: alreadyRegistered, listed: Boolean(listed), allowed, auto_allowed: autoAllow })
      void this.refreshAllProjects()
      this.changed()
      return {
        ok: true,
        data: { project, directory, cloned, already_registered: alreadyRegistered, listed: Boolean(listed), allowed }
      }
    } finally {
      this.adding = false
    }
  }

  /** Replaces the allowed projects of a link with those of `wanted` that Orca really lists. */
  async setProjects(linkId: string, wanted: { id: string; host_id: string }[]): Promise<boolean> {
    const link = this.store.link(linkId)
    if (!link || link.revoked) return false
    const known = await this.listProjects()
    await this.refreshRoots()
    const allowed: AllowedProject[] = []
    for (const w of wanted) {
      const match = known.find((k) => k.id === w.id && k.host_id === w.host_id)
      if (match && !allowed.some((a) => a.id === match.id && a.host_id === match.host_id)) {
        allowed.push({ id: match.id, host_id: match.host_id, name: match.name })
      }
    }
    link.allowed_projects = allowed
    await this.store.saveLinks()
    // Ticking a pending project is the user's approval of it.
    const pending = allowed.filter((a) => this.isQuarantined(known.find((k) => k.id === a.id && k.host_id === a.host_id) ?? a))
    if (pending.length > 0) {
      for (const a of pending) this.approve(a)
      await this.saveQuarantine()
      void this.refreshAllProjects()
    }
    this.announced.delete(linkId)
    void this.conns.get(linkId)?.sendProjects()
    this.log('projects.set', { link_id: linkId, count: allowed.length })
    this.changed()
    return true
  }

  // ---- Orca events ---------------------------------------------------------------------------

  onAgentStatus(payload: AgentStatusPayload): void {
    this.jobs.onAgentStatus(payload)
  }
  onWorkspaceRemoved(payload: { workspaceId?: string; workspaceListId?: string }): void {
    this.jobs.onWorkspaceRemoved(payload)
    void this.refreshAllProjects()
  }
  onWorkspaceCreated(): void {
    void this.refreshAllProjects()
  }
}
