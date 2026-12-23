#!/usr/bin/env node
// Test the Tests — zero-config, diff-only mutation testing for plain
// JavaScript. Coverage says a line ran; this checks whether a test would
// actually fail if that line were wrong. It deliberately breaks the lines
// you changed (one small break at a time), runs your own test command
// against each broken copy, and reports every break no test noticed.
//
// 100% local, zero dependencies, no account, no network. Your original
// files are never modified: mutants run in a temporary copy.
//
// Usage:
//   node test-the-tests.mjs [project-dir]              # mutate working-tree diff vs HEAD
//   node test-the-tests.mjs . --since origin/main      # mutate diff vs a ref
//   node test-the-tests.mjs . --patch change.patch     # mutate lines from a patch file
//   node test-the-tests.mjs . --all                    # mutate every source line
//   node test-the-tests.mjs . --list                   # only list the breaks it would try
// Options:
//   --test-cmd "npm test"   test command to run (default: node --test)
//   --max 50                cap on mutants tried (default 50; truncation is reported)
//   --timeout 60            seconds per test run (default 60)
//   --min-score 80          exit 1 when the mutation score is below this
//   --fail-on-survivor      exit 1 when any break survives
//   --json | --markdown     machine / PR-ready output
//
// Exit codes: 0 = gate passed, 1 = gate failed, 2 = could not run
// (usage error, no changed lines, or the unmutated tests already fail).

// === TEST THE TESTS CORE START ===

// Replace string/comment/template-literal contents with spaces, preserving
// length and line breaks, so operators inside them are never mutated.
// Template literals are masked whole (including ${...}) — conservative on
// purpose: a missed mutant is better than a broken one.
function maskStringsAndComments(source) {
  const src = String(source);
  const out = src.split("");
  const blank = (i) => { if (out[i] !== "\n") out[i] = " "; };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1] || "";
    if (c === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") blank(i++);
    } else if (c === "/" && next === "*") {
      blank(i++); blank(i++);
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) blank(i++);
      if (i < src.length) { blank(i++); blank(i++); }
    } else if (c === "'" || c === '"' || c === "`") {
      const quote = c;
      blank(i++);
      while (i < src.length) {
        if (src[i] === "\\") { blank(i++); if (i < src.length) blank(i++); continue; }
        if (src[i] === quote) { blank(i++); break; }
        if (quote !== "`" && src[i] === "\n") break; // unterminated — stop masking
        blank(i++);
      }
    } else {
      i++;
    }
  }
  return out.join("");
}

const MUTATOR_HINTS = {
  "comparison-boundary": "Add a test exactly on the boundary value (equal to the limit), not just clearly above/below it.",
  "comparison-flip": "Add tests on both sides of this comparison and assert the different outcomes.",
  "equality-flip": "Assert the exact expected value here — a test that only checks truthiness will not catch this.",
  "arithmetic-swap": "Assert the exact numeric result of this calculation, not just that it is a number / positive.",
  "logical-swap": "Add a case where only one side of this condition is true, and assert the outcome.",
  "boolean-flip": "Add a test for the opposite branch of this flag/condition.",
  "number-off-by-one": "Add a test at this exact limit/count (and one past it) so an off-by-one fails.",
  "increment-flip": "Assert the exact count after this step, including after more than one iteration.",
  "negation-removal": "Add a test for the negated case — the input this `!` is meant to reject/handle.",
};

const TOKEN_RE = /===|!==|>=|<=|==|!=|&&|\|\||\+\+|--|=>|\*\*|\+|-|\*|%|>|<|!|\btrue\b|\bfalse\b|\b\d+(?:\.\d+)?\b/g;

function mutationFor(token, lineText, indexInLine) {
  switch (token) {
    case ">=": return { mutator: "comparison-boundary", replacement: ">" };
    case "<=": return { mutator: "comparison-boundary", replacement: "<" };
    case ">": return { mutator: "comparison-boundary", replacement: ">=" };
    case "<": return { mutator: "comparison-boundary", replacement: "<=" };
    case "===": return { mutator: "equality-flip", replacement: "!==" };
    case "!==": return { mutator: "equality-flip", replacement: "===" };
    case "==": return { mutator: "equality-flip", replacement: "!=" };
    case "!=": return { mutator: "equality-flip", replacement: "==" };
    case "&&": return { mutator: "logical-swap", replacement: "||" };
    case "||": return { mutator: "logical-swap", replacement: "&&" };
    case "++": return { mutator: "increment-flip", replacement: "--" };
    case "--": return { mutator: "increment-flip", replacement: "++" };
    case "+": return { mutator: "arithmetic-swap", replacement: "-" };
    case "-": return { mutator: "arithmetic-swap", replacement: "+" };
    case "*":
      // Not multiplication in imports / generators — mutating it only
      // produces invalid code, so skip instead of wasting a test run.
      if (/^\s*import\b/.test(lineText) || /function\s*\*/.test(lineText) || /yield\s*\*/.test(lineText)) return null;
      return { mutator: "arithmetic-swap", replacement: "/" };
    case "**": return { mutator: "arithmetic-swap", replacement: "*" };
    case "%": return { mutator: "arithmetic-swap", replacement: "*" };
    case "!": return { mutator: "negation-removal", replacement: "" };
    case "true": return { mutator: "boolean-flip", replacement: "false" };
    case "false": return { mutator: "boolean-flip", replacement: "true" };
    case "=>": return null;
    default: {
      if (/^\d/.test(token)) {
        // Skip hex/binary/octal fragments (0x10, 0b101) and numbers glued
        // to identifiers — mutating a fragment makes invalid code.
        const before = lineText[indexInLine - 1] || "";
        const after = lineText[indexInLine + token.length] || "";
        if (/[0-9A-Za-z_$]/.test(before) || /[A-Za-z_$]/.test(after)) return null;
        const value = Number(token);
        const bumped = Number.isInteger(value) ? String(value + 1) : String(Math.round((value + 1) * 1e10) / 1e10);
        return { mutator: "number-off-by-one", replacement: bumped };
      }
      return null;
    }
  }
}

// Generate mutants for one file. `lines` is a Set of 1-based line numbers
// to mutate (the changed lines), or null for every line.
function generateMutants(source, { file = "input.js", lines = null } = {}) {
  const src = String(source);
  const masked = maskStringsAndComments(src);
  const srcLines = src.split("\n");
  const maskedLines = masked.split("\n");
  const mutants = [];
  let offset = 0;
  for (let ln = 0; ln < maskedLines.length; ln++) {
    const lineNo = ln + 1;
    const maskedLine = maskedLines[ln];
    if ((!lines || lines.has(lineNo)) && !/^\s*import\b/.test(maskedLine)) {
      TOKEN_RE.lastIndex = 0;
      let m;
      while ((m = TOKEN_RE.exec(maskedLine)) !== null) {
        const token = m[0];
        const found = mutationFor(token, maskedLine, m.index);
        if (!found) continue;
        const originalLine = srcLines[ln];
        mutants.push({
          id: `${file}:${lineNo}:${m.index + 1}:${found.mutator}`,
          file,
          line: lineNo,
          column: m.index + 1,
          mutator: found.mutator,
          original: token,
          replacement: found.replacement,
          start: offset + m.index,
          end: offset + m.index + token.length,
          lineText: originalLine.trim(),
          mutatedLineText: (originalLine.slice(0, m.index) + found.replacement + originalLine.slice(m.index + token.length)).trim(),
          hint: MUTATOR_HINTS[found.mutator],
        });
      }
    }
    offset += maskedLine.length + 1;
  }
  return mutants;
}

function applyMutant(source, mutant) {
  const src = String(source);
  return src.slice(0, mutant.start) + mutant.replacement + src.slice(mutant.end);
}

// Parse a unified diff into Map<file, Set<addedLineNumbersInNewFile>>.
function parseUnifiedDiff(patchText) {
  const changed = new Map();
  let currentFile = null;
  let newLine = null;
  for (const raw of String(patchText).split("\n")) {
    if (raw.startsWith("+++ ")) {
      let p = raw.slice(4).split("\t")[0].trim();
      if (p === "/dev/null") { currentFile = null; continue; }
      if (p.startsWith("b/")) p = p.slice(2);
      currentFile = p;
      if (!changed.has(currentFile)) changed.set(currentFile, new Set());
      continue;
    }
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { newLine = Number(hunk[1]); continue; }
    if (currentFile === null || newLine === null) continue;
    if (raw.startsWith("+")) {
      changed.get(currentFile).add(newLine);
      newLine++;
    } else if (raw.startsWith("-") || raw.startsWith("\\")) {
      // removed line / "no newline" marker: new-file counter does not move
    } else {
      newLine++; // context line
    }
  }
  // Drop files with no added lines (pure deletions have nothing to mutate).
  for (const [f, set] of changed) if (set.size === 0) changed.delete(f);
  return changed;
}

function summarizeResults(results) {
  const counts = { killed: 0, survived: 0, timeout: 0, invalid: 0, total: results.length };
  for (const r of results) if (counts[r.status] !== undefined) counts[r.status]++;
  const detected = counts.killed + counts.timeout;
  const valid = detected + counts.survived;
  const score = valid === 0 ? null : Math.round((detected / valid) * 1000) / 10;
  let verdict;
  if (valid === 0) verdict = "NOTHING TO JUDGE";
  else if (counts.survived === 0) verdict = "TESTS CAUGHT EVERY BREAK";
  else if (score >= 80) verdict = "MOSTLY GUARDED — HOLES FOUND";
  else if (score >= 50) verdict = "HOLES FOUND";
  else verdict = "TESTS BARELY NOTICE BREAKS";
  return { ...counts, detected, valid, score, verdict };
}

function describeMutant(m) {
  const shown = m.replacement === "" ? "(removed)" : m.replacement;
  return `${m.file}:${m.line}  ${m.original} → ${shown}  [${m.mutator}]`;
}

function formatReport(result) {
  const s = result.summary;
  const lines = [];
  lines.push(`Test the Tests — ${s.verdict}`);
  lines.push(`Scope: ${result.scope}`);
  lines.push(`Mutants: ${s.valid} valid (${s.killed} killed, ${s.survived} survived, ${s.timeout} timed out, ${s.invalid} invalid/skipped)` +
    (result.truncated ? ` · ${result.truncated} more not tried (--max cap)` : ""));
  lines.push(s.score === null ? "Mutation score: n/a (no valid mutants)" : `Mutation score: ${s.score}% of breaks were caught by a failing test`);
  lines.push("");
  const survivors = result.results.filter((r) => r.status === "survived");
  if (survivors.length === 0 && s.valid > 0) {
    lines.push("Every break tried made a test fail. (That covers these breaks only — it is not a promise the tests catch everything.)");
  }
  for (const m of survivors) {
    lines.push(`SURVIVED  ${describeMutant(m)}`);
    lines.push(`  was: ${m.lineText}`);
    lines.push(`  now: ${m.mutatedLineText}`);
    lines.push(`  No test noticed. ${m.hint}`);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

function formatMarkdown(result) {
  const s = result.summary;
  const survivors = result.results.filter((r) => r.status === "survived");
  const lines = [];
  lines.push(`## Test the Tests — ${s.verdict}`);
  lines.push("");
  lines.push(`Mutation score **${s.score === null ? "n/a" : s.score + "%"}** (${s.killed} killed, ${s.survived} survived, ${s.timeout} timed out) · scope: ${result.scope}` +
    (result.truncated ? ` · ${result.truncated} mutants not tried (--max cap)` : ""));
  if (survivors.length) {
    lines.push("");
    lines.push("Breaks no test noticed:");
    lines.push("");
    lines.push("| Location | Break | Suggested test |");
    lines.push("|---|---|---|");
    for (const m of survivors) {
      const shown = m.replacement === "" ? "(removed)" : m.replacement;
      lines.push(`| \`${m.file}:${m.line}\` | \`${m.original} → ${shown}\` | ${m.hint} |`);
    }
  } else if (s.valid > 0) {
    lines.push("");
    lines.push("Every break tried made a test fail.");
  }
  return lines.join("\n");
}

// Sample used by the browser demo: a discount function whose typical weak
// tests (one happy-path case) would miss the boundary break.
function sampleCode() {
  return [
    "export function discountFor(total, isMember) {",
    "  if (total >= 100 && isMember) return 20;",
    "  if (total >= 100) return 10;",
    "  if (total >= 50) return 5;",
    "  return 0;",
    "}",
    "",
    "export function shippingFor(weightKg) {",
    "  return weightKg * 40 + 30;",
    "}",
  ].join("\n");
}
// === TEST THE TESTS CORE END ===

export { maskStringsAndComments, generateMutants, applyMutant, parseUnifiedDiff, summarizeResults, formatReport, formatMarkdown, sampleCode };

// --- CLI (Node only; the browser demo uses the core above) ---
const isNodeMain = typeof process !== "undefined" && process.argv?.[1] &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isNodeMain) {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { spawnSync } = await import("node:child_process");

  const args = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = args.indexOf(name);
    return i !== -1 && args[i + 1] !== undefined ? args[i + 1] : fallback;
  };
  const flag = (name) => args.includes(name);
  const VALUE_OPTS = new Set(["--since", "--patch", "--files", "--test-cmd", "--max", "--timeout", "--min-score"]);
  const positional = args.filter((a, i) => !a.startsWith("--") && !VALUE_OPTS.has(args[i - 1]));
  const dir = path.resolve(positional[0] || ".");
  const testCmd = opt("--test-cmd", "node --test");
  const maxMutants = Math.max(1, Number(opt("--max", "50")) || 50);
  const timeoutMs = Math.max(1, Number(opt("--timeout", "60")) || 60) * 1000;
  const minScore = opt("--min-score", null) === null ? null : Number(opt("--min-score", "0"));

  const fail = (msg) => { console.error(`test-the-tests: ${msg}`); process.exit(2); };
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) fail(`not a directory: ${dir}`);

  const SOURCE_RE = /\.(js|mjs|cjs)$/;
  const isTestFile = (p) => /(^|\/)(test|tests|__tests__|spec)\//.test(p) || /\.(test|spec)\.[cm]?js$/.test(p) || /(^|\/)test-[^/]+\.[cm]?js$/.test(p);
  const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", "out", "vendor"]);

  const listSourceFiles = () => {
    const found = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(d, e.name)); continue; }
        const rel = path.relative(dir, path.join(d, e.name)).split(path.sep).join("/");
        if (SOURCE_RE.test(e.name) && !e.name.endsWith(".min.js") && !isTestFile(rel)) found.push(rel);
      }
    };
    walk(dir);
    return found.sort();
  };

  const git = (gitArgs) => spawnSync("git", ["-C", dir, ...gitArgs], { encoding: "utf8", timeout: 30000 });

  // Decide scope: which files, and which lines in each (null = all lines).
  let scopeLabel;
  let fileLines; // Map<relFile, Set<line>|null>
  if (flag("--all")) {
    scopeLabel = "all source lines (--all)";
    fileLines = new Map(listSourceFiles().map((f) => [f, null]));
  } else if (opt("--files", null)) {
    const files = opt("--files", "").split(",").map((s) => s.trim()).filter(Boolean);
    scopeLabel = `files: ${files.join(", ")}`;
    fileLines = new Map(files.map((f) => [f, null]));
  } else {
    let patchText;
    if (opt("--patch", null)) {
      const patchPath = path.resolve(opt("--patch", ""));
      if (!fs.existsSync(patchPath)) fail(`patch file not found: ${patchPath}`);
      patchText = fs.readFileSync(patchPath, "utf8");
      scopeLabel = `changed lines from patch ${path.basename(patchPath)}`;
    } else {
      const since = opt("--since", "HEAD");
      const diff = git(["diff", "-U0", since, "--", "."]);
      if (diff.status !== 0) {
        fail(`git diff against ${since} failed — is this a git repo with that ref? ` +
          `Use --all, --files, or --patch instead.\n${(diff.stderr || "").trim().slice(0, 300)}`);
      }
      patchText = diff.stdout;
      scopeLabel = since === "HEAD" ? "working-tree changes vs HEAD (+ untracked files)" : `changes vs ${since} (+ untracked files)`;
      // Untracked source files are new code too — mutate all their lines.
      const untracked = git(["ls-files", "--others", "--exclude-standard"]);
      if (untracked.status === 0) {
        const extra = untracked.stdout.split("\n").map((s) => s.trim())
          .filter((f) => SOURCE_RE.test(f) && !isTestFile(f) && !f.endsWith(".min.js"));
        var untrackedFiles = extra;
      }
    }
    fileLines = parseUnifiedDiff(patchText);
    if (typeof untrackedFiles !== "undefined") {
      for (const f of untrackedFiles) if (!fileLines.has(f)) fileLines.set(f, null);
    }
    for (const f of [...fileLines.keys()]) {
      if (!SOURCE_RE.test(f) || isTestFile(f) || f.endsWith(".min.js")) fileLines.delete(f);
    }
    if (fileLines.size === 0) {
      fail("no changed JavaScript source lines found. Commit/stage a change first, or use --all / --files / --patch.");
    }
  }

  // Generate mutants (deterministic order: file, line, column).
  const sources = new Map();
  let mutants = [];
  for (const file of [...fileLines.keys()].sort()) {
    const full = path.join(dir, file);
    if (!fs.existsSync(full)) { console.error(`test-the-tests: skipping missing file ${file}`); continue; }
    if (fs.statSync(full).size > 512 * 1024) { console.error(`test-the-tests: skipping large file ${file}`); continue; }
    const source = fs.readFileSync(full, "utf8");
    sources.set(file, source);
    mutants.push(...generateMutants(source, { file, lines: fileLines.get(file) }));
  }
  mutants.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
  const truncated = Math.max(0, mutants.length - maxMutants);
  mutants = mutants.slice(0, maxMutants);
  if (mutants.length === 0) fail("no mutable lines in scope (no comparisons, arithmetic, booleans or numbers to break).");

  if (flag("--list")) {
    console.log(`Test the Tests — ${mutants.length} breaks it would try (scope: ${scopeLabel})` +
      (truncated ? ` · ${truncated} more beyond --max ${maxMutants}` : ""));
    for (const m of mutants) console.log(`  ${describeMutant(m)}\n    was: ${m.lineText}\n    now: ${m.mutatedLineText}`);
    process.exit(0);
  }

  // Run everything in a temp copy; the original tree is never touched.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "test-the-tests-"));
  const cleanup = () => { if (!flag("--keep-temp")) fs.rmSync(tmp, { recursive: true, force: true }); };
  try {
    fs.cpSync(dir, tmp, {
      recursive: true,
      filter: (src) => {
        const rel = path.relative(dir, src);
        if (!rel) return true;
        return !rel.split(path.sep).some((part) => SKIP_DIRS.has(part));
      },
    });
    const nm = path.join(dir, "node_modules");
    if (fs.existsSync(nm)) {
      try { fs.symlinkSync(nm, path.join(tmp, "node_modules"), "junction"); } catch { /* tests may still pass without it */ }
    }

    const runTests = () => {
      const started = Date.now();
      // Strip NODE_TEST_CONTEXT: if this tool itself was launched from a
      // node --test process, the leaked variable makes a nested test run
      // report success without running anything.
      const { NODE_TEST_CONTEXT, ...cleanEnv } = process.env;
      const r = spawnSync(testCmd, {
        shell: true, cwd: tmp, encoding: "utf8", timeout: timeoutMs,
        env: { ...cleanEnv, CI: "true", FORCE_COLOR: "0" },
        maxBuffer: 16 * 1024 * 1024,
      });
      const timedOut = (r.error && r.error.code === "ETIMEDOUT") || (r.signal && Date.now() - started >= timeoutMs - 250);
      return { status: r.status, timedOut, output: `${r.stdout || ""}\n${r.stderr || ""}` };
    };

    console.error(`test-the-tests: baseline run (${testCmd}) …`);
    const baseline = runTests();
    if (baseline.timedOut || baseline.status !== 0) {
      console.error("test-the-tests: the UNMUTATED tests already fail (or time out), so survivors would mean nothing. Fix the baseline first. Last output:");
      console.error(baseline.output.trim().split("\n").slice(-25).join("\n"));
      cleanup();
      process.exit(2);
    }

    const results = [];
    for (let i = 0; i < mutants.length; i++) {
      const m = mutants[i];
      const target = path.join(tmp, m.file);
      fs.writeFileSync(target, applyMutant(sources.get(m.file), m));
      const syntax = spawnSync(process.execPath, ["--check", target], { encoding: "utf8", timeout: 15000 });
      let status;
      if (syntax.status !== 0) {
        status = "invalid";
      } else {
        const run = runTests();
        status = run.timedOut ? "timeout" : run.status !== 0 ? "killed" : "survived";
      }
      fs.writeFileSync(target, sources.get(m.file)); // restore before next mutant
      results.push({ ...m, status });
      console.error(`  mutant ${i + 1}/${mutants.length} ${status.padEnd(8)} ${describeMutant(m)}`);
    }

    const summary = summarizeResults(results);
    const result = { scope: scopeLabel, testCmd, truncated, summary, results };
    if (flag("--json")) console.log(JSON.stringify(result, null, 2));
    else if (flag("--markdown")) console.log(formatMarkdown(result));
    else console.log(formatReport(result));

    const gateFailed =
      (flag("--fail-on-survivor") && summary.survived > 0) ||
      (minScore !== null && (summary.score === null || summary.score < minScore));
    cleanup();
    process.exit(gateFailed ? 1 : 0);
  } catch (err) {
    cleanup();
    fail(err && err.message ? err.message : String(err));
  }
}
