#!/usr/bin/env node
// Test runner — registers ts-node in the same process before mocha runs.
// This bypasses the ESM/CJS conflict in mocha 10.x + anchor 0.32.

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 12)) {
  console.error(
    `Node >=22.12 required (found ${process.versions.node}): the Solana web3 ` +
      `dependency chain pulls ESM-only modules into a CommonJS require graph.`
  );
  process.exit(1);
}

require("ts-node").register({
  project: require("path").join(__dirname, "..", "tsconfig.json"),
  transpileOnly: true,
});

const Mocha = require("mocha");
const path = require("path");
const fs = require("fs");

const mocha = new Mocha({ timeout: 60000 });

const testDir = path.join(__dirname, "..", "tests");
const suiteFiles = fs.readdirSync(testDir).filter((f) => f.endsWith(".ts"));
const selected = process.argv.slice(2);
if (selected.some((file) => !suiteFiles.includes(file))) {
  console.error("Pass test file names from tests/ or omit them to run all suites.");
  process.exit(1);
}
const defaultSuites = suiteFiles.filter((f) => !f.startsWith("v2-"));
(selected.length ? selected : defaultSuites).forEach((f) => mocha.addFile(path.join(testDir, f)));

mocha.run((failures) => {
  process.exitCode = failures ? 1 : 0;
});
