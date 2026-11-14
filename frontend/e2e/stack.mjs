// Starts everything the UI needs, locally and offline:
//   anvil  ->  v2 contracts (PublisherOracle + TestUSDC)  ->  publisher/keeper bot  ->  mock Kraken
//   ->  the static bundle served under /arc/  ->  optional scripted traders.
//
//   node e2e/stack.mjs                      # stack only
//   TRADERS=100 RATE=4 node e2e/stack.mjs   # plus 100 scripted traders, about 4 actions per second
//
// Environment: TRADERS, RATE, EXPIRY_SECONDS (dated future, default 240), SETTLE_DELAY (default 20),
// EPOCH_SECONDS (60), LOCK_SECONDS (20), STREAM_SECONDS (60), VOLATILITY (1), ANVIL_PORT, KRAKEN_PORT, WEB_PORT,
// ANVIL (path to the anvil binary), CLOCK_CHECK (warn: report a chain clock that runs ahead instead of stopping),
// CLOCK_TOLERANCE_S (5).
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ADDRESSES_FILE, PORTS, STATE_DIR, WEB_URL, log, publicClient, sleep } from "./lib.mjs";
import { startBot } from "./bot.mjs";
import { deploy } from "./deploy.mjs";
import { startKrakenMock } from "./kraken-mock.mjs";
import { PriceModel } from "./prices.mjs";
import { startStaticServer } from "./static-server.mjs";
import { startTraders } from "./traders.mjs";

const env = (name, fallback) => Number(process.env[name] ?? fallback);
const traderCount = env("TRADERS", 0);

function findAnvil() {
  if (process.env.ANVIL) return process.env.ANVIL;
  const local = join(homedir(), ".foundry", "bin", "anvil");
  return existsSync(local) ? local : "anvil";
}

// Block time against the wall clock. The engine counts price ages (3 s on this deployment), the dated future's expiry,
// minimum holds, epochs and signature deadlines in block time, and the suite, the keeper and the app all take block
// time to follow the clock, as it does on Arc (a block about every 0.5 s, timestamps in whole seconds, so blocks in
// the same second share it). Anvil up to 1.8 does the same. Anvil 1.9 gives every block a second of its own, and this
// stack mines each transaction in its own block, several a second, so its chain clock runs at the block rate: every
// window above shrinks in wall time and the steps that depend on one fail. The deploy's burst of blocks shows which
// kind of anvil this is before anything runs (the stack stops there unless CLOCK_CHECK=warn); the 30 s report
// follows the clock for the rest of the run.
const CLOCK_TOLERANCE_S = env("CLOCK_TOLERANCE_S", 5);
const clockCheck = process.env.CLOCK_CHECK === "warn" ? "warn" : "fail";
const anvilVersion = (() => {
  try {
    return execFileSync(findAnvil(), ["--version"], { encoding: "utf8" }).split("\n")[0].trim().replace(/^anvil Version:\s*/i, "anvil ");
  } catch {
    return "anvil (version unknown)";
  }
})();
const clock = { lead: null, max: -Infinity, warned: false };
const signed = (s) => `${s > 0 ? "+" : ""}${s} s`;
async function readClock() {
  const block = await pub.getBlock();
  clock.lead = Number(block.timestamp) - Math.floor(Date.now() / 1000);
  clock.max = Math.max(clock.max, clock.lead);
  return { lead: clock.lead, block: block.number };
}
const clockAdvice = `${anvilVersion} gives every block a second of its own (anvil 1.9 and later), so block time runs ahead of the wall clock under this stack's load. Use anvil 1.8 (foundryup --install v1.8.6; CI pins it), or CLOCK_CHECK=warn to run anyway`;

mkdirSync(STATE_DIR, { recursive: true });
rmSync(ADDRESSES_FILE, { force: true });
// `kill $(cat e2e/.state/stack.pid)` stops everything, anvil included.
writeFileSync(join(STATE_DIR, "stack.pid"), String(process.pid));

// --prune-history keeps old states in memory only: without it a long run persists every state to
// ~/.foundry/anvil/tmp and never removes them, which filled a 26 GB disk over a few days of e2e runs. It keeps the
// last 200 in memory: with none kept, a read racing a new block now and then failed with "invalid params".
// Accounts: 0 deployer, 1 the UI trader, 2 the bot, then the scripted traders, then fresh ones for step modules
// (steps/simple.mjs takes the last of the first max(10, traders + 5), steps/v32.mjs the three after it, steps/v33.mjs
// the one after those).
const anvil = spawn(findAnvil(), ["--port", String(PORTS.anvil), "--chain-id", "31337", "--accounts", String(Math.max(10, traderCount + 5) + 4), "--balance", "100000", "--prune-history", "200", "--silent"], {
  stdio: ["ignore", "inherit", "inherit"],
});
anvil.on("exit", (code) => {
  log("stack", `anvil exited (${code})`);
  process.exit(code ?? 1);
});

const pub = publicClient();
for (let i = 0; ; i += 1) {
  try {
    await pub.getBlockNumber();
    break;
  } catch {
    if (i > 50) throw new Error("anvil did not start");
    await sleep(200);
  }
}

const addresses = await deploy({
  lockSeconds: env("LOCK_SECONDS", 20),
  epochSeconds: env("EPOCH_SECONDS", 60),
  streamSeconds: env("STREAM_SECONDS", 60),
  expirySeconds: env("EXPIRY_SECONDS", 240),
  vaultDeposit: env("VAULT_DEPOSIT", 1_000_000),
});

{
  const { lead, block } = await readClock();
  log("stack", `${anvilVersion}: chain clock ${signed(lead)} against the wall clock after the deploy's ${block} blocks`);
  if (lead > CLOCK_TOLERANCE_S) {
    clock.warned = true;
    log("stack", `${clockCheck === "fail" ? "ERROR" : "WARNING"} chain clock ${signed(lead)} ahead of the wall clock: ${clockAdvice}`);
    if (clockCheck === "fail") {
      anvil.kill();
      process.exit(1);
    }
  }
}

const model = new PriceModel({ volatility: env("VOLATILITY", 1) });
model.start();
const kraken = startKrakenMock(model);
// EXTERNAL_KEEPER=1 leaves the publisher + keeper roles to the production keeper (keeper/src/main.mjs), which is
// how CI checks it: run it against this stack with PUBLISHER_KEY/KEEPER_KEY = the BOT account.
const external = process.env.EXTERNAL_KEEPER === "1";
const idle = { stats: { published: "external", executed: "external", liquidated: "external", settled: "external" }, stop() {} };
const bot = external ? idle : startBot({ addresses, model, settleDelaySeconds: env("SETTLE_DELAY", 20) });
const web = startStaticServer(addresses);
writeFileSync(ADDRESSES_FILE, `${JSON.stringify({ ...addresses, web: WEB_URL }, null, 2)}\n`);

let traders = null;
if (traderCount > 0) traders = await startTraders({ addresses, count: traderCount, actionsPerSecond: env("RATE", 3) });

log("stack", `ready: ${WEB_URL}/trade/`);
const report = setInterval(async () => {
  const { lead } = await readClock().catch(() => ({ lead: null }));
  log("stack", `oracle updates ${bot.stats.published}, orders executed ${bot.stats.executed}, liquidated ${bot.stats.liquidated}, settled ${bot.stats.settled}` + (traders ? `, trader actions ${traders.stats.actions} (${traders.stats.rejected} rejected)` : "") + (lead === null ? "" : `, chain clock ${signed(lead)} (largest ${signed(clock.max)})`));
  if (lead !== null && lead > CLOCK_TOLERANCE_S && !clock.warned) {
    clock.warned = true;
    log("stack", `WARNING chain clock ${signed(lead)} ahead of the wall clock: ${clockAdvice}`);
  }
}, 30_000);

const shutdown = () => {
  clearInterval(report);
  if (clock.lead !== null) log("stack", `chain clock: largest lead over the wall clock ${signed(clock.max)} (${anvilVersion})`);
  traders?.stop();
  bot.stop();
  model.stop();
  kraken.close();
  web.close();
  rmSync(ADDRESSES_FILE, { force: true });
  anvil.kill();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
