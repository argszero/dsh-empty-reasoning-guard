"""Red proof for @argszero/dsh-empty-reasoning-guard.

Each arm copies the built plugin into its own scratch directory, applies one
exact string replacement to lib/index.js (asserting the string occurs exactly
once), runs the suite there, and records which test names failed. A0 is the
unmutated control: if A0 is not green the harness itself is wrong and every
other arm is meaningless.
"""
import json
import os
import re
import shutil
import subprocess
import sys

SRC = os.path.dirname(os.path.abspath(__file__))
SCRATCH = os.path.join(SRC, "redarm")
LIB = os.path.join("lib", "index.js")

# (arm, behaviour the arm is meant to neuter, old, new)
ARMS = [
    ("A0-control", "nothing — the unmutated build", None, None),

    ("A1-off-mounts-nothing",
     "mode off mounts nothing at all",
     "    if (settings.mode === 'off')\n        return;",
     "    if (false)\n        return;"),

    ("A2-outermost",
     "the listener is registered on the model stream, and outermost",
     "    }, { prepend: true });",
     "    }, {});"),

    ("A3-drop-empty-trailing",
     "an empty trailing reasoning block never reaches the consumer",
     "                if (empty) {",
     "                if (false) {"),

    ("A4-report-mode",
     "report mode keeps the block and only says so",
     "        if (settings.mode === 'drop') {",
     "        if (settings.mode !== 'off') {"),

    ("A5-buffer-bound",
     "a block whose whitespace exceeds the buffer bound is kept",
     "                    else if (held.chars > settings.maxBufferedChars) {",
     "                    else if (false) {"),

    ("A6-replay-alignment",
     "a dropped block takes the envelope entry at the same position with it",
     "    const positions = dropped.map(index => seen.indexOf(index)).filter(position => position >= 0);",
     "    const positions = [];"),

    ("A7-unalignable-envelope",
     "an envelope that cannot be aligned is left alone rather than guessed at",
     "    if (envelope.blocks.length !== seen.length)\n        return chunk;\n",
     ""),

    ("A8-ordering",
     "another block starting flushes the held one instead of reordering",
     "        if (pending !== undefined && pending.index !== chunk.index)\n            yield* flush();",
     "        ;"),

    ("A9-open-at-end-kept",
     "a block still open when the stream ends is kept rather than dropped",
     "    }\n    yield* flush();\n}\n/**\n * Install the stream filter",
     "    }\n    pending = undefined;\n}\n/**\n * Install the stream filter"),

    ("A10-covers",
     "a request outside the covered purposes streams untouched",
     "    const purpose = request.purpose;\n    return purpose !== undefined && settings.purposes.includes(purpose);",
     "    return true;"),

    ("A11-dropped-index",
     "a dropped block is reported once, with its own index",
     "            observer.onDropped?.(index);",
     "            observer.onDropped?.(0);"),

    ("A12-usage-order",
     "usage still reaches the consumer, before the finish",
     "            yield* flush();\n            yield chunk.type === 'finish' ? alignReplay(chunk, seen, dropped) : chunk;",
     "            yield chunk.type === 'finish' ? alignReplay(chunk, seen, dropped) : chunk;\n            yield* flush();"),

    ("A13-block-has-content",
     "a block counts as content only when it has a non-whitespace character",
     "    return HAS_CONTENT.test(block.text);",
     "    return true;"),

    ("A14-text-not-a-candidate",
     "a text block is never a candidate, even when empty",
     "                if (chunk.blockType === 'reasoning') {",
     "                if (true) {"),

    ("A15-delta-content-flush",
     "buffering stops at the first non-whitespace delta and loses nothing",
     "                    if (HAS_CONTENT.test(chunk.text)) {\n                        held.hasContent = true;\n                        yield* flush();\n                    }",
     "                    if (HAS_CONTENT.test(chunk.text)) {\n                        held.hasContent = true;\n                    }"),
]


def build_tree(arm, old, new):
    """Copy the built plugin into a fresh scratch dir and apply one mutation."""
    root = os.path.join(SCRATCH, arm)
    if os.path.exists(root):
        shutil.rmtree(root)
    os.makedirs(root)
    shutil.copytree(os.path.join(SRC, "lib"), os.path.join(root, "lib"))
    shutil.copytree(os.path.join(SRC, "test"), os.path.join(root, "test"))
    shutil.copy2(os.path.join(SRC, "package.json"), os.path.join(root, "package.json"))
    if old is None:
        return root
    path = os.path.join(root, LIB)
    with open(path, encoding="utf-8") as handle:
        source = handle.read()
    occurrences = source.count(old)
    if occurrences != 1:
        raise SystemExit(f"{arm}: pattern occurs {occurrences} times, expected exactly 1")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(source.replace(old, new))
    return root


def run(root):
    """Run the suite in one scratch tree and read its verdict."""
    env = dict(os.environ)
    env["PATH"] = "/Users/argszero/.asdf/installs/nodejs/26.5.0/bin:" + env["PATH"]
    proc = subprocess.run(
        ["node", "--test", "test/rule.spec.mjs", "test/plugin.spec.mjs"],
        cwd=root, capture_output=True, text=True, env=env,
    )
    out = proc.stdout + proc.stderr
    counts = {}
    for key in ("tests", "pass", "fail"):
        match = re.search(rf"^\u2139 {key} (\d+)$", out, re.MULTILINE)
        counts[key] = int(match.group(1)) if match else -1
    failed = []
    seen = set()
    for line in out.splitlines():
        match = re.match(r"^\u2716 (.+?) \(\d", line)
        if match and match.group(1) not in seen:
            seen.add(match.group(1))
            failed.append(match.group(1))
    if not counts or counts.get("tests", -1) < 0:
        raise SystemExit(f"could not read a verdict from:\n{out[-4000:]}")
    return counts, failed, out


def main():
    os.makedirs(SCRATCH, exist_ok=True)
    report = []
    for arm, behaviour, old, new in ARMS:
        root = build_tree(arm, old, new)
        counts, failed, out = run(root)
        report.append({
            "arm": arm, "behaviour": behaviour, "counts": counts, "failed": failed,
        })
        print(f"\n{'=' * 78}\n{arm}  —  {behaviour}")
        print(f"  tests={counts['tests']} pass={counts['pass']} fail={counts['fail']}")
        for name in failed:
            print(f"  RED: {name}")
        if counts["fail"] == 0:
            print("  ** 0 RED — this arm did not reach the behaviour it claims **")
        with open(os.path.join(SCRATCH, arm + ".log"), "w", encoding="utf-8") as handle:
            handle.write(out)
    control = report[0]
    print(f"\n{'=' * 78}\nSUMMARY")
    print(f"control A0: {control['counts']['pass']}/{control['counts']['tests']} pass, "
          f"{control['counts']['fail']} fail")
    zero = [row["arm"] for row in report[1:] if row["counts"]["fail"] == 0]
    total_red = sum(len(row["failed"]) for row in report[1:])
    for row in report[1:]:
        print(f"  {row['arm']:<28} red={len(row['failed']):<3} "
              f"fail={row['counts']['fail']:<3} {row['behaviour']}")
    print(f"arms with zero red: {zero or 'none'}")
    print(f"named failures across arms: {total_red}")
    with open(os.path.join(SCRATCH, "report.json"), "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2)
    if control["counts"]["fail"] != 0:
        sys.exit("control arm is not green — the harness is wrong")
    if zero:
        sys.exit("an arm produced no failure for the behaviour it claims")


if __name__ == "__main__":
    main()
