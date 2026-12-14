/**
 * Drop whitespace-only reasoning blocks from a model stream.
 *
 * `BlockAssembler` creates a partial block on `block-start`, and `assemble()`
 * turns it into `{ type: 'reasoning', text: '' }`. `blocks()` never drops it, so
 * a provider that opens a thinking block and closes it without a single delta
 * leaves an empty reasoning block at the end of the assembled message.
 *
 * Consumers that read `blocks().at(-1)` assume the last block is the answer.
 * `auto-review` asserts "zero or more reasoning blocks followed by exactly one
 * text block" (`readDecision`), so one empty trailing block makes a correct,
 * byte-perfect decision unusable and the reviewed tool call is refused. On the
 * gateway that closes its stream this way, 48 of 60 reviewed calls failed.
 *
 * This plugin filters the chunk stream itself: while a reasoning block is still
 * whitespace-only it is buffered, and it is dropped when it closes without
 * content. Buffering stops at the first non-whitespace delta, so a normal
 * reasoning block pays one chunk of delay and never a copy.
 *
 * Dropping a block moves the replay envelope out of alignment, and the
 * assembler discards an envelope whose entry count no longer matches the block
 * count — losing every block's replay metadata, not just the dropped one. The
 * terminal `finish` chunk is therefore rewritten to remove the same position.
 *
 * @module @argszero/dsh-empty-reasoning-guard
 */

/** Cordis plugin name used by loader diagnostics. */
export const name = 'empty-reasoning-guard'

/** A block with no non-whitespace character. */
const HAS_CONTENT = /\S/

/** Default for `maxBufferedChars`: how much whitespace is held before giving up. */
const DEFAULT_MAX_BUFFERED = 4096

/** What the loader entry may pass. */
export interface Config {
  /** `drop` removes the block; `report` only counts it; `off` mounts nothing. */
  mode?: 'drop' | 'report' | 'off'
  /** `'*'` for every request, or the request purposes to cover. */
  purposes?: '*' | readonly string[]
  /** Whitespace held for one block before it is kept unconditionally. */
  maxBufferedChars?: number
  /** One log line per dropped block. */
  report?: boolean
}

/** Resolved configuration: every field present and validated. */
export interface Settings {
  readonly mode: 'drop' | 'report' | 'off'
  readonly purposes: '*' | readonly string[]
  readonly maxBufferedChars: number
  readonly report: boolean
}

/** A content block, as far as this plugin reads it. */
export interface BlockLike {
  readonly type: string
  readonly text?: string
}

/** One raw streaming chunk, as far as this plugin reads it. */
export type Chunk =
  | { readonly type: 'block-start'; readonly index: number; readonly blockType: string }
  | { readonly type: 'text-delta'; readonly index: number; readonly text: string }
  | { readonly type: 'reasoning-delta'; readonly index: number; readonly text: string }
  | { readonly type: 'tool-call-delta'; readonly index: number; readonly argumentsDelta: string }
  | { readonly type: 'block-end'; readonly index: number; readonly block: BlockLike }
  | { readonly type: 'usage'; readonly usage: unknown }
  | { readonly type: 'finish'; readonly reason: { readonly kind: string }; readonly replayState?: ReplayLike }

/** Replay metadata carried by the terminal finish chunk. */
export interface ReplayLike {
  readonly response?: unknown
  readonly blocks?: readonly unknown[]
}

/** The request fields this plugin reads. */
export interface RequestLike {
  readonly purpose?: string
}

/** The context surface this plugin needs. */
export interface PluginContext {
  readonly logger: { info(message: string): void; warn(message: string): void }
  on(
    event: string,
    listener: (request: RequestLike, next: () => AsyncIterable<Chunk>) => AsyncIterable<Chunk>,
    options: { readonly prepend: true },
  ): () => void
}

/** How a filter run reports what it did. */
export interface Observer {
  /** One whitespace-only reasoning block was removed, at this block index. */
  onDropped?: (index: number) => void
}

/** The buffered head of a reasoning block that is still whitespace-only. */
interface Pending {
  readonly index: number
  chunks: Chunk[]
  chars: number
  hasContent: boolean
}

/**
 * Validate one positive integer, so a typo fails at load rather than silently
 * disabling the plugin.
 * @param value - the configured value, or undefined for the default.
 * @param fallback - the default used when nothing was configured.
 * @param key - config key named in the failure.
 * @returns the configured value or the fallback.
 */
function positiveInteger(value: number | undefined, fallback: number, key: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`empty-reasoning-guard: \`${key}\` must be a positive integer, got ${String(value)}`)
  }
  return value
}

/**
 * Resolve the purpose list. An empty list would silently disable the plugin on
 * every request, so it fails at load instead.
 * @param value - the configured value, or undefined for the default.
 * @returns `'*'` or a non-empty list of purpose names.
 */
function purposes(value: '*' | readonly string[] | undefined): '*' | readonly string[] {
  if (value === undefined) return ['auto-review']
  if (value === '*') return '*'
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('empty-reasoning-guard: `purposes` must be \'*\' or a non-empty list of purpose names')
  }
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '') {
      throw new Error(`empty-reasoning-guard: \`purposes\` entry must be a non-empty string, got ${String(entry)}`)
    }
  }
  return [...value]
}

/**
 * Resolve configuration, reading an unrecognized mode as `drop` so a typo
 * cannot quietly turn the plugin off.
 * @param config - what the loader entry passed.
 * @returns settings with every field present.
 */
export function normalizeConfig(config: Config = {}): Settings {
  const mode = config.mode === 'report' || config.mode === 'off' ? config.mode : 'drop'
  return {
    mode,
    purposes: purposes(config.purposes),
    maxBufferedChars: positiveInteger(config.maxBufferedChars, DEFAULT_MAX_BUFFERED, 'maxBufferedChars'),
    report: config.report ?? true,
  }
}

/**
 * Whether this request is covered. A request with no purpose is covered only by
 * `'*'`, because a purpose list names purposes rather than their absence.
 * @param request - the request being dispatched.
 * @param settings - resolved configuration.
 * @returns true when this plugin should filter the stream.
 */
export function covers(request: RequestLike, settings: Settings): boolean {
  if (settings.purposes === '*') return true
  const purpose = request.purpose
  return purpose !== undefined && settings.purposes.includes(purpose)
}

/**
 * Whether a block carries any non-whitespace character.
 * @param block - the block to test.
 * @returns true for a block with content.
 */
export function blockHasContent(block: BlockLike | undefined): boolean {
  if (block === undefined || typeof block.text !== 'string') return false
  return HAS_CONTENT.test(block.text)
}

/**
 * Remove the envelope entries that belong to dropped blocks.
 *
 * Entries are positional and align with the adapter's blocks in first-seen
 * order, so the position removed here is the dropped block's position in that
 * order. The assembler discards the whole envelope on a length mismatch, which
 * is why an unaligned rewrite is left alone rather than guessed at.
 * @param chunk - the terminal finish chunk.
 * @param seen - every block index in first-seen order.
 * @param dropped - the indexes this plugin removed.
 * @returns the chunk, with aligned replay metadata when it can be aligned.
 */
export function alignReplay(chunk: Chunk, seen: readonly number[], dropped: readonly number[]): Chunk {
  if (chunk.type !== 'finish') return chunk
  const envelope = chunk.replayState
  if (envelope?.blocks === undefined || dropped.length === 0) return chunk
  if (envelope.blocks.length !== seen.length) return chunk
  const positions = dropped.map(index => seen.indexOf(index)).filter(position => position >= 0)
  if (positions.length === 0) return chunk
  return {
    ...chunk,
    replayState: { ...envelope, blocks: envelope.blocks.filter((_, position) => !positions.includes(position)) },
  }
}

/**
 * The line a deployment log carries when a block is dropped.
 * @param index - the block index that was dropped.
 * @returns one line naming what was dropped and why.
 */
export function formatDropped(index: number): string {
  return `empty-reasoning-guard: dropped an empty reasoning block at index ${index}`
    + ' (a consumer that reads the last block would otherwise see reasoning instead of the answer)'
}

/**
 * Filter one chunk stream.
 *
 * A reasoning block is buffered only until it proves it has content or closes
 * empty, so the cost of holding one is bounded by the leading whitespace of the
 * block and by `maxBufferedChars`. A chunk belonging to another index flushes
 * the buffer first, because emitting out of order would reorder the message.
 * @param source - the downstream chunk stream.
 * @param settings - resolved configuration.
 * @param observer - receives one call per dropped block.
 * @returns the filtered stream.
 */
export async function* filterStream(
  source: AsyncIterable<Chunk>,
  settings: Settings,
  observer: Observer = {},
): AsyncIterable<Chunk> {
  const seen: number[] = []
  const dropped: number[] = []
  let pending: Pending | undefined

  const noteSeen = (index: number): void => {
    if (!seen.includes(index)) seen.push(index)
  }

  function* flush(): Generator<Chunk, void, undefined> {
    const held = pending
    pending = undefined
    if (held === undefined) return
    for (const chunk of held.chunks) yield chunk
  }

  /** Close a held block as empty: drop it in `drop` mode, keep it otherwise. */
  function* settle(held: Pending, index: number): Generator<Chunk, void, undefined> {
    pending = undefined
    if (settings.mode === 'drop') {
      dropped.push(index)
      observer.onDropped?.(index)
      return
    }
    for (const chunk of held.chunks) yield chunk
  }

  for await (const chunk of source) {
    if (chunk.type === 'usage' || chunk.type === 'finish') {
      yield* flush()
      yield chunk.type === 'finish' ? alignReplay(chunk, seen, dropped) : chunk
      continue
    }

    // A chunk for any other block proves the held one is no longer the tail of
    // the stream, so it cannot be dropped without reordering: keep it.
    if (pending !== undefined && pending.index !== chunk.index) yield* flush()

    switch (chunk.type) {
      case 'block-start': {
        noteSeen(chunk.index)
        if (chunk.blockType === 'reasoning') {
          pending = { index: chunk.index, chunks: [chunk], chars: 0, hasContent: false }
          continue
        }
        yield chunk
        continue
      }
      case 'reasoning-delta': {
        const held = pending
        if (held !== undefined && held.index === chunk.index) {
          held.chunks.push(chunk)
          held.chars += chunk.text.length
          if (HAS_CONTENT.test(chunk.text)) {
            held.hasContent = true
            yield* flush()
          } else if (held.chars > settings.maxBufferedChars) {
            // Holding more whitespace than this is worse than keeping the block.
            yield* flush()
          }
          continue
        }
        noteSeen(chunk.index)
        if (HAS_CONTENT.test(chunk.text)) {
          yield chunk
          continue
        }
        // A delta-only protocol: the block exists because of this delta.
        pending = { index: chunk.index, chunks: [chunk], chars: chunk.text.length, hasContent: false }
        continue
      }
      case 'block-end': {
        const held = pending
        if (held === undefined || held.index !== chunk.index) {
          yield chunk
          continue
        }
        held.chunks.push(chunk)
        // No block-type test here: `pending` is only ever created for a reasoning
        // block, by a reasoning `block-start` and by a whitespace `reasoning-delta`
        // above, so a text or tool-call block never reaches this line. Testing the
        // type here as well would be a second guard no stream can exercise while
        // the first one holds.
        const empty = !held.hasContent && !blockHasContent(chunk.block)
        if (empty) {
          yield* settle(held, chunk.index)
          continue
        }
        yield* flush()
        continue
      }
      default: {
        // A text or tool-call chunk for the held index is a shape this plugin
        // does not model: keep everything rather than guess.
        yield* flush()
        yield chunk
        continue
      }
    }
  }

  yield* flush()
}

/**
 * Install the stream filter for as long as this plugin is mounted.
 * @param ctx - the plugin context.
 * @param config - what the loader entry passed.
 */
export function apply(ctx: PluginContext, config: Config = {}): void {
  const settings = normalizeConfig(config)
  if (settings.mode === 'off') return

  ctx.on('llm/stream', (request, next) => {
    if (!covers(request, settings)) return next()
    return filterStream(next(), settings, {
      onDropped: (index) => {
        if (settings.report) ctx.logger.info(formatDropped(index))
      },
    })
  }, { prepend: true })
}
