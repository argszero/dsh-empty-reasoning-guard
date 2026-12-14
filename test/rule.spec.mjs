import assert from 'node:assert/strict'
import test from 'node:test'

import {
  alignReplay,
  blockHasContent,
  covers,
  formatDropped,
  name,
  normalizeConfig,
} from '../lib/index.js'

/** Resolved defaults this suite measures against. */
const SETTINGS = normalizeConfig()

test('the plugin exposes what the loader mounts', () => {
  assert.equal(name, 'empty-reasoning-guard')
})

test('defaults cover auto-review and drop, with a bounded buffer', () => {
  assert.equal(SETTINGS.mode, 'drop')
  assert.deepEqual(SETTINGS.purposes, ['auto-review'])
  assert.equal(SETTINGS.maxBufferedChars, 4096)
  assert.equal(SETTINGS.report, true)
})

test('an unrecognized mode reads as drop, not as off', () => {
  assert.equal(normalizeConfig({ mode: 'dorp' }).mode, 'drop')
  assert.equal(normalizeConfig({ mode: 'report' }).mode, 'report')
  assert.equal(normalizeConfig({ mode: 'off' }).mode, 'off')
})

test('a purpose list that could never match fails at load rather than disabling silently', () => {
  assert.deepEqual(normalizeConfig({ purposes: '*' }).purposes, '*')
  assert.deepEqual(normalizeConfig({ purposes: ['auto-review', 'compaction'] }).purposes, ['auto-review', 'compaction'])
  assert.throws(() => normalizeConfig({ purposes: [] }), /purposes/)
  assert.throws(() => normalizeConfig({ purposes: [''] }), /purposes/)
})

test('a non-positive or fractional buffer bound fails at load', () => {
  assert.throws(() => normalizeConfig({ maxBufferedChars: 0 }), /maxBufferedChars/)
  assert.throws(() => normalizeConfig({ maxBufferedChars: 1.5 }), /maxBufferedChars/)
})

test('the default covers auto-review and nothing else', () => {
  assert.equal(covers({ purpose: 'auto-review' }, SETTINGS), true)
  assert.equal(covers({ purpose: 'compaction' }, SETTINGS), false)
  assert.equal(covers({}, SETTINGS), false)
})

test('a wildcard covers every request, including one with no purpose', () => {
  const settings = normalizeConfig({ purposes: '*' })
  assert.equal(covers({ purpose: 'auto-review' }, settings), true)
  assert.equal(covers({ purpose: 'anything' }, settings), true)
  assert.equal(covers({}, settings), true)
})

test('an absent purpose is not a named purpose', () => {
  const settings = normalizeConfig({ purposes: ['auto-review'] })
  assert.equal(covers({}, settings), false)
})

test('a block counts as content only when it has a non-whitespace character', () => {
  assert.equal(blockHasContent({ type: 'reasoning', text: 'thinking' }), true)
  assert.equal(blockHasContent({ type: 'reasoning', text: '' }), false)
  assert.equal(blockHasContent({ type: 'reasoning', text: '  \n\t ' }), false)
  assert.equal(blockHasContent({ type: 'reasoning' }), false)
  assert.equal(blockHasContent(undefined), false)
})

test('the dropped line names the block index and why it matters', () => {
  assert.match(formatDropped(2), /index 2/)
  assert.match(formatDropped(2), /empty reasoning block/)
})

test('a dropped block takes the envelope entry at the same position with it', () => {
  const chunk = {
    type: 'finish',
    reason: { kind: 'stop' },
    replayState: { response: 'r', blocks: ['a', 'b', 'c'] },
  }
  const aligned = alignReplay(chunk, [0, 1, 2], [2])
  assert.deepEqual(aligned.replayState.blocks, ['a', 'b'])
  assert.equal(aligned.replayState.response, 'r')
})

test('an envelope that cannot be aligned is left alone rather than guessed at', () => {
  const chunk = {
    type: 'finish',
    reason: { kind: 'stop' },
    replayState: { response: 'r', blocks: ['a', 'b'] },
  }
  // Three blocks were seen but the adapter recorded two entries: the assembler
  // discards such an envelope anyway, so a partial rewrite would only invent one.
  assert.equal(alignReplay(chunk, [0, 1, 2], [2]).replayState.blocks, chunk.replayState.blocks)
})

test('an envelope is untouched when nothing was dropped', () => {
  const chunk = { type: 'finish', reason: { kind: 'stop' }, replayState: { response: 'r', blocks: ['a'] } }
  assert.equal(alignReplay(chunk, [0], []), chunk)
})

test('a finish with no replay metadata passes through unchanged', () => {
  const chunk = { type: 'finish', reason: { kind: 'stop' } }
  assert.equal(alignReplay(chunk, [0, 1], [1]), chunk)
})

test('only a finish chunk carries replay metadata to align', () => {
  const chunk = { type: 'reasoning-delta', index: 0, text: 'x' }
  assert.equal(alignReplay(chunk, [0], [0]), chunk)
})
