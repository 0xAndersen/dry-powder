// Sign to trade (docs/sign-to-trade.md): instant trading set up with one signature and no gas. A key is made in this
// browser, the owner signs AgentAccountFactory.setupMessage for it with personal_sign (on any network: no switch),
// and the set-up relay sends createAccountWithAgentBySig, paying the gas and giving the key a little of its own. On a
// practice deployment the relay also puts the practice dollars in the account. Without a healthy relay the app keeps
// the one-transaction set-up (session-flows.ts).
import { zeroAddress, type Address, type Chain, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { TxApi } from "@/hooks/use-tx";
import { agentAccountAbi, agentAccountFactoryAbi } from "./abi";
import { erc20Abi } from "./abis-extra";
import { agentSetupHash, agentSetupMessage } from "./agent-setup";
import type { RuntimeConfig } from "./config";
import { UserFacingError } from "./errors";
import { saveSession, sessionClient, setTradeFrom, type Session } from "./session";
import { mintIntoAccount, type SessionPolicy } from "./session-flows";
import { forgetSetup, rememberSetup, setupLines, type SetupLine } from "./setup-display";
import { postSetup, RelayError, type Relay, type SetupAnswer } from "./setup-relay";

/**
 * What the sign-in sheet approves: a week, up to 5000x (the top Turbo band, so the key never stands between a trader
 * and a band the venue has opened; each trade's own leverage is the ticket's choice), at most 10,000 margin per order.
 * The signature path runs only where a relay is configured, which today is Practice.
 */
export const SIGN_TO_TRADE_POLICY: SessionPolicy = { durationSeconds: 7 * 86_400, maxLeverage: 5000, maxMargin: 10_000_000_000n };
/**
 * The daily margin budget a signed set-up gives the key (the factory requires one): one order's worth a day until the
 * app lets the trader choose it (a follow-on of docs/decisions/0157).
 */
export const SIGN_TO_TRADE_PER_DAY = 10_000_000_000n;
/** How long a signed set-up stays usable. The relay takes at most 15 minutes. */
export const SETUP_DEADLINE_SECONDS = 10 * 60;

export type PreparedSetup = {
  session: Session;
  message: string;
  /** The set-up hash (setupHash), which binds every parameter. */
  hash: Hex;
  /** The message carries the hash, so its last characters can be matched against the wallet's prompt. */
  hashShown: boolean;
  nonce: bigint;
  expiry: number;
  deadline: number;
  /** The key's daily margin budget, in the signed message. */
  perDay: bigint;
  lines: SetupLine[];
};

export type SignToTradeContext = {
  cfg: RuntimeConfig;
  chain: Chain;
  rpcUrls: readonly string[];
  api: TxApi;
  /** The wallet that owns the account and signs (a browser wallet, the passkey wallet, or a practice key). */
  owner: Address;
  /** personal_sign of `message` by the owner. */
  sign: (message: string) => Promise<Hex>;
  relay: Relay;
  /** Runs once the key and the message exist, before the signature: screens show them beside the request. */
  onPrepared?: (prepared: PreparedSetup) => void;
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Everything before the signature: this browser's key for the owner (the one it already has, else a new one), the
 * owner's nonce on the factory, the expiry and deadline from the chain's clock, and the exact message.
 */
export async function prepareSetup(ctx: Pick<SignToTradeContext, "cfg" | "chain" | "rpcUrls" | "owner">, policy: SessionPolicy, previous: Session | null): Promise<PreparedSetup> {
  const { cfg, chain, rpcUrls, owner } = ctx;
  const factory = cfg.agentFactory;
  if (!factory) throw new UserFacingError("This deployment has no trading accounts, so instant trading is not available.");
  const mine = previous && previous.chainId === cfg.chainId && same(previous.factory, factory) && same(previous.owner, owner) ? previous : null;
  const key = mine?.key ?? generatePrivateKey();
  const agent = privateKeyToAccount(key).address;
  const client = sessionClient(chain, rpcUrls, key);
  const [nonce, existing, block] = await Promise.all([
    client.readContract({ address: factory, abi: agentAccountFactoryAbi, functionName: "nonces", args: [owner] }),
    client.readContract({ address: factory, abi: agentAccountFactoryAbi, functionName: "accountOf", args: [owner] }),
    client.getBlock(),
  ]);
  const account =
    existing !== zeroAddress ? existing : await client.readContract({ address: factory, abi: agentAccountFactoryAbi, functionName: "predictAccount", args: [owner] });
  const now = Number(block.timestamp);
  const expiry = now + policy.durationSeconds;
  const deadline = now + SETUP_DEADLINE_SECONDS;
  const params = { chainId: cfg.chainId, factory, owner, agent, expiry, maxLeverage: policy.maxLeverage, maxMargin: policy.maxMargin, perDay: SIGN_TO_TRADE_PER_DAY, nonce, deadline };
  const hash = agentSetupHash(params);
  const message = agentSetupMessage(params);
  const hashShown = message.toLowerCase().includes(hash.toLowerCase());
  const session: Session = {
    chainId: cfg.chainId,
    factory,
    owner,
    account,
    agent,
    key,
    expiry: mine?.status === "active" ? mine.expiry : 0,
    maxLeverage: policy.maxLeverage,
    maxMargin: policy.maxMargin.toString(),
    createdAt: mine?.createdAt ?? Math.floor(Date.now() / 1000),
    status: mine?.status === "active" ? "active" : "pending",
  };
  return {
    session,
    message,
    hash,
    hashShown,
    nonce,
    expiry,
    deadline,
    perDay: SIGN_TO_TRADE_PER_DAY,
    lines: setupLines({ agent, expiry, maxLeverage: policy.maxLeverage, maxMargin: policy.maxMargin, hash, hashShown, now }, cfg.collateralSymbol),
  };
}

/** Waits until the chain shows the owner's account with this key approved until `expiry`. */
async function approvedAccount(ctx: Pick<SignToTradeContext, "cfg" | "chain" | "rpcUrls" | "owner">, session: Session, expiry: number): Promise<Address> {
  const client = sessionClient(ctx.chain, ctx.rpcUrls, session.key);
  for (let attempt = 0; ; attempt += 1) {
    try {
      const account = await client.readContract({ address: session.factory, abi: agentAccountFactoryAbi, functionName: "accountOf", args: [ctx.owner] });
      if (account !== zeroAddress) {
        const [until] = await client.readContract({ address: account, abi: agentAccountAbi, functionName: "agents", args: [session.agent] });
        if (Number(until) === expiry) return account;
      }
    } catch {
      // An RPC hiccup: read again.
    }
    if (attempt >= 30) throw new UserFacingError("The set-up was sent, but the trading account does not show the key yet. Reload in a minute.");
    await sleep(700);
  }
}

/** Practice: the relay's practice dollars arriving, else the key mints them itself (it has gas from the set-up). */
async function practiceFunds(ctx: SignToTradeContext, session: Session, answer: SetupAnswer): Promise<void> {
  const { cfg, chain, rpcUrls, api } = ctx;
  const client = sessionClient(chain, rpcUrls, session.key);
  const enough = 100_000_000n;
  const balance = () => client.readContract({ address: cfg.usdc, abi: erc20Abi, functionName: "balanceOf", args: [session.account] }).catch(() => 0n);
  const minted = Number(answer.practice?.minted ?? 0) > 0;
  for (let attempt = 0; attempt < (minted ? 20 : 2); attempt += 1) {
    if ((await balance()) >= enough) return;
    await sleep(500);
  }
  try {
    await mintIntoAccount({ cfg, chain, rpcUrls, api }, session);
  } catch {
    // Instant trading is on either way; practice money is one tap away in the account panel.
  }
}

/**
 * Turns instant trading on with one signature: prepares the key and the message, asks the owner to sign, has the
 * relay send it, waits for the chain to show the key approved, and on a practice deployment for the practice dollars.
 * Saves the key before anything is sent for it, so a reload never strands the gas the relay gives it.
 */
export async function enableBySignature(ctx: SignToTradeContext, policy: SessionPolicy, previous: Session | null): Promise<Session> {
  const { cfg, api, owner, relay } = ctx;
  api.preparing("Preparing your trading key");
  const prepared = await prepareSetup(ctx, policy, previous);
  saveSession(prepared.session);
  ctx.onPrepared?.(prepared);
  rememberSetup(prepared.message, { title: "Approve a trading key", lines: prepared.lines });
  api.preparing("Sign once in your wallet: no gas, no network switch");
  let signature: Hex;
  try {
    signature = await ctx.sign(prepared.message);
  } finally {
    forgetSetup(prepared.message);
  }
  // The relay takes a plain 65-byte signature; a smart wallet's longer one goes the transaction way.
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new UserFacingError("Your wallet signs in a way the free set-up does not take yet (a smart wallet). Set up with a transaction instead.");
  }
  api.preparing("Setting up your trading account");
  let answer: SetupAnswer;
  try {
    answer = await postSetup(relay.url, {
      owner,
      agent: prepared.session.agent,
      expiry: prepared.expiry,
      maxLeverage: policy.maxLeverage,
      maxMargin: policy.maxMargin,
      deadline: prepared.deadline,
      signature,
    });
  } catch (error) {
    throw error instanceof RelayError ? new UserFacingError(error.message) : error;
  }
  if (answer.txHash) await api.send("Setting up your trading account", async () => answer.txHash!);
  const account = await approvedAccount(ctx, prepared.session, prepared.expiry);
  const session: Session = { ...prepared.session, account, expiry: prepared.expiry, status: "active" };
  saveSession(session);
  setTradeFrom(owner, "account", cfg.chainId);
  if (cfg.collateralIsTest) await practiceFunds(ctx, session, answer);
  return session;
}
