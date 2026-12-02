import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectOptions, readSelector } from '../src/options.ts'
import * as F from './terminal-fixtures.ts'

test('selector with Yes / No / Type something / Chat about this: the free-text row is not a choice', () => {
  assert.deepEqual(detectOptions(F.claudeSelectorSimple), [
    { n: 1, label: 'Yes' },
    { n: 2, label: 'No' },
    { n: 4, label: 'Chat about this' }
  ])
  const s = readSelector(F.claudeSelectorSimple)!
  assert.equal(s.freeText, 3)
  assert.equal(s.cursor, 1)
  assert.equal(s.editing, false)
})

test('selector with descriptions under each option: labels only, cursor anywhere', () => {
  assert.deepEqual(detectOptions(F.claudeSelectorDescriptions), [
    { n: 1, label: 'Patch parseMonth' },
    { n: 2, label: 'Use the date library' }
  ])
  assert.equal(readSelector(F.claudeSelectorDescriptions)!.cursor, 2)
})

test('permission selector', () => {
  const o = detectOptions(F.claudeSelectorPermission)
  assert.equal(o.length, 3)
  assert.deepEqual(o[0], { n: 1, label: 'Yes' })
  assert.match(o[1]!.label, /^Yes, and don't ask again/)
  assert.match(o[2]!.label, /^No, and tell Claude/)
})

test('no selector: plain list, finished turn, working, answered selector, Codex approval has its own cursor', () => {
  assert.deepEqual(detectOptions(F.claudePlainList), [], 'a numbered list in the answer is not a selector')
  assert.deepEqual(detectOptions(F.claudeDone(9)), [])
  assert.deepEqual(detectOptions(F.claudeWorking(3, '1k')), [])
  assert.deepEqual(detectOptions(F.claudeSelectorAnswered), [], 'the agent moved on')
  assert.deepEqual(detectOptions([]), [])
  assert.equal(detectOptions(F.codexApproval).length, 3, 'Codex approval: › cursor')
})

test('labels are clean and bounded, at most 9 options, ANSI removed', () => {
  const lines = [
    '\u001b[36m❯ 1. \u001b[1mYes\u001b[0m',
    ...Array.from({ length: 11 }, (_, i) => `  ${i + 2}. ${i === 0 ? 'x'.repeat(500) : 'item'}`),
    'Enter to select · Esc to cancel'
  ]
  const o = detectOptions(lines)
  assert.equal(o.length, 9)
  assert.equal(o[0]!.label, 'Yes')
  assert.equal(o[1]!.label.length, 120)
  assert.ok(o.every((x) => x.n >= 1 && x.n <= 9))
})

test('hostile lines are processed in linear time', () => {
  const t = Date.now()
  detectOptions([' '.repeat(50_000) + '1. ' + 'a'.repeat(50_000), '❯ '.repeat(20_000), '1.'.repeat(30_000), ...Array.from({ length: 500 }, () => '2. x ')])
  assert.ok(Date.now() - t < 1000)
})

test('dev#2608: the free-text row, empty or holding text, with the cursor in it or not', () => {
  const choices = [1, 2, 3, 5]
  for (const [name, lines, cursor, editing] of [
    ['cursor on a choice', F.claudeMultiQuestion, 1, false],
    ['cursor moved into the empty field', F.claudeMultiFreeTextFocused, 4, true],
    ['digits typed into the field (job 347dffb0)', F.claudeMultiFreeTextTyped, 4, true],
    ['cursor out of the field, its text kept', F.claudeMultiTextLeft, 3, false]
  ] as const) {
    const s = readSelector(lines)!
    assert.deepEqual(s.options.map((o) => o.n), choices, name)
    assert.equal(s.freeText, 4, name)
    assert.equal(s.cursor, cursor, name)
    assert.equal(s.editing, editing, name)
  }
  const keys = new Set([F.claudeMultiQuestion, F.claudeMultiFreeTextFocused, F.claudeMultiFreeTextTyped, F.claudeMultiTextLeft].map((l) => readSelector(l)!.key))
  assert.equal(keys.size, 1, 'the same question whatever the cursor or the field hold')
  assert.match([...keys][0]!, /cómo seguimos/)
  const review = readSelector(F.claudeMultiReview)!
  assert.deepEqual(review.options, [{ n: 1, label: 'Submit answers' }, { n: 2, label: 'Cancel' }])
  assert.equal(review.freeText, null)
  assert.notEqual(review.key, [...keys][0])
})

test('dev#2608: a field holding text with no "Chat about this" row is still found while the cursor is in it', () => {
  const lines = ['Pick one', '  1. Red', '  2. Blue', '❯ 3. 1111', '', 'Enter to select · ↑/↓ to navigate · ctrl+g to edit in VS Code · Esc to cancel']
  const s = readSelector(lines)!
  assert.equal(s.editing, true)
  assert.deepEqual(s.options.map((o) => o.n), [1, 2])
})
