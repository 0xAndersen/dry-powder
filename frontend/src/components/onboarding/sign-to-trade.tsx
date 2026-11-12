"use client";

import { useState } from "react";
import { useConfig, useDisconnect } from "wagmi";
import { signMessage } from "wagmi/actions";
import { openSignIn } from "@/components/onboarding/open-sheets";
import { useApp } from "@/components/providers";
import { TxStatus } from "@/components/tx-status";
import { Sheet } from "@/components/ui/sheet";
import { useLocalStore } from "@/hooks/use-local-store";
import { useSetupRelay } from "@/hooks/use-setup-relay";
import { useTradingAccount } from "@/hooks/use-trading-account";
import { useTx } from "@/hooks/use-tx";
import { useWallet } from "@/hooks/use-wallet";
import { UserFacingError } from "@/lib/errors";
import { fmtUsdc, shortAddress } from "@/lib/format";
import { findPracticeOwner, practiceOwnerFor, practiceOwners, practiceSigner } from "@/lib/practice-owner";
import type { Session } from "@/lib/session";
import { durationWords } from "@/lib/setup-display";
import type { Relay } from "@/lib/setup-relay";
import { enableBySignature, SIGN_TO_TRADE_POLICY, type PreparedSetup, type SignToTradeContext } from "@/lib/sign-to-trade";
import { toast } from "@/lib/toasts";

/** "10,000" when the relay puts practice dollars in new accounts, else null. */
function practiceAmount(relay: Relay | null): string | null {
  const n = Number(relay?.health.practiceDollars ?? 0);
  return n > 0 ? n.toLocaleString("en-US") : null;
}

function doneMessage(symbol: string, dollars: string | null): string {
  return dollars
    ? `Instant trading is on and ${dollars} practice ${symbol} are in your trading account. Pick a market: up or down.`
    : "Instant trading is on. Orders go out without pop-ups.";
}

/**
 * "Try it without a wallet" (lib/practice-owner.ts): a practice owner key kept in this browser signs its own set-up,
 * with no prompt, and the relay sends it. Practice deployments only. Used by Start practicing and by the sign-in
 * sheet's "Practice on this device, no wallet". Returns what to tell the trader.
 */
export async function practiceWithoutWallet(ctx: Omit<SignToTradeContext, "owner" | "sign">, previous: Session | null): Promise<string> {
  const { cfg, relay } = ctx;
  if (!cfg.collateralIsTest || !cfg.agentFactory) throw new UserFacingError("Practice without a wallet is for practice deployments only.");
  const owner = practiceOwnerFor(cfg.chainId, cfg.agentFactory);
  await enableBySignature({ ...ctx, owner: owner.address, sign: practiceSigner(owner) }, SIGN_TO_TRADE_POLICY, previous);
  return doneMessage(cfg.collateralSymbol, practiceAmount(relay));
}

/** What the key may do, in words, before anything is signed. */
function KeyLimits({ symbol, dollars }: { symbol: string; dollars: string | null }) {
  const p = SIGN_TO_TRADE_POLICY;
  return (
    <ul className="grid gap-2 text-[0.8125rem] text-muted" data-testid="sign-limits">
      <li>
        <span className="text-text">A new trading key in this browser</span> places your orders from your own trading account: no pop-up per order.
      </li>
      <li>
        <span className="text-text">
          Up to {p.maxLeverage.toLocaleString("en-US")}x and {fmtUsdc(p.maxMargin, 0)} {symbol} margin per order, for {durationWords(p.durationSeconds)}.
        </span>{" "}
        Revoke it any time.
      </li>
      <li>
        <span className="text-text">It can never withdraw.</span> Only your wallet moves funds out; the limits are enforced on-chain.
      </li>
      {dollars ? (
        <li>
          <span className="text-text">
            {dollars} practice {symbol}
          </span>{" "}
          land in the account. None of it is real money.
        </li>
      ) : null}
    </ul>
  );
}

/** Beside the wallet's prompt: what the signature approves, from the parameters the app hashed, to compare with it. */
function PendingRequest({ prepared }: { prepared: PreparedSetup }) {
  return (
    <div className="notice grid gap-2 text-[0.8125rem]" data-testid="sign-request">
      <p className="text-text">
        Your wallet asks you to sign Dry Powder's approval of this key
        {prepared.hashShown ? (
          <>
            {" "}
            (its code ends in <span className="num">{`…${prepared.hash.slice(-6)}`}</span>)
          </>
        ) : null}
        . Signing approves only this:
      </p>
      <dl className="grid gap-1.5">
        {prepared.lines.map((line) => (
          <div key={line.label} className="kv">
            <dt>{line.label}</dt>
            <dd className="text-right wrap-anywhere">{line.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/**
 * The sign-in sheet once a wallet is connected and the set-up relay is healthy: instant trading with one signature,
 * no gas, no faucet and no network switch (docs/sign-to-trade.md). `relay` null while the relay is still being
 * checked. Closes itself once trading is on. `onUseTransaction` switches the sheet to the one-transaction set-up.
 */
export function SignToTradeSheet({ relay, onClose, onUseTransaction }: { relay: Relay | null; onClose: () => void; onUseTransaction?: () => void }) {
  const { config: cfg, chain, rpcUrls } = useApp();
  const wagmi = useConfig();
  const wallet = useWallet();
  const trading = useTradingAccount();
  const { disconnect } = useDisconnect();
  const tx = useTx();
  const [prepared, setPrepared] = useState<PreparedSetup | null>(null);
  const sym = cfg.collateralSymbol;
  const dollars = practiceAmount(relay);

  const sign = () =>
    void tx
      .run(async (api) => {
        const owner = wallet.address;
        if (!owner || !relay) throw new UserFacingError("Connect your wallet first.");
        await enableBySignature(
          { cfg, chain, rpcUrls, api, owner, relay, sign: (message) => signMessage(wagmi, { account: owner, message }), onPrepared: setPrepared },
          SIGN_TO_TRADE_POLICY,
          trading.session,
        );
        return doneMessage(sym, dollars);
      })
      .then((ok) => {
        setPrepared(null);
        if (!ok) return;
        toast("ok", "You're set", doneMessage(sym, dollars));
        onClose();
      });

  return (
    <Sheet
      title="One signature to start"
      description="No gas, no faucet, no network switch: your wallet signs a message and sends nothing."
      onClose={onClose}
      testId="sign-in-sheet"
      footer={
        <div className="grid gap-2">
          <TxStatus state={tx.state} onDismiss={tx.reset} />
          <button type="button" className="btn btn-primary btn-lg w-full" disabled={tx.busy || !relay || !wallet.address} onClick={sign} data-testid="signin-sign">
            {tx.busy || !relay ? <span className="spinner" aria-hidden="true" /> : null}
            {!relay ? "Checking for the free set-up" : "Sign once to start"}
          </button>
        </div>
      }
    >
      <div className="grid gap-4">
        <dl className="grid gap-1.5 text-[0.8125rem]">
          <div className="kv">
            <dt>Signed in as</dt>
            <dd className="num" data-testid="signin-address">
              {wallet.address ? shortAddress(wallet.address) : "—"}
            </dd>
          </div>
        </dl>
        <KeyLimits symbol={sym} dollars={dollars} />
        {prepared ? (
          <PendingRequest prepared={prepared} />
        ) : (
          <p className="text-xs text-faint">While your wallet asks for the signature, the key and its limits appear here, from the same values the app signs for: check them against the request.</p>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-sm btn-ghost" disabled={tx.busy} onClick={() => disconnect()} data-testid="signin-signout">
            Sign out
          </button>
          {onUseTransaction ? (
            <button type="button" className="btn btn-sm btn-ghost" disabled={tx.busy} onClick={onUseTransaction} data-testid="signin-by-transaction">
              Set up with a transaction instead (needs gas on Arc)
            </button>
          ) : null}
        </div>
      </div>
    </Sheet>
  );
}

/** Shown while the account belongs to this browser's practice key: practice only, and what a wallet changes. */
function PracticeKeyLabel() {
  return (
    <div className="notice mt-4 grid max-w-[40rem] gap-1 text-[0.8125rem]" data-testid="practice-key-label">
      <p>
        <span className="font-semibold text-text">Practice account, no wallet.</span> A key kept in this browser owns it, and nothing in it is real money.
      </p>
      <p className="text-xs text-muted">Connect a wallet any time: it starts its own account, and nothing moves over from this one.</p>
    </div>
  );
}

/**
 * Practice deployments: the way in for a visitor who is not signed in. "Start practicing" opens the sign-in sheet
 * (connect, then one signature); "Try it without a wallet" makes a practice owner key in this browser that signs its
 * own set-up, with no prompt at all (only while the set-up relay is healthy). On the first-visit chooser and in Simple
 * mode's opening section; `onStart` runs once the visitor is on their way (the chooser closes).
 */
export function PracticeStart({ placement, onStart }: { placement: "chooser" | "hero"; onStart?: () => void }) {
  const { config: cfg, chain, rpcUrls } = useApp();
  const wallet = useWallet();
  const trading = useTradingAccount();
  const practice = cfg.collateralIsTest && cfg.agentFactory !== null;
  const { relay } = useSetupRelay(practice);
  const [owners] = useLocalStore(practiceOwners);
  const tx = useTx();
  if (!practice) return null;

  const mine = findPracticeOwner(owners, cfg.chainId, cfg.agentFactory);
  const onPracticeKey = !wallet.connected && trading.active && mine !== null && trading.session?.owner.toLowerCase() === mine.address.toLowerCase();
  if (onPracticeKey) return placement === "hero" ? <PracticeKeyLabel /> : null;
  if (wallet.connected || trading.active) return null;
  const dollars = practiceAmount(relay) ?? "10,000";

  const withoutWallet = () =>
    void tx
      .run(async (api) => {
        if (!relay || !cfg.agentFactory) throw new UserFacingError("The free set-up is not available right now. Connect a wallet instead.");
        return practiceWithoutWallet({ cfg, chain, rpcUrls, api, relay }, trading.session);
      })
      .then((ok) => {
        if (!ok) return;
        toast("ok", "Practice account ready", doneMessage(cfg.collateralSymbol, practiceAmount(relay)));
        onStart?.();
      });

  return (
    <div
      className={placement === "chooser" ? "grid gap-2 rounded-[16px] border border-line bg-raised p-4" : "mt-5 grid max-w-[40rem] gap-2"}
      data-testid={`practice-start-${placement}`}
    >
      {placement === "chooser" ? <p className="s-display text-[1.6rem]">New here? Practice first</p> : null}
      <p className="text-[0.8125rem] text-muted">
        {dollars} practice dollars to trade with. No gas, no faucet, no network switch: one signature and you&rsquo;re in.
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="inline-flex h-11 items-center rounded-full bg-text px-5 text-sm font-semibold text-panel disabled:opacity-60"
          disabled={tx.busy}
          onClick={() => {
            onStart?.();
            openSignIn();
          }}
          data-testid="practice-start"
        >
          Start practicing
        </button>
        {relay ? (
          <button
            type="button"
            className="inline-flex h-11 items-center gap-2 rounded-full border border-line-strong px-5 text-sm font-semibold disabled:opacity-60"
            disabled={tx.busy}
            onClick={withoutWallet}
            data-testid="practice-no-wallet"
          >
            {tx.busy ? <span className="spinner" aria-hidden="true" /> : null}
            Try it without a wallet
          </button>
        ) : null}
      </div>
      {relay ? (
        <p className="text-xs text-faint">
          Without a wallet, a practice key kept in this browser owns the account. Practice only: a wallet you connect later starts its own account, and nothing moves over.
        </p>
      ) : null}
      {tx.state.phase !== "idle" ? <TxStatus state={tx.state} onDismiss={tx.reset} /> : null}
    </div>
  );
}
