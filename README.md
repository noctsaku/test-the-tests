# Test the Tests

**Coverage says a line ran. This checks whether a test would fail if that line were wrong.**

Test the Tests is zero-config, diff-only mutation testing for plain JavaScript. It deliberately breaks the lines you changed — `>=` becomes `>`, `&&` becomes `||`, `100` becomes `101` — one small break at a time, runs your own test command against each broken copy, and reports every break that **no test noticed**, with the exact line and the kind of test that would catch it.

100% local. Zero dependencies. No account, no network, no config file. Your original files are never modified — mutants run in a temporary copy.

**Live demo (preview the breaks in your browser):** https://noctsaku.github.io/test-the-tests/

## Why not just coverage?

A line can be 100% covered and completely unasserted. Classic example:

```js
if (total >= 100 && isMember) return 20;
```

A test with `discountFor(150, true) === 20` covers that line — but it also passes if the code said `total > 100`, `total >= 101`, or even `total >= 100 || isMember`. Coverage cannot tell you that. Breaking the line on purpose can.

## Why not Stryker?

[Stryker Mutator](https://stryker-mutator.io/) is the full-featured mutation tester for JavaScript/TypeScript, and if you want whole-codebase mutation scores with framework runners, use it. Test the Tests fills a different gap: **no install, no config, no runner plugin — just the lines in your diff and the test command you already have.** It is built for the PR/agent-change moment: "I changed these lines and added tests — do the tests actually guard them?" If you outgrow it, graduate to Stryker.

## Quick start

Requires Node.js 18+ and (for diff scope) git. Nothing to install.

```bash
git clone https://github.com/noctsaku/test-the-tests

# in your project, after making a change (mutates working-tree diff vs HEAD,
# plus untracked source files):
node /path/to/test-the-tests/test-the-tests.mjs .

# mutate only what your branch changed vs main:
node /path/to/test-the-tests/test-the-tests.mjs . --since origin/main

# preview the breaks without running anything:
node /path/to/test-the-tests/test-the-tests.mjs . --list
```

Try it on the bundled weak-tests example:

```bash
node test-the-tests.mjs examples/weak-tests --all
```

The example's happy-path tests catch only 2 of 15 breaks (13.3%) — every boundary break survives, which is exactly the point.

## What it breaks

| Mutator | Example | Catches tests that… |
|---|---|---|
| comparison-boundary | `>=` → `>`, `<` → `<=` | never test the exact boundary value |
| equality-flip | `===` → `!==` | only check truthiness |
| logical-swap | `&&` → `\|\|` | never test one-side-true cases |
| arithmetic-swap | `+` → `-`, `*` → `/`, `%` → `*` | don't assert the exact result |
| boolean-flip | `true` → `false` | never test the opposite branch |
| number-off-by-one | `100` → `101` | don't test at the limit |
| increment-flip | `++` → `--` | don't assert exact counts |
| negation-removal | `!ready` → `ready` | never test the rejected case |

Operators inside strings, comments and template literals are never mutated. Test files themselves are never mutated. A mutant that doesn't parse is reported as invalid/skipped, never counted.

## How a run works

1. **Scope** — changed lines from `git diff` (default: vs `HEAD`, plus untracked files), `--since <ref>`, a `--patch` file, explicit `--files`, or `--all`.
2. **Baseline** — your test command runs once on the unmutated copy. If it already fails, the tool stops (exit 2): survivors would mean nothing.
3. **Mutants** — each break is applied to the temp copy, syntax-checked, and your test command runs again. Failing tests = **killed**. Passing tests = **survived** (a hole). Timeouts count as detected and are shown separately.
4. **Report** — mutation score, every survivor with was/now lines and a concrete suggested test. `--markdown` gives a PR-ready table, `--json` gives machine output.

## Options

```
node test-the-tests.mjs [project-dir] [options]

  --since <ref>        diff against a git ref (e.g. origin/main)
  --patch <file>       take changed lines from a unified-diff patch file
  --files a.js,b.js    mutate these files (all lines)
  --all                mutate every source line
  --list               only list the breaks it would try
  --test-cmd "npm test"  test command (default: node --test)
  --max 50             cap mutants tried (default 50; truncation is reported, never silent)
  --timeout 60         seconds per test run (default 60)
  --min-score 80       exit 1 if the mutation score is below this (CI gate)
  --fail-on-survivor   exit 1 if any break survives
  --json | --markdown  output format
```

Exit codes: `0` gate passed · `1` gate failed · `2` could not run (usage error, no changed lines, or baseline tests already failing).

CI example:

```bash
node test-the-tests.mjs . --since origin/main --min-score 80 --markdown >> "$GITHUB_STEP_SUMMARY"
```

## Honest limits

- **Plain JavaScript only** (`.js`, `.mjs`, `.cjs`). No TypeScript/JSX parsing — for those, use Stryker.
- Token-level mutators, not AST-level: it will not invent mutants inside template literals, and a few mutants may be equivalent (unkillable) in context. Survivors are leads to inspect, not automatic verdicts.
- Each mutant costs one full test-command run. Diff scope and `--max` keep that small; point `--test-cmd` at a fast subset if your suite is slow.
- The temp copy excludes `.git` and symlinks `node_modules` from your project if present. Tests that need git history will fail the baseline — loudly, not silently.
- A 100% score means your tests caught *these* breaks. It is not a promise they catch everything.

## Development

```bash
npm test            # unit + CLI integration tests (node --test)
npm run build-demo  # regenerate index.html with the CLI core embedded
```

The browser demo and the CLI share one core (`generateMutants`, diff parsing, scoring, reports) embedded from `test-the-tests.mjs`, so they cannot drift apart. The demo previews breaks only; running them against your tests is the CLI's job.

## License

MIT © Sakura (noctsaku)
