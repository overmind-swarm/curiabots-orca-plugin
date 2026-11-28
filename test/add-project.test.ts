// add_project (dev#2424): clone a Git repository into the user's clone folder and register it in Orca, only when the
// user allowed it on this computer, never outside that folder, never with a transport other than https or ssh.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { cloneArgs, configuredFilters, defaultGit, filterNames, gitEnv, isLocalHost, originUrlOf, parseGitUrl, sameRemote } from '../src/addProject.ts'
import { repoFailure } from '../src/cli.ts'
import { validateArgs } from '../src/wire.ts'
import { until } from './fake-skill.ts'
import { setup } from './harness.ts'
import type { Harness } from './harness.ts'

let h: Harness | undefined
let root: string
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'curiabots-add-')))
})
afterEach(async () => {
  await h?.stop()
  h = undefined
  await rm(root, { recursive: true, force: true })
})

const URL = 'https://github.com/acme/widget.git'

/** git clone, faked: writes a repository whose origin is the URL into the folder git was given. */
async function fakeClone(args: string[]) {
  const dest = args[args.length - 1]!
  const url = args[args.length - 2]!
  await mkdir(join(dest, '.git'), { recursive: true })
  await writeFile(join(dest, '.git', 'config'), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`)
  return { stdout: '', stderr: '' }
}

/**
 * A linked link `link-a` with the switch on, the clone folder set and project.list knowing what repo add added.
 * `autoAllow: false` turns "Allow added projects automatically" off (it is on by default): the quarantine tests.
 */
async function ready(opts: { allowAdd?: boolean; rootSetting?: string | null; autoAllow?: boolean } = {}) {
  h = await setup()
  h.host.settingValues.cloneRoot = opts.rootSetting === undefined ? root : (opts.rootSetting ?? '')
  const added: { id: string; name: string; kind: string; hostId: string; path: string }[] = []
  const base = h.host.handlers['project.list']!
  h.host.handlers['project.list'] = async (p) => {
    const r = (await base(p)) as { projects: unknown[]; truncated: boolean }
    return { ...r, projects: [...r.projects, ...added] }
  }
  h.repoAddReply = (path) => {
    if (!added.some((a) => a.path === path)) added.push({ id: 'proj-' + (added.length + 1), name: path.split('/').pop()!, kind: 'git', hostId: 'local', path })
    const a = added.find((x) => x.path === path)!
    return { ok: true, result: { repo: { id: a.id, path, displayName: a.name, kind: 'git' } } }
  }
  h.git = fakeClone
  await h.link('link-a', 'tok_' + 'a'.repeat(40))
  if (opts.autoAllow === false) await h.plugin.setAutoAllowAdded('link-a', false)
  if (opts.allowAdd !== false) await h.plugin.setAllowAddProjects('link-a', true)
  await until(() => h!.skill.connOf('link-a')?.hello && (h as any).statusOf('link-a') === 'online', 3000, 'online again')
  return h
}

const repoAdds = () => h!.execCalls.filter((c) => c.args[0] === 'repo' && c.args[1] === 'add')

test('URLs: only https and ssh, never credentials, local paths, file://, ext:: or an option', () => {
  for (const ok of [
    'https://github.com/acme/widget.git',
    'https://gitlab.example.com/group/sub/widget',
    'git@github.com:acme/widget.git',
    'ssh://git@github.com/acme/widget.git',
    'ssh://git@host.example:2222/acme/widget'
  ]) {
    assert.ok(parseGitUrl(ok), ok)
  }
  for (const bad of [
    'file:///etc/widget.git',
    '/home/user/widget',
    '../widget',
    'git://github.com/acme/widget.git',
    'http://github.com/acme/widget.git',
    'ext::sh -c touch% /tmp/pwned',
    'https://user:secret@github.com/acme/widget.git',
    'https://token@github.com/acme/widget.git',
    'ssh://-oProxyCommand=touch%20x/acme/widget',
    '-uhttps://github.com/acme/widget',
    'git@-oProxyCommand=x:acme/widget',
    '-oProxyCommand@host:acme/widget',
    'ssh://-oFoo@host/acme/widget',
    'https://github.com/acme/widget.git?x=1',
    'https://github.com/acme/widget.git#main',
    'https://github.com/acme/../widget',
    'https://github.com/',
    'https://github.com/acme/wid get',
    'https://github.com/acme/widget\n',
    'c:\\\\repos\\\\widget',
    'https://127.0.0.1/acme/widget.git',
    'https://localhost/acme/widget.git',
    'https://169.254.169.254/latest/x.git',
    'https://10.0.0.5/acme/widget.git',
    'https://192.168.1.10:8443/acme/widget.git',
    'https://172.20.0.1/acme/widget.git',
    'https://[::1]/acme/widget.git',
    'https://[fd00::1]/acme/widget.git',
    'https://2130706433/acme/widget.git',
    'https://0x7f000001/acme/widget.git',
    'https://gitlab.local/acme/widget.git',
    'https://intranet/acme/widget.git',
    'git@10.1.2.3:acme/widget.git',
    'git@gitlab.internal:acme/widget.git',
    'ssh://git@127.0.0.1/acme/widget',
    'git@0x7f.0.0.1:acme/widget.git',
    'ssh://git@0x7f.0.0.1/acme/widget.git',
    'git@0xa9.0xfe.169.254:acme/widget.git',
    'ssh://git@0177.0.0.1/acme/widget',
    'ssh://git@2130706433/acme/widget',
    'https://198.18.0.1/acme/widget.git',
    'https://[64:ff9b::7f00:1]/acme/widget.git',
    'https://[::7f00:1]/acme/widget.git',
    'https://[::ffff:127.0.0.1]/acme/widget.git',
    'https://0.0.0.0/acme/widget.git',
    '',
    'x'.repeat(600)
  ]) {
    assert.equal(parseGitUrl(bad), null, bad)
  }
  assert.equal(parseGitUrl('https://github.com/acme/widget.git')!.repoName, 'widget')
  assert.equal(isLocalHost('gitlab.example.com'), false)
  assert.equal(isLocalHost('8.8.8.8'), false)
})

test('arguments: a directory is one folder name, never a path; anything else is invalid_args', () => {
  assert.deepEqual(validateArgs('add_project', { url: URL }), { ok: true, value: { url: URL } })
  assert.deepEqual(validateArgs('add_project', { url: URL, directory: 'my-widget' }), { ok: true, value: { url: URL, directory: 'my-widget' } })
  for (const directory of ['../x', 'a/b', '/abs', '.hidden', '..', '.', 'a\\b', '-rf', 'x'.repeat(101), 'x.lock', 7]) {
    assert.equal(validateArgs('add_project', { url: URL, directory }).ok, false, String(directory))
  }
  assert.equal(validateArgs('add_project', { url: 'file:///x/widget' }).ok, false)
  assert.equal(validateArgs('add_project', 'x').ok, false)
})

test('git runs with only https and ssh allowed, no submodules, no prompt, and -- before the URL', () => {
  const args = cloneArgs('https://h/a/b', '/root/.tmp')
  assert.deepEqual(args.slice(0, 8), ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always', '-c', 'submodule.recurse=false'])
  assert.ok(args.includes('--no-recurse-submodules'))
  assert.deepEqual(args.slice(-3), ['--', 'https://h/a/b', '/root/.tmp'])
  const env = gitEnv({ PATH: '/bin', GIT_DIR: '/elsewhere', NODE_CHANNEL_FD: '3', ELECTRON_RUN_AS_NODE: '1' })
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(env.GIT_LFS_SKIP_SMUDGE, '1')
  assert.equal(env.GIT_PROTOCOL_FROM_USER, '0')
  assert.equal(env.GIT_DIR, undefined)
  assert.equal(env.NODE_CHANNEL_FD, undefined)
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
})

test('every filter driver the user configured is switched off for the checkout (git-lfs fetches outside the host check)', async () => {
  const args = cloneArgs('https://h/a/b', '/root/.tmp', ['lfs', 'crypt'])
  for (const name of ['lfs', 'crypt']) {
    for (const v of [`filter.${name}.smudge=`, `filter.${name}.process=`, `filter.${name}.required=false`]) {
      assert.equal(args[args.indexOf(v) - 1], '-c', v)
    }
  }
  assert.ok(args.indexOf('filter.lfs.smudge=') < args.indexOf('clone'), 'before the subcommand')
  assert.ok(cloneArgs('https://h/a/b', '/x', []).includes('filter.lfs.process='), 'lfs always')
  assert.deepEqual(filterNames('filter.lfs.clean\ngit-lfs clean -- %f\0filter.lfs.process\ngit-lfs filter-process\0filter.git-crypt.smudge\n"git-crypt" smudge\0'), ['lfs', 'git-crypt'])
  assert.equal(filterNames('filter.we ird.smudge\nx\0'), null, 'a name that cannot be passed safely refuses the clone')
  assert.deepEqual(await configuredFilters(async () => { throw Object.assign(new Error('exit 1'), { code: 1 }) }), [], 'no filter configured')
  assert.equal(await configuredFilters(async () => { throw Object.assign(new Error('boom'), { code: 128 }) }), null)
})

test('with real git and git-lfs configured, a repository whose .lfsconfig points at the LAN is cloned without contacting it', { skip: process.platform === 'win32' }, async () => {
  // A local "remote" (file:// is fine for the test only, through git directly) with an LFS pointer and a hostile lfs.url.
  const { execFileSync } = await import('node:child_process')
  const src = join(root, 'src-repo')
  await mkdir(src)
  const g = (...a: string[]) => execFileSync('git', ['-C', src, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a])
  g('init', '-q')
  await writeFile(join(src, '.gitattributes'), 'big.bin filter=lfs diff=lfs merge=lfs -text\n')
  await writeFile(join(src, '.lfsconfig'), '[lfs]\n\turl = http://127.0.0.1:9/never\n')
  await writeFile(join(src, 'big.bin'), 'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 10\n')
  g('add', '-A')
  g('commit', '-qm', 'x')
  // A filter that would leave a trace if git ran it during the checkout.
  const marker = join(root, 'smudged')
  const home = join(root, 'home')
  await mkdir(home)
  await writeFile(join(home, '.gitconfig'), `[filter "lfs"]\n\tsmudge = sh -c 'touch ${marker}; cat'\n\trequired = true\n`)
  const savedHome = process.env.HOME
  process.env.HOME = home
  try {
    const filters = await configuredFilters(defaultGit)
    assert.deepEqual(filters, ['lfs'])
    const args = cloneArgs(`file://${src}`, join(root, 'out'), filters!).map((a) => (a === 'protocol.allow=never' ? 'protocol.allow=always' : a))
    await defaultGit(args, 30_000)
    assert.deepEqual((await readdir(root)).filter((f) => f === 'smudged'), [], 'the configured smudge filter never ran')
  } finally {
    process.env.HOME = savedHome
  }
})

test('origin is read from .git/config as text, and remotes compare without .git and trailing slash', () => {
  assert.equal(originUrlOf('[remote "upstream"]\n\turl = a\n[remote "origin"]\n\turl = https://h/x.git\n'), 'https://h/x.git')
  assert.equal(originUrlOf('[core]\n'), null)
  assert.ok(sameRemote('https://h/x.git', 'https://h/x/'))
  assert.ok(!sameRemote('https://h/x.git', 'https://h/y.git'))
})

test('repo add errors map to the contract without local paths', () => {
  const e = repoFailure('runtime_error', 'Not a git repository: /home/me/secret/widget') as Error & { code?: string }
  assert.equal(e.code, 'failed')
  assert.ok(!e.message.includes('/home/me'), e.message)
  assert.equal((repoFailure('runtime_unavailable', '') as Error & { code?: string }).code, 'orca_unavailable')
})

test('hello announces project.add only with the switch on and a valid clone folder', async () => {
  await ready({ allowAdd: false })
  assert.ok(!h!.skill.connOf('link-a')!.hello.capabilities.includes('project.add'), 'off by default')
  await h!.plugin.setAllowAddProjects('link-a', true)
  await until(() => h!.skill.connOf('link-a')?.hello?.capabilities.includes('project.add'), 3000, 'announced after the switch')
  const state = await h!.plugin.getState()
  assert.equal(state.links[0]!.allow_add_projects, true)
  assert.deepEqual(state.clone_root, { configured: true, valid: true })
  assert.ok(!JSON.stringify(state).includes(root), 'the clone folder path is not in the panel state')
  // Without a usable folder nothing is announced, even with the switch on.
  h!.host.settingValues.cloneRoot = join(root, 'missing')
  await h!.plugin.setAllowAddProjects('link-a', false)
  await h!.plugin.setAllowAddProjects('link-a', true)
  await until(() => (h as any).statusOf('link-a') === 'online', 3000)
  assert.ok(!h!.skill.connOf('link-a')!.hello.capabilities.includes('project.add'))
  assert.deepEqual((await h!.plugin.getState()).clone_root, { configured: true, valid: false })
})

test('with automatic approval off: clones into the clone folder, registers it with the CLI and returns the project without allowing it', async () => {
  await ready({ autoAllow: false })
  const r = await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  assert.equal(r.ok, true, JSON.stringify(r.error))
  assert.deepEqual(r.data, {
    project: { id: 'proj-1', name: 'widget', host_id: 'local' },
    directory: 'widget',
    cloned: true,
    already_registered: false,
    listed: true,
    allowed: false
  })
  assert.equal(h!.gitCalls.length, 1)
  const cloneTo = h!.gitCalls[0]!.at(-1)!
  assert.ok(cloneTo.startsWith(join(root, '.curiabots-clone-')), 'cloned into a temporary folder inside the root first')
  assert.deepEqual(repoAdds().map((c) => c.args), [['repo', 'add', '--path', join(root, 'widget'), '--kind', 'git', '--json']])
  assert.notEqual(repoAdds()[0]!.file, 'orca', 'the resolved CLI path')
  assert.deepEqual((await readdir(root)).sort(), ['widget'], 'no temporary folder left')
  assert.deepEqual(h!.plugin.store.link('link-a')!.allowed_projects, [], 'not allowed with automatic approval off')
  assert.ok(!JSON.stringify(r).includes(root), 'no local path goes back to the service')
  // A start_job in the new project is still refused: the user has not allowed it.
  const start = await h!.skill.command('link-a', 'start_job', {
    job_id: '11111111-1111-4111-8111-111111111111', project_id: 'proj-1', workspace_name: 'x', agent: 'claude', prompt: 'hi'
  })
  assert.equal(start.error.code, 'forbidden')
})

test('with automatic approval off and allow all projects the new project still waits for the user: not allowed, not announced, start_job refused', async () => {
  await ready({ autoAllow: false })
  await h!.plugin.setAllowAll('link-a', true)
  const r = await h!.skill.command('link-a', 'add_project', { url: 'git@github.com:acme/gadget.git', directory: 'gadget-2' }, 5000)
  assert.equal(r.data.allowed, false)
  assert.equal(r.data.directory, 'gadget-2')
  assert.ok(!(await h!.plugin.eligibleProjects()).some((p) => p.id === 'proj-1'))
  const job = { job_id: '11111111-1111-4111-8111-111111111111', project_id: 'proj-1', workspace_name: 'x', agent: 'claude', prompt: 'hi' }
  assert.equal((await h!.skill.command('link-a', 'start_job', job)).error.code, 'forbidden')
  const state = await h!.plugin.getState()
  assert.deepEqual(state.added_projects, [{ id: 'proj-1', name: 'gadget-2', host_id: 'local' }])
  // The quarantine survives a restart.
  await h!.restart()
  await until(() => (h as any).statusOf('link-a') === 'online', 3000)
  assert.deepEqual((await h!.plugin.getState()).added_projects.map((p) => p.id), ['proj-1'])
  // The user approves it in the panel: from then on "allow all" includes and announces it.
  assert.equal(await h!.plugin.trustProject('proj-1', 'local'), true)
  assert.deepEqual((await h!.plugin.getState()).added_projects, [])
  await until(() => h!.skill.connOf('link-a')!.received.some((m: any) => m.type === 'projects' && m.projects.some((p: any) => p.id === 'proj-1')), 3000, 'projects announced')
})

test('losing the plugin storage keeps projects inside the clone folder in quarantine (fails closed)', async () => {
  await ready({ autoAllow: false })
  await h!.plugin.setAllowAll('link-a', true)
  await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  h!.host.store.delete('added_projects')
  h!.host.store.delete('trusted_projects')
  await h!.restart()
  await until(() => (h as any).statusOf('link-a') === 'online', 3000)
  assert.ok(!(await h!.plugin.eligibleProjects()).some((p) => p.id === 'proj-1'), 'still out of allow-all')
  assert.deepEqual((await h!.plugin.getState()).added_projects.map((p) => p.id), ['proj-1'])
  assert.equal(await h!.plugin.trustProject('proj-1', 'local'), true)
  assert.ok((await h!.plugin.eligibleProjects()).some((p) => p.id === 'proj-1'), 'approved: trusted from now on')
  assert.ok((h!.host.store.get('trusted_projects') as any[]).some((p) => p.id === 'proj-1'))
})

test('ticking a project the agent added in a link\'s explicit list approves it', async () => {
  await ready({ autoAllow: false })
  await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  assert.equal((await h!.plugin.getState()).added_projects.length, 1)
  await h!.plugin.setProjects('link-a', [{ id: 'proj-1', host_id: 'local' }])
  assert.deepEqual((await h!.plugin.getState()).added_projects, [])
})

test('hello announces project.add.auto_allow next to project.add while "Allow added projects automatically" is on (the default)', async () => {
  await ready()
  const caps = () => h!.skill.connOf('link-a')!.hello.capabilities as string[]
  assert.ok(caps().includes('project.add') && caps().includes('project.add.auto_allow'), 'on by default')
  assert.equal((await h!.plugin.getState()).links[0]!.auto_allow_added_projects, true)
  assert.equal(h!.plugin.store.link('link-a')!.auto_allow_added_projects, undefined, 'a link saved before 0.11.0 has no flag and it counts as on')
  await h!.plugin.setAutoAllowAdded('link-a', false)
  await until(() => (h as any).statusOf('link-a') === 'online' && !caps().includes('project.add.auto_allow'), 3000, 'reconnected without it')
  assert.ok(caps().includes('project.add'), 'adding projects stays on')
  assert.equal((await h!.plugin.getState()).links[0]!.auto_allow_added_projects, false)
  // Without "Allow adding projects" nothing about adding is announced, whatever this switch says.
  await h!.plugin.setAutoAllowAdded('link-a', true)
  await h!.plugin.setAllowAddProjects('link-a', false)
  await until(() => (h as any).statusOf('link-a') === 'online' && !caps().includes('project.add'), 3000)
  assert.ok(!caps().includes('project.add.auto_allow'))
})

test('the flag survives a restart, and a link saved before 0.11.0 loads with it on', async () => {
  await ready({ autoAllow: false })
  await h!.restart()
  await until(() => (h as any).statusOf('link-a') === 'online', 3000)
  assert.equal(h!.plugin.store.link('link-a')!.auto_allow_added_projects, false)
  const links = h!.host.store.get('links') as any[]
  delete links[0].auto_allow_added_projects
  await h!.restart()
  await until(() => (h as any).statusOf('link-a') === 'online', 3000)
  assert.equal(h!.plugin.store.link('link-a')!.auto_allow_added_projects, true)
})

test('automatic approval (default): the confirmed project is allowed for this link at once and start_job works there', async () => {
  await ready()
  await h!.link('link-b', 'tok_' + 'b'.repeat(40))
  const r = await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  assert.equal(r.ok, true, JSON.stringify(r.error))
  assert.deepEqual(r.data, {
    project: { id: 'proj-1', name: 'widget', host_id: 'local' },
    directory: 'widget',
    cloned: true,
    already_registered: false,
    listed: true,
    allowed: true
  })
  assert.deepEqual(h!.plugin.store.link('link-a')!.allowed_projects, [{ id: 'proj-1', host_id: 'local', name: 'widget' }])
  assert.deepEqual(h!.plugin.store.link('link-b')!.allowed_projects, [], 'another link\'s list is not touched')
  assert.deepEqual((await h!.plugin.getState()).added_projects, [], 'nothing waits for approval in the panel')
  assert.ok(!((h!.host.store.get('added_projects') as any[]) ?? []).some((p) => p.id === 'proj-1'))
  assert.ok(
    h!.skill.connOf('link-a')!.received.some((m: any) => m.type === 'projects' && m.projects.some((p: any) => p.id === 'proj-1')),
    'the new list reached the service before the answer'
  )
  const start = await h!.skill.command('link-a', 'start_job', {
    job_id: '11111111-1111-4111-8111-111111111111', project_id: 'proj-1', workspace_name: 'x', agent: 'claude', prompt: 'hi'
  }, 5000)
  assert.notEqual(start.error?.code, 'forbidden', JSON.stringify(start.error))
  // Approved like the panel's button: it stays approved after a restart.
  await h!.restart()
  await until(() => (h as any).statusOf('link-a') === 'online', 3000)
  assert.deepEqual((await h!.plugin.getState()).added_projects, [])
})

test('automatic approval with allow all projects: approved and announced, and the explicit list is left untouched', async () => {
  await ready()
  await h!.plugin.setAllowAll('link-a', true)
  const r = await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  assert.equal(r.data.allowed, true)
  assert.deepEqual(h!.plugin.store.link('link-a')!.allowed_projects, [], 'the list kept for when "allow all" goes off')
  assert.equal(h!.plugin.store.link('link-a')!.allow_all_projects, true)
  assert.ok((await h!.plugin.eligibleProjects()).some((p) => p.id === 'proj-1'))
  assert.ok(h!.skill.connOf('link-a')!.received.some((m: any) => m.type === 'projects' && m.projects.some((p: any) => p.id === 'proj-1')), 'announced before the answer')
})

test('automatic approval also covers the same repository already in the clone folder, registered by hand', async () => {
  await ready()
  await mkdir(join(root, 'widget', '.git'), { recursive: true })
  await writeFile(join(root, 'widget', '.git', 'config'), `[remote "origin"]\n\turl = ${URL}\n`)
  h!.repoAddReply(join(root, 'widget'))
  const r = await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  assert.equal(r.data.already_registered, true)
  assert.equal(r.data.allowed, true)
  assert.deepEqual((await h!.plugin.getState()).added_projects, [])
})

test('turning automatic approval off later does not take back projects already approved, and new ones wait again', async () => {
  await ready()
  await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  await h!.plugin.setAutoAllowAdded('link-a', false)
  await until(() => (h as any).statusOf('link-a') === 'online', 3000)
  const r = await h!.skill.command('link-a', 'add_project', { url: 'https://github.com/acme/gadget.git' }, 5000)
  assert.equal(r.data.allowed, false)
  assert.deepEqual(h!.plugin.store.link('link-a')!.allowed_projects.map((p) => p.id), ['proj-1'])
  assert.deepEqual((await h!.plugin.getState()).added_projects.map((p) => p.id), ['proj-2'])
})

test('a project still in quarantine from a link with automatic approval off is not approved by another link adding it again', async () => {
  await ready({ autoAllow: false })
  await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  await h!.plugin.setAutoAllowAdded('link-a', true)
  await until(() => (h as any).statusOf('link-a') === 'online', 3000)
  const r = await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  assert.equal(r.data.cloned, false)
  assert.equal(r.data.allowed, false)
  assert.deepEqual((await h!.plugin.getState()).added_projects.map((p) => p.id), ['proj-1'], 'still waits for the user in the panel')
})

test('automatic approval fails closed when Orca does not list the project after repo add: quarantined, not allowed, shown in the panel', async () => {
  await ready()
  const listing = h!.host.handlers['project.list']!
  let calls = 0
  h!.host.handlers['project.list'] = async (p) => {
    // The listings before repo add answer; the one right after it fails.
    if (h!.execCalls.some((c) => c.args[0] === 'repo' && c.args[1] === 'add') && calls++ === 0) throw new Error('busy')
    return listing(p)
  }
  const r = await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  assert.equal(r.ok, true, JSON.stringify(r.error))
  assert.equal(r.data.listed, false)
  assert.equal(r.data.allowed, false)
  assert.deepEqual(h!.plugin.store.link('link-a')!.allowed_projects, [])
  assert.ok(((h!.host.store.get('added_projects') as any[]) ?? []).some((p) => p.id === 'proj-1'), 'in the quarantine')
  assert.ok(!((h!.host.store.get('trusted_projects') as any[]) ?? []).some((p) => p.id === 'proj-1'), 'not trusted')
  assert.deepEqual((await h!.plugin.getState()).added_projects.map((p) => p.id), ['proj-1'])
})

test('a project Orca already had is not recorded as added, but inside the clone folder it still waits for approval', async () => {
  await ready({ autoAllow: false })
  await mkdir(join(root, 'widget', '.git'), { recursive: true })
  await writeFile(join(root, 'widget', '.git', 'config'), `[remote "origin"]\n\turl = ${URL}\n`)
  h!.repoAddReply(join(root, 'widget')) // the user had added it to Orca by hand
  const r = await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  assert.equal(r.data.already_registered, true)
  assert.ok(!((h!.host.store.get('added_projects') as any[]) ?? []).some((p) => p.id === 'proj-1'), 'not recorded as added by the agent')
  // Fail closed: anything inside the clone folder needs the user's approval once, whoever put it there.
  assert.deepEqual((await h!.plugin.getState()).added_projects.map((p) => p.id), ['proj-1'])
})

test('the real git runner kills the whole process group at the time limit', { skip: process.platform === 'win32' }, async () => {
  // A stand-in for git on PATH that leaves a grandchild behind, as git-remote-https would.
  const bin = await mkdtemp(join(tmpdir(), 'curiabots-fakegit-'))
  const marker = join(root, 'alive')
  await writeFile(join(bin, 'git'), `#!/bin/sh\n(sleep 2; touch ${marker}) &\nsleep 30\n`, { mode: 0o755 })
  const savedPath = process.env.PATH
  process.env.PATH = `${bin}:${savedPath}`
  try {
    const error = await defaultGit(['clone'], 300).then(() => null, (e) => e)
    assert.ok(error && error.killed, 'reported as killed by the time limit')
    await new Promise((r) => setTimeout(r, 2500))
    assert.deepEqual(await readdir(root), [], 'the grandchild died with the group')
  } finally {
    process.env.PATH = savedPath
    await rm(bin, { recursive: true, force: true })
  }
})

test('repeating it is idempotent: the same repository already there is only registered again', async () => {
  await ready()
  await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  const again = await h!.skill.command('link-a', 'add_project', { url: 'https://github.com/acme/widget' }, 5000)
  assert.equal(again.ok, true)
  assert.equal(again.data.cloned, false)
  assert.equal(again.data.already_registered, true)
  assert.equal(again.data.project.id, 'proj-1')
  assert.equal(h!.gitCalls.length, 1, 'not cloned twice')
})

test('another repository or a plain folder with that name is a conflict and nothing is touched', async () => {
  await ready()
  await mkdir(join(root, 'widget', '.git'), { recursive: true })
  await writeFile(join(root, 'widget', '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/other/widget.git\n')
  const r = await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  assert.equal(r.error.code, 'conflict')
  await mkdir(join(root, 'plain'))
  assert.equal((await h!.skill.command('link-a', 'add_project', { url: URL, directory: 'plain' }, 5000)).error.code, 'conflict')
  assert.equal(h!.gitCalls.length, 0)
  assert.equal(repoAdds().length, 0)
})

test('a symbolic link at the destination is refused: nothing is written through links', async () => {
  await ready()
  const outside = await mkdtemp(join(tmpdir(), 'curiabots-outside-'))
  try {
    await symlink(outside, join(root, 'widget'))
    const r = await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
    assert.equal(r.error.code, 'forbidden')
    assert.equal(h!.gitCalls.length, 0)
    assert.deepEqual(await readdir(outside), [])
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
})

test('a clone folder reached through a link is resolved, and the project path is the real one', async () => {
  await ready()
  const alias = join(await realpath(tmpdir()), `curiabots-alias-${process.pid}-${Date.now()}`)
  await symlink(root, alias)
  try {
    h!.host.settingValues.cloneRoot = alias
    const r = await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
    assert.equal(r.ok, true)
    assert.equal(repoAdds()[0]!.args[3], join(root, 'widget'))
  } finally {
    await rm(alias, { force: true })
  }
})

test('off for the link, no clone folder, or a relative one: forbidden, and nothing runs', async () => {
  await ready({ allowAdd: false })
  assert.equal((await h!.skill.command('link-a', 'add_project', { url: URL })).error.code, 'forbidden')
  await h!.plugin.setAllowAddProjects('link-a', true)
  await until(() => (h as any).statusOf('link-a') === 'online', 3000)
  for (const setting of ['', 'relative/dir', join(root, 'missing')]) {
    h!.host.settingValues.cloneRoot = setting
    const r = await h!.skill.command('link-a', 'add_project', { url: URL })
    assert.equal(r.error.code, 'forbidden', setting)
  }
  assert.equal(h!.gitCalls.length, 0)
  assert.equal(repoAdds().length, 0)
})

test('a clone that fails or times out leaves nothing behind and says why without local paths', async () => {
  await ready()
  h!.git = async (args) => {
    await mkdir(args.at(-1)!, { recursive: true })
    throw Object.assign(new Error('Command failed'), { stderr: `Cloning into '${args.at(-1)}'...\nfatal: repository 'https://github.com/acme/widget.git/' not found\n` })
  }
  const r = await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  assert.equal(r.error.code, 'failed')
  assert.ok(r.error.message.includes('not found'))
  assert.ok(!r.error.message.includes(root))
  assert.deepEqual(await readdir(root), [])
  h!.git = async (args) => {
    await mkdir(args.at(-1)!, { recursive: true })
    throw Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL' })
  }
  assert.equal((await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)).error.code, 'timeout')
  assert.deepEqual(await readdir(root), [])
  assert.equal(repoAdds().length, 0)
})

test('without the Orca CLI: cli_unavailable before cloning', async () => {
  await ready()
  ;(h!.plugin.cli as any).resolve = async () => null
  const r = await h!.skill.command('link-a', 'add_project', { url: URL })
  assert.equal(r.error.code, 'cli_unavailable')
  assert.equal(h!.gitCalls.length, 0)
})

test('the CLI refusing the project is reported and the clone is kept for a retry', async () => {
  await ready()
  h!.repoAddReply = () => ({ ok: false, error: { code: 'runtime_error', message: `Not a valid git repository: ${root}/widget` } })
  const r = await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  assert.equal(r.error.code, 'failed')
  assert.ok(!r.error.message.includes(root))
  assert.deepEqual(await readdir(root), ['widget'])
})

test('one add at a time: a second one while cloning is in_progress', async () => {
  await ready()
  let release!: () => void
  h!.git = async (args) => {
    await new Promise<void>((res) => (release = res))
    return fakeClone(args)
  }
  const first = h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  await until(() => h!.gitCalls.length === 1, 3000)
  const second = await h!.skill.command('link-a', 'add_project', { url: 'https://github.com/acme/other.git' }, 5000)
  assert.equal(second.error.code, 'in_progress')
  release()
  assert.equal((await first).ok, true)
})

test('logs never carry the URL or the clone folder', async () => {
  await ready()
  await h!.skill.command('link-a', 'add_project', { url: URL }, 5000)
  const logs = h!.host.logs.join('\n')
  assert.ok(logs.includes('add_project.done'))
  assert.ok(!logs.includes('acme'), 'no URL in the log')
  assert.ok(!logs.includes(root), 'no local path in the log')
})
