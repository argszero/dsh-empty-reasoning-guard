import assert from 'node:assert/strict'
import test from 'node:test'

import { apply, filterStream, normalizeConfig } from '../lib/index.js'

/**
 * Assemble chunks into content blocks, mirroring the rule this plugin exists to
 * satisfy: `packages/llm/llm/src/assembler.ts:49-121` — `block-start` creates a
 * partial, deltas accumulate text, `block-end` freezes the block, and an open
 * partial assembles from its accumulated deltas. `blocks()` applies no filter
 * of its own (`:158-160`), which is why an empty block survives.
 * @param chunks - the chunks a consumer receives.
 * @returns one block per block index, in first-seen order.
 */
function assemble(chunks) {
  const partials = new Map()
  const order = []
  for (const chunk of chunks) {
    if (chunk.type === 'block-start') {
      if (!partials.has(chunk.index)) {
        order.push(chunk.index)
        partials.set(chunk.index, { type: chunk.blockType, text: '', block: undefined })
      }
      continue
    }
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      const key = chunk.type === 'text-delta' ? 'text' : 'reasoning'
      const partial = partials.get(chunk.index) ?? (order.push(chunk.index), partials.set(chunk.index, { type: key, text: '', block: undefined }), partials.get(chunk.index))
      if (partial.block === undefined) partial.text += chunk.text
      continue
    }
    if (chunk.type === 'block-end') {
      const partial = partials.get(chunk.index)
      if (partial !== undefined && partial.block === undefined) partial.block = chunk.block
    }
  }
  return order.map((index) => {
    const partial = partials.get(index)
    return partial.block ?? { type: partial.type, text: partial.text }
  })
}

/** A chunk stream from a fixed list. */
async function* streamOf(chunks) {
  for (const chunk of chunks) yield chunk
}

/** Collect a filtered stream. */
async function collect(source, settings, observer) {
  const out = []
  for await (const chunk of source) out.push(chunk)
  return observer === undefined ? out : out
}

/** Run the filter over a fixed chunk list. */
async function filter(chunks, config = {}, observer = undefined) {
  const settings = normalizeConfig(config)
  const out = []
  for await (const chunk of filterStream(streamOf(chunks), settings, observer)) out.push(chunk)
  return out
}

/** The stream the report captured: reasoning, the decision, then an empty reasoning block. */
const REPORTED = [
  { type: 'block-start', index: 0, blockType: 'reasoning' },
  { type: 'reasoning-delta', index: 0, text: 'The pending call is a read-only echo. Low risk, allow.' },
  { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'The pending call is a read-only echo. Low risk, allow.' } },
  { type: 'block-start', index: 1, blockType: 'text' },
  { type: 'text-delta', index: 1, text: '{"risk":"low","decision":"allow"}' },
  { type: 'block-end', index: 1, block: { type: 'text', text: '{"risk":"low","decision":"allow"}' } },
  { type: 'block-start', index: 2, blockType: 'reasoning' },
  { type: 'block-end', index: 2, block: { type: 'reasoning', text: '' } },
  { type: 'finish', reason: { kind: 'stop' } },
]

/** A context that records listeners, their options, and log lines. */
function makeContext() {
  const listeners = []
  const info = []
  return {
    ctx: {
      logger: { info: (message) => info.push(message), warn: (message) => info.push(message) },
      on: (event, listener, options) => {
        listeners.push({ event, listener, options })
        return () => {}
      },
    },
    listeners,
    info,
  }
}

test('the listener is registered on the model stream, and outermost', () => {
  const harness = makeContext()
  apply(harness.ctx, {})
  assert.equal(harness.listeners.length, 1)
  assert.equal(harness.listeners[0].event, 'llm/stream')
  assert.equal(harness.listeners[0].options.prepend, true)
})

test('mode off mounts nothing at all', () => {
  const harness = makeContext()
  apply(harness.ctx, { mode: 'off' })
  assert.equal(harness.listeners.length, 0)
})

test('the empty trailing reasoning block never reaches the consumer', async () => {
  const out = await filter(REPORTED)
  assert.equal(out.some(chunk => chunk.index === 2), false)
  assert.equal(out.length, REPORTED.length - 2)
  assert.deepEqual(out.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('what the consumer assembles ends with the decision, not thinking', async () => {
  const out = await filter(REPORTED)
  const blocks = assemble(out)
  assert.deepEqual(blocks.map(block => block.type), ['reasoning', 'text'])
  assert.equal(blocks.at(-1).text, '{"risk":"low","decision":"allow"}')
})

test('the same stream unfiltered assembles to an empty reasoning block at the end', async () => {
  // The negative control: without this plugin the reported shape check fails.
  const blocks = assemble(REPORTED)
  assert.deepEqual(blocks.map(block => block.type), ['reasoning', 'text', 'reasoning'])
  assert.equal(blocks.at(-1).text, '')
})

test('a reasoning block with content passes through unchanged', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'thinking' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  assert.deepEqual(await filter(chunks), chunks)
})

test('buffering stops at the first non-whitespace delta and loses nothing', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '\n\n' },
    { type: 'reasoning-delta', index: 0, text: 'real thought' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '\n\nreal thought' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  // Holding is worth it only while the block could still turn out empty: once a
  // non-whitespace delta arrives the block is kept, so its chunks must already be
  // with the consumer. Comparing the collected output cannot see that — a flush
  // deferred to `block-end` emits the same chunks in the same order — so the
  // source records what the consumer held before each pull.
  const heldBeforePull = []
  const out = []
  async function* source() {
    for (const chunk of chunks) {
      heldBeforePull.push(out.length)
      yield chunk
    }
  }
  for await (const chunk of filterStream(source(), normalizeConfig())) out.push(chunk)
  assert.deepEqual(out, chunks)
  assert.equal(heldBeforePull[3], 3, 'the kept block reaches the consumer before block-end is pulled')
})

test('a text block is never a candidate, even when empty', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  assert.deepEqual(await filter(chunks), chunks)
})

test('a tool-call block is never a candidate', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, argumentsDelta: '{}' },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c', name: 'n', arguments: '{}' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  assert.deepEqual(await filter(chunks), chunks)
})

test('a block that closes with whitespace-only text is dropped', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '   \n ' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '   \n ' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await filter(chunks)
  assert.deepEqual(out, [{ type: 'finish', reason: { kind: 'stop' } }])
})

test('a delta-only empty reasoning block is dropped too', async () => {
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: '  ' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '  ' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  assert.deepEqual(await filter(chunks), [{ type: 'finish', reason: { kind: 'stop' } }])
})

test('a block still open when the stream ends is kept rather than dropped', async () => {
  // An interrupted stream must not lose an open block: interruptedBlocks() is
  // what finalizes it, and a missing chunk would change what the user saw.
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '  ' },
  ]
  assert.deepEqual(await filter(chunks), chunks)
})

test('a block whose whitespace exceeds the buffer bound is kept', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: ' '.repeat(40) },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: ' '.repeat(40) } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  assert.deepEqual(await filter(chunks, { maxBufferedChars: 8 }), chunks)
})

test('another block starting flushes the held one instead of reordering', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: 'answer' },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'answer' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await filter(chunks)
  assert.deepEqual(out.map(chunk => `${chunk.type}:${chunk.index}`), [
    'block-start:0', 'block-start:1', 'text-delta:1', 'block-end:1', 'finish:undefined',
  ])
})

test('report mode keeps the block and only says so', async () => {
  const seen = []
  const out = await filter(REPORTED, { mode: 'report' }, { onDropped: index => seen.push(index) })
  assert.equal(out.length, REPORTED.length)
  assert.deepEqual(assemble(out).map(block => block.type), ['reasoning', 'text', 'reasoning'])
})

test('a dropped block is reported once, with its own index', async () => {
  const seen = []
  await filter(REPORTED, {}, { onDropped: index => seen.push(index) })
  assert.deepEqual(seen, [2])
})

test('the replay envelope stays aligned with the blocks that survive', async () => {
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'thinking' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: 'answer' },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'answer' } },
    { type: 'block-start', index: 2, blockType: 'reasoning' },
    { type: 'block-end', index: 2, block: { type: 'reasoning', text: '' } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: { response: 'r', blocks: ['s0', 's1', 's2'] } },
  ]
  const out = await filter(chunks)
  const finish = out.at(-1)
  assert.deepEqual(finish.replayState.blocks, ['s0', 's1'])
  // Two blocks survive and two entries remain, so the envelope still applies.
  assert.equal(assemble(out).length, finish.replayState.blocks.length)
})

test('usage still reaches the consumer, before the finish', async () => {
  // Two properties in one stream: the dropped block leaves no trace, and a block
  // still held when `usage` arrives is flushed there, so its chunks keep their
  // place ahead of the usage rather than being appended after it.
  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '' } },
    { type: 'block-start', index: 1, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 1, text: '  ' },
    { type: 'usage', usage: { inputTokens: 1 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const out = await filter(chunks)
  assert.deepEqual(
    out.map(chunk => `${chunk.type}:${chunk.index ?? ''}`),
    ['block-start:1', 'reasoning-delta:1', 'usage:', 'finish:'],
  )
})

test('a request outside the covered purposes streams untouched', async () => {
  const harness = makeContext()
  apply(harness.ctx, {})
  const { listener } = harness.listeners[0]
  const upstream = REPORTED
  const out = []
  for await (const chunk of listener({ purpose: 'compaction' }, () => streamOf(upstream))) out.push(chunk)
  assert.deepEqual(out, upstream)
})

test('a covered request is filtered and the drop is logged', async () => {
  const harness = makeContext()
  apply(harness.ctx, {})
  const { listener } = harness.listeners[0]
  const out = []
  for await (const chunk of listener({ purpose: 'auto-review' }, () => streamOf(REPORTED))) out.push(chunk)
  assert.equal(out.some(chunk => chunk.index === 2), false)
  assert.equal(harness.info.length, 1)
  assert.match(harness.info[0], /dropped an empty reasoning block at index 2/)
})

test('reporting off keeps the behaviour and drops the log line', async () => {
  const harness = makeContext()
  apply(harness.ctx, { report: false })
  const { listener } = harness.listeners[0]
  const out = []
  for await (const chunk of listener({ purpose: 'auto-review' }, () => streamOf(REPORTED))) out.push(chunk)
  assert.equal(out.some(chunk => chunk.index === 2), false)
  assert.equal(harness.info.length, 0)
})

test('a downstream throw is passed on rather than swallowed', async () => {
  const settings = normalizeConfig()
  async function* broken() {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    throw new Error('adapter exploded')
  }
  await assert.rejects(async () => {
    for await (const chunk of filterStream(broken(), settings)) void chunk
  }, /adapter exploded/)
})
