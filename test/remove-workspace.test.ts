import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { until } from './fake-skill.ts'
import { setup } from './harness.ts'
import type { Harness } from './harness.ts'

let h: Harness
afterEach(async () => h?.stop())

const JOB1 = '11111111-1111-4111-8111-111111111111'
const JOB2 = '22222222-2222-4222-8222-222222222222'
const start = (job_id: string) => ({
  job_id,
  project_id: 'p1',
  workspace_name: 'fix-2357',
  base_branch: 'main',
  agent: 'claude',
  prompt: 'Analyse issue 2357 and fix it'
})
const rmCalls = () => h.execCalls.filter((c) => c.args[0] === 'worktree' && c.args[1] === 'rm')
const showCalls = () => h.execCalls.filter((c) => c.args[0] === 'worktree' && c.args[1] === 'show')
const events = () => h.skill.events('link-a').map((e) => e.event)
const notOwned = () => Object.assign(new Error('not one of this plugin\'s terminals'), { code: 'action_failed' })

async function oneJob() {
  h = await setup()
  await h.link('link-a', 'tok_' + 'a'.repeat(40))
  await h.allow('link-a', ['p1'])
  await h.skill.command('link-a', 'start_job', start(JOB1))
}

test('removes only the job\'s own worktree through the CLI with an exact id, stops the agent and reports job.gone', async () => {
  await oneJob()
  const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.deepEqual(r.data, { removed: true, branch_deleted: true, branch: 'curia/ws-1' })
  assert.deepEqual(showCalls().map((c) => c.args), [['worktree', 'show', '--worktree', 'identity:wt2:local:ws-1', '--json']])
  assert.deepEqual(rmCalls().map((c) => c.args), [['worktree', 'rm', '--worktree', 'id:repo-1::/wt/ws-1', '--delete-branch', '--json']])
  assert.deepEqual(h.host.callsOf('terminal.close').map((c) => c.params), [{ terminalId: 'term_1' }], 'the agent was stopped first')
  await until(() => events().some((e) => e.kind === 'job.gone'))
  const gone = events().filter((e) => e.kind === 'job.gone')
  assert.deepEqual(gone.map((e) => e.reason), ['removed_by_user'])
  assert.equal(events().some((e) => e.state === 'stopped'), false, 'no separate stopped notice when the removal succeeds')
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB1]!.phase, 'gone')
  // Orca's own event for the removal does not produce a second, different job.gone
  h.plugin.onWorkspaceRemoved({ workspaceListId: 'identity:wt2:local:ws-1' })
  await new Promise((res) => setTimeout(res, 100))
  assert.equal(events().filter((e) => e.kind === 'job.gone').length, 1)
})

test('the CLI is run through the resolved path, without a shell and without ELECTRON_RUN_AS_NODE, never as a bare orca for rm', async () => {
  await oneJob()
  await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1, force: true })
  const call = rmCalls()[0]!
  assert.notEqual(call.file, 'orca', 'the resolved CLI path, not the bare name')
  assert.deepEqual(call.args, ['worktree', 'rm', '--worktree', 'id:repo-1::/wt/ws-1', '--delete-branch', '--force', '--json'])
})

test('a job of another link is forbidden and nothing is run; an unknown job is not_found; bad args are invalid_args', async () => {
  await oneJob()
  await h.link('link-b', 'tok_' + 'b'.repeat(40))
  await h.allow('link-b', ['p2'])
  const foreign = await h.skill.command('link-b', 'remove_workspace', { job_id: JOB1 })
  assert.equal(foreign.error.code, 'forbidden')
  assert.equal((await h.skill.command('link-a', 'remove_workspace', { job_id: JOB2 })).error.code, 'not_found')
  for (const bad of [{}, { job_id: 'x' }, { job_id: JOB1, force: 'yes' }, { job_id: '__proto__' }]) {
    assert.equal((await h.skill.command('link-a', 'remove_workspace', bad)).error.code, 'invalid_args', JSON.stringify(bad))
  }
  assert.equal(rmCalls().length, 0)
  assert.equal(showCalls().length, 0)
  assert.equal(h.host.callsOf('terminal.close').length, 0, 'the foreign job\'s agent keeps running')
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB1]!.phase, 'running')
})

test('arguments cannot name another worktree: extra path or workspace fields are ignored', async () => {
  await oneJob()
  await h.skill.command('link-a', 'start_job', start(JOB2))
  const r = await h.skill.command('link-a', 'remove_workspace', {
    job_id: JOB1,
    workspace_id: 'identity:wt2:local:ws-2',
    worktree: 'id:repo-1::/home/user/precious',
    path: '/home/user',
    force: false
  })
  assert.equal(r.ok, true)
  assert.deepEqual(rmCalls().map((c) => c.args[3]), ['id:repo-1::/wt/ws-1'], 'only the job\'s own worktree')
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB2]!.phase, 'running', 'the other job is untouched')
})

test('never a worktree other than the job\'s: a CLI that resolves a different identity, or the main worktree, is forbidden', async () => {
  await oneJob()
  h.worktreeShow = () => ({ id: 'repo-1::/wt/other', identity: { key: 'wt2:local:other' }, isMainWorktree: false, branch: 'refs/heads/x' })
  let r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.equal(r.error.code, 'forbidden')
  assert.equal(rmCalls().length, 0)
  await h.skill.command('link-a', 'start_job', start(JOB2))
  h.worktreeShow = (sel) => ({ id: 'repo-1::/repo', identity: { key: sel.slice('identity:'.length) }, isMainWorktree: true, branch: 'refs/heads/main' })
  r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB2 })
  assert.equal(r.error.code, 'forbidden')
  assert.equal(rmCalls().length, 0)
  // refused before anything is touched: both agents keep running
  assert.equal(events().filter((e) => e.state === 'stopped').length, 0)
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB1]!.phase, 'running')
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB2]!.phase, 'running')
})

test('uncommitted changes seen by git without force: has_changes before stopping anything; the job stays as it was', async () => {
  await oneJob()
  h.gitStatus = '?? A.txt\n?? B.txt\n'
  const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.equal(r.error.code, 'has_changes')
  assert.match(r.error.message, /nothing was removed or stopped/)
  assert.doesNotMatch(JSON.stringify(r), /A\.txt/)
  assert.equal(rmCalls().length, 0)
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB1]!.phase, 'running')
  assert.equal(events().filter((e) => e.state === 'stopped').length, 0)
  const git = h.execCalls.find((c) => c.file === 'git')!
  assert.deepEqual(git.args.slice(2), ['-c', 'core.fsmonitor=false', '--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal'])

  // with force, git is not asked: the agent is stopped and the worktree removed
  const forced = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1, force: true })
  assert.equal(forced.ok, true, JSON.stringify(forced))
  assert.equal(h.execCalls.filter((c) => c.file === 'git').length, 1)
  assert.equal(rmCalls().length, 1)
})

test('when git cannot tell (missing, not a checkout), the removal keeps its old order: Orca refuses the changes', async () => {
  await oneJob()
  h.gitStatus = null
  h.rmReply = { ok: false, error: { code: 'runtime_error', message: 'Failed to delete worktree at /wt/ws-1. ?? x.txt' } }
  const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.equal(r.error.code, 'has_changes')
  assert.equal(rmCalls().length, 1)
})

test('uncommitted changes without force: has_changes, nothing deleted, the stopped agent is reported and the job is not gone', async () => {
  await oneJob()
  h.rmReply = {
    ok: false,
    error: { code: 'runtime_error', message: 'Failed to delete worktree at /wt/ws-1. M README.md\nA  new1.txt\n?? secret-notes.txt' }
  }
  const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.equal(r.ok, false)
  assert.equal(r.error.code, 'has_changes')
  assert.match(r.error.message, /3 files/)
  assert.equal(JSON.stringify(r).includes('secret-notes'), false, 'file names do not leave the computer')
  assert.equal(rmCalls()[0]!.args.includes('--force'), false)
  await until(() => events().some((e) => e.state === 'stopped'))
  assert.equal(events().some((e) => e.kind === 'job.gone'), false)
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB1]!.phase, 'stopped')

  // retry with force succeeds, the worktree goes (the agent was already stopped: no second close)
  h.rmReply = { ok: true, result: { removed: true } }
  const forced = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1, force: true })
  assert.equal(forced.data.removed, true)
  assert.equal(rmCalls().at(-1)!.args.includes('--force'), true)
  assert.equal(h.host.callsOf('terminal.close').length, 1)
  await until(() => events().some((e) => e.kind === 'job.gone'))
  assert.equal(events().find((e) => e.kind === 'job.gone')!.reason, 'removed_by_user')
})

test('a branch Orca could not prove integrated is kept and the result says so; one it deleted says that', async () => {
  await oneJob()
  h.rmReply = { ok: true, result: { removed: true, preservedBranch: { branchName: 'curia/ws-1', head: 'abc' } } }
  const kept = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.deepEqual(kept.data, { removed: true, branch_deleted: false, branch: 'curia/ws-1', branch_kept_reason: 'not_integrated' })
  await h.skill.command('link-a', 'start_job', start(JOB2))
  h.rmReply = { ok: true, result: { removed: true } }
  const deleted = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB2 })
  assert.deepEqual(deleted.data, { removed: true, branch_deleted: true, branch: 'curia/ws-2' })
})

test('a worktree that no longer exists is an idempotent success (already_gone), from show or from rm', async () => {
  await oneJob()
  h.worktreeShow = () => null
  const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.deepEqual(r.data, { removed: true, branch_deleted: false, already_gone: true })
  assert.equal(rmCalls().length, 0)
  await until(() => events().some((e) => e.kind === 'job.gone'))
  // again: the job is gone, still a success and no second event
  const again = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.equal(again.data.already_gone, true)
  assert.equal(events().filter((e) => e.kind === 'job.gone').length, 1)

  await h.skill.command('link-a', 'start_job', start(JOB2))
  h.rmReply = { ok: false, error: { code: 'selector_not_found', message: 'selector_not_found' } }
  const viaRm = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB2 })
  assert.equal(viaRm.data.already_gone, true)
})

test('a job whose start failed has no worktree: success without touching the CLI', async () => {
  h = await setup()
  await h.link('link-a', 'tok_' + 'a'.repeat(40))
  await h.allow('link-a', ['p1'])
  h.host.handlers['workspace.create'] = () => {
    throw Object.assign(new Error('boom'), { code: 'timeout' })
  }
  assert.equal((await h.skill.command('link-a', 'start_job', start(JOB1))).ok, false)
  const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.equal(r.data.already_gone, true)
  assert.equal(showCalls().length + rmCalls().length, 0)
})

test('CLI failures map to useful errors and never a mute internal', async () => {
  await oneJob()
  const cases: [Harness['rmReply'], string][] = [
    [{ ok: false, error: { code: 'runtime_error', message: 'Failed to delete worktree at /wt/ws-1. fatal: cannot remove a locked working tree' } }, 'failed'],
    [{ ok: false, error: { code: 'runtime_unavailable', message: 'x' } }, 'orca_unavailable'],
    [{ ok: false, error: { code: 'something_new', message: 'brand new refusal' } }, 'failed']
  ]
  for (const [reply, code] of cases) {
    h.rmReply = reply
    const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
    assert.equal(r.ok, false)
    assert.equal(r.error.code, code)
    assert.notEqual(r.error.code, 'internal')
    assert.ok(r.error.message.length > 10)
  }
  // a worktree that cannot be listed is not removed
  h.worktreeShow = () => {
    throw new Error('x')
  }
  assert.equal((await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })).ok, false)
})

test('without a usable Orca CLI the answer is cli_unavailable and the worktree is untouched', async () => {
  await oneJob()
  const real = h.plugin.cli
  ;(real as any).exec = async () => {
    throw new Error('ENOENT')
  }
  ;(real as any).checkedAt = 0
  const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.equal(r.error.code, 'cli_unavailable')
})

test('if the agent\'s terminal cannot be closed, nothing is removed and the job keeps running', async () => {
  await oneJob()
  h.host.handlers['terminal.close'] = () => {
    throw notOwned()
  }
  h.closeFails = 'runtime_unavailable'
  const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.equal(r.ok, false)
  assert.equal(rmCalls().length, 0)
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB1]!.phase, 'running')
})

test('two removals of the same job at once: the second is told it is in progress, one rm runs', async () => {
  await oneJob()
  const [a, b] = await Promise.all([
    h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 }),
    h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  ])
  assert.equal(rmCalls().length, 1)
  assert.deepEqual([a, b].map((x) => x.ok).sort(), [false, true])
  assert.equal([a, b].find((x) => !x.ok)!.error.code, 'in_progress')
})

test('while a removal is in progress the vanishing worktree is never reported as workspace_removed or workspace_missing', async () => {
  await oneJob()
  // Orca reports the workspace as removed (event and list) while the removal is still stopping the agent
  h.host.handlers['terminal.close'] = () => {
    h.plugin.onWorkspaceRemoved({ workspaceListId: 'identity:wt2:local:ws-1' })
    return { closed: true }
  }
  const pending = h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.equal((await pending).ok, true)
  await until(() => events().some((e) => e.kind === 'job.gone'))
  await new Promise((res) => setTimeout(res, 100))
  assert.deepEqual(events().filter((e) => e.kind === 'job.gone').map((e) => e.reason), ['removed_by_user'])
})

// ---- a worktree Git no longer registers (dev: «Worktree is no longer registered with Git but its directory remains») ----

const ORPHAN_DIR = 'Worktree is no longer registered with Git but its directory remains.'
const ORPHAN_GONE = 'Worktree is no longer registered with Git and its directory is already gone.'
const orphanReply = (message: string) => ({ ok: false as const, error: { code: 'runtime_error', message } })
/** Orca refuses the orphan without `--force` and removes it with `--force` (its semantics in 1.4.277). */
const orcaOrphan = (message: string, forced: Harness['rmReply'] = { ok: true, result: { removed: true } }) => {
  // The first rm (the normal one, with --delete-branch) is refused; the plugin's retry (--force, no --delete-branch)
  // gets `forced`.
  return (args: string[]) =>
    args.includes('--force') && !args.includes('--delete-branch') ? (typeof forced === 'function' ? forced(args) : forced) : orphanReply(message)
}
/** The leftover of `/wt/ws-1` on disk: its `.git` file points to `/work/one/.git/worktrees/ws-1`, which Git dropped. */
function leftover(path = '/wt/ws-1', gitdir = '/work/one/.git/worktrees/ws-1') {
  h.disk.set(path, 'dir')
  h.disk.set(`${path}/.git`, { text: `gitdir: ${gitdir}\n` })
  h.disk.set('/work/one/.git', 'dir')
  h.disk.set('/work/one/.git/worktrees', 'dir')
}

test('an unregistered worktree whose folder remains, deleted with force: proven on disk, removed with --force, the branch kept, job.gone', async () => {
  await oneJob()
  leftover()
  h.rmReply = orcaOrphan(ORPHAN_DIR)
  const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1, force: true })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.deepEqual(r.data, { removed: true, branch_deleted: false, orphan_cleaned: true })
  // proven up front: one rm, forced, never asking to delete the branch
  assert.deepEqual(rmCalls().map((c) => c.args), [['worktree', 'rm', '--worktree', 'id:repo-1::/wt/ws-1', '--force', '--json']])
  await until(() => events().some((e) => e.kind === 'job.gone'))
  assert.deepEqual(events().filter((e) => e.kind === 'job.gone').map((e) => e.reason), ['removed_by_user'])
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB1]!.phase, 'gone')
  // again (the folder is gone now): a success
  h.disk.clear()
  const again = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.equal(again.ok, true)
})

test('an unregistered worktree whose folder is already gone: only Orca\'s records are left, removed with --force (already_gone)', async () => {
  await oneJob()
  h.rmReply = orcaOrphan(ORPHAN_GONE)
  const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.deepEqual(r.data, { removed: true, branch_deleted: false, already_gone: true })
  assert.equal(rmCalls().length, 2)
  assert.deepEqual(rmCalls()[1]!.args, ['worktree', 'rm', '--worktree', 'id:repo-1::/wt/ws-1', '--force', '--json'])
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB1]!.phase, 'gone')
})

test('an orphan folder that cannot be proven to be the job\'s worktree is never deleted: failed, no --force, job not gone', async () => {
  const cases: [string, () => void][] = [
    ['the folder is a symlink', () => { leftover(); h.disk.set('/wt/ws-1', 'link') }],
    ['the folder is a file', () => { leftover(); h.disk.set('/wt/ws-1', { text: 'x' }) }],
    ['.git is a directory (a repository of its own)', () => { leftover(); h.disk.set('/wt/ws-1/.git', 'dir') }],
    ['.git is a symlink', () => { leftover(); h.disk.set('/wt/ws-1/.git', 'link') }],
    ['no .git file', () => { leftover(); h.disk.delete('/wt/ws-1/.git') }],
    ['.git is not a gitdir pointer', () => { leftover(); h.disk.set('/wt/ws-1/.git', { text: 'hello' }) }],
    ['Git still registers it', () => { leftover(); h.disk.set('/work/one/.git/worktrees/ws-1', 'dir') }],
    ['the gitdir is not <repo>/.git/worktrees/<name>', () => leftover('/wt/ws-1', '/work/one/.git/modules/ws-1')],
    ['the gitdir is inside the folder', () => { leftover('/wt/ws-1', '/wt/ws-1/.git/worktrees/x'); h.disk.set('/wt/ws-1/.git', { text: 'gitdir: /wt/ws-1/.git/worktrees/x' }) }],
    ['the folder is the repository itself', () => { leftover('/work/one', '/work/one/.git/worktrees/ws-1') }],
    ['the repository is gone', () => { leftover(); h.disk.delete('/work/one/.git') }]
  ]
  for (const [name, arrange] of cases) {
    await h?.stop()
    await oneJob()
    arrange()
    if (name === 'the folder is the repository itself') {
      h.worktreeShow = (sel) => ({ id: 'repo-1::/work/one', identity: { key: sel.slice('identity:'.length) }, isMainWorktree: false, branch: null, path: '/work/one' })
    }
    h.rmReply = orcaOrphan(ORPHAN_DIR)
    const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1, force: true })
    assert.equal(r.ok, false, name)
    assert.equal(r.error.code, 'failed', name)
    assert.match(r.error.message, /nothing was deleted/, name)
    assert.equal(rmCalls().length, 1, `${name}: no retry`)
    assert.equal(h.plugin.store.jobsOf('link-a')[JOB1]!.phase, 'stopped', name)
    assert.equal(events().some((e) => e.kind === 'job.gone'), false, name)
  }
})

test('an orphan whose Orca path does not match its exact id, or without a path, is not deleted', async () => {
  for (const w of [
    { id: 'repo-1::/wt/other', path: '/wt/ws-1' },
    { id: 'repo-1::/wt/ws-1', path: undefined },
    { id: 'repo-1::/wt/ws-1/', path: '/wt/ws-1/' }
  ]) {
    await h?.stop()
    await oneJob()
    leftover()
    h.worktreeShow = (sel) => ({ ...w, identity: { key: sel.slice('identity:'.length) }, isMainWorktree: false, branch: null })
    h.rmReply = orcaOrphan(ORPHAN_DIR)
    const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1, force: true })
    assert.equal(r.error.code, 'failed', JSON.stringify(w))
    assert.equal(rmCalls().length, 1, 'no retry')
  }
})

test('an orphan folder Orca cannot finish deleting (files of another owner): failed with what to do, the job not gone', async () => {
  await oneJob()
  leftover()
  h.rmReply = orcaOrphan(ORPHAN_DIR, orphanReply(ORPHAN_DIR))
  const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1, force: true })
  assert.equal(r.error.code, 'failed')
  assert.match(r.error.message, /delete that folder by hand/)
  assert.doesNotMatch(JSON.stringify(r), /\/wt\/ws-1|\/work\/one/, 'local paths stay on this computer')
  assert.equal(rmCalls().length, 1)
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB1]!.phase, 'stopped')
  await until(() => events().some((e) => e.state === 'stopped'))
  assert.equal(events().some((e) => e.kind === 'job.gone'), false)

  // once the folder is gone, deleting again finishes the job
  h.disk.clear()
  h.rmReply = orcaOrphan(ORPHAN_GONE)
  const again = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.equal(again.data.already_gone, true)
  await until(() => events().some((e) => e.kind === 'job.gone'))
})

test('without force a leftover folder is never deleted: Git cannot tell what in it was never committed (has_changes)', async () => {
  // As in reality: git status fails in a folder whose gitdir is gone, so the plugin checks the orphan before
  // stopping anything, and nothing is run.
  await oneJob()
  leftover()
  h.gitStatus = null
  h.rmReply = orcaOrphan(ORPHAN_DIR)
  const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.equal(r.error.code, 'has_changes')
  assert.match(r.error.message, /never committed: nothing was removed; force deletes the folder/)
  assert.equal(rmCalls().length, 0)
  assert.equal(h.host.callsOf('terminal.close').length, 0, 'the agent keeps running')
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB1]!.phase, 'running')

  // with the user's force it goes
  const forced = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1, force: true })
  assert.equal(forced.data.orphan_cleaned, true)
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB1]!.phase, 'gone')
})

test('without force, a folder that becomes an orphan between the checks and rm: has_changes after the refused rm, no retry, job not gone', async () => {
  await oneJob()
  // nothing orphaned on disk at first; by the time rm runs, Git has dropped the worktree and its folder stays
  h.rmReply = (args) => {
    leftover()
    return orcaOrphan(ORPHAN_DIR)(args)
  }
  const r = await h.skill.command('link-a', 'remove_workspace', { job_id: JOB1 })
  assert.equal(r.error.code, 'has_changes')
  assert.equal(rmCalls().length, 1, 'no forced retry')
  assert.equal(h.plugin.store.jobsOf('link-a')[JOB1]!.phase, 'stopped')
  assert.equal(events().some((e) => e.kind === 'job.gone'), false)
})
