#!/usr/bin/env node
// Regenerates index.html from scripts/demo-template.html by embedding the exact
// core block from test-the-tests.mjs, so the browser demo and the CLI can
// never drift apart. Run: node scripts/build-demo.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cli = readFileSync(join(root, "test-the-tests.mjs"), "utf8");
const core = cli.split("// === TEST THE TESTS CORE START ===")[1].split("// === TEST THE TESTS CORE END ===")[0].trim();
const template = readFileSync(join(here, "demo-template.html"), "utf8");
if (!template.includes("/*__TEST_THE_TESTS_CORE__*/")) {
  console.error("demo-template.html is missing the /*__TEST_THE_TESTS_CORE__*/ placeholder");
  process.exit(1);
}
// Replacer function, not a string: the core contains $ sequences that
// String.replace would otherwise expand.
writeFileSync(join(root, "index.html"), template.replace("/*__TEST_THE_TESTS_CORE__*/", () => core));
console.log("index.html regenerated with the CLI core embedded.");
