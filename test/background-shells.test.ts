// dev#2442: Copilot CLI ends its turn while a command runs in the background and starts another when it completes.
// One job, one end-of-turn notice: a Copilot `idle` is held while its session has background shells running.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pendingShells } from '../src/transcript.ts'
import type { TranscriptEnv } from '../src/transcript.ts'
import { until } from './fake-skill.ts'
import { setup } from './harness.ts'
import type { Harness } from './harness.ts'

let h: Harness | undefined
const dirs: string[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const JOB1 = '11111111-1111-4111-8111-111111111111'
const WS_PATH = '/wt/identity:wt2:local:ws-1'
const start = { job_id: JOB1, project_id: 'p1', workspace_name: 'fix', base_branch: 'main', agent: 'copilot', prompt: 'sleep 120 and create A.txt' }
const SUCCESS = { mainAgent: { state: 'done', outcome: 'success' } }
const jsonl = (records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n') + '\n'
const now = () => new Date().toISOString()

function home(): TranscriptEnv {
  const d = mkdtempSync(join(tmpdir(), 'curia-bg-'))
  dirs.push(d)
  return { home: d, env: {}, platform: 'linux' }
}

/** What Copilot CLI writes when a command passes its wait and goes on in the background (Copilot 1.0.1xx). */
const backgrounded = (shellId: string) => ({
  type: 'tool.execution_complete',
  data: {
    toolCallId: `t-${shellId}`,
    success: true,
    result: {
      content: `<command with shellId: ${shellId} is still running after 30 seconds. The command is still running but hasn't produced output yet. You will be automatically notified when it completes.>`
    }
  },
  timestamp: now()
})
const completed = (shellId: string) => ({
  type: 'system.notification',
  data: { content: `<system_notification>\nShell command (shellId: ${shellId}) has completed successfully.\n</system_notification>`, kind: { type: 'shell_completed', shellId, exitCode: 0 } },
  timestamp: now()
})

/** The job's Copilot session, in its worktree; returns its file. */
function session(e: TranscriptEnv, records: unknown[]): string {
  const dir = join(e.home, '.copilot', 'session-state', 'cp-job')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'events.jsonl')
  writeFileSync(file, jsonl([{ type: 'session.start', data: { sessionId: 'cp-job', startTime: now(), context: { cwd: WS_PATH } }, timestamp: now() }, ...records]))
  return file
}

const states = () => h!.skill.events('link-a').map((e) => e.event.state)
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Turns the history consent on and waits for the link to reconnect and say hello again. */
async function allowTranscript(linkId: string): Promise<void> {
  const before = h!.skill.connOf(linkId)
  assert.equal(await h!.plugin.setAllowTranscript(linkId, true), true)
  await until(() => {
    const c = h!.skill.connOf(linkId)
    return Boolean(c && c !== before && c.hello && c.link_id)
  })
  await wait(50)
}

async function copilotJob(e: TranscriptEnv, jobTiming: Record<string, number> = {}, consent = true): Promise<void> {
  h = await setup({ transcriptEnv: e, jobTiming: { backgroundRecheckMs: 30, backgroundMaxHoldMs: 60_000, ...jobTiming } })
  await h.link('link-a', 'tok_' + 'a'.repeat(40))
  await h.allow('link-a', ['p1'])
  if (consent) await allowTranscript('link-a')
  const r = await h.skill.command('link-a', 'start_job', start)
  assert.equal(r.ok, true, JSON.stringify(r.error))
  h.agentEvent('term_1', 'working')
  await until(() => states().length === 1)
}

test('pendingShells: opened by a backgrounded or async command, closed by its completion, stop_bash or a new process', () => {
  assert.deepEqual(pendingShells([backgrounded('1')]), ['1'])
  assert.deepEqual(pendingShells([backgrounded('1'), completed('1')]), [])
  const asyncStart = { type: 'tool.execution_complete', data: { result: { content: '<command started in background with shellId: watch2>' } } }
  assert.deepEqual(pendingShells([asyncStart]), ['watch2'])
  const read = { type: 'tool.execution_complete', data: { result: { content: 'ok\n<shellId: watch2 completed with exit code 0>' } } }
  assert.deepEqual(pendingShells([asyncStart, read]), [])
  const stop = { type: 'tool.execution_start', data: { toolName: 'stop_bash', arguments: { shellId: '3' } } }
  assert.deepEqual(pendingShells([backgrounded('3'), stop]), [])
  assert.deepEqual(pendingShells([backgrounded('4'), { type: 'session.resume', data: {} }]), [])
  // A command that finished in its own call, or a result that only mentions read_bash, opens nothing.
  const sync = { type: 'tool.execution_complete', data: { result: { content: 'done\n<shellId: 5 completed with exit code 0>' } } }
  const waiting = { type: 'tool.execution_complete', data: { result: { content: '<command with shellId: 6 is still running after 30 seconds. Use read_bash to continue waiting, or stop_bash to stop it.>' } } }
  assert.deepEqual(pendingShells([sync, waiting, 'junk', null, { type: 'user.message' }]), [])
})

test('the real sequence working → done → working → done with a background shell gives one end-of-turn notice', async () => {
  const e = home()
  const file = session(e, [backgrounded('0')])
  await copilotJob(e)

  // Copilot ends its turn with `sleep 120` in the background: held well past the 5 s window (here 60 ms).
  h!.agentEvent('term_1', 'done', SUCCESS)
  await wait(400)
  assert.deepEqual(states(), ['working'], 'no idle while the shell runs')
  assert.match(h!.host.logs.join('\n'), /job\.status\.held/)

  // The shell completes; Copilot starts another turn, then ends it for good.
  appendFileSync(file, jsonl([completed('0')]))
  h!.agentEvent('term_1', 'working')
  await wait(150)
  h!.agentEvent('term_1', 'done', SUCCESS)
  await until(() => states().includes('idle'))
  await wait(200)
  assert.deepEqual(states(), ['working', 'idle'], 'one end of turn')
  const logs = h!.host.logs.join('\n')
  assert.ok(!logs.includes('sleep 120') && !logs.includes(WS_PATH), 'logs carry only ids and counts')
})

test('the shell completes while the agent stays done: the held idle comes on the next look', async () => {
  const e = home()
  const file = session(e, [backgrounded('0')])
  await copilotJob(e)
  h!.agentEvent('term_1', 'done', SUCCESS)
  await wait(200)
  assert.deepEqual(states(), ['working'])
  appendFileSync(file, jsonl([completed('0')]))
  await until(() => states().includes('idle'))
  assert.deepEqual(states(), ['working', 'idle'])
})

test('a question with a shell in the background is reported at once', async () => {
  const e = home()
  session(e, [backgrounded('0')])
  await copilotJob(e)
  h!.agentEvent('term_1', 'waiting')
  await until(() => states().includes('waiting_user'))
  assert.deepEqual(states(), ['working', 'waiting_user'])
})

test('a failure with a shell in the background is reported at once', async () => {
  const e = home()
  session(e, [backgrounded('0')])
  await copilotJob(e)
  h!.agentEvent('term_1', 'done', { mainAgent: { state: 'done', outcome: 'failure' } })
  await until(() => states().includes('failed'))
  assert.deepEqual(states(), ['working', 'failed'])
})

test('a shell that never reports holds the idle only up to the cap, counted from the first done', async () => {
  const e = home()
  session(e, [backgrounded('0')])
  await copilotJob(e, { backgroundMaxHoldMs: 300 })
  h!.agentEvent('term_1', 'done', SUCCESS)
  await wait(150)
  // Orca repeating `done` does not restart the cap.
  h!.agentEvent('term_1', 'done', SUCCESS)
  await wait(100)
  assert.deepEqual(states(), ['working'])
  await until(() => states().includes('idle'))
  assert.deepEqual(states(), ['working', 'idle'])
  assert.match(h!.host.logs.join('\n'), /job\.status\.hold_expired/)
})

test('without the history consent the session is never looked for and the idle comes as before', async () => {
  const base = home()
  session(base, [backgrounded('0')])
  // Every read of the CLIs' folders goes through these: counting them shows the session is not even looked for.
  let touched = 0
  const e: TranscriptEnv = {
    get home() {
      touched++
      return base.home
    },
    get env() {
      touched++
      return base.env
    },
    platform: base.platform
  }
  await copilotJob(e, {}, false)
  h!.agentEvent('term_1', 'done', SUCCESS)
  await until(() => states().includes('idle'))
  await wait(100)
  assert.deepEqual(states(), ['working', 'idle'])
  assert.doesNotMatch(h!.host.logs.join('\n'), /job\.status\.held/)
  assert.equal(touched, 0, 'the Copilot session is not read')
})

test('without a readable session, or with no shell running, a Copilot idle comes as before', async () => {
  const e = home()
  await copilotJob(e) // no session at all
  h!.agentEvent('term_1', 'done', SUCCESS)
  await until(() => states().includes('idle'))
  await h!.stop()

  const e2 = home()
  session(e2, [backgrounded('0'), completed('0')])
  await copilotJob(e2)
  h!.agentEvent('term_1', 'done', SUCCESS)
  await until(() => states().includes('idle'))
  assert.doesNotMatch(h!.host.logs.join('\n'), /job\.status\.held/)
})
