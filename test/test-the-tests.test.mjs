import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  maskStringsAndComments, generateMutants, applyMutant, parseUnifiedDiff,
  summarizeResults, formatReport, formatMarkdown, sampleCode,
} from "../test-the-tests.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "test-the-tests.mjs");
const mutantsOf = (src, opts) => generateMutants(src, { file: "a.js", ...opts });
const find = (src, original, opts) => mutantsOf(src, opts).find((m) => m.original === original);

// --- masking ---
test("masking blanks strings and comments but keeps length and lines", () => {
  const src = 'const a = "x >= 100"; // total >= 50\nconst b = 1;';
  const masked = maskStringsAndComments(src);
  assert.equal(masked.length, src.length);
  assert.equal(masked.split("\n").length, 2);
  assert.ok(!masked.includes(">="));
  assert.ok(masked.includes("const b = 1;"));
});

test("operators inside strings/comments/templates produce no mutants", () => {
  const src = [
    'const s = "a + b >= c";',
    "// if (x >= 10 && y) return true;",
    "/* total * 40 + 30 */",
    "const t = `sum ${a + b} >= 5`;",
  ].join("\n");
  assert.equal(mutantsOf(src).length, 0);
});

// --- mutators ---
test("comparison boundary: >= becomes >, < becomes <=", () => {
  assert.equal(find("if (total >= 100) x();", ">=").replacement, ">");
  assert.equal(find("if (n < 5) x();", "<").replacement, "<=");
});

test("equality flip: === becomes !==", () => {
  assert.equal(find("if (a === b) x();", "===").replacement, "!==");
});

test("logical swap: && becomes ||", () => {
  assert.equal(find("if (a && b) x();", "&&").replacement, "||");
});

test("arithmetic swap: + becomes -, * becomes /", () => {
  assert.equal(find("return a + b;", "+").replacement, "-");
  assert.equal(find("return a * b;", "*").replacement, "/");
});

test("boolean flip and number off-by-one", () => {
  assert.equal(find("let ok = true;", "true").replacement, "false");
  assert.equal(find("if (n >= 100) x();", "100").replacement, "101");
  assert.equal(find("let x = 0;", "0").replacement, "1");
});

test("increment flip and negation removal", () => {
  assert.equal(find("count++;", "++").replacement, "--");
  assert.equal(find("if (!ready) return;", "!").replacement, "");
});

test("arrow functions are not mutated as comparisons", () => {
  const ms = mutantsOf("const f = (a) => a + 1;");
  assert.ok(!ms.some((m) => m.original === ">" || m.original === "=>"));
  assert.ok(ms.some((m) => m.original === "+"));
});

test("import lines and generator stars are skipped", () => {
  assert.equal(mutantsOf('import * as ns from "./x.js";').length, 0);
  assert.ok(!mutantsOf("function* gen() { yield 1; }").some((m) => m.original === "*"));
});

test("hex numbers are not fragmented into mutants", () => {
  assert.ok(!mutantsOf("const mask = 0xFF;").some((m) => m.mutator === "number-off-by-one"));
});

test("line filter restricts mutants to changed lines", () => {
  const src = "if (a >= 1) x();\nif (b >= 2) y();";
  const ms = mutantsOf(src, { lines: new Set([2]) });
  assert.ok(ms.length > 0);
  assert.ok(ms.every((m) => m.line === 2));
});

test("applyMutant changes exactly the token", () => {
  const src = "if (total >= 100) return 20;";
  const m = find(src, ">=");
  assert.equal(applyMutant(src, m), "if (total > 100) return 20;");
  assert.equal(m.mutatedLineText, "if (total > 100) return 20;");
});

test("every mutant carries a concrete test hint", () => {
  for (const m of mutantsOf(sampleCode())) assert.ok(m.hint.length > 20, m.id);
});

// --- diff parsing ---
test("parseUnifiedDiff collects added line numbers per file", () => {
  const patch = [
    "diff --git a/src/a.js b/src/a.js",
    "--- a/src/a.js",
    "+++ b/src/a.js",
    "@@ -10,3 +10,4 @@ function f() {",
    " context",
    "-  if (x >= 5) old();",
    "+  if (x >= 10) added();",
    "+  return true;",
    " context2",
    "diff --git a/src/b.js b/src/b.js",
    "--- a/src/b.js",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-gone",
    "-gone2",
  ].join("\n");
  const changed = parseUnifiedDiff(patch);
  assert.deepEqual([...changed.get("src/a.js")].sort((x, y) => x - y), [11, 12]);
  assert.ok(!changed.has("src/b.js")); // pure deletion: nothing to mutate
});

test("parseUnifiedDiff handles new files", () => {
  const patch = "--- /dev/null\n+++ b/new.js\n@@ -0,0 +1,2 @@\n+export const x = 1;\n+export const y = 2;\n";
  assert.deepEqual([...parseUnifiedDiff(patch).get("new.js")], [1, 2]);
});

// --- summary / reports ---
test("summarizeResults scores detected over valid, timeout counts as detected", () => {
  const s = summarizeResults([
    { status: "killed" }, { status: "killed" }, { status: "timeout" },
    { status: "survived" }, { status: "invalid" },
  ]);
  assert.equal(s.score, 75);
  assert.equal(s.valid, 4);
  assert.equal(s.verdict, "HOLES FOUND");
});

test("summarizeResults with no valid mutants is n/a, never a pass", () => {
  const s = summarizeResults([{ status: "invalid" }]);
  assert.equal(s.score, null);
  assert.equal(s.verdict, "NOTHING TO JUDGE");
});

test("report names survivors with line, break and hint; markdown is PR-ready", () => {
  const m = find("if (total >= 100) return 20;", ">=");
  const results = [{ ...m, status: "survived" }];
  const result = { scope: "test scope", truncated: 0, summary: summarizeResults(results), results };
  const text = formatReport(result);
  assert.ok(text.includes("SURVIVED"));
  assert.ok(text.includes("a.js:1"));
  assert.ok(text.includes("boundary"));
  const md = formatMarkdown(result);
  assert.ok(md.includes("| `a.js:1` |"));
  assert.ok(md.includes(">= → >"));
});

// --- CLI integration ---
function makeProject(files) {
  const dir = mkdtempSync(join(tmpdir(), "ttt-test-"));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}
const runCli = (args, cwd) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", timeout: 120000 });

const DISCOUNT = [
  "export function discountFor(total, isMember) {",
  "  if (total >= 100 && isMember) return 20;",
  "  if (total >= 100) return 10;",
  "  if (total >= 50) return 5;",
  "  return 0;",
  "}",
].join("\n");

test("CLI: weak tests let the boundary break survive, original untouched", () => {
  const dir = makeProject({
    "package.json": '{"type":"module"}',
    "src/discount.mjs": DISCOUNT,
    "test/discount.test.mjs": [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { discountFor } from "../src/discount.mjs";',
      'test("big member order", () => assert.equal(discountFor(150, true), 20));',
      'test("small order", () => assert.equal(discountFor(10, false), 0));',
    ].join("\n"),
  });
  try {
    const before = readFileSync(join(dir, "src/discount.mjs"), "utf8");
    const r = runCli([dir, "--all", "--json"], dir);
    assert.equal(r.status, 0, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.ok(report.summary.survived > 0, "expected survivors with weak tests");
    const boundary = report.results.find((x) => x.line === 2 && x.original === ">=");
    assert.equal(boundary.status, "survived"); // 150 passes >= and > alike
    assert.equal(readFileSync(join(dir, "src/discount.mjs"), "utf8"), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI: boundary tests kill the boundary break; --fail-on-survivor gates", () => {
  const dir = makeProject({
    "package.json": '{"type":"module"}',
    "src/discount.mjs": DISCOUNT,
    "test/discount.test.mjs": [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { discountFor } from "../src/discount.mjs";',
      'test("exactly 100 member", () => assert.equal(discountFor(100, true), 20));',
      'test("exactly 100", () => assert.equal(discountFor(100, false), 10));',
      'test("exactly 50", () => assert.equal(discountFor(50, false), 5));',
      'test("just under", () => assert.equal(discountFor(49, true), 0));',
      'test("99 member", () => assert.equal(discountFor(99, true), 5));',
    ].join("\n"),
  });
  try {
    const r = runCli([dir, "--all", "--json"], dir);
    assert.equal(r.status, 0, r.stderr);
    const report = JSON.parse(r.stdout);
    const boundary = report.results.filter((x) => x.mutator === "comparison-boundary");
    assert.ok(boundary.length >= 3);
    assert.ok(boundary.every((x) => x.status === "killed"), JSON.stringify(boundary));
    const gated = runCli([dir, "--all", "--min-score", "101"], dir);
    assert.equal(gated.status, 1); // impossible bar must fail the gate
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI: failing baseline exits 2 and blames no tests", () => {
  const dir = makeProject({
    "package.json": '{"type":"module"}',
    "src/a.mjs": "export const f = (x) => x >= 10;",
    "test/a.test.mjs": [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'test("already broken", () => assert.equal(1, 2));',
    ].join("\n"),
  });
  try {
    const r = runCli([dir, "--all"], dir);
    assert.equal(r.status, 2);
    assert.ok(r.stderr.includes("UNMUTATED tests already fail"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI: --list previews breaks without running tests", () => {
  const dir = makeProject({ "src/a.mjs": "export const f = (x) => x >= 10 && x < 20;" });
  try {
    const r = runCli([dir, "--all", "--list"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("breaks it would try"));
    assert.ok(r.stdout.includes(">= → >"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI: --patch scopes mutants to the changed lines only", () => {
  const dir = makeProject({
    "package.json": '{"type":"module"}',
    "src/a.mjs": "export const f = (x) => x >= 10;\nexport const g = (x) => x >= 20;\n",
    "change.patch": [
      "diff --git a/src/a.mjs b/src/a.mjs",
      "--- a/src/a.mjs",
      "+++ b/src/a.mjs",
      "@@ -2 +2 @@",
      "-export const g = (x) => x >= 15;",
      "+export const g = (x) => x >= 20;",
      "",
    ].join("\n"),
  });
  try {
    const r = runCli([dir, "--patch", join(dir, "change.patch"), "--list"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("src/a.mjs:2"));
    assert.ok(!r.stdout.includes("src/a.mjs:1"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI: no changed lines in a clean git repo is a clear error, not a pass", () => {
  const dir = makeProject({ "src/a.mjs": "export const f = (x) => x >= 10;\n" });
  try {
    const git = (a) => spawnSync("git", a, { cwd: dir, encoding: "utf8" });
    git(["init", "-q"]);
    git(["add", "-A"]);
    git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init"]);
    const r = runCli([dir], dir);
    assert.equal(r.status, 2);
    assert.ok(r.stderr.includes("no changed JavaScript source lines"));
    // Now change the line: diff scope picks it up.
    writeFileSync(join(dir, "src/a.mjs"), "export const f = (x) => x >= 25;\n");
    const r2 = runCli([dir, "--list"], dir);
    assert.equal(r2.status, 0, r2.stderr);
    assert.ok(r2.stdout.includes("src/a.mjs:1"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
