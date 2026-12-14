# @argszero/dsh-empty-reasoning-guard

A reasoning block that carries no text still becomes a block, and `auto-review` refuses every tool call because of it.

## The gap

`BlockAssembler` creates a partial as soon as a block starts (`packages/llm/llm/src/assembler.ts:51-60`), and `assemble()` turns that partial into `{ type: 'reasoning', text: '' }` (`:112`). `blocks()` applies no filter of its own (`:158-160`), so a provider that opens a thinking block and closes it without emitting a single delta leaves an empty reasoning block at the end of the assembled message.

Consumers that read the last block as the answer break on it. `auto-review` is one: `readDecision` requires "zero or more reasoning blocks followed by exactly one text block" (`packages/experimental/auto-review/src/index.ts:665-669`). A gateway that closes its stream with an empty thinking block produced a reviewer failure on **48 of 60** reviewed tool calls, each one a correct, byte-perfect JSON decision thrown away, and each tool body refused.

`interruptedBlocks()` already treats a whitespace-only block as noise (`assembler.ts:177-178`), so the assembler itself has that rule — just not on the normal path.

## What it does

It filters the chunk stream (`llm/stream`, mounted outermost). A reasoning block is buffered while it is still whitespace-only, and dropped when it closes without content. Buffering stops at the first non-whitespace delta, so a real thinking block pays one chunk of delay and never a copy.

Dropping a block has a consequence worth naming: replay metadata is positional. The assembler discards a whole envelope whose entry count no longer matches the block count, which would lose every block's replay metadata rather than one. So the terminal `finish` chunk is rewritten to remove the matching entry, and blocks that survive keep their replay state.

## Install

```sh
dsh plugin add github:argszero/dsh-empty-reasoning-guard#v0.1.0
```

No npm release; the git channel is the distribution channel. Mounted, it starts working at the next model request.

## Configuration

Every key is optional.

| key | default | meaning |
| --- | --- | --- |
| `mode` | `'drop'` | `'drop'` removes the block; `'report'` counts it and changes nothing; `'off'` mounts nothing |
| `purposes` | `['auto-review']` | `'*'` covers every request; a list covers the named request purposes |
| `maxBufferedChars` | `4096` | whitespace held for one block before it is kept unconditionally |
| `report` | `true` | one log line per dropped block |

```yaml
- insert:
    - id: empty-reasoning-guard
      name: '@argszero/dsh-empty-reasoning-guard'
      config:
        purposes: '*'
```

An unrecognized `mode` reads as `drop`, not as `off`: a typo should not silently disable the plugin. An empty `purposes` list, a non-string entry, or a non-positive `maxBufferedChars` throws at load rather than disabling it quietly.

## What it deliberately does not do

- **It does not touch text or tool-call blocks.** An empty text block is a different shape with a different consumer, and dropping it is not this plugin's call.
- **It does not drop a block it is still holding when the stream ends.** An interrupted stream is finalized by `interruptedBlocks()`, which already filters whitespace-only blocks; removing chunks there would change what the user saw.
- **It does not buffer without a bound.** More whitespace than `maxBufferedChars` is kept rather than held, because unbounded buffering in front of a stuck provider is worse than the block.
- **It does not keep a block out of order.** A chunk for another block index flushes the held buffer first; ordering is part of the message.
- **It does not repair a wrong decision.** It removes the block that made a correct decision unreadable.

## Tests

31 cases in `test/rule.spec.mjs` and `test/plugin.spec.mjs`. The suite includes the negative control — the same captured chunk sequence assembled without the filter ends with an empty reasoning block, which is the reported failure — and a replay test asserting the surviving blocks still match the surviving envelope entries.

## Licence

MIT.
