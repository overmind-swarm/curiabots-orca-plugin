// dev#2518: Orca gives every terminal a new handle when it restarts or reconnects its terminals, while the agents go on
// in the same processes and sessions. The jobs must follow them there, never be closed as stopped for it, and a job
// closed that way by an older plugin is taken back (and the skill told, `resumed`) when its session turns up again.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { until } from './fake-skill.ts'
import { setup } from './harness.ts'
import type { Harness } from './harness.ts'

let h: Harness
afterEach(async () => h?.stop())

const JOB1 = '11111111-1111-4111-8111-111111111111'
const JOB2 = '22222222-2222-4222-8222-222222222222'
const start = (job_id: string) => ({ job_id, project_id: 'p1', workspace_name: 'fix', base_branch: 'main', agent: 'claude', prompt: 'Fix it' })
const job = (id: string) => h.plugin.store.jobsOf('link-a')[id]!
const statuses = () => h.skill.events('link-a').filter((e) => e.event.kind === 'job.status')

type Agent = { terminalId: string | null; agent: string | null; state: string; sessionId?: string | null }
/** What `agents.list` answers per worktree (`ws-1`, `ws-2`); `terminal.list` lists the same handles. */
function orcaHas(byWs: Record<string, Agent[]>): void {
  const of = (p: any) => byWs[String(p.workspaceId).split(':').pop()!] ?? []
  h.host.handlers['agents.list'] = (p) => ({ agents: of(p).map((a) => ({ title: 't', stateStartedAt: 1, ...a })) })
  h.host.handlers['terminal.list'] = (p) => ({ terminals: of(p).filter((a) => a.terminalId).map((a) => ({ id: a.terminalId })), truncated: false })
}

/** Two jobs whose agents reported their sessions (`s-1`, `s-2`): one finished its turn, one asks something. */
async function twoJobs(options: { startupGraceMs?: number; resume?: boolean } = {}): Promise<void> {
  h = await setup(options.startupGraceMs ? { startupGraceMs: options.startupGraceMs } : {})
  if (options.resume) h.skill.welcomeExtra = { features: ['job.resume'] }
  await h.link('link-a', 'tok_' + 'a'.repeat(40))
  await h.allow('link-a')
  await h.skill.command('link-a', 'start_job', start(JOB1))
  await h.skill.command('link-a', 'start_job', start(JOB2))
  h.agentEvent('term_1', 'done', { sessionId: 's-1', mainAgent: { state: 'done', outcome: 'success' } })
  h.agentEvent('term_2', 'waiting', { sessionId: 's-2' })
  await until(() => ['idle', 'waiting_user'].every((st) => statuses().some((e) => e.event.state === st)))
}

test('after an Orca restart (new handles, same sessions) the jobs are rebound, nothing is emitted, and the new handles are followed', async () => {
  await twoJobs()
  const before = h.skill.events('link-a').length
  orcaHas({
    'ws-1': [{ terminalId: 'term_new1', agent: 'claude', state: 'done', sessionId: 's-1' }],
    'ws-2': [{ terminalId: 'term_new2', agent: 'claude', state: 'waiting', sessionId: 's-2' }]
  })
  await h.restart()
  await h.plugin.jobs.reconcile()
  assert.deepEqual([job(JOB1).phase, job(JOB2).phase], ['running', 'running'])
  assert.deepEqual([job(JOB1).terminal_id, job(JOB2).terminal_id], ['term_new1', 'term_new2'])
  assert.equal(h.skill.events('link-a').length, before, 'a rebind is not news')
  assert.ok(h.host.logs.some((l) => l.includes('job.rebound') && l.includes('how=session')))
  // The old handle is no longer ours; the new one is.
  h.agentEvent('term_1', 'working')
  h.agentEvent('term_new1', 'working')
  await until(() => statuses().some((e) => e.event.job_id === JOB1 && e.event.state === 'working'))
  // get_job answers from the new handle too.
  const got = await h.skill.command('link-a', 'get_job', { job_id: JOB2 })
  assert.equal((got as any).data.state, 'waiting_user')
})

test('without a session to compare, the only agent of the job\'s kind in its worktree is taken; two of them are never guessed', async () => {
  await twoJobs()
  const before = h.skill.events('link-a').length
  orcaHas({
    'ws-1': [{ terminalId: 'term_x', agent: 'claude', state: 'done', sessionId: null }],
    'ws-2': [
      { terminalId: 'term_y', agent: 'claude', state: 'done', sessionId: null },
      { terminalId: 'term_z', agent: 'claude', state: 'done', sessionId: null }
    ]
  })
  await h.restart()
  await h.plugin.jobs.reconcile()
  assert.equal(job(JOB1).terminal_id, 'term_x')
  assert.equal(job(JOB2).terminal_id, 'term_2', 'ambiguous: left as it was')
  assert.deepEqual([job(JOB1).phase, job(JOB2).phase], ['running', 'running'])
  assert.equal(h.skill.events('link-a').length, before)
})

test('right after start-up no terminal is taken for closed; past the grace an empty worktree closes the job as terminal_lost', async () => {
  await twoJobs({ startupGraceMs: 400 })
  orcaHas({ 'ws-1': [], 'ws-2': [{ terminalId: 'term_new2', agent: 'claude', state: 'waiting', sessionId: 's-2' }] })
  await h.restart()
  await h.plugin.jobs.reconcile()
  assert.equal(job(JOB1).phase, 'running', 'Orca may still be restoring its terminals')
  assert.ok(!statuses().some((e) => e.event.state === 'stopped'))
  await new Promise((r) => setTimeout(r, 450))
  await h.plugin.jobs.reconcile()
  assert.equal(job(JOB1).phase, 'stopped')
  assert.equal(job(JOB1).stop_reason, 'terminal_lost')
  assert.equal(job(JOB2).phase, 'running')
  await until(() => statuses().some((e) => e.event.job_id === JOB1 && e.event.state === 'stopped'))
})

test('a status event from an unknown handle that runs a job\'s session rebinds the job and is reported', async () => {
  await twoJobs()
  h.agentEvent('term_moved', 'working', { sessionId: 's-1' })
  await until(() => statuses().some((e) => e.event.job_id === JOB1 && e.event.state === 'working'))
  assert.equal(job(JOB1).terminal_id, 'term_moved')
  // An agent opened by hand (unknown handle, unknown session) is still never exposed.
  const before = h.skill.events('link-a').length
  h.agentEvent('term_hand', 'waiting', { sessionId: 'hand' })
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(h.skill.events('link-a').length, before)
})

/** Closes both jobs the way 0.12.0 did after an Orca restart: stopped, no stop_reason, old handles. */
async function closedByMistake(): Promise<void> {
  for (const id of [JOB1, JOB2]) {
    job(id).phase = 'stopped'
    delete job(id).stop_reason
  }
  await h.plugin.store.saveJobs('link-a')
}

test('a job stopped by mistake is resumed when its session runs again, and the skill is told with resumed: true', async () => {
  await twoJobs({ resume: true })
  await closedByMistake()
  orcaHas({
    'ws-1': [{ terminalId: 'term_new1', agent: 'claude', state: 'working', sessionId: 's-1' }],
    'ws-2': [{ terminalId: 'term_new2', agent: 'claude', state: 'waiting', sessionId: 's-2' }]
  })
  await h.restart()
  const resumedOnce = () => [...new Map(statuses().filter((e) => e.event.resumed === true).map((e) => [e.seq, e])).values()]
  await until(() => resumedOnce().length >= 2, 3000, 'two resumptions')
  const resumed = resumedOnce()
  assert.deepEqual(resumed.map((e) => [e.event.job_id, e.event.state]).sort(), [[JOB1, 'working'], [JOB2, 'waiting_user']])
  assert.ok(resumed.find((e) => e.event.job_id === JOB2)!.event.excerpt, 'the question is shown')
  assert.deepEqual([job(JOB1).phase, job(JOB2).phase], ['running', 'running'])
  assert.deepEqual([job(JOB1).terminal_id, job(JOB2).terminal_id], ['term_new1', 'term_new2'])
  // Followed again like any running job.
  h.agentEvent('term_new1', 'done', { mainAgent: { state: 'done', outcome: 'success' } })
  await until(() => statuses().some((e) => e.event.job_id === JOB1 && e.event.state === 'idle' && !e.event.resumed))
})

test('no resumption without the skill\'s job.resume, after the skill\'s own stop, or on an agent of another session', async () => {
  await twoJobs()
  await closedByMistake()
  orcaHas({
    'ws-1': [{ terminalId: 'term_new1', agent: 'claude', state: 'working', sessionId: 's-1' }],
    'ws-2': [{ terminalId: 'term_new2', agent: 'claude', state: 'waiting', sessionId: 'someone-else' }]
  })
  await h.restart()
  await h.plugin.jobs.reconcile()
  assert.deepEqual([job(JOB1).phase, job(JOB2).phase], ['stopped', 'stopped'], 'the skill did not announce job.resume')
  assert.ok(!statuses().some((e) => e.event.resumed))
  // The skill now accepts resumptions; JOB1 was stopped by the skill, JOB2 runs another session.
  job(JOB1).stop_reason = 'stop'
  await h.plugin.store.saveJobs('link-a')
  h.skill.welcomeExtra = { features: ['job.resume'] }
  await h.restart()
  await until(() => h.skill.connOf('link-a')?.hello)
  await new Promise((r) => setTimeout(r, 200))
  await h.plugin.jobs.reconcile()
  assert.deepEqual([job(JOB1).phase, job(JOB2).phase], ['stopped', 'stopped'])
  assert.ok(!statuses().some((e) => e.event.resumed))
})

test('an agent of the job\'s kind that reports another session is never taken for the job\'s (one opened by hand)', async () => {
  await twoJobs()
  orcaHas({ 'ws-1': [{ terminalId: 'term_hand', agent: 'claude', state: 'waiting', sessionId: 'opened-by-hand' }], 'ws-2': [] })
  await h.restart()
  await h.plugin.jobs.reconcile()
  assert.equal(job(JOB1).phase, 'stopped', 'the job\'s own agent is gone')
  assert.equal(job(JOB1).stop_reason, 'terminal_lost')
  assert.notEqual(job(JOB1).terminal_id, 'term_hand')
  await new Promise((r) => setTimeout(r, 150))
  assert.ok(!statuses().some((e) => e.event.job_id === JOB1 && e.event.state === 'waiting_user' && e.seq > 2), 'its screen is never reported')
})

test('a resumption the skill refuses (it stopped the job itself) puts the job back to stopped for good, with nothing emitted', async () => {
  await twoJobs({ resume: true })
  await closedByMistake()
  orcaHas({
    'ws-1': [{ terminalId: 'term_new1', agent: 'claude', state: 'working', sessionId: 's-1' }],
    'ws-2': []
  })
  await h.restart()
  await until(() => job(JOB1).phase === 'running', 3000, 'resumed locally')
  const conn = h.skill.connOf('link-a')!
  h.skill.send(conn, { v: 1, type: 'resume_refused', job_id: JOB1 })
  await until(() => job(JOB1).phase === 'stopped', 3000, 'refused')
  assert.equal(job(JOB1).stop_reason, 'stop')
  const before = h.skill.events('link-a').length
  h.agentEvent('term_new1', 'waiting', { sessionId: 's-1' })
  await h.plugin.jobs.reconcile()
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(h.skill.events('link-a').length, before, 'no longer followed, and never resumed again')
  assert.equal(job(JOB1).phase, 'stopped')
})
