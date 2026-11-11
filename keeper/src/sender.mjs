// Every transaction the keeper sends goes through here: one lane per account, so no two transactions ever share a
// nonce, however many paths (price reactions, the fast loop, the slow loop) send at once.
//
// A lane serialises only what needs serialising: taking the next nonce, signing and broadcasting. Simulation and
// gas estimation run before (concurrently, one round trip), and waiting for the receipt after, so a liquidation
// never waits behind another transaction's confirmation: it is broadcast with the next nonce right away and mined
// right after it. Waiting senders are served by priority (liquidations, then fills, then price pushes, then the
// rest), first come first served within one.
//
// The nonce is kept locally (no eth_getTransactionCount per send) and re-read from the chain after anything that
// leaves it in doubt (a nonce error, a failed broadcast, a missing receipt). Transactions are signed locally and
// sent raw. Receipts are polled by one poller per lane, lowest nonce first (an account's transactions are mined in
// nonce order), so any number of transactions in flight costs one call per poll interval plus one per receipt.
import { encodeFunctionData, keccak256 } from "viem";

export const PRIORITY = { liquidation: 0, fill: 1, publish: 2, other: 3 };

/**
 * Gas limit for a transaction estimated at `gas`. eth_estimateGas finds the least gas that works on the state it
 * ran on; the transaction runs in a later block on a state other transactions may have changed (an addition to
 * a position becomes a new position when the trader closed in between, funding accrues, the vault marks more
 * positions), and a tight limit then runs out. A quarter more, plus room for a few fresh storage slots.
 */
export const withHeadroom = (gas) => (gas * 5n) / 4n + 50_000n;

const NONCE_TROUBLE = /nonce too low|nonce too high|invalid nonce|nonce has already been used|replacement transaction underpriced|already imported/i;
const ALREADY_KNOWN = /already known|known transaction/i;
const text = (e) => {
  const parts = [];
  for (let x = e; x; x = x.cause) parts.push(x.details, x.shortMessage, x.message);
  return parts.filter(Boolean).join(" | ");
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeLane() {
  const waiting = [];
  let busy = false;
  let seq = 0;
  return {
    nonce: null,
    sent: 0,
    resyncs: 0,
    inFlight: 0,
    pending: [], // broadcast, receipt not seen yet: [{ hash, nonce, until, resolve, reject }], by nonce
    polling: false,
    acquire(priority) {
      if (!busy) {
        busy = true;
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        waiting.push({ priority, seq: seq++, resolve });
        waiting.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      });
    },
    release() {
      const next = waiting.shift();
      if (next) next.resolve();
      else busy = false;
    },
    queued: () => waiting.length,
  };
}

/** At most `n` holders at once; the rest wait their turn. */
export function makeGate(n) {
  let free = Math.max(1, n);
  const queue = [];
  return {
    acquire() {
      if (free > 0) {
        free -= 1;
        return Promise.resolve();
      }
      return new Promise((resolve) => queue.push(resolve));
    },
    release() {
      const next = queue.shift();
      if (next) next();
      else free += 1;
    },
  };
}

/**
 * @param {object} o
 * @param {import("viem").PublicClient} o.pub
 * @param {number} o.chainId
 * @param {() => Promise<{ maxFeePerGas: bigint, maxPriorityFeePerGas: bigint }>} o.fees
 */
export function makeSender({ pub, chainId, fees, receiptPollMs = 250, urgentPollMs = Math.min(100, receiptPollMs), receiptTimeoutMs = 60_000, now = Date.now }) {
  const lanes = new Map();
  const laneOf = (address) => {
    const k = address.toLowerCase();
    if (!lanes.has(k)) lanes.set(k, makeLane());
    return lanes.get(k);
  };

  /** Takes the lane, signs `tx` with the next nonce and broadcasts it. */
  async function submit(wallet, lane, tx, priority) {
    const address = wallet.account.address;
    await lane.acquire(priority);
    try {
      for (let attempt = 0; ; attempt += 1) {
        if (lane.nonce === null) lane.nonce = await pub.getTransactionCount({ address, blockTag: "pending" });
        const nonce = lane.nonce;
        const serializedTransaction = await wallet.account.signTransaction({ chainId, type: "eip1559", nonce, value: 0n, ...(await fees()), ...tx });
        try {
          const hash = await pub.sendRawTransaction({ serializedTransaction });
          lane.nonce = nonce + 1;
          lane.sent += 1;
          return { hash, nonce, sentAt: now() };
        } catch (e) {
          const why = text(e);
          // Our own earlier broadcast of this very transaction got through.
          if (ALREADY_KNOWN.test(why)) {
            lane.nonce = nonce + 1;
            lane.sent += 1;
            return { hash: keccak256(serializedTransaction), nonce, sentAt: now() };
          }
          lane.nonce = null;
          if (attempt === 0 && NONCE_TROUBLE.test(why)) {
            // Someone else used this key (a keeper handing over), or a transaction was dropped: re-read and retry.
            lane.resyncs += 1;
            continue;
          }
          throw e;
        }
      }
    } finally {
      lane.release();
    }
  }

  async function poll(lane) {
    lane.polling = true;
    try {
      while (lane.pending.length > 0) {
        const p = lane.pending[0];
        let r = null;
        try {
          r = await pub.getTransactionReceipt({ hash: p.hash });
        } catch {
          // Not mined yet (viem throws for a null receipt) or a transient RPC error: poll again.
        }
        if (r) {
          lane.pending.shift();
          p.resolve(r);
          continue; // the next one may be in the same block
        }
        if (now() > p.until) {
          lane.pending.shift();
          // Dropped or stuck: the next send re-reads the nonce from the chain.
          lane.nonce = null;
          p.reject(new Error(`no receipt for ${p.hash} after ${receiptTimeoutMs} ms`));
          continue;
        }
        // Faster while a liquidation or a fill waits: the receipt is how its latency is measured.
        await sleep(lane.pending.some((x) => x.urgent) ? urgentPollMs : receiptPollMs);
      }
    } finally {
      lane.polling = false;
    }
  }

  const receipt = (lane, sent, urgent = false) =>
    new Promise((resolve, reject) => {
      lane.pending.push({ hash: sent.hash, nonce: sent.nonce, until: now() + receiptTimeoutMs, urgent, resolve, reject });
      lane.pending.sort((a, b) => a.nonce - b.nonce);
      if (!lane.polling) poll(lane);
    });

  /**
   * Simulates `functionName` on `address` (which names any revert), estimates its gas, then broadcasts it through
   * the sender's lane and waits for the receipt. `abi` should include every error the call can raise.
   * With `gas` given it skips both and broadcasts at once with that limit (the urgent path: a round trip saved is
   * a quarter of an Arc block; a lost race then costs the gas of a revert instead of nothing).
   * Throws on a revert (simulated or on-chain; `data.errorName` names it when it can be named). Returns null in a
   * dry run, else { receipt, hash, gas, sentAt, confirmedAt }. `onSent` runs once it is broadcast.
   */
  async function send(wallet, { address, abi, functionName, args, priority = PRIORITY.other, dryRun = false, onSent, gas: fixedGas }) {
    let gas = fixedGas;
    if (gas === undefined || dryRun) {
      const [sim, est] = await Promise.allSettled([
        pub.simulateContract({ account: wallet.account, address, abi, functionName, args }),
        // By address, not the local account, as eth_estimateGas from the sender.
        pub.estimateContractGas({ account: wallet.account.address, address, abi, functionName, args }),
      ]);
      if (sim.status === "rejected") throw sim.reason;
      if (est.status === "rejected") throw est.reason;
      if (dryRun) return null;
      gas = withHeadroom(est.value);
    }
    const lane = laneOf(wallet.account.address);
    lane.inFlight += 1;
    try {
      const sent = await submit(wallet, lane, { to: address, data: encodeFunctionData({ abi, functionName, args }), gas }, priority);
      onSent?.(sent);
      const r = await receipt(lane, sent, priority <= PRIORITY.fill);
      const confirmedAt = now();
      if (r.status !== "success") {
        if (r.gasUsed * 100n >= gas * 99n) {
          const oog = new Error(`${functionName} ran out of gas (${r.gasUsed} of ${gas}): ${sent.hash}`);
          oog.data = { errorName: "OutOfGas" };
          throw oog;
        }
        // Usually a lost race: another transaction (a trader's cancel, close or moved trigger) landed between the
        // simulation and this one. The receipt carries no reason, so replay the call on the new state to name it.
        const failed = new Error(`${functionName} reverted on-chain: ${sent.hash}`);
        try {
          await pub.simulateContract({ account: wallet.account, address, abi, functionName, args });
        } catch (replay) {
          for (let x = replay; x; x = x.cause) {
            if (x.data?.errorName) {
              failed.data = { errorName: x.data.errorName };
              break;
            }
          }
          if (!failed.data) failed.cause = replay;
        }
        throw failed;
      }
      return { receipt: r, hash: sent.hash, gas, sentAt: sent.sentAt, confirmedAt };
    } finally {
      lane.inFlight -= 1;
    }
  }

  /** A plain value transfer through the same lanes (gas top-ups). */
  async function transfer(wallet, to, value, priority = PRIORITY.other) {
    const lane = laneOf(wallet.account.address);
    lane.inFlight += 1;
    try {
      const sent = await submit(wallet, lane, { to, value, gas: 21_000n }, priority);
      const r = await receipt(lane, sent);
      if (r.status !== "success") throw new Error(`transfer reverted: ${sent.hash}`);
      return { receipt: r, hash: sent.hash, sentAt: sent.sentAt, confirmedAt: now() };
    } finally {
      lane.inFlight -= 1;
    }
  }

  return {
    send,
    transfer,
    status: () => Object.fromEntries([...lanes].map(([a, l]) => [a, { nonce: l.nonce, sent: l.sent, inFlight: l.inFlight, queued: l.queued(), awaitingReceipt: l.pending.length, resyncs: l.resyncs }])),
  };
}
