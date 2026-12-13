import { randomUUID } from 'node:crypto'
import type { ExecFn, FsPort } from '../src/cli.ts'
import type { GitFn } from '../src/addProject.ts'
import type { TranscriptEnv } from '../src/transcript.ts'
import type { JobTiming } from '../src/jobs.ts'
import { Plugin } from '../src/plugin.ts'
import type { PanelState } from '../src/plugin.ts'
import { FakeHost } from './fake-host.ts'
import { FakeSkill, until } from './fake-skill.ts'

export const FAST = {
  helloTimeoutMs: 500,
  connectTimeoutMs: 500,
  watchdogMs: 5000,
  resendMs: 5000,
  backoffBaseMs: 20,
  backoffCapMs: 80,
  projectsPollMs: 3_600_000
}

type RmReply = { ok: true; result: Record<string, unknown> } | { ok: false; error: { code: string; message: string } }

export interface Harness {
  skill: FakeSkill
  host: FakeHost
  plugin: Plugin
  execCalls: { file: string; args: string[]; env?: Record<string, string | undefined> }[]
  /** Any gh candidate (`gh`, `/usr/bin/gh`...): what it prints, or throws. Default: not installed (ENOENT everywhere). */
  gh: (file: string, args: string[]) => Promise<string>
  states: PanelState[]
  /** What `orca terminal show` reports for any terminal. */
  sendFails: string | null
  /** Makes `orca terminal close` fail like the real CLI (JSON on stdout, non-zero exit) with this code. */
  closeFails: string | null
  /** Workspaces `workspace.list` reports; `workspace.create` adds to it. */
  workspaces: Set<string>
  /** `sendFails` makes `orca terminal send` fail like the real CLI: JSON on stdout and a non-zero exit. */
  showReply: { agentIdentity: string | null; connected: boolean; writable: boolean; agentWait?: unknown }
  /** `git status --porcelain` in a worktree: its output ('' = clean), or null to make the call fail. */
  gitStatus: string | null
  /** `orca agent installed`: the agent ids Orca can launch (null = the CLI call fails). */
  installedAgents: string[] | null
  /** `orca worktree show`: given the selector, the worktree Orca resolves (null = selector_not_found). */
  worktreeShow: (selector: string) => Record<string, unknown> | null
  /** `orca worktree rm`: what the CLI answers (a JSON failure is thrown like the real non-zero exit), or a function of its args. */
  rmReply: RmReply | ((args: string[]) => RmReply)
  /** `orca repo add --path <p>`: what the CLI answers (a JSON failure is thrown like the real non-zero exit). */
  repoAddReply: (path: string) => { ok: true; result: Record<string, unknown> } | { ok: false; error: { code: string; message: string } }
  /** What the orphan-worktree check sees on disk: a folder, a text file or a symlink per path (absent = ENOENT). */
  disk: Map<string, 'dir' | 'link' | { text: string }>
  /** Every git run (add_project's clone), and what it does: by default it fails, so no test clones by accident. */
  gitCalls: string[][]
  git: GitFn
  restart(): Promise<Plugin>
  restartWith(start: (plugin: Plugin) => Promise<void>): Promise<Plugin>
  link(linkId: string, token: string): Promise<void>
  allow(linkId: string, ids?: string[]): Promise<void>
  stop(): Promise<void>
  agentEvent(terminalId: string, state: string, extra?: Record<string, unknown>): void
}

export async function setup(
  options: {
    timing?: Partial<typeof FAST>
    stabilizeMs?: number
    startupGraceMs?: number
    transcriptEnv?: TranscriptEnv
    jobTiming?: Partial<JobTiming>
  } = {}
): Promise<Harness> {
  const skill = new FakeSkill()
  await skill.listen()
  const host = new FakeHost()
  host.settingValues = { serviceUrl: skill.baseUrl }
  let n = 0
  const workspaces = new Set<string>()
  host.handlers = {
    'project.list': () => ({
      projects: [
        { id: 'p1', name: 'Repo One', kind: 'git', hostId: 'local', path: '/work/one' },
        { id: 'p2', name: 'Repo Two', kind: 'git', hostId: 'local', path: '/work/two' },
        { id: 'p3', name: 'Remote', kind: 'git', hostId: 'ssh:box', path: '/srv/r' },
        { id: 'f1', name: 'Folder', kind: 'folder', hostId: 'local', path: '/f' }
      ],
      truncated: false
    }),
    'workspace.create': () => {
      n++
      workspaces.add(`identity:wt2:local:ws-${n}`)
      return { workspaceId: `identity:wt2:local:ws-${n}`, terminalId: `term_${n}` }
    },
    'workspace.list': () => ({
      workspaces: [...workspaces].map((id) => ({ id, kind: 'worktree', path: '/wt/' + id, branch: null, hostId: 'local' })),
      truncated: false
    }),
    'terminal.read': () => ({ lines: ['', 'building...', '\u001b[32mdone\u001b[0m', ''], truncated: false }),
    'terminal.close': () => ({ closed: true }),
    'terminal.list': (p) => ({ terminals: [{ id: 'term_' + String(p.workspaceId).split('ws-')[1] }], truncated: false }),
    'agents.list': () => ({ agents: [] })
  }
  const execCalls: { file: string; args: string[]; env?: Record<string, string | undefined> }[] = []
  const exec: ExecFn = async (file, args, _timeoutMs, env) => {
    execCalls.push({ file, args, ...(env ? { env } : {}) })
    if (file === 'gh' || file.endsWith('/gh')) return { stdout: await h.gh(file, args), stderr: '' }
    if (args[0] === 'status') {
      return { stdout: JSON.stringify({ ok: true, result: { runtime: { appVersion: '1.4.267' } } }), stderr: '' }
    }
    if (file === 'git') {
      if (h.gitStatus === null) throw Object.assign(new Error('Command failed'), { stdout: '', stderr: 'fatal' })
      return { stdout: h.gitStatus, stderr: '' }
    }
    if (args[0] === 'account' && args[1] === 'list') {
      return { stdout: JSON.stringify({ ok: true, result: { claude: { accounts: [{ email: 'me@example.com' }] }, rateLimits: { claude: { status: 'ok', planType: 'pro', session: { usedPercent: 12, windowMinutes: 300, resetsAt: 1 } } } } }), stderr: '' }
    }
    if (args[0] === 'agent' && args[1] === 'installed') {
      if (!h.installedAgents) throw Object.assign(new Error('Command failed'), { stdout: '', stderr: 'boom' })
      return { stdout: JSON.stringify({ ok: true, result: { agents: h.installedAgents.map((id) => ({ id, name: id })) } }), stderr: '' }
    }
    if (args[0] === 'terminal' && args[1] === 'show') {
      return { stdout: JSON.stringify({ ok: true, result: { terminal: { ...h.showReply } } }), stderr: '' }
    }
    if (args[0] === 'terminal' && args[1] === 'send' && h.sendFails) {
      throw Object.assign(new Error('Command failed'), {
        stdout: JSON.stringify({ ok: false, error: { code: h.sendFails, message: 'refused' } }),
        stderr: ''
      })
    }
    if (args[0] === 'terminal' && args[1] === 'close' && h.closeFails) {
      throw Object.assign(new Error('Command failed'), {
        stdout: JSON.stringify({ ok: false, error: { code: h.closeFails, message: 'refused' } }),
        stderr: ''
      })
    }
    if (args[0] === 'worktree' && args[1] === 'show') {
      const selector = args[args.indexOf('--worktree') + 1]!
      const w = h.worktreeShow(selector)
      if (!w) {
        throw Object.assign(new Error('Command failed'), {
          stdout: JSON.stringify({ ok: false, error: { code: 'selector_not_found', message: 'selector_not_found' } }),
          stderr: ''
        })
      }
      return { stdout: JSON.stringify({ ok: true, result: { worktree: w } }), stderr: '' }
    }
    if (args[0] === 'worktree' && args[1] === 'rm') {
      const reply = typeof h.rmReply === 'function' ? h.rmReply(args) : h.rmReply
      if (!reply.ok) {
        throw Object.assign(new Error('Command failed'), { stdout: JSON.stringify(reply), stderr: '' })
      }
      return { stdout: JSON.stringify(reply), stderr: '' }
    }
    if (args[0] === 'repo' && args[1] === 'add') {
      const reply = h.repoAddReply(args[args.indexOf('--path') + 1]!)
      if (!reply.ok) throw Object.assign(new Error('Command failed'), { stdout: JSON.stringify(reply), stderr: '' })
      return { stdout: JSON.stringify(reply), stderr: '' }
    }
    return { stdout: JSON.stringify({ ok: true }), stderr: '' }
  }
  const git: GitFn = async (args, timeoutMs) => {
    // The query of configured filter drivers before a clone: none, like `git config` exiting 1.
    if (args[0] === 'config') throw Object.assign(new Error('exit 1'), { code: 1, stdout: '' })
    h.gitCalls.push(args)
    return h.git(args, timeoutMs)
  }
  const enoent = (path: string) => Object.assign(new Error(`ENOENT: no such file or directory, lstat '${path}'`), { code: 'ENOENT' })
  const fs: FsPort = {
    lstat: async (path) => {
      const e = h.disk.get(path)
      if (e === undefined) throw enoent(path)
      return { isDirectory: () => e === 'dir', isFile: () => typeof e === 'object', isSymbolicLink: () => e === 'link' }
    },
    readText: async (path) => {
      const e = h.disk.get(path)
      if (typeof e !== 'object') throw enoent(path)
      return e.text
    }
  }
  const states: PanelState[] = []
  const make = () =>
    new Plugin({
      host,
      pluginVersion: '0.1.0',
      platform: 'linux',
      hostname: 'laptop',
      newId: () => randomUUID(),
      newSocket: (url) => new (globalThis as any).WebSocket(url),
      fetchFn: fetch,
      exec,
      fs,
      git,
      ...(options.transcriptEnv ? { transcriptEnv: options.transcriptEnv } : {}),
      timing: { ...FAST, ...options.timing },
      jobTiming: { stabilizeMs: options.stabilizeMs ?? 60, reconcileMs: 3_600_000, graceMs: 0, startupGraceMs: options.startupGraceMs ?? 0, optionSettleMs: 5, ...options.jobTiming },
      random: () => 0.5,
      now: Date.now,
      postState: (s) => void states.push(s)
    })
  const h: Harness = {
    skill,
    host,
    plugin: make(),
    execCalls,
    gh: async () => {
      throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })
    },
    states,
    sendFails: null,
    closeFails: null,
    workspaces,
    showReply: { agentIdentity: 'claude', connected: true, writable: true },
    installedAgents: ['claude', 'copilot'],
    gitStatus: '',
    worktreeShow: (selector) => {
      const m = /^identity:wt2:local:(ws-\d+)$/.exec(selector)
      if (!m) return null
      return {
        id: `repo-1::/wt/${m[1]}`,
        identity: { key: `wt2:local:${m[1]}`, executionHostId: 'local', instanceId: m[1] },
        isMainWorktree: false,
        branch: `refs/heads/curia/${m[1]}`,
        path: `/wt/${m[1]}`
      }
    },
    rmReply: { ok: true, result: { removed: true, catalogVersion: { epoch: 'e', sequence: 1 } } },
    repoAddReply: (path) => ({ ok: true, result: { repo: { id: 'repo-new', path, displayName: path.split('/').pop(), kind: 'git' } } }),
    disk: new Map(),
    gitCalls: [],
    git: async () => {
      throw Object.assign(new Error('git not faked in this test'), { stderr: 'fatal: not faked' })
    },
    async restart() {
      h.plugin.dispose()
      h.plugin = make()
      await h.plugin.start()
      return h.plugin
    },
    async restartWith(start) {
      h.plugin.dispose()
      h.plugin = make()
      await start(h.plugin)
      return h.plugin
    },
    async link(linkId, token) {
      skill.allowPair(linkId, token)
      const res = await h.plugin.pair('ABCD2345', 'My laptop')
      if (!res.ok) throw new Error('pair failed: ' + res.error)
      await until(() => !!skill.connOf(linkId)?.hello, 3000, 'hello of ' + linkId)
      await until(() => h.plugin.store.link(linkId) !== undefined && h.statusOf(linkId) === 'online', 3000, 'online')
    },
    async allow(linkId, ids = ['p1']) {
      await h.plugin.setProjects(linkId, ids.map((id) => ({ id, host_id: id === 'p3' ? 'ssh:box' : 'local' })))
    },
    async stop() {
      h.plugin.dispose()
      await skill.close()
    },
    agentEvent(terminalId, state, extra = {}) {
      h.plugin.onAgentStatus({ terminalId, state, ...extra })
    }
  } as Harness & { statusOf(id: string): string }
  ;(h as any).statusOf = (id: string) => (h.plugin as any).conns.get(id)?.status
  await h.plugin.start()
  return h
}
