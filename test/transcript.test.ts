// Job history (contract §3, «Historial del job», dev#2616): readers of the four CLIs on fixtures, paging, cursors,
// secrets, and the command end to end with consent and isolation.
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeSlug, readTranscript, readTranscriptEntry } from '../src/transcript.ts'
import type { TranscriptEnv, TranscriptPage } from '../src/transcript.ts'
import { redact } from '../src/redact.ts'
import { until } from './fake-skill.ts'
import { setup } from './harness.ts'
import type { Harness } from './harness.ts'

const dirs: string[] = []
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function home(): TranscriptEnv {
  const d = mkdtempSync(join(tmpdir(), 'curia-transcript-'))
  dirs.push(d)
  return { home: d, env: {}, platform: 'linux' }
}
const jsonl = (records: unknown[]) => records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n'
const WT = '/home/me/develop/repo/curia-fix-login-1a2b3c4d'
const CREATED = Date.parse('2026-12-02T10:00:00Z')
const NOW = Date.parse('2026-12-02T12:00:00Z')
const T = (min: number) => new Date(CREATED + min * 60_000).toISOString()
const scope = (agent: string, path = WT) => ({ agent, path, createdAt: CREATED })

function claudeFile(e: TranscriptEnv, session: string, records: unknown[], opts: { root?: string; cwd?: string } = {}): string {
  const root = opts.root ?? join(e.home, '.claude')
  const dir = join(root, 'projects', claudeSlug(opts.cwd ?? WT))
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${session}.jsonl`)
  writeFileSync(file, jsonl(records))
  return file
}

const claudeRecords = (cwd = WT) => [
  { type: 'session-owner', accountUuid: 'acct-SECRET-OWNER', organizationUuid: 'org-1', sessionId: 's1' },
  { type: 'api-request-blob', message: { content: 'SYSTEM PROMPT with user@example.com' } },
  { type: 'user', uuid: 'u1', parentUuid: null, cwd, timestamp: T(1), message: { role: 'user', content: 'Fix the login redirect' } },
  { type: 'attachment', uuid: 'a1', parentUuid: 'u1', cwd, timestamp: T(1), attachment: { type: 'hook_success', stdout: 'x' } },
  { type: 'assistant', uuid: 'as1', parentUuid: 'a1', cwd, timestamp: T(2), message: { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig' }] } },
  {
    type: 'assistant',
    uuid: 'as2',
    parentUuid: 'as1',
    cwd,
    timestamp: T(2),
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'cat .env' } }] }
  },
  {
    type: 'user',
    uuid: 'u2',
    parentUuid: 'as2',
    cwd,
    timestamp: T(3),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'GITHUB_TOKEN=ghp_' + 'a1B2c3D4e5'.repeat(4) + '\nDEBUG=true' }] }
  },
  { type: 'brand-new-record-type', uuid: 'x1' },
  '{"type": "assistant", "broken',
  { type: 'assistant', uuid: 'as3', parentUuid: 'u2', cwd, timestamp: T(4), message: { role: 'assistant', content: [{ type: 'text', text: 'The token leaks in config.ts; fixed.' }] } },
  { type: 'system', subtype: 'compact_boundary', uuid: 'c1', parentUuid: null, content: 'Conversation compacted', timestamp: T(5) },
  { type: 'user', uuid: 'u3', parentUuid: 'c1', cwd, timestamp: T(6), message: { role: 'user', content: 'Now run the tests' } },
  // The user went back to before `u3` and asked something else (a rewind): its parent is not the record before it.
  { type: 'user', uuid: 'u4', parentUuid: 'as3', cwd, timestamp: T(7), message: { role: 'user', content: 'Actually, open a PR' } }
]

const kinds = (p: TranscriptPage) => p.entries.map((e) => (e.kind === 'gap' ? `gap:${e.reason}` : e.role ? `${e.kind}:${e.role}` : e.kind))

test('Claude Code: conversation in order, internal records only counted, gaps visible, secrets hidden, rewind marked', async () => {
  const e = home()
  claudeFile(e, 's1', claudeRecords())
  const p = await readTranscript(e, scope('claude'), { direction: 'forward', max_entries: 100 }, NOW)
  assert.deepEqual(kinds(p), [
    'gap:source_start',
    'message:user',
    'gap:reasoning_encrypted',
    'tool_call',
    'tool_result',
    'gap:unknown',
    'gap:unparseable',
    'message:assistant',
    'compaction',
    'message:user',
    'gap:rewind',
    'message:user'
  ])
  assert.deepEqual(p.omitted, { internal: 3, unparseable: 1, unknown: { 'brand-new-record-type': 1 } })
  const json = JSON.stringify(p)
  assert.ok(!json.includes('acct-SECRET-OWNER') && !json.includes('SYSTEM PROMPT'), 'internal records never leave the computer')
  assert.ok(!json.includes('ghp_'), 'the token is hidden')
  const result = p.entries.find((x) => x.kind === 'tool_result')!
  assert.match(result.tool!.output!, /\[secret hidden: github_token\]\nDEBUG=true/)
  assert.equal(result.redacted, 1)
  assert.equal(p.redactions, 1)
  assert.equal(p.at_start, true)
  assert.equal(p.at_end, true)
  assert.equal(p.before, null)
  assert.equal(p.complete, true)
  assert.deepEqual(p.entries.find((x) => x.kind === 'tool_call')!.tool, { name: 'Bash', call_id: 'toolu_1', input: '{\n  "command": "cat .env"\n}' })
})

test('only sessions of the job: same worktree, same agent, started after the job; every Orca profile is searched', async () => {
  const e = home()
  claudeFile(e, 'other-dir', claudeRecords('/home/me/develop/repo'), { cwd: '/home/me/develop/repo' })
  const old = claudeFile(e, 'before-job', [{ type: 'user', uuid: 'o1', parentUuid: null, cwd: WT, timestamp: '2026-11-30T10:00:00Z', message: { role: 'user', content: 'older' } }])
  utimesSync(old, new Date('2026-11-30T10:00:00Z'), new Date('2026-11-30T10:00:00Z'))
  claudeFile(e, 'first', claudeRecords().slice(2, 3))
  // A /clear made a second session; Orca ran this one with another profile's config folder.
  claudeFile(e, 'second', [{ type: 'user', uuid: 'n1', parentUuid: null, cwd: WT, timestamp: T(30), message: { role: 'user', content: 'after clear' } }], {
    root: join(e.home, '.config', 'orca', 'claude-profiles', 'prof-1', 'home')
  })
  const p = await readTranscript(e, scope('claude'), { direction: 'forward', max_entries: 100 }, NOW)
  assert.deepEqual(p.sources.map((s) => s.id), ['claude:first', 'claude:second'])
  assert.deepEqual(kinds(p), ['gap:source_start', 'message:user', 'gap:source_start', 'message:user'])
  assert.deepEqual(p.entries.filter((x) => x.kind === 'message').map((x) => x.text), ['Fix the login redirect', 'after clear'])
  // Another agent's sessions in the same worktree are not read.
  await assert.rejects(readTranscript(e, scope('codex'), { direction: 'forward', max_entries: 10 }, NOW), { code: 'transcript_unavailable' })
})

test('a session file that links out of the CLI folder is ignored', async () => {
  const e = home()
  const outside = join(e.home, 'elsewhere.jsonl')
  writeFileSync(outside, jsonl(claudeRecords()))
  const dir = join(e.home, '.claude', 'projects', claudeSlug(WT))
  mkdirSync(dir, { recursive: true })
  symlinkSync(outside, join(dir, 'linked.jsonl'))
  await assert.rejects(readTranscript(e, scope('claude'), { direction: 'backward', max_entries: 10 }, NOW), { code: 'transcript_unavailable' })
})

function bigSession(e: TranscriptEnv, n: number): string {
  const recs: unknown[] = []
  let parent: string | null = null
  for (let i = 0; i < n; i++) {
    const uuid = `m${i}`
    const text = i % 50 === 7 ? 'x'.repeat(40_000) + ` end ${i}` : `message ${i} ` + 'lorem ipsum '.repeat(i % 20)
    recs.push({ type: i % 2 ? 'assistant' : 'user', uuid, parentUuid: parent, cwd: WT, timestamp: T(1 + i / 100), message: { role: i % 2 ? 'assistant' : 'user', content: i % 2 ? [{ type: 'text', text }] : text } })
    if (i % 3 === 0) recs.push({ type: 'last-prompt', lastPrompt: 'x' })
    parent = uuid
  }
  return claudeFile(e, 'big', recs)
}

test('paging: backward to the start and forward to the end give the same entries once, every page within its bounds', async () => {
  const e = home()
  bigSession(e, 1200)
  const back: string[] = []
  let p = await readTranscript(e, scope('claude'), { direction: 'backward', max_entries: 37 }, NOW)
  assert.equal(p.at_end, true)
  const pages: TranscriptPage[] = [p]
  while (p.before) {
    p = await readTranscript(e, scope('claude'), { direction: 'backward', cursor: p.before, max_entries: 200 }, NOW)
    pages.push(p)
  }
  for (const pg of pages.reverse()) back.push(...pg.entries.map((x) => x.id))
  const fwd: string[] = []
  let f = await readTranscript(e, scope('claude'), { direction: 'forward', max_entries: 200 }, NOW)
  fwd.push(...f.entries.map((x) => x.id))
  let guard = 0
  while (!f.at_end && guard++ < 100) {
    f = await readTranscript(e, scope('claude'), { direction: 'forward', cursor: f.after, max_entries: 200 }, NOW)
    fwd.push(...f.entries.map((x) => x.id))
    assert.ok(Buffer.byteLength(JSON.stringify(f)) <= 210 * 1024, 'a page stays within 200 KiB of entries')
    assert.ok(f.entries.length <= 200)
  }
  assert.equal(new Set(back).size, back.length, 'no duplicates going back')
  assert.deepEqual(back, fwd)
  assert.equal(fwd.filter((id) => !id.endsWith('~start~0')).length, 1200)
})

test('a long field is cut to 16 KiB and read whole, secrets hidden, through read_transcript_entry', async () => {
  const e = home()
  bigSession(e, 10)
  const p = await readTranscript(e, scope('claude'), { direction: 'forward', max_entries: 50 }, NOW)
  const long = p.entries.find((x) => x.truncated)!
  assert.ok(Buffer.byteLength(long.text!) <= 16 * 1024)
  let text = ''
  let offset: number | null = 0
  while (offset !== null) {
    const r = await readTranscriptEntry(e, scope('claude'), { entry_id: long.id, field: 'text', offset }, NOW)
    assert.ok(Buffer.byteLength(r.chunk) <= 128 * 1024)
    text += r.chunk
    offset = r.next
  }
  assert.equal(text, 'x'.repeat(40_000) + ' end 7')
  await assert.rejects(readTranscriptEntry(e, scope('claude'), { entry_id: long.id.replace(/~\d+~0$/, '~5~0'), field: 'text', offset: 0 }, NOW), { code: 'not_found' })
})

test('a line still being written is not read until it is complete; a live job grows forward from `after`', async () => {
  const e = home()
  const file = claudeFile(e, 'live', claudeRecords().slice(2, 3))
  appendFileSync(file, '{"type":"assistant","uuid":"as9","parentUuid":"u1","cwd":"' + WT + '","message":{"role":"assistant","content":[{"type":"text","text":"half')
  const p = await readTranscript(e, scope('claude'), { direction: 'backward', max_entries: 50 }, NOW)
  assert.deepEqual(kinds(p), ['gap:source_start', 'message:user'])
  appendFileSync(file, ' done"}]}}\n')
  const q = await readTranscript(e, scope('claude'), { direction: 'forward', cursor: p.after, max_entries: 50 }, NOW)
  assert.deepEqual(q.entries.map((x) => x.text), ['half done'])
  assert.equal(q.at_end, true)
})

test('cursors: tampered, pointing mid-record or at a rewritten file are cursor_invalid', async () => {
  const e = home()
  const file = claudeFile(e, 's1', claudeRecords())
  const p = await readTranscript(e, scope('claude'), { direction: 'forward', max_entries: 3 }, NOW)
  const c = JSON.parse(Buffer.from(p.after, 'base64url').toString())
  const mid = Buffer.from(JSON.stringify({ ...c, p: String(Number(c.p) + 3) })).toString('base64url')
  await assert.rejects(readTranscript(e, scope('claude'), { direction: 'forward', cursor: mid, max_entries: 3 }, NOW), { code: 'cursor_invalid' })
  const otherSession = Buffer.from(JSON.stringify({ ...c, k: 'claude:not-mine' })).toString('base64url')
  await assert.rejects(readTranscript(e, scope('claude'), { direction: 'forward', cursor: otherSession, max_entries: 3 }, NOW), { code: 'cursor_invalid' })
  await assert.rejects(readTranscript(e, scope('claude'), { direction: 'forward', cursor: 'not json', max_entries: 3 }, NOW), { code: 'cursor_invalid' })
  writeFileSync(file + '.new', jsonl(claudeRecords()))
  renameSync(file + '.new', file)
  await assert.rejects(readTranscript(e, scope('claude'), { direction: 'forward', cursor: p.after, max_entries: 3 }, NOW), { code: 'cursor_invalid' })
})

test('Codex: injected context and developer messages are internal; encrypted reasoning is a gap; calls and outputs paired', async () => {
  const e = home()
  const dir = join(e.home, '.codex', 'sessions', '2026', '12', '02')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'rollout-2026-12-02T10-01-00-019a.jsonl'),
    jsonl([
      { timestamp: T(1), type: 'session_meta', payload: { id: '019a-codex', timestamp: T(1), cwd: WT, cli_version: '0.154.0' } },
      { timestamp: T(1), type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<permissions>...' }] } },
      { timestamp: T(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>x</cwd>' }] } },
      { timestamp: T(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix the flaky test' }] } },
      { timestamp: T(2), type: 'response_item', payload: { type: 'reasoning', summary: [], encrypted_content: 'gAAAA' } },
      { timestamp: T(2), type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_1', input: 'npm test' } },
      { timestamp: T(3), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: '3 passing' }] } },
      { timestamp: T(3), type: 'event_msg', payload: { type: 'token_count', info: {} } },
      { timestamp: T(4), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } },
      { timestamp: T(5), type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } }
    ])
  )
  const p = await readTranscript(e, scope('codex'), { direction: 'backward', max_entries: 50 }, NOW)
  assert.deepEqual(kinds(p), ['gap:source_start', 'message:user', 'gap:reasoning_encrypted', 'tool_call', 'tool_result', 'message:assistant', 'error'])
  assert.equal(p.omitted.internal, 4)
  assert.equal(p.entries.find((x) => x.kind === 'tool_result')!.tool!.output, '3 passing')
})

test('redact runs in linear time on text a bot can make the CLI write (no ReDoS)', () => {
  const N = 1024 * 1024
  const hostile = [
    'Authorization:' + ' '.repeat(N) + 'x',
    'a.'.repeat(N / 2),
    'sk-'.repeat(N / 3),
    'eyJa-'.repeat(N / 5),
    'KEY'.repeat(N / 3),
    'aKEY='.repeat(N / 5),
    'a://b:'.repeat(N / 6),
    'a+'.repeat(N / 2) + '://',
    '-----BEGIN ' + 'A '.repeat(N / 2),
    'https://hooks.slack.com/services/'.repeat(N / 33)
  ]
  for (const text of hostile) {
    const t = performance.now()
    redact(text)
    const ms = performance.now() - t
    // Quadratic rules took seconds at 40 KiB (minutes at 1 MiB); linear ones take tens of ms at 1 MiB.
    assert.ok(ms < 2000, `${JSON.stringify(text.slice(0, 20))}…: ${ms.toFixed(0)} ms`)
  }
  // The shapes still hide what they hid.
  assert.equal(redact('Authorization:   Bearer abcdefghijklmnopqrstuvwxyz0123').text, 'Authorization:   Bearer [secret hidden: authorization]')
  assert.equal(redact('x API_KEY="Zq8vT2mLp9Rw4Kd7"').text, 'x API_KEY="[secret hidden: assignment]"')
  assert.equal(redact('see sk-ant-abcdefghijklmnopqrstuvwxyz').text, 'see [secret hidden: anthropic_key]')
  assert.equal(redact('postgres://app:s3cr3tPass@db:5432/x').text, 'postgres://app:[secret hidden: url_credentials]@db:5432/x')
})

test('Copilot CLI: only the user\'s own messages; tool start and completion', async () => {
  const e = home()
  const dir = join(e.home, '.copilot', 'session-state', 'cp-1')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'events.jsonl'),
    jsonl([
      { type: 'session.start', data: { sessionId: 'cp-1', startTime: T(1), context: { cwd: WT } }, timestamp: T(1) },
      { type: 'system.message', data: { content: 'You are the GitHub Copilot CLI' }, timestamp: T(1) },
      { type: 'user.message', data: { content: '', source: 'memory' }, timestamp: T(1) },
      { type: 'user.message', data: { content: 'sleep 1 and create A.txt' }, timestamp: T(1) },
      { type: 'assistant.message', data: { content: '', toolRequests: [{ name: 'bash' }] }, timestamp: T(2) },
      { type: 'tool.execution_start', data: { toolCallId: 't1', toolName: 'bash', arguments: { command: 'sleep 1' } }, timestamp: T(2) },
      { type: 'tool.execution_complete', data: { toolCallId: 't1', success: false, result: { content: 'boom' } }, timestamp: T(3) },
      { type: 'assistant.message', data: { content: 'It failed.' }, timestamp: T(3) },
      { type: 'hook.start', data: {}, timestamp: T(3) }
    ])
  )
  const p = await readTranscript(e, scope('copilot'), { direction: 'forward', max_entries: 50 }, NOW)
  assert.deepEqual(kinds(p), ['gap:source_start', 'message:user', 'tool_call', 'tool_result', 'message:assistant'])
  assert.equal(p.entries.find((x) => x.kind === 'tool_result')!.tool!.is_error, true)
})

test('OpenCode: parts of the job\'s session from its SQLite database, paged by row', async () => {
  const e = home()
  const { DatabaseSync } = (await import('node:sqlite')) as any
  mkdirSync(join(e.home, '.local', 'share', 'opencode'), { recursive: true })
  const db = new DatabaseSync(join(e.home, '.local', 'share', 'opencode', 'opencode.db'))
  db.exec(`CREATE TABLE session (id text primary key, parent_id text, directory text not null, time_created integer not null);
    CREATE TABLE message (id text primary key, session_id text not null, time_created integer not null, data text not null);
    CREATE TABLE part (id text primary key, message_id text not null, session_id text not null, time_created integer not null, data text not null);`)
  db.prepare('INSERT INTO session VALUES (?,?,?,?)').run('ses_1', null, WT, CREATED + 60_000)
  db.prepare('INSERT INTO session VALUES (?,?,?,?)').run('ses_other', null, '/elsewhere', CREATED + 60_000)
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('msg_u', 'ses_1', CREATED + 61_000, JSON.stringify({ role: 'user' }))
  db.prepare('INSERT INTO message VALUES (?,?,?,?)').run('msg_a', 'ses_1', CREATED + 62_000, JSON.stringify({ role: 'assistant' }))
  const part = db.prepare('INSERT INTO part VALUES (?,?,?,?,?)')
  part.run('prt_1', 'msg_u', 'ses_1', CREATED + 61_000, JSON.stringify({ type: 'text', text: 'run tty' }))
  part.run('prt_2', 'msg_a', 'ses_1', CREATED + 62_000, JSON.stringify({ type: 'step-start' }))
  part.run('prt_3', 'msg_a', 'ses_1', CREATED + 62_001, JSON.stringify({ type: 'tool', tool: 'bash', callID: 'c1', state: { status: 'completed', input: { command: 'tty' }, output: 'not a tty' } }))
  part.run('prt_4', 'msg_a', 'ses_1', CREATED + 62_002, JSON.stringify({ type: 'text', text: 'Not a tty.' }))
  db.close()
  const all = await readTranscript(e, scope('opencode'), { direction: 'backward', max_entries: 50 }, NOW)
  assert.deepEqual(kinds(all), ['gap:source_start', 'message:user', 'tool_call', 'tool_result', 'message:assistant'])
  assert.equal(all.omitted.internal, 1)
  // A page never splits a record: the tool part (call and result) does not fit after the last message in 2 entries.
  const last = await readTranscript(e, scope('opencode'), { direction: 'backward', max_entries: 2 }, NOW)
  assert.deepEqual(kinds(last), ['message:assistant'])
  const earlier = await readTranscript(e, scope('opencode'), { direction: 'backward', cursor: last.before!, max_entries: 50 }, NOW)
  assert.deepEqual(kinds(earlier), ['gap:source_start', 'message:user', 'tool_call', 'tool_result'])
  const after = await readTranscript(e, scope('opencode'), { direction: 'forward', cursor: earlier.after, max_entries: 50 }, NOW)
  assert.deepEqual(kinds(after), ['message:assistant'])
  const one = await readTranscriptEntry(e, scope('opencode'), { entry_id: all.entries.find((x) => x.kind === 'tool_result')!.id, field: 'output', offset: 0 }, NOW)
  assert.equal(one.chunk, 'not a tty')
})

test('redact: hides well-known secret shapes and keeps ordinary text', () => {
  const secrets = [
    'AKIAIOSFODNN7EXAMPLE',
    'ghp_' + 'Ab1'.repeat(12),
    'github_pat_' + 'A1b2'.repeat(20),
    'sk-ant-api03-' + 'x9Y8'.repeat(10),
    'sk-proj-' + 'Qw3r'.repeat(10),
    'xoxb-1234567890-abcdefghij',
    'sk_live_' + 'a1B2'.repeat(6),
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----',
    'Authorization: Bearer abcDEF123456ghiJKL789',
    'postgres://admin:S3cr3tPass@db.internal:5432/app',
    'DB_PASSWORD=hX9$kq2!Lm4z'
  ]
  for (const s of secrets) {
    const r = redact(`before ${s} after`)
    assert.equal(r.count, 1, s)
    assert.match(r.text, /^before .*\[secret hidden: [a-z_]+\].* after$/s, s)
    assert.ok(!r.text.includes(s), s)
  }
  for (const plain of ['PASSWORD_FIELD=password_field', 'API_KEY=${API_KEY}', 'token: required', 'const tokenizer = new Tokenizer()', 'see https://example.com/a/b']) {
    assert.deepEqual(redact(plain), { text: plain, count: 0 }, plain)
  }
})

// ---- the command, end to end --------------------------------------------------------------------

const JOB1 = '11111111-1111-4111-8111-111111111111'
const start = { job_id: JOB1, project_id: 'p1', workspace_name: 'fix', base_branch: 'main', agent: 'claude', prompt: 'Fix the login redirect' }
const WS_PATH = '/wt/identity:wt2:local:ws-1'

/** Turns the consent on and waits for the link to reconnect and say hello again. */
async function allowTranscript(linkId: string): Promise<void> {
  const before = h!.skill.connOf(linkId)
  assert.equal(await h!.plugin.setAllowTranscript(linkId, true), true)
  await until(() => {
    const c = h!.skill.connOf(linkId)
    return Boolean(c && c !== before && c.hello && c.link_id)
  })
  await new Promise((r) => setTimeout(r, 50))
}

test('read_transcript: off by default; with consent, hello announces it and the job\'s history comes back without leaving content in logs', async () => {
  const e = home()
  h = await setup({ transcriptEnv: e })
  await h.link('link-a', 'tok_' + 'a'.repeat(40))
  await h.allow('link-a', ['p1'])
  await h.skill.command('link-a', 'start_job', start)
  const job = h.plugin.store.jobsOf('link-a')[JOB1]!
  claudeFile(e, 'job-session', claudeRecords(WS_PATH).map((r) => (typeof r === 'object' && r && 'timestamp' in r ? { ...r, timestamp: new Date(job.created_at + 60_000).toISOString() } : r)), { cwd: WS_PATH })

  assert.ok(!h.skill.connOf('link-a')!.hello.capabilities.some((c: string) => c.startsWith('transcript.read')))
  const off = await h.skill.command('link-a', 'read_transcript', { job_id: JOB1 })
  assert.equal(off.ok, false)
  assert.equal(off.error.code, 'transcript_disabled')

  await allowTranscript('link-a')
  assert.deepEqual(
    h.skill.connOf('link-a')!.hello.capabilities.filter((c: string) => c.startsWith('transcript.read')),
    ['transcript.read:claude', 'transcript.read:codex', 'transcript.read:copilot', 'transcript.read:opencode']
  )
  const r = await h.skill.command('link-a', 'read_transcript', { job_id: JOB1, max_entries: 50 })
  assert.equal(r.ok, true, JSON.stringify(r.error))
  assert.equal(r.data.entries.filter((x: any) => x.kind === 'message').length, 4)
  assert.equal(r.data.redactions, 1)
  const logs = h.host.logs.join('\n')
  assert.ok(!logs.includes('login redirect') && !logs.includes('ghp_') && !logs.includes(WS_PATH), 'logs carry only ids and counts')
  assert.match(logs, /transcript\.page/)

  const bad = await h.skill.command('link-a', 'read_transcript', { job_id: JOB1, direction: 'sideways' })
  assert.equal(bad.error.code, 'invalid_args')
  const badId = await h.skill.command('link-a', 'read_transcript_entry', { job_id: JOB1, entry_id: '../../etc/passwd', field: 'text' })
  assert.equal(badId.error.code, 'invalid_args')
})

test('read_transcript: another link\'s job is forbidden, an unknown job not_found, a remote worktree unavailable', async () => {
  const e = home()
  h = await setup({ transcriptEnv: e })
  await h.link('link-a', 'tok_' + 'a'.repeat(40))
  await h.link('link-b', 'tok_' + 'b'.repeat(40))
  await h.allow('link-a', ['p1'])
  await allowTranscript('link-a')
  await allowTranscript('link-b')
  await h.skill.command('link-a', 'start_job', start)
  const other = await h.skill.command('link-b', 'read_transcript', { job_id: JOB1 })
  assert.equal(other.error.code, 'forbidden')
  const unknown = await h.skill.command('link-a', 'read_transcript', { job_id: '22222222-2222-4222-8222-222222222222' })
  assert.equal(unknown.error.code, 'not_found')
  const list = h.host.handlers['workspace.list']!
  h.host.handlers['workspace.list'] = (p: any) => ({ ...list(p), workspaces: list(p).workspaces.map((w: any) => ({ ...w, hostId: 'ssh:box' })) })
  const remote = await h.skill.command('link-a', 'read_transcript', { job_id: JOB1 })
  assert.equal(remote.error.code, 'transcript_unavailable')
  h.host.handlers['workspace.list'] = list
  const none = await h.skill.command('link-a', 'read_transcript', { job_id: JOB1 })
  assert.equal(none.error.code, 'transcript_unavailable', 'no session of the job on disk yet')
})

test('read_transcript: the worktree path is asked of Orca once per job, re-asked when the folder vanishes or the worktree is removed, and each page logs its durations', async () => {
  const e = home()
  const wt = mkdtempSync(join(tmpdir(), 'curia-wt-'))
  dirs.push(wt)
  h = await setup({ transcriptEnv: e })
  await h.link('link-a', 'tok_' + 'a'.repeat(40))
  await h.allow('link-a', ['p1'])
  await allowTranscript('link-a')
  await h.skill.command('link-a', 'start_job', start)
  const job = h.plugin.store.jobsOf('link-a')[JOB1]!
  claudeFile(e, 'job-session', claudeRecords(wt).map((r) => (typeof r === 'object' && r && 'timestamp' in r ? { ...r, timestamp: new Date(job.created_at + 60_000).toISOString() } : r)), { cwd: wt })
  const list = h.host.handlers['workspace.list']!
  let lists = 0
  h.host.handlers['workspace.list'] = (p: any) => {
    lists++
    return { ...list(p), workspaces: list(p).workspaces.map((w: any) => ({ ...w, path: wt })) }
  }
  const page = async () => {
    const r = await h!.skill.command('link-a', 'read_transcript', { job_id: JOB1, max_entries: 50 })
    assert.equal(r.ok, true, JSON.stringify(r.error))
  }
  const pageLogs = () => h!.host.logs.filter((l) => l.startsWith('transcript.page'))

  await page()
  await page()
  await page()
  assert.equal(lists, 1, 'one workspace.list for three pages')
  const logged = pageLogs()
  assert.equal(logged.length, 3)
  assert.match(logged[0]!, /path_cached=false/)
  assert.match(logged[1]!, /path_cached=true/)
  for (const l of logged) assert.match(l, /path_ms=\d+ read_ms=\d+ total_ms=\d+/)
  assert.ok(!h.host.logs.join('\n').includes(wt), 'durations, never the path')

  // A workspace.removed for another worktree keeps it; for the job's own one it is forgotten.
  h.plugin.onWorkspaceRemoved({ workspaceListId: 'identity:wt2:local:ws-999' })
  await page()
  assert.equal(lists, 1)
  h.plugin.onWorkspaceRemoved({ workspaceListId: job.workspace_id! })
  const gone = await h.skill.command('link-a', 'read_transcript', { job_id: JOB1, max_entries: 50 })
  assert.equal(lists, 2, 'asked again after the worktree was removed')
  assert.equal(gone.ok, true, 'the folder is still listed here, so the history is still read')

  // The folder vanishes: the remembered path is dropped and Orca is asked again.
  rmSync(wt, { recursive: true, force: true })
  const missing = await h.skill.command('link-a', 'read_transcript', { job_id: JOB1, max_entries: 50 })
  assert.equal(lists, 3, 'asked again once the folder is gone')
  assert.equal(missing.ok, true, JSON.stringify(missing.error))
  assert.match(pageLogs().at(-1)!, /path_cached=false/)
})
