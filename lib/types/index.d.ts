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
export declare const name = "empty-reasoning-guard";
/** What the loader entry may pass. */
export interface Config {
    /** `drop` removes the block; `report` only counts it; `off` mounts nothing. */
    mode?: 'drop' | 'report' | 'off';
    /** `'*'` for every request, or the request purposes to cover. */
    purposes?: '*' | readonly string[];
    /** Whitespace held for one block before it is kept unconditionally. */
    maxBufferedChars?: number;
    /** One log line per dropped block. */
    report?: boolean;
}
/** Resolved configuration: every field present and validated. */
export interface Settings {
    readonly mode: 'drop' | 'report' | 'off';
    readonly purposes: '*' | readonly string[];
    readonly maxBufferedChars: number;
    readonly report: boolean;
}
/** A content block, as far as this plugin reads it. */
export interface BlockLike {
    readonly type: string;
    readonly text?: string;
}
/** One raw streaming chunk, as far as this plugin reads it. */
export type Chunk = {
    readonly type: 'block-start';
    readonly index: number;
    readonly blockType: string;
} | {
    readonly type: 'text-delta';
    readonly index: number;
    readonly text: string;
} | {
    readonly type: 'reasoning-delta';
    readonly index: number;
    readonly text: string;
} | {
    readonly type: 'tool-call-delta';
    readonly index: number;
    readonly argumentsDelta: string;
} | {
    readonly type: 'block-end';
    readonly index: number;
    readonly block: BlockLike;
} | {
    readonly type: 'usage';
    readonly usage: unknown;
} | {
    readonly type: 'finish';
    readonly reason: {
        readonly kind: string;
    };
    readonly replayState?: ReplayLike;
};
/** Replay metadata carried by the terminal finish chunk. */
export interface ReplayLike {
    readonly response?: unknown;
    readonly blocks?: readonly unknown[];
}
/** The request fields this plugin reads. */
export interface RequestLike {
    readonly purpose?: string;
}
/** The context surface this plugin needs. */
export interface PluginContext {
    readonly logger: {
        info(message: string): void;
        warn(message: string): void;
    };
    on(event: string, listener: (request: RequestLike, next: () => AsyncIterable<Chunk>) => AsyncIterable<Chunk>, options: {
        readonly prepend: true;
    }): () => void;
}
/** How a filter run reports what it did. */
export interface Observer {
    /** One whitespace-only reasoning block was removed, at this block index. */
    onDropped?: (index: number) => void;
}
/**
 * Resolve configuration, reading an unrecognized mode as `drop` so a typo
 * cannot quietly turn the plugin off.
 * @param config - what the loader entry passed.
 * @returns settings with every field present.
 */
export declare function normalizeConfig(config?: Config): Settings;
/**
 * Whether this request is covered. A request with no purpose is covered only by
 * `'*'`, because a purpose list names purposes rather than their absence.
 * @param request - the request being dispatched.
 * @param settings - resolved configuration.
 * @returns true when this plugin should filter the stream.
 */
export declare function covers(request: RequestLike, settings: Settings): boolean;
/**
 * Whether a block carries any non-whitespace character.
 * @param block - the block to test.
 * @returns true for a block with content.
 */
export declare function blockHasContent(block: BlockLike | undefined): boolean;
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
export declare function alignReplay(chunk: Chunk, seen: readonly number[], dropped: readonly number[]): Chunk;
/**
 * The line a deployment log carries when a block is dropped.
 * @param index - the block index that was dropped.
 * @returns one line naming what was dropped and why.
 */
export declare function formatDropped(index: number): string;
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
export declare function filterStream(source: AsyncIterable<Chunk>, settings: Settings, observer?: Observer): AsyncIterable<Chunk>;
/**
 * Install the stream filter for as long as this plugin is mounted.
 * @param ctx - the plugin context.
 * @param config - what the loader entry passed.
 */
export declare function apply(ctx: PluginContext, config?: Config): void;
//# sourceMappingURL=index.d.ts.map