// Card payments (lib/onramp.ts): amounts, which provider a deployment offers, arrival from balance deltas, payment
// window events, the session server's replies, the three providers' runs with fake chains and windows, and the
// settings and CCTP routes they rely on.
// Run from frontend/ with: node --test test/onramp.test.mjs   (Node 22.18+ strips the TypeScript types on import)
import assert from "node:assert/strict";
import test from "node:test";
import { CCTP, CCTP_MAINNET, CCTP_SOURCES, cctpNetworkFor, feesUrl, messagesUrl, sourceByChainId } from "../src/lib/cctp-core.ts";
import { CONFIG_KEYS, rawFromJson, rawFromQuery, readRuntimeConfig } from "../src/lib/config.ts";
import {
  ARC_MAINNET_CHAIN_ID,
  DOLLAR,
  LIVE_LIMITS,
  NO_FEE,
  PENDING_PATIENCE_MS,
  PRESETS,
  PRACTICE_LIMITS,
  arrivalFloor,
  assessArrival,
  availableProviders,
  checkAmount,
  describeProvider,
  money,
  parseDollars,
  rampRoute,
  rampWidgetUrl,
  readSessionInfo,
  readSessionReply,
  readWidgetMessage,
  resumePending,
  revivePending,
  sessionServerUrl,
  startPractice,
  startRamp,
  startSession,
  watchArrival,
} from "../src/lib/onramp.ts";

const usd = (n) => BigInt(Math.round(n * 100)) * 10_000n;
const ADDRESS = "0x00000000000000000000000000000000000000AB";
const SESSION = "https://pay.example/session";

/** A balance that reads `values` in turn and then stays at the last one. */
const balances = (...values) => {
  let i = 0;
  const read = async () => values[Math.min(i++, values.length - 1)];
  read.calls = () => i;
  return read;
};
/** Every event a run emits, and its final one. */
const collect = async (run) => {
  const events = [];
  run.on((e) => events.push(e));
  const last = await run.done;
  return { events, types: events.map((e) => e.type), last };
};
const fakeFetch = (handler) => {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init });
    const { status = 200, body } = await handler(url, init);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  fn.calls = calls;
  return fn;
};
const fakePopup = () => ({ closed: false, closedByRun: false, location: { href: "about:blank" }, close() { this.closed = true; this.closedByRun = true; } });

// ─────────────── amounts ───────────────

test("dollar amounts parse to 6-decimal units and print with cents", () => {
  assert.equal(parseDollars("250"), 250n * DOLLAR);
  assert.equal(parseDollars("99.5"), usd(99.5));
  assert.equal(parseDollars(" $1,000.00 "), 1_000n * DOLLAR);
  assert.equal(parseDollars(".25"), usd(0.25));
  for (const bad of ["", "abc", "1.234", "-5", "1,00", "12e3", "1 000"]) assert.equal(parseDollars(bad), null, bad);
  assert.equal(money(250n * DOLLAR), "250.00");
  assert.equal(money(1_234_567_890n), "1,234.56");
  assert.equal(money(5_000n), "0.00");
  assert.deepEqual(PRESETS.map(money), ["50.00", "100.00", "250.00", "500.00"]);
});

test("amounts are checked against a provider's limits, in plain words", () => {
  assert.deepEqual(checkAmount("250", LIVE_LIMITS), { ok: true, amount: 250n * DOLLAR });
  assert.equal(checkAmount("", LIVE_LIMITS).error, "Enter an amount.");
  assert.match(checkAmount("ten", LIVE_LIMITS).error, /dollar amount/);
  assert.equal(checkAmount("5", LIVE_LIMITS).error, "The least you can add here is $10.00.");
  assert.equal(checkAmount("5001", LIVE_LIMITS).error, "The most you can add at once here is $5,000.00.");
  assert.equal(checkAmount("20000", PRACTICE_LIMITS, true).error, "The most you can add at once here is 10,000.00 practice dollars.");
  assert.equal(checkAmount("1", PRACTICE_LIMITS, true).ok, true);
});

// ─────────────── arrival ───────────────

test("the arrival floor allows for the worst-case fee and is exact for practice", () => {
  assert.equal(arrivalFloor(250n * DOLLAR, NO_FEE), 250n * DOLLAR);
  // 10% plus $2: 250 -> 223.
  assert.equal(arrivalFloor(250n * DOLLAR, { bps: 1_000, fixed: 2n * DOLLAR }), 223n * DOLLAR);
  // Never zero or below, so "nothing arrived" never counts as arrived.
  assert.equal(arrivalFloor(1n * DOLLAR, { bps: 1_000, fixed: 2n * DOLLAR }), 1n);
});

test("arrival is read from the balance delta; a provider's word lowers the bar, never fakes a deposit", () => {
  const base = { baseline: 100n * DOLLAR, floor: 223n * DOLLAR };
  assert.deepEqual(assessArrival({ ...base, current: 100n * DOLLAR }), { arrived: false, received: 0n });
  assert.deepEqual(assessArrival({ ...base, current: 200n * DOLLAR }), { arrived: false, received: 100n * DOLLAR });
  assert.deepEqual(assessArrival({ ...base, current: 339n * DOLLAR }), { arrived: true, received: 239n * DOLLAR });
  // Paid in the window for a smaller amount than typed: anything that arrives then counts.
  assert.deepEqual(assessArrival({ ...base, current: 150n * DOLLAR, paid: true }), { arrived: true, received: 50n * DOLLAR });
  // Paid, but nothing on chain yet: still waiting.
  assert.equal(assessArrival({ ...base, current: 100n * DOLLAR, paid: true }).arrived, false);
  // Gas spent while waiting (Arc's gas is the same USDC): no negative "received".
  assert.deepEqual(assessArrival({ ...base, current: 99n * DOLLAR }), { arrived: false, received: 0n });
});

test("watching the balance: skips failed reads, ends on arrival, or on timeout, or when stopped", async () => {
  let n = 0;
  const flaky = async () => {
    n += 1;
    if (n === 2) throw new Error("rpc hiccup");
    return n < 4 ? 10n : 35n;
  };
  const seen = [];
  const ok = await watchArrival({ read: flaky, baseline: 10n, floor: 25n, intervalMs: 1, onCheck: (a) => seen.push(a.received) }).done;
  assert.deepEqual(ok, { arrived: true, received: 25n });
  assert.deepEqual(seen, [0n, 0n, 25n]);
  const late = await watchArrival({ read: balances(10n), baseline: 10n, floor: 5n, intervalMs: 1, timeoutMs: 15 }).done;
  assert.equal(late.reason, "timeout");
  const w = watchArrival({ read: balances(10n), baseline: 10n, floor: 5n, intervalMs: 5 });
  w.stop();
  assert.equal((await w.done).reason, "stopped");
});

// ─────────────── providers ───────────────

const cfg = (over = {}) => ({ chainId: ARC_MAINNET_CHAIN_ID, collateralIsTest: false, onrampSessionUrl: null, rampHostApiKey: null, ...over });

test("a test deployment offers only the practice version, whatever else is set", () => {
  assert.deepEqual(availableProviders(cfg({ collateralIsTest: true, chainId: 5042002 })), ["practice"]);
  assert.deepEqual(availableProviders(cfg({ collateralIsTest: true, onrampSessionUrl: SESSION, rampHostApiKey: "host-key-123" })), ["practice"]);
});

test("a live deployment offers the providers it has settings for, straight-to-Arc first", () => {
  assert.deepEqual(availableProviders(cfg()), []);
  assert.deepEqual(availableProviders(cfg({ onrampSessionUrl: SESSION })), ["session"]);
  assert.deepEqual(availableProviders(cfg({ rampHostApiKey: "host-key-123" })), ["ramp"]);
  assert.deepEqual(availableProviders(cfg({ onrampSessionUrl: SESSION, rampHostApiKey: "host-key-123" })), ["session", "ramp"]);
  // Ramp needs a CCTP route from Base to the deployment's chain: Arc mainnet only.
  assert.deepEqual(availableProviders(cfg({ chainId: 5042002, rampHostApiKey: "host-key-123" })), []);
  assert.deepEqual(rampRoute(ARC_MAINNET_CHAIN_ID), { baseChainId: 8453 });
});

test("each provider's copy names the processor, the fee and the identity check", () => {
  const practice = describeProvider("practice");
  assert.equal(practice.title, "Practice deposit (simulated)");
  assert.equal(practice.payLabel, "Add practice dollars");
  assert.match(practice.kycNote, /Nothing about you is asked/);
  const transak = describeProvider("session", { provider: "transak", min: 20n * DOLLAR, max: 1_000n * DOLLAR });
  assert.equal(transak.processor, "Transak");
  assert.match(transak.feeNote, /3\.99% \+ \$1/);
  assert.match(transak.kycNote, /photo ID/);
  assert.deepEqual(transak.limits, { min: 20n * DOLLAR, max: 1_000n * DOLLAR });
  const kit = describeProvider("session", { provider: "arc-onramp-kit", min: LIVE_LIMITS.min, max: LIVE_LIMITS.max });
  assert.match(kit.feeNote, /Circle charges no fee/);
  assert.match(kit.methods, /no credit cards/);
  const ramp = describeProvider("ramp");
  assert.equal(ramp.network, "base");
  assert.match(ramp.feeNote, /ETH on Base/);
  // Sentence case: no shouted words beyond names and units.
  const shouted = (text) => (text.match(/\b[A-Z]{2,}\b/g) ?? []).filter((w) => !["ETH", "USDC", "US", "UK", "EU", "ID", "SSN"].includes(w));
  for (const info of [practice, transak, kit, ramp]) {
    for (const text of [info.title, info.payLabel, info.feeNote, info.kycNote]) assert.deepEqual(shouted(text), [], text);
  }
});

// ─────────────── payment windows ───────────────

test("Transak's window events become hints; anything else is ignored", () => {
  assert.equal(readWidgetMessage({ event_id: "TRANSAK_ORDER_SUCCESSFUL", data: { status: "PROCESSING" } }), "payment-made");
  assert.equal(readWidgetMessage(JSON.stringify({ event_id: "TRANSAK_ORDER_FAILED" })), "failed");
  assert.equal(readWidgetMessage({ event_id: "TRANSAK_ORDER_CANCELLED" }), "cancelled");
  assert.equal(readWidgetMessage({ event_id: "TRANSAK_WIDGET_CLOSE" }), "closed");
  assert.equal(readWidgetMessage({ event_id: "TRANSAK_ORDER_CREATED" }), "order-created");
  for (const junk of [null, 42, "not json", { type: "TRANSAK_ORDER_SUCCESSFUL" }, { event_id: "SOMETHING_ELSE" }]) assert.equal(readWidgetMessage(junk), null);
});

test("the session server must be https, or http on this machine", () => {
  assert.equal(sessionServerUrl(SESSION), SESSION);
  assert.equal(sessionServerUrl("http://127.0.0.1:8789/session"), "http://127.0.0.1:8789/session");
  assert.equal(sessionServerUrl("http://pay.example/session"), null);
  assert.equal(sessionServerUrl("javascript:alert(1)"), null);
  assert.equal(sessionServerUrl(""), null);
});

test("a payment window is accepted only on the provider's own hosts", () => {
  assert.deepEqual(readSessionReply({ widgetUrl: "https://global.transak.com/?apiKey=k&sessionId=s" }, SESSION, "transak"), {
    ok: true,
    url: "https://global.transak.com/?apiKey=k&sessionId=s",
    origin: "https://global.transak.com",
  });
  assert.match(readSessionReply({ widgetUrl: "https://transak.com.evil.example/" }, SESSION, "transak").error, /not Transak/);
  assert.match(readSessionReply({ widgetUrl: "http://global.transak.com/" }, SESSION, "transak").error, /not Transak/);
  assert.equal(readSessionReply({ error: "Address is not valid" }, SESSION, "transak").error, "Address is not valid");
  assert.match(readSessionReply({}, SESSION, "transak").error, /no payment window/);
  // Local testing: a session server on this machine may open a page on this machine, a real one may not.
  assert.equal(readSessionReply({ widgetUrl: "http://127.0.0.1:9000/widget" }, "http://127.0.0.1:8789/s", "transak").ok, true);
  assert.equal(readSessionReply({ widgetUrl: "http://127.0.0.1:9000/widget" }, SESSION, "transak").ok, false);
});

test("the session server's GET reply names its service; its limits are kept inside the app's", () => {
  assert.deepEqual(readSessionInfo({ provider: "transak", minAmount: 20, maxAmount: "1000" }), { provider: "transak", min: 20n * DOLLAR, max: 1_000n * DOLLAR });
  assert.deepEqual(readSessionInfo({ provider: "arc-onramp-kit", minAmount: 1, maxAmount: 1e9 }), { provider: "arc-onramp-kit", min: LIVE_LIMITS.min, max: LIVE_LIMITS.max });
  assert.equal(readSessionInfo({ provider: "moonpay" }), null);
  assert.equal(readSessionInfo(null), null);
});

test("Ramp's window asks for USDC on Base for the trader's address", () => {
  const url = new URL(rampWidgetUrl({ hostApiKey: "host-key-123", address: ADDRESS, amount: 250n * DOLLAR, appName: "Dry Powder", logoUrl: "https://x.example/logo.png" }));
  assert.equal(url.origin, "https://app.ramp.network");
  assert.equal(url.searchParams.get("userAddress"), ADDRESS);
  assert.equal(url.searchParams.get("enabledCryptoAssets"), "BASE_USDC");
  assert.equal(url.searchParams.get("fiatValue"), "250.00");
  assert.equal(url.searchParams.get("hostApiKey"), "host-key-123");
});

// ─────────────── runs ───────────────

test("practice: mints the amount, then waits for it on chain like a real purchase", async () => {
  const minted = [];
  const run = startPractice({ address: ADDRESS, amount: 250n * DOLLAR }, {
    readBalance: balances(1_000n * DOLLAR, 1_000n * DOLLAR, 1_250n * DOLLAR),
    mint: async (amount) => {
      minted.push(amount);
      return `0x${"ab".repeat(32)}`;
    },
    intervalMs: 1,
  });
  const { types, last } = await collect(run);
  assert.deepEqual(minted, [250n * DOLLAR]);
  assert.deepEqual(types, ["waiting", "tx", "hint", "arrived"]);
  assert.deepEqual(last, { type: "arrived", received: 250n * DOLLAR, network: "arc" });
});

test("practice: a refused mint ends the run with the reason", async () => {
  const run = startPractice({ address: ADDRESS, amount: 50n * DOLLAR }, {
    readBalance: balances(0n),
    mint: async () => {
      throw new Error("User rejected the request.");
    },
    intervalMs: 1,
  });
  const { last } = await collect(run);
  assert.equal(last.type, "failed");
  assert.equal(last.message, "User rejected the request.");
});

test("session: opens the provider's window, trusts only its origin, and waits for USDC on Arc", async () => {
  const server = fakeFetch(async () => ({ body: { widgetUrl: "https://global.transak.com/?apiKey=k&sessionId=one" } }));
  const run = startSession({ address: ADDRESS, amount: 250n * DOLLAR }, { readBalance: balances(5n * DOLLAR, 5n * DOLLAR, 5n * DOLLAR, 105n * DOLLAR), sessionUrl: SESSION, kind: "transak", fetch: server, intervalMs: 2 });
  const events = [];
  run.on((e) => {
    events.push(e);
    if (e.type === "widget") {
      // A message from another origin is not a hint; the provider's own is.
      assert.equal(run.message({ origin: "https://evil.example", data: { event_id: "TRANSAK_ORDER_SUCCESSFUL" } }), null);
      assert.equal(run.message({ origin: e.widget.origin, data: { event_id: "TRANSAK_ORDER_SUCCESSFUL" } }), "payment-made");
    }
  });
  const last = await run.done;
  const body = JSON.parse(server.calls[0].init.body);
  assert.deepEqual(body, { address: ADDRESS, amount: "250.00", currency: "USD" });
  assert.equal(server.calls[0].init.method, "POST");
  const widget = events.find((e) => e.type === "widget").widget;
  assert.equal(widget.mode, "iframe");
  assert.equal(widget.origin, "https://global.transak.com");
  // $100 arrived for a $250 payment (below the floor), but the window said it was paid: it counts.
  assert.deepEqual(last, { type: "arrived", received: 100n * DOLLAR, network: "arc" });
});

test("session: a cancelled or failed payment ends the run; a refused window is never opened", async () => {
  const server = fakeFetch(async () => ({ body: { widgetUrl: "https://global.transak.com/?sessionId=two" } }));
  for (const [event, type] of [["TRANSAK_ORDER_CANCELLED", "cancelled"], ["TRANSAK_ORDER_FAILED", "failed"]]) {
    const run = startSession({ address: ADDRESS, amount: 50n * DOLLAR }, { readBalance: balances(0n), sessionUrl: SESSION, kind: "transak", fetch: server, intervalMs: 5 });
    run.on((e) => {
      if (e.type === "widget") run.message({ origin: e.widget.origin, data: { event_id: event } });
    });
    assert.equal((await run.done).type, type);
  }
  const phishing = fakeFetch(async () => ({ body: { widgetUrl: "https://pay-transak.example/" } }));
  const popup = fakePopup();
  const refused = startSession({ address: ADDRESS, amount: 50n * DOLLAR }, { readBalance: balances(0n), sessionUrl: SESSION, kind: "transak", fetch: phishing, popup, intervalMs: 5 });
  const { types, last } = await collect(refused);
  assert.ok(!types.includes("widget"));
  assert.match(last.message, /not Transak/);
  assert.equal(popup.location.href, "about:blank");
  assert.equal(popup.closedByRun, true);
  const limited = fakeFetch(async () => ({ status: 429, body: { error: "Too many requests" } }));
  const slow = await collect(startSession({ address: ADDRESS, amount: 50n * DOLLAR }, { readBalance: balances(0n), sessionUrl: SESSION, kind: "transak", fetch: limited }));
  assert.match(slow.last.message, /Too many payment windows/);
});

test("session in a separate window: the run navigates it, notices when it closes, and closes it when stopped", async () => {
  const server = fakeFetch(async () => ({ body: { widgetUrl: "https://global.transak.com/?sessionId=three" } }));
  const popup = fakePopup();
  const run = startSession({ address: ADDRESS, amount: 50n * DOLLAR }, { readBalance: balances(0n), sessionUrl: SESSION, kind: "transak", fetch: server, popup, popupPollMs: 1, intervalMs: 50 });
  const hints = [];
  run.on((e) => {
    if (e.type === "widget") {
      assert.equal(e.widget.mode, "popup");
      popup.closed = true; // the trader closes it
    }
    if (e.type === "hint") hints.push(e.hint);
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(popup.location.href, "https://global.transak.com/?sessionId=three");
  assert.deepEqual(hints, ["closed"]);
  run.stop();
  assert.equal((await run.done).type, "stopped");
});

test("ramp: opens Ramp's window inside the click and waits for USDC on Base", async () => {
  const opened = [];
  const run = startRamp({ address: ADDRESS, amount: 100n * DOLLAR }, {
    readBalance: balances(0n, 0n, usd(95.5)),
    hostApiKey: "host-key-123",
    appName: "Dry Powder",
    logoUrl: "https://x.example/logo.png",
    open: (url) => {
      opened.push(url);
      return fakePopup();
    },
    intervalMs: 1,
  });
  // Opened synchronously, before any await: the browser only allows a pop-up during the click.
  assert.equal(opened.length, 1);
  assert.match(opened[0], /userAddress=0x00000000000000000000000000000000000000AB/);
  const { last } = await collect(run);
  assert.deepEqual(last, { type: "arrived", received: usd(95.5), network: "base" });
  const blocked = await collect(startRamp({ address: ADDRESS, amount: 100n * DOLLAR }, { readBalance: balances(0n), hostApiKey: "k", appName: "a", logoUrl: "https://x.example/l.png", open: () => null }));
  assert.match(blocked.last.message, /blocked Ramp's window/);
});

test("a purchase still on its way is kept and picked back up for the patience that is left", async () => {
  const now = 1_800_000_000_000;
  const pending = { provider: "session", network: "arc", chainId: 5042, address: ADDRESS, token: "0x3600000000000000000000000000000000000000", amount: "250000000", baseline: "5000000", startedAt: now - 60_000 };
  assert.deepEqual(revivePending(pending, now), pending);
  assert.equal(revivePending({ ...pending, startedAt: now - PENDING_PATIENCE_MS - 1 }, now), null);
  assert.equal(revivePending({ ...pending, provider: "practice" }, now), null);
  assert.equal(revivePending({ ...pending, baseline: "-1" }, now), null);
  assert.equal(revivePending({ ...pending, address: "0x1234" }, now), null);
  assert.equal(revivePending("junk", now), null);
  const { last } = await collect(resumePending({ ...pending, startedAt: Date.now() }, { readBalance: balances(5n * DOLLAR, 245n * DOLLAR), intervalMs: 1 }));
  assert.deepEqual(last, { type: "arrived", received: 240n * DOLLAR, network: "arc" });
});

// ─────────────── settings and the CCTP route ───────────────

const ADDRS = { PERP_ENGINE_ADDRESS: "0x0000000000000000000000000000000000000001", ENGINE_LENS_ADDRESS: "0x0000000000000000000000000000000000000002", HOUSE_VAULT_ADDRESS: "0x0000000000000000000000000000000000000003", REWARD_TOKEN_ADDRESS: "0x0000000000000000000000000000000000000004" };

test("card settings come from config.json or the environment, never from the URL; absent hides them", () => {
  const plain = readRuntimeConfig(ADDRS);
  assert.equal(plain.ok, true);
  assert.equal(plain.config.onrampSessionUrl, null);
  assert.equal(plain.config.rampHostApiKey, null);
  const set = readRuntimeConfig({ ...ADDRS, ...rawFromJson({ onrampSessionUrl: SESSION, rampHostApiKey: "pk_live_abc123" }) });
  assert.equal(set.config.onrampSessionUrl, SESSION);
  assert.equal(set.config.rampHostApiKey, "pk_live_abc123");
  const insecure = readRuntimeConfig({ ...ADDRS, ONRAMP_SESSION_URL: "http://pay.example/session" });
  assert.equal(insecure.ok, false);
  assert.match(insecure.problems.join(" "), /ONRAMP_SESSION_URL must be an https URL/);
  assert.equal(readRuntimeConfig({ ...ADDRS, RAMP_HOST_API_KEY: "has spaces in it" }).ok, false);
  // A crafted link cannot set them.
  const { raw, used } = rawFromQuery(new URLSearchParams({ onrampSessionUrl: "https://evil.example", onramp: "https://evil.example", rampHostApiKey: "x" }), true);
  assert.deepEqual(raw, {});
  assert.deepEqual(used, []);
  for (const key of CONFIG_KEYS.filter((k) => /ONRAMP|RAMP_/.test(k.env))) assert.equal(key.query, null, key.env);
});

test("a burn from Base mainnet uses Circle's mainnet contracts; every testnet route is unchanged", () => {
  assert.equal(cctpNetworkFor(8453), CCTP_MAINNET);
  assert.equal(cctpNetworkFor(84532), CCTP);
  for (const s of CCTP_SOURCES) {
    assert.equal(cctpNetworkFor(s.chain.id), CCTP);
    assert.equal(sourceByChainId(s.chain.id), s);
  }
  const base = sourceByChainId(8453);
  assert.equal(base.domain, 6);
  assert.equal(base.chain.testnet ?? false, false);
  assert.equal(base.usdc, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(CCTP_MAINNET.arcDomain, CCTP.arcDomain);
  assert.equal(feesUrl(6, 26, true, CCTP_MAINNET.iris), "https://iris-api.circle.com/v2/burn/USDC/fees/6/26?forward=true");
  assert.equal(feesUrl(6, 26, false), `${CCTP.iris}/v2/burn/USDC/fees/6/26`);
  assert.match(messagesUrl(6, "0x01", CCTP_MAINNET.iris), /^https:\/\/iris-api\.circle\.com\/v2\/messages\/6\?transactionHash=0x01$/);
});
