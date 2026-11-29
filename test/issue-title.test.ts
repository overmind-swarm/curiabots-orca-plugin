import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { until } from './fake-skill.ts'
import { setup } from './harness.ts'
import type { Harness } from './harness.ts'
import { GH_ENV, MAX_ISSUE_TITLE, cleanTitle, ghArgs, lookupIssueTitle, parseIssueUrl } from '../src/issueTitle.ts'
import type { ExecFn } from '../src/cli.ts'
import { validateArgs } from '../src/wire.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const JOB1 = '11111111-1111-4111-8111-111111111111'
const JOB2 = '22222222-2222-4222-8222-222222222222'
const ISSUE = 'https://github.com/acme/widgets/issues/42'
const start = (job_id: string, extra: Record<string, unknown> = {}) => ({
  job_id,
  project_id: 'p1',
  workspace_name: 'widgets-42',
  agent: 'claude',
  prompt: 'Fix it',
  ...extra
})

async function linked(): Promise<Harness> {
  h = await setup()
  await h.link('link-a', 'tok_' + 'a'.repeat(40))
  await h.allow('link-a', ['p1'])
  return h
}

const ghCalls = (x: Harness) => x.execCalls.filter((c) => c.file === 'gh' || c.file.endsWith('/gh'))

// ---- the URL, the argv, the title ----

test('parseIssueUrl accepts github.com issues and PRs only', () => {
  assert.deepEqual(parseIssueUrl(ISSUE), { owner: 'acme', repo: 'widgets', number: 42 })
  assert.deepEqual(parseIssueUrl('https://github.com/a-b/c.d_e/pull/7/'), { owner: 'a-b', repo: 'c.d_e', number: 7 })
  assert.deepEqual(parseIssueUrl('https://GitHub.com/acme/widgets/issues/42?x=1#issuecomment-9'), { owner: 'acme', repo: 'widgets', number: 42 })
  for (const bad of [
    'http://github.com/acme/widgets/issues/42',
    'https://gitlab.com/acme/widgets/issues/42',
    'https://github.com.evil.com/acme/widgets/issues/42',
    'https://evil.com/github.com/acme/widgets/issues/42',
    'https://github.com:8443/acme/widgets/issues/42',
    'https://user:pw@github.com/acme/widgets/issues/42',
    'https://api.github.com/repos/acme/widgets/issues/42',
    'https://github.com/acme/widgets/issues/0',
    'https://github.com/acme/widgets/issues/42/files',
    'https://github.com/acme/widgets/discussions/42',
    'https://github.com/-acme/widgets/issues/42',
    'https://github.com/acme/../issues/42',
    'https://github.com/acme/%2e%2e/issues/42',
    'https://github.com/acme/wid;gets/issues/42',
    'https://github.com/acme/wid gets/issues/42',
    'https://github.com/acme/widgets/issues/99999999999',
    'not a url',
    ''
  ]) {
    assert.equal(parseIssueUrl(bad), null, bad)
  }
})

test('the gh argv is fixed but for the validated owner, repository and number, pinned to github.com', () => {
  assert.deepEqual(ghArgs({ owner: 'acme', repo: 'widgets', number: 42 }), [
    'api', '--hostname', 'github.com', '--method', 'GET', 'repos/acme/widgets/issues/42', '--jq', '.title'
  ])
  assert.equal(GH_ENV.GH_PROMPT_DISABLED, '1')
  assert.ok('GH_HOST' in GH_ENV && GH_ENV.GH_HOST === undefined, 'GH_HOST is removed')
  assert.ok('GH_REPO' in GH_ENV && GH_ENV.GH_REPO === undefined)
})

test('cleanTitle keeps one clean line, without control or invisible characters, capped', () => {
  assert.equal(cleanTitle('  Login\tredirect\r\nloops \n'), 'Login redirect loops')
  assert.equal(cleanTitle('a‮b​c\u0007d'), 'a b c d')
  assert.equal(cleanTitle('\n ​'), null)
  assert.equal(cleanTitle(42), null)
  const long = cleanTitle('é'.repeat(300))!
  assert.equal([...long].length, MAX_ISSUE_TITLE)
  assert.ok(long.endsWith('…'))
})

test('lookupIssueTitle: gh missing everywhere, a failure, a timeout and an empty answer are only misses', async () => {
  const enoent: ExecFn = async () => {
    throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })
  }
  assert.deepEqual(await lookupIssueTitle(ISSUE, enoent), { ok: false, reason: 'gh_missing' })
  const failed: ExecFn = async () => {
    throw Object.assign(new Error('Command failed: HTTP 404'), { code: 1, stderr: 'gh: Not Found (HTTP 404)' })
  }
  assert.deepEqual(await lookupIssueTitle(ISSUE, failed), { ok: false, reason: 'failed', error_code: '1' })
  const slow: ExecFn = async () => {
    throw Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' })
  }
  assert.deepEqual(await lookupIssueTitle(ISSUE, slow), { ok: false, reason: 'timeout' })
  assert.deepEqual(await lookupIssueTitle(ISSUE, async () => ({ stdout: '\n', stderr: '' })), { ok: false, reason: 'empty' })
  let called = false
  const never: ExecFn = async () => {
    called = true
    return { stdout: 'x', stderr: '' }
  }
  assert.deepEqual(await lookupIssueTitle('https://gitlab.com/a/b/-/issues/1', never), { ok: false, reason: 'unsupported_url' })
  assert.equal(called, false, 'no process for a URL it cannot look up')
})

test('lookupIssueTitle tries the next gh location only when one does not exist', async () => {
  const tried: string[] = []
  const exec: ExecFn = async (file) => {
    tried.push(file)
    if (file !== '/usr/local/bin/gh') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return { stdout: 'Found it\n', stderr: '' }
  }
  assert.deepEqual(await lookupIssueTitle(ISSUE, exec), { ok: true, title: 'Found it' })
  assert.deepEqual(tried, ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh'])
})

// ---- the contract ----

test('start_job validates issue_url: optional, https, at most 500 characters', () => {
  const ok = validateArgs('start_job', start(JOB1, { issue_url: ISSUE }))
  assert.ok(ok.ok && ok.value.issue_url === ISSUE)
  const none = validateArgs('start_job', start(JOB1))
  assert.ok(none.ok && !('issue_url' in none.value), 'a job without an issue stays as before')
  for (const empty of [null, '']) {
    const r = validateArgs('start_job', start(JOB1, { issue_url: empty }))
    assert.ok(r.ok && !('issue_url' in r.value), `${JSON.stringify(empty)} is no issue`)
  }
  const other = validateArgs('start_job', start(JOB1, { issue_url: 'https://gitlab.com/a/b/-/issues/1' }))
  assert.ok(other.ok, 'another https host is a valid issue, only without a lookup')
  for (const bad of ['http://github.com/a/b/issues/1', 'javascript:alert(1)', 'nope', 'https://github.com/a/b/issues/1\n', 'https://x.io/' + 'a'.repeat(500), 7]) {
    const r = validateArgs('start_job', start(JOB1, { issue_url: bad }))
    assert.ok(!r.ok && r.message === 'invalid issue_url', String(bad))
  }
})

test('start_job with a github issue answers its title from gh, keeps it for replays and get_job', async () => {
  const x = await linked()
  x.gh = async () => 'Login redirect loops\n'
  const r = await x.skill.command('link-a', 'start_job', start(JOB1, { issue_url: ISSUE }))
  assert.equal(r.ok, true)
  assert.deepEqual(r.data, { workspace_id: 'identity:wt2:local:ws-1', terminal_id: 'term_1', issue_title: 'Login redirect loops' })
  const calls = ghCalls(x)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]!.args, ['api', '--hostname', 'github.com', '--method', 'GET', 'repos/acme/widgets/issues/42', '--jq', '.title'])
  assert.equal(calls[0]!.env?.GH_PROMPT_DISABLED, '1')
  // workspace.create is not given the URL or the title: the worktree and the prompt are the service's.
  assert.equal(JSON.stringify(x.host.callsOf('workspace.create')[0]!.params).includes('widgets/issues'), false)

  const replay = await x.skill.command('link-a', 'start_job', start(JOB1, { issue_url: ISSUE }))
  assert.deepEqual(replay.data, r.data, 'an idempotent replay answers the same title')
  assert.equal(ghCalls(x).length, 1, 'and does not run gh again')
  const job = await x.skill.command('link-a', 'get_job', { job_id: JOB1 })
  assert.equal(job.data.issue_title, 'Login redirect loops')

  // Survives a restart of the worker (persisted on the job).
  await x.restart()
  assert.equal(x.plugin.store.jobsOf('link-a')[JOB1]!.issue_title, 'Login redirect loops')
  // The title never reaches the logs.
  assert.equal(x.host.logs.some((l: string) => l.includes('Login redirect')), false)
})

test('start_job without an issue runs no gh and answers as before', async () => {
  const x = await linked()
  x.gh = async () => 'should not be read'
  const r = await x.skill.command('link-a', 'start_job', start(JOB1))
  assert.deepEqual(r.data, { workspace_id: 'identity:wt2:local:ws-1', terminal_id: 'term_1' })
  assert.equal(ghCalls(x).length, 0)
  assert.equal('issue_title' in (await x.skill.command('link-a', 'get_job', { job_id: JOB1 })).data, false)
})

test('start_job still starts when gh is missing, fails, or the URL is not a github issue', async () => {
  const x = await linked()
  // Default harness gh: not installed anywhere.
  const missing = await x.skill.command('link-a', 'start_job', start(JOB1, { issue_url: ISSUE }))
  assert.equal(missing.ok, true)
  assert.equal('issue_title' in missing.data, false)

  x.gh = async () => {
    throw Object.assign(new Error('Command failed'), { code: 1, stderr: 'To get started with GitHub CLI, please run: gh auth login' })
  }
  const failed = await x.skill.command('link-a', 'start_job', start(JOB2, { issue_url: 'https://github.com/acme/widgets/pull/9' }))
  assert.equal(failed.ok, true)
  assert.equal('issue_title' in failed.data, false)
  assert.ok(x.host.logs.some((l: string) => l.includes('issue_title') && l.includes('failed')), 'the miss is logged by reason')
  assert.equal(x.host.logs.some((l: string) => l.includes('auth login') || l.includes('acme')), false, 'without gh output or the URL')

  const before = ghCalls(x).length
  const gitlab = await x.skill.command('link-a', 'start_job', start('33333333-3333-4333-8333-333333333333', { issue_url: 'https://gitlab.com/a/b/-/issues/1' }))
  assert.equal(gitlab.ok, true)
  assert.equal(ghCalls(x).length, before, 'no gh for another host')
})

test('a failed workspace.create fails the start whatever the title lookup does', async () => {
  const x = await linked()
  x.gh = async () => 'A title'
  x.host.handlers['workspace.create'] = () => {
    throw Object.assign(new Error('boom'), { code: 'internal' })
  }
  const r = await x.skill.command('link-a', 'start_job', start(JOB1, { issue_url: ISSUE }))
  assert.equal(r.ok, false)
})

test('while gh is slow the job is already running, followed and saved; the answer then carries the title', async () => {
  const x = await linked()
  let release!: (title: string) => void
  x.gh = () => new Promise<string>((resolve) => (release = resolve))
  const pending = x.skill.command('link-a', 'start_job', start(JOB1, { issue_url: ISSUE }))
  await until(() => x.plugin.store.jobsOf('link-a')[JOB1]?.phase === 'running', 3000, 'running before the title arrives')
  const job = x.plugin.store.jobsOf('link-a')[JOB1]!
  assert.equal(job.terminal_id, 'term_1')
  const saved = (await x.host.storage.get('jobs:link-a')) as Record<string, { phase: string; terminal_id: string | null }>
  assert.equal(saved[JOB1]!.phase, 'running', 'persisted: a restart now would not orphan the agent')
  assert.equal(saved[JOB1]!.terminal_id, 'term_1')
  // Its status events are already followed.
  x.agentEvent('term_1', 'waiting')
  await until(() => x.skill.events('link-a').some((e: any) => e.event.job_id === JOB1), 3000, 'the first status is not lost')
  release('Slow title')
  const r = await pending
  assert.equal(r.ok, true)
  assert.equal(r.data.issue_title, 'Slow title')
  assert.equal(((await x.host.storage.get('jobs:link-a')) as any)[JOB1].issue_title, 'Slow title')
})

test('lookupIssueTitle also moves on from a gh it cannot run (EACCES)', async () => {
  const exec: ExecFn = async (file) => {
    if (file === 'gh') throw Object.assign(new Error('spawn gh EACCES'), { code: 'EACCES' })
    return { stdout: 'From Homebrew', stderr: '' }
  }
  assert.deepEqual(await lookupIssueTitle(ISSUE, exec), { ok: true, title: 'From Homebrew' })
})
