#!/usr/bin/env node
// GitHub Actions is only for building, testing, deploying and publishing this project (GitHub's terms for Actions:
// https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features).
//
// Until December 2026 the testnet keeper ran here around the clock: a schedule every 30 minutes, each run starting its
// own successor, a Cloudflare tunnel serving the public from the runner, and a force push to a status branch every 5
// minutes. The terms say misuse can lead to the account's suspension. This check runs first in CI and fails if any of
// that comes back.
//
//   node .github/scripts/check-workflows.mjs [repository root]
//
// Rules for every workflow in .github/workflows (rules 2 to 5 also cover the scripts in .github/scripts):
//   1. no `schedule:` trigger: a person or a push starts every run
//   2. nothing starts another workflow run (`gh workflow run`, the dispatches API), and no job calls keeper.yml
//   3. no tunnel and no public service from a runner (cloudflared, ngrok, localtunnel, tailscale funnel, ...)
//   4. no force push
//   5. no sleep longer than 5 minutes
//   6. every job sets a literal timeout-minutes of at most 60, or at most 180 with `# actions-policy: long (why)` on
//      the same line. A job that calls a reusable workflow (`uses:` at job level) is checked in the called file.
// Comments are ignored for rules 1 to 5, so a file may explain what it must not do.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LIMIT_MINUTES = 60;
export const LONG_LIMIT_MINUTES = 180;
export const MAX_SLEEP_SECONDS = 300;

const STARTS_A_RUN = [
  [/\bgh\s+workflow\s+run\b/, "`gh workflow run` starts another workflow run"],
  [/\/dispatches\b/, "a call to the dispatches API starts another workflow run"],
  [/\bcreateWorkflowDispatch\b/, "createWorkflowDispatch starts another workflow run"],
  [/^\s*uses:\s*\.\/\.github\/workflows\/keeper\.ya?ml\b/m, "a job starts keeper.yml"],
];
const TUNNEL = /\b(cloudflared|trycloudflare|ngrok|localtunnel|serveo\.net|bore\.pub|tailscale\s+funnel|pinggy)\b/i;
const FORCE_PUSH = /\bgit\s+push\b[^\n]*?(\s-[a-zA-Z]*f[a-zA-Z]*\b|\s--force(-with-lease)?\b|\s\+[^\s:]*:)/;

/** Drops comment lines and trailing ` # ...` comments (YAML and shell), keeping line numbers. */
export function stripComments(text) {
  return text
    .split("\n")
    .map((line) => (/^\s*#/.test(line) ? "" : line.replace(/\s+#\s.*$/, "")))
    .join("\n");
}

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

/** Rules 2 to 5, for a workflow or a script. */
export function checkCommands(name, text) {
  const code = stripComments(text);
  const out = [];
  for (const [pattern, why] of STARTS_A_RUN) {
    const m = pattern.exec(code);
    if (m) out.push({ file: name, line: lineOf(code, m.index), rule: "starts-a-run", message: why });
  }
  const t = TUNNEL.exec(code);
  if (t) out.push({ file: name, line: lineOf(code, t.index), rule: "tunnel", message: `${t[1]}: a runner must never serve the public` });
  const f = FORCE_PUSH.exec(code);
  if (f) out.push({ file: name, line: lineOf(code, f.index), rule: "force-push", message: "force push" });
  for (const m of code.matchAll(/\bsleep\s+(\d+)\b/g)) {
    if (Number(m[1]) > MAX_SLEEP_SECONDS) {
      out.push({ file: name, line: lineOf(code, m.index), rule: "long-sleep", message: `sleep ${m[1]} (more than ${MAX_SLEEP_SECONDS} s)` });
    }
  }
  return out;
}

/** Every rule, for one workflow file. */
export function checkWorkflow(name, text) {
  const out = checkCommands(name, text);
  const code = stripComments(text);
  const schedule = /^\s*schedule\s*:/m.exec(code);
  if (schedule) out.push({ file: name, line: lineOf(code, schedule.index), rule: "schedule", message: "a schedule trigger" });

  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^jobs:\s*(#.*)?$/.test(l));
  if (start === -1) {
    out.push({ file: name, line: 1, rule: "timeout", message: "no `jobs:` block found to check" });
    return out;
  }
  const jobs = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\S/.test(l)) break; // the next top-level key ends `jobs:`
    const m = /^ {2}([A-Za-z0-9_-]+):\s*(#.*)?$/.exec(l);
    if (m) jobs.push({ id: m[1], line: i + 1, body: [] });
    else if (jobs.length) jobs[jobs.length - 1].body.push([i + 1, l]);
  }
  if (!jobs.length) out.push({ file: name, line: start + 1, rule: "timeout", message: "no jobs found under `jobs:`" });
  for (const job of jobs) {
    if (job.body.some(([, l]) => /^ {4}uses:\s*\S/.test(l))) continue; // a reusable workflow: checked in its own file
    const t = job.body.find(([, l]) => /^ {4}timeout-minutes:/.test(l));
    if (!t) {
      out.push({ file: name, line: job.line, rule: "timeout", message: `job ${job.id} has no timeout-minutes (GitHub's default is 6 hours)` });
      continue;
    }
    const m = /^ {4}timeout-minutes:\s*(\d+)\s*(#.*)?$/.exec(t[1]);
    if (!m) {
      out.push({ file: name, line: t[0], rule: "timeout", message: `job ${job.id}: timeout-minutes must be a plain number` });
      continue;
    }
    const minutes = Number(m[1]);
    const long = /actions-policy:\s*long\b/.test(m[2] ?? "");
    if (minutes > LONG_LIMIT_MINUTES || (minutes > LIMIT_MINUTES && !long)) {
      out.push({
        file: name,
        line: t[0],
        rule: "timeout",
        message: `job ${job.id}: timeout-minutes ${minutes} is over ${LIMIT_MINUTES}` +
          (long ? ` and the ${LONG_LIMIT_MINUTES} allowed for a marked long job` : " (mark a necessary long job `# actions-policy: long (why)`, at most 180)"),
      });
    }
  }
  return out;
}

function listFiles(dir) {
  try {
    return readdirSync(dir).map((n) => join(dir, n)).filter((p) => statSync(p).isFile());
  } catch {
    return [];
  }
}

/** Checks a repository; returns every violation. */
export function checkRepository(root) {
  const workflows = listFiles(join(root, ".github", "workflows")).filter((p) => /\.ya?ml$/.test(p));
  const self = new Set(["check-workflows.mjs", "check-workflows.test.mjs"]);
  const scripts = listFiles(join(root, ".github", "scripts")).filter((p) => !self.has(basename(p)));
  const out = [];
  for (const p of workflows) out.push(...checkWorkflow(relative(root, p), readFileSync(p, "utf8")));
  for (const p of scripts) out.push(...checkCommands(relative(root, p), readFileSync(p, "utf8")));
  return { workflows: workflows.length, scripts: scripts.length, violations: out };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(process.argv[2] ?? join(fileURLToPath(import.meta.url), "..", "..", ".."));
  const { workflows, scripts, violations } = checkRepository(root);
  if (!workflows) {
    console.error(`No workflows found under ${join(root, ".github", "workflows")}`);
    process.exit(2);
  }
  for (const v of violations) console.error(`${v.file}:${v.line}: [${v.rule}] ${v.message}`);
  if (violations.length) {
    console.error(`\n${violations.length} violation(s). GitHub Actions is only for building, testing, deploying and ` +
      "publishing this project: run services such as the keeper on a host you control.");
    process.exit(1);
  }
  console.log(`GitHub Actions policy: ${workflows} workflow(s) and ${scripts} script(s) checked, no violations.`);
}
