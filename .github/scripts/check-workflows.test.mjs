// Tests for the GitHub Actions policy check. Run: node --test .github/scripts/check-workflows.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { checkCommands, checkRepository, checkWorkflow } from "./check-workflows.mjs";

const ok = `name: CI
on:
  push:
    branches: [main]
  workflow_dispatch:
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
      - run: npm test
  app:
    needs: test
    uses: ./.github/workflows/pages.yml
`;
const rules = (text) => checkWorkflow("w.yml", text).map((v) => v.rule);

test("a plain CI workflow passes", () => {
  assert.deepEqual(checkWorkflow("w.yml", ok), []);
});

test("a schedule fails", () => {
  const t = ok.replace("  workflow_dispatch:\n", '  workflow_dispatch:\n  schedule:\n    - cron: "*/30 * * * *"\n');
  assert.deepEqual(rules(t), ["schedule"]);
});

test("a run that starts another run fails, and so does a job that starts keeper.yml", () => {
  assert.deepEqual(rules(ok.replace("npm test", "gh workflow run keeper.yml -f handoff=true")), ["starts-a-run"]);
  assert.deepEqual(rules(ok.replace("npm test", 'gh api -X POST "repos/$R/actions/workflows/k.yml/dispatches"')), ["starts-a-run"]);
  assert.deepEqual(rules(ok.replace("pages.yml", "keeper.yml")), ["starts-a-run"]);
});

test("a tunnel fails", () => {
  assert.deepEqual(rules(ok.replace("npm test", "cloudflared tunnel --url http://127.0.0.1:8080 &")), ["tunnel"]);
  assert.deepEqual(rules(ok.replace("npm test", "npx ngrok http 8080")), ["tunnel"]);
});

test("a force push fails; a plain push passes", () => {
  assert.deepEqual(rules(ok.replace("npm test", 'git push -q -f origin "$c:refs/heads/status"')), ["force-push"]);
  assert.deepEqual(rules(ok.replace("npm test", "git push --force origin HEAD:main")), ["force-push"]);
  assert.deepEqual(rules(ok.replace("npm test", "git push origin +HEAD:refs/heads/status")), ["force-push"]);
  assert.deepEqual(rules(ok.replace("npm test", "git pull --rebase origin main && git push origin HEAD:main")), []);
});

test("a long sleep fails; a short one passes", () => {
  assert.deepEqual(rules(ok.replace("npm test", "sleep 19800")), ["long-sleep"]);
  assert.deepEqual(rules(ok.replace("npm test", "sleep 15")), []);
});

test("every job needs a short literal timeout", () => {
  assert.deepEqual(rules(ok.replace("    timeout-minutes: 30\n", "")), ["timeout"]);
  assert.deepEqual(rules(ok.replace("timeout-minutes: 30", "timeout-minutes: 358")), ["timeout"]);
  assert.deepEqual(rules(ok.replace("timeout-minutes: 30", "timeout-minutes: 90")), ["timeout"]);
  assert.deepEqual(rules(ok.replace("timeout-minutes: 30", "timeout-minutes: 90 # actions-policy: long (deploy)")), []);
  assert.deepEqual(rules(ok.replace("timeout-minutes: 30", "timeout-minutes: 240 # actions-policy: long (deploy)")), ["timeout"]);
  assert.deepEqual(rules(ok.replace("timeout-minutes: 30", "timeout-minutes: ${{ inputs.t }}")), ["timeout"]);
});

test("comments may name what is forbidden", () => {
  const t = ok.replace("name: CI\n", "name: CI\n# Never add a schedule, cloudflared or gh workflow run here; no sleep 19800.\n");
  assert.deepEqual(checkWorkflow("w.yml", t), []);
});

test("scripts are checked for commands too", () => {
  assert.deepEqual(checkCommands("s.sh", "#!/bin/sh\n# cloudflared is not used\necho hi\n"), []);
  assert.deepEqual(checkCommands("s.sh", "#!/bin/sh\n( sleep 19800 && gh workflow run keeper.yml ) &\n").map((v) => v.rule), [
    "starts-a-run",
    "long-sleep",
  ]);
});

test("this repository's workflows pass", () => {
  const root = join(fileURLToPath(import.meta.url), "..", "..", "..");
  const { workflows, violations } = checkRepository(root);
  assert.ok(workflows > 0, "found the workflows");
  assert.deepEqual(violations, []);
});
