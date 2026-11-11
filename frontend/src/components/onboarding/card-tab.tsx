"use client";

// The funds sheet's Card tab: buy USDC on Arc with a card, Apple Pay or Google Pay without leaving the app, or, on a
// test deployment, a practice deposit that walks the same steps with nothing real. The providers and the arrival
// logic live in lib/onramp.ts; this file is the screen and the glue to the wallet, the chain and the CCTP flow.
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAccount, useBalance, useConfig } from "wagmi";
import { readContract } from "wagmi/actions";
import type { Address, Hex } from "viem";
import { openSignIn } from "@/components/onboarding/open-sheets";
import { isChainRead, useApp } from "@/components/providers";
import { useTradeContext } from "@/hooks/use-action-context";
import { useLocalStore } from "@/hooks/use-local-store";
import { useTradingAccount } from "@/hooks/use-trading-account";
import { useTx, type TxState } from "@/hooks/use-tx";
import { useWallet } from "@/hooks/use-wallet";
import { erc20Abi } from "@/lib/abis-extra";
import { submitTestMint } from "@/lib/actions";
import { fetchFees, sourceUsdcBalance, startCctpDeposit, type Eip1193 } from "@/lib/cctp";
import { cctpNetworkFor, planBurn, sourceByChainId } from "@/lib/cctp-core";
import { IS_STATIC_BUILD, type RuntimeConfig } from "@/lib/config";
import { humanizeError, UserFacingError } from "@/lib/errors";
import { shortAddress } from "@/lib/format";
import { currentRoute, hrefFor, staticBaseUrl, stickyQuery } from "@/lib/nav";
import {
  ARC_USDC,
  DEFAULT_AMOUNT,
  LIVE_MODE_LINE,
  PRESETS,
  availableProviders,
  checkAmount,
  describeProvider,
  fetchSessionInfo,
  money,
  rampRoute,
  resumePending,
  revivePending,
  startPractice,
  startRamp,
  startSession,
  watchArrival,
  type OnrampHint,
  type OnrampInfo,
  type OnrampProviderId,
  type OnrampRun,
  type OnrampWidget,
  type PendingPurchase,
  type Watch,
} from "@/lib/onramp";
import { PASSKEY_CONNECTOR_ID } from "@/lib/passkey-wallet";
import { createLocalStore } from "@/lib/storage";
import { MODE_HOME, uiMode } from "@/lib/ui-mode";

/** Below this much gas a wallet cannot send the practice mint (18 decimals: 0.01 USDC). */
const PRACTICE_GAS_FLOOR = 10_000_000_000_000_000n;

/** A live purchase still on its way, so closing the sheet or reloading does not lose track of it. */
const pendingPurchase = createLocalStore<PendingPurchase | null>("dp:onramp-pending:v1", null, (stored) => revivePending(stored, Date.now()));

type Running = {
  phase: "running";
  run: OnrampRun;
  amount: bigint;
  /** Where it lands, in words: "on Arc", "in your trading account", "on Base". */
  where: string;
  widget: OnrampWidget | null;
  hint: OnrampHint | null;
  received: bigint;
  hash: Hex | null;
  resumed: boolean;
};

type Flow =
  | { phase: "idle" }
  | Running
  | { phase: "arrived"; received: bigint; where: string; hash: Hex | null }
  | { phase: "on-base"; received: bigint }
  | { phase: "bridging"; label: string; hash: Hex | null }
  | { phase: "failed"; error: string }
  | { phase: "cancelled" };

/** Whether this deployment has anything to show in the Card tab. */
export function cardTabShown(cfg: RuntimeConfig): boolean {
  return availableProviders(cfg).length > 0;
}

/** The browser wallet that can sign on Base: the connected one, or the extension next to a passkey. */
async function sourceWallet(connector: ReturnType<typeof useAccount>["connector"]): Promise<Eip1193 | null> {
  if (connector && connector.id !== PASSKEY_CONNECTOR_ID) return (await connector.getProvider()) as Eip1193;
  const injected = typeof window === "undefined" ? undefined : (window as { ethereum?: Eip1193 }).ethereum;
  return injected ?? null;
}

/** The app's icon as an absolute URL (Ramp shows it in its window). */
function appLogoUrl(): string {
  return IS_STATIC_BUILD ? new URL("apple-touch-icon.png", staticBaseUrl(window.location)).toString() : new URL("/apple-touch-icon.png", window.location.origin).toString();
}

/** A separate window for a payment page, with no handle back to this tab once it navigates. */
function openPaymentWindow(url: string): Window | null {
  const w = window.open("", "dp-card-payment", "popup,width=460,height=720");
  if (!w) return null;
  w.opener = null;
  if (url) w.location.href = url;
  return w;
}

/** The line under "Waiting for your payment". */
function runningDetail(f: Running, info: OnrampInfo, tx: TxState): string {
  if (f.resumed) return `Still watching for the $${money(f.amount)} payment you started. Its window is gone, but if you paid, the USDC arrives ${f.where}.`;
  if (info.id === "practice") {
    if (tx.phase === "working" && tx.stage === "wallet") return "Simulated payment: confirm the practice deposit in your wallet. No card is charged.";
    if (f.hint === "payment-made") return "Payment simulated. Watching your balance for it.";
    return "Simulated payment: minting practice dollars on chain. No card is charged.";
  }
  const who = f.widget?.provider ?? info.processor;
  if (f.received > 0n) return `Received so far: ${money(f.received)} USDC ${f.where}. Waiting for the rest.`;
  if (f.hint === "payment-made") return `Payment sent. Watching your balance ${f.where} for the USDC.`;
  if (f.hint === "order-created") return `${who} is processing your order.`;
  if (f.hint === "closed") return `The payment window closed. If you paid, the USDC still arrives ${f.where}: this tab keeps watching.`;
  if (!f.widget) return `Opening ${who}'s payment window.`;
  if (f.widget.mode === "popup") return `Pay in ${who}'s window. The USDC arrives ${f.where}.`;
  return `Pay in ${who}'s window below. The USDC arrives ${f.where}.`;
}

/** The Add tab's prompt for people with no funds yet. */
export function CardPrompt({ onOpen }: { onOpen: () => void }) {
  const { config: cfg } = useApp();
  const providers = availableProviders(cfg);
  if (providers.length === 0) return null;
  const practice = providers[0] === "practice";
  return (
    <section className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line px-3 py-2.5" data-testid="card-prompt">
      <p className="min-w-0 flex-1 text-[0.8125rem] text-muted">
        {practice ? "See how paying by card works, with nothing real: a practice deposit." : "No USDC yet? Pay with a debit card, Apple Pay or Google Pay."}
      </p>
      <button type="button" className="btn btn-sm" onClick={onOpen} data-testid="card-prompt-open">
        {practice ? "Practice deposit" : "Pay with card"}
      </button>
    </section>
  );
}

/**
 * The sign-in sheet's no-gas notice: buy USDC by card (on Arc, USDC is the gas too). Not on a test deployment: the
 * practice deposit adds test collateral, not gas, so it would not answer that notice.
 */
export function CardTabButton({ onOpen }: { onOpen: () => void }) {
  const { config: cfg } = useApp();
  if (cfg.collateralIsTest || availableProviders(cfg).length === 0) return null;
  return (
    <button type="button" className="btn btn-sm" onClick={onOpen} data-testid="signin-card">
      Pay with card or Apple Pay
    </button>
  );
}

export function CardTab({ onDone }: { onDone: () => void }) {
  const { config: cfg, chain } = useApp();
  const wagmi = useConfig();
  const wallet = useWallet();
  const { connector } = useAccount();
  const trading = useTradingAccount();
  const tradeContext = useTradeContext();
  const tx = useTx();
  const queryClient = useQueryClient();
  const [mode] = useLocalStore(uiMode);
  const sym = cfg.collateralSymbol;

  const providers = useMemo(() => availableProviders(cfg), [cfg]);
  const [choice, setChoice] = useState<OnrampProviderId | null>(providers[0] ?? null);
  // Inside another site's frame (the trade widget) a provider's window cannot be nested: its frame gets no camera,
  // microphone or payment, and Transak refuses to run inside a third party's frame. It opens as a window instead.
  const framed = useMemo(() => typeof window !== "undefined" && window.parent !== window, []);
  const practice = choice === "practice";
  const sessionInfo = useQuery({
    queryKey: ["onramp-session-info", cfg.onrampSessionUrl],
    queryFn: () => fetchSessionInfo(cfg.onrampSessionUrl!),
    enabled: choice === "session" && cfg.onrampSessionUrl !== null,
    staleTime: 5 * 60_000,
    retry: 1,
  });
  const info = describeProvider(choice ?? "practice", sessionInfo.data ?? null);

  const [amountText, setAmountText] = useState(money(DEFAULT_AMOUNT).replace(/\.00$/, ""));
  const check = checkAmount(amountText, info.limits, practice);
  const [flow, setFlow] = useState<Flow>({ phase: "idle" });
  const runRef = useRef<OnrampRun | null>(null);
  const watchRef = useRef<Watch | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);

  // Practice dollars go into the instant-trading account when it is on (minted by its key, no wallet prompt).
  const intoAccount = practice && trading.active && trading.account !== null;
  const practiceDest = intoAccount ? trading.account : (wallet.address ?? null);
  const gas = useBalance({ address: wallet.address, chainId: cfg.chainId, query: { enabled: practice && wallet.connected && !intoAccount, refetchInterval: 4_000 } });
  const noGas = practice && !intoAccount && gas.data !== undefined && gas.data.value < PRACTICE_GAS_FLOOR;

  // Ramp delivers on Base to the browser wallet's account, which then signs the CCTP burn there.
  const baseSource = useMemo(() => {
    const route = rampRoute(cfg.chainId);
    return route ? (sourceByChainId(route.baseChainId) ?? null) : null;
  }, [cfg.chainId]);
  const [baseAccount, setBaseAccount] = useState<Address | null>(null);
  useEffect(() => {
    if (choice !== "ramp") return;
    let stop = false;
    void (async () => {
      const provider = await sourceWallet(connector);
      const accounts = provider ? ((await provider.request({ method: "eth_accounts" }).catch(() => [])) as Address[]) : [];
      if (!stop) setBaseAccount(accounts[0] ?? null);
    })();
    return () => {
      stop = true;
    };
  }, [choice, connector]);

  const arcBalance = (token: Address, who: Address) => () => readContract(wagmi, { address: token, abi: erc20Abi, functionName: "balanceOf", args: [who], chainId: cfg.chainId });

  /** Follows a run: its events drive the screen; a live purchase is remembered until it ends. */
  const follow = (run: OnrampRun, meta: { amount: bigint; where: string; network: "arc" | "base"; destination: Address; token: Address; resumed?: boolean }) => {
    runRef.current?.stop();
    runRef.current = run;
    const resumed = meta.resumed ?? false;
    setFlow({ phase: "running", run, amount: meta.amount, where: meta.where, widget: null, hint: null, received: 0n, hash: null, resumed });
    const update = (next: (f: Running) => Flow) => setFlow((f) => (f.phase === "running" && f.run === run ? next(f) : f));
    const live = run.provider !== "practice";
    run.on((event) => {
      switch (event.type) {
        case "waiting":
          if (live && !resumed) {
            pendingPurchase.set({ provider: run.provider, network: meta.network, chainId: cfg.chainId, address: meta.destination, token: meta.token, amount: meta.amount.toString(), baseline: event.baseline.toString(), startedAt: Date.now() });
          }
          return;
        case "widget":
          return update((f) => ({ ...f, widget: event.widget }));
        case "hint":
          return update((f) => ({ ...f, hint: event.hint }));
        case "tx":
          return update((f) => ({ ...f, hash: event.hash }));
        case "received":
          return update((f) => ({ ...f, received: event.received }));
        case "arrived":
          if (live) pendingPurchase.set(null);
          void queryClient.invalidateQueries({ predicate: isChainRead });
          return update((f) => (event.network === "base" ? { phase: "on-base", received: event.received } : { phase: "arrived", received: event.received, where: f.where, hash: f.hash }));
        case "failed":
          if (live) pendingPurchase.set(null);
          return update(() => ({ phase: "failed", error: event.message }));
        case "cancelled":
          if (live) pendingPurchase.set(null);
          return update(() => ({ phase: "cancelled" }));
        default:
          return undefined;
      }
    });
  };

  // Pick up a purchase that was still on its way when the tab last closed; stop watching when it closes again.
  useEffect(() => {
    const pending = pendingPurchase.get();
    // A purchase on Base is only watched where this deployment still has the Base route.
    if (pending && pending.chainId === cfg.chainId && (pending.network === "arc" || baseSource)) {
      const source = pending.network === "base" ? baseSource : null;
      const read = source ? () => sourceUsdcBalance(source, pending.address) : arcBalance(pending.token, pending.address);
      follow(resumePending(pending, { readBalance: read }), {
        amount: BigInt(pending.amount),
        where: pending.network === "base" ? "on Base" : "on Arc",
        network: pending.network,
        destination: pending.address,
        token: pending.token,
        resumed: true,
      });
    }
    return () => {
      runRef.current?.stop();
      watchRef.current?.stop();
    };
    // Once per mount: the store is read directly, and `follow` only needs what never changes on this page.
  }, []);

  // Hints from the payment window in the sheet: only messages from that frame, and the run checks their origin.
  useEffect(() => {
    if (flow.phase !== "running" || flow.widget?.mode !== "iframe") return;
    const run = flow.run;
    const onMessage = (event: MessageEvent) => {
      if (!frameRef.current || event.source !== frameRef.current.contentWindow) return;
      run.message({ origin: event.origin, data: event.data });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [flow]);

  const beginPractice = () => {
    if (!check.ok || !practiceDest) return;
    const amount = check.amount;
    const label = `Add ${money(amount)} practice ${sym}`;
    const run = startPractice(
      { address: practiceDest, amount },
      {
        readBalance: arcBalance(cfg.usdc, practiceDest),
        intervalMs: 1_000,
        mint: async (value) => {
          const out: { hash: Hex | null; failure: unknown } = { hash: null, failure: null };
          const ok = await tx.run(async (api) => {
            try {
              const ctx = tradeContext(api);
              if (!ctx) throw new UserFacingError("Sign in first: practice dollars go to your account.");
              out.hash = (await submitTestMint(ctx, label, value)).transactionHash;
              return `${label}: sent.`;
            } catch (error) {
              out.failure = error;
              throw error;
            }
          });
          if (!ok) throw new UserFacingError(out.failure ? humanizeError(out.failure) : "Another transaction is still running. Try again in a moment.");
          return out.hash;
        },
      },
    );
    follow(run, { amount, where: intoAccount ? "in your trading account" : "on Arc", network: "arc", destination: practiceDest, token: cfg.usdc });
  };

  const beginSession = (separateWindow: boolean) => {
    if (!check.ok || !wallet.address || !cfg.onrampSessionUrl || !sessionInfo.data) return;
    // A separate window must open inside the click (pop-up blockers); the run points it at the provider afterwards.
    const popup = separateWindow ? openPaymentWindow("") : null;
    if (separateWindow && !popup) {
      setFlow({ phase: "failed", error: "The browser blocked the payment window. Allow pop-ups for this site, or pay here in the sheet." });
      return;
    }
    const run = startSession(
      { address: wallet.address, amount: check.amount },
      { readBalance: arcBalance(ARC_USDC, wallet.address), sessionUrl: cfg.onrampSessionUrl, kind: sessionInfo.data.provider, popup },
    );
    follow(run, { amount: check.amount, where: "on Arc", network: "arc", destination: wallet.address, token: ARC_USDC });
  };

  const beginRamp = () => {
    if (!check.ok || !baseAccount || !cfg.rampHostApiKey || !baseSource) return;
    const run = startRamp(
      { address: baseAccount, amount: check.amount },
      { readBalance: () => sourceUsdcBalance(baseSource, baseAccount), hostApiKey: cfg.rampHostApiKey, appName: "Dry Powder", logoUrl: appLogoUrl(), open: openPaymentWindow },
    );
    follow(run, { amount: check.amount, where: "on Base", network: "base", destination: baseAccount, token: baseSource.usdc });
  };

  /** Ramp's second leg: the existing CCTP flow burns on Base and Circle mints on Arc; the balance on Arc confirms it. */
  const moveToArc = async (received: bigint) => {
    if (!wallet.address || !baseSource) return;
    const recipient = wallet.address;
    setFlow({ phase: "bridging", label: "Getting Circle's fee for Base to Arc", hash: null });
    try {
      const provider = await sourceWallet(connector);
      if (!provider) throw new UserFacingError("Moving USDC from Base needs the browser wallet it arrived in (MetaMask, Rabby, …).");
      const fees = await fetchFees(baseSource.domain, true, cctpNetworkFor(baseSource.chain.id).iris);
      // Circle's fee comes on top of what arrives, so send what arrived less the most the fee can be.
      const amount = received - planBurn(received, fees, { fast: true, forward: true }).maxFee;
      if (amount <= 0n) throw new UserFacingError("Too little USDC arrived on Base to cover Circle's fee for moving it.");
      const read = arcBalance(ARC_USDC, recipient);
      const baseline = await read();
      await startCctpDeposit({ provider, source: baseSource, amount, recipient, fast: true, forward: true, homeChain: chain, onStep: (label, hash) => setFlow({ phase: "bridging", label, hash: hash ?? null }) });
      setFlow({ phase: "bridging", label: "Circle is moving it to Arc. This usually takes about a minute.", hash: null });
      watchRef.current = watchArrival({ read, baseline, floor: amount, intervalMs: 3_000, timeoutMs: 30 * 60_000 });
      const result = await watchRef.current.done;
      if (result.reason === "stopped") return;
      if (!result.arrived) throw new UserFacingError("The USDC has not reached Arc after 30 minutes. Its transfer stays listed under From another chain, where you can claim it.");
      void queryClient.invalidateQueries({ predicate: isChainRead });
      setFlow({ phase: "arrived", received: result.received, where: "on Arc", hash: null });
    } catch (error) {
      setFlow({ phase: "failed", error: humanizeError(error) });
    }
  };

  const stopWatching = () => {
    runRef.current?.stop();
    pendingPurchase.set(null);
    setFlow({ phase: "idle" });
  };

  const startTrading = () => {
    onDone();
    // From a page that is not a trading screen, go to the trader's mode; a frame (the widget) is its own screen.
    const route = currentRoute(window.location.pathname);
    if (framed || route === "trade" || route === "simple" || route === "embed") return;
    window.location.assign(hrefFor(MODE_HOME[mode ?? "simple"], stickyQuery(new URLSearchParams(window.location.search))));
  };

  if (!choice) {
    return <p className="text-[0.8125rem] text-muted">Card payments are not set up for this deployment.</p>;
  }

  const busy = flow.phase === "running" || flow.phase === "bridging";
  const destination: { label: string; address: Address | null; then?: string } = practice
    ? practiceDest
      ? { label: intoAccount ? "Your trading account" : "Your wallet", address: practiceDest }
      : { label: "Sign in first", address: null }
    : choice === "ramp"
      ? { label: "Your browser wallet on Base", address: baseAccount, then: "then your address on Arc" }
      : { label: wallet.address ? "Your address on Arc" : "Sign in first", address: wallet.address ?? null };
  const blocker = !wallet.connected
    ? null
    : wallet.wrongNetwork
      ? `Switch your wallet to ${chain.name} first.`
      : noGas
        ? null
        : choice === "session" && sessionInfo.isError
          ? humanizeError(sessionInfo.error)
          : choice === "ramp" && !baseAccount
            ? "Paying through Base needs a browser wallet (MetaMask, Rabby, …) that can sign there and holds a little ETH on Base for gas."
            : null;
  const ready = wallet.connected && !blocker && !noGas && check.ok && (choice !== "session" || sessionInfo.data !== undefined);
  const pay = () => (practice ? beginPractice() : choice === "session" ? beginSession(framed) : beginRamp());
  const arrivedSym = practice ? sym : "USDC";

  return (
    <div className="grid gap-4" data-testid="card-tab" data-provider={choice}>
      <header className="grid gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[0.9375rem] font-semibold text-text" data-testid="card-title">
            {info.title}
          </h3>
          {practice ? <span className="tag" data-tone="warn">Practice</span> : null}
        </div>
        <p className="text-[0.8125rem] text-muted" data-testid="card-live-line">
          {practice ? LIVE_MODE_LINE : `${info.methods}, through ${info.processor}. ${info.network === "arc" ? "USDC arrives at your address on Arc, ready to trade." : "USDC arrives on Base, then moves to Arc here."}`}
        </p>
      </header>

      {practice ? (
        <p className="notice text-[0.8125rem]" data-testid="card-practice-note">
          Nothing here is real: no card, no personal details, no money. Practice dollars are test {sym}, worth nothing.
        </p>
      ) : null}

      {providers.length > 1 ? (
        <div className="segmented" role="group" aria-label="How to pay">
          {providers.map((id) => (
            <button key={id} type="button" aria-pressed={choice === id} disabled={busy} onClick={() => setChoice(id)} data-testid={`card-provider-${id}`}>
              {id === "ramp" ? "Through Base (Ramp)" : "Straight to Arc"}
            </button>
          ))}
        </div>
      ) : null}

      <fieldset className="grid gap-2" disabled={busy}>
        <legend className="field-label">Amount</legend>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Amount presets">
          {PRESETS.map((p) => {
            const text = money(p).replace(/\.00$/, "");
            return (
              <button key={text} type="button" className="chip num" aria-pressed={check.ok && check.amount === p} onClick={() => setAmountText(text)} data-testid={`card-preset-${text}`}>
                {practice ? text : `$${text}`}
              </button>
            );
          })}
        </div>
        <label className="block">
          <span className="sr-only">Amount in dollars</span>
          <span className="field" data-invalid={!check.ok && amountText.trim() !== ""}>
            <span className="field-unit">$</span>
            <input inputMode="decimal" autoComplete="off" value={amountText} onChange={(event) => setAmountText(event.target.value)} aria-label="Amount in dollars" data-testid="card-amount" />
            <span className="field-unit">{practice ? "practice dollars" : "USD"}</span>
          </span>
        </label>
        {!check.ok && amountText.trim() !== "" ? (
          <p className="text-xs text-short" data-testid="card-amount-error">
            {check.error}
          </p>
        ) : null}
      </fieldset>

      <dl className="grid gap-1.5 text-[0.8125rem]" data-testid="card-summary">
        <div className="kv">
          <dt>You pay</dt>
          <dd>
            {check.ok ? (
              <>
                <span className="num">{practice ? money(check.amount) : `$${money(check.amount)}`}</span>
                {practice ? " practice dollars (simulated)" : " by card, Apple Pay or Google Pay"}
              </>
            ) : (
              "—"
            )}
          </dd>
        </div>
        <div className="kv">
          <dt>Arrives at</dt>
          <dd data-testid="card-destination">
            {destination.label}
            {destination.address ? (
              <>
                {", "}
                <span className="num">{shortAddress(destination.address)}</span>
              </>
            ) : null}
            {destination.then ? `, ${destination.then}` : null}
          </dd>
        </div>
      </dl>
      <dl className="grid gap-2 text-[0.8125rem]">
        <div>
          <dt className="field-label">Fees</dt>
          <dd className="text-text">{choice === "session" && !sessionInfo.data ? "…" : info.feeNote}</dd>
        </div>
        <div>
          <dt className="field-label">Identity check</dt>
          <dd className="text-text">{choice === "session" && !sessionInfo.data ? "…" : info.kycNote}</dd>
        </div>
      </dl>

      {!wallet.connected ? (
        <div className="notice grid gap-2 text-[0.8125rem]" data-tone="warn">
          <p>Sign in first: {practice ? "practice dollars go to your account" : "the USDC goes to your address on Arc"}.</p>
          <button type="button" className="btn btn-sm w-fit" onClick={() => openSignIn()} data-testid="card-sign-in">
            Sign in
          </button>
        </div>
      ) : null}
      {noGas ? (
        <p className="notice text-[0.8125rem]" data-tone="warn" data-testid="card-needs-gas">
          Adding practice dollars sends one transaction, and gas on Arc is paid in USDC. Get a little free at{" "}
          <a className="link" href="https://faucet.circle.com" target="_blank" rel="noreferrer">
            faucet.circle.com
          </a>{" "}
          (Arc Testnet), then come back.
        </p>
      ) : null}
      {blocker ? (
        <p role="alert" className="notice text-[0.8125rem]" data-tone="error">
          {blocker}
        </p>
      ) : null}

      {flow.phase === "idle" || flow.phase === "failed" || flow.phase === "cancelled" ? (
        <button type="button" className="btn btn-primary btn-lg" disabled={!ready} onClick={pay} data-testid="card-pay">
          {info.payLabel}
        </button>
      ) : null}

      {flow.phase === "running" ? (
        <div className="grid gap-3">
          <div className="notice grid gap-1.5 text-[0.8125rem]" role="status" aria-live="polite" data-testid="card-progress">
            <p className="flex items-center gap-2 text-text">
              <span className="spinner text-accent" aria-hidden="true" />
              Waiting for your payment
            </p>
            <p className="text-xs text-muted">{runningDetail(flow, info, tx.state)}</p>
          </div>
          {flow.widget?.mode === "iframe" ? (
            <div className="overflow-hidden rounded-md border border-line bg-white">
              {/* Camera and microphone for the provider's identity check, payment for Apple Pay and Google Pay. The
                  default referrer policy sends this site's origin, which the provider matches against its allowed domain. */}
              <iframe
                ref={frameRef}
                src={flow.widget.url}
                title={`${flow.widget.provider} payment`}
                allow="camera; microphone; payment"
                referrerPolicy="strict-origin-when-cross-origin"
                className="block h-[min(640px,80dvh)] w-full"
                data-testid="card-widget"
              />
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {flow.widget?.mode === "iframe" && choice === "session" ? (
              <button type="button" className="btn btn-sm" onClick={() => beginSession(true)} data-testid="card-new-window">
                Open it in a new window instead
              </button>
            ) : null}
            {!practice ? (
              <button type="button" className="btn btn-sm btn-ghost" onClick={stopWatching} data-testid="card-stop">
                {flow.widget ? "Cancel" : "Stop watching"}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {flow.phase === "on-base" ? (
        <div className="notice grid gap-2 text-[0.8125rem]" data-tone="ok" role="status" data-testid="card-on-base">
          <p className="text-[0.9375rem] font-semibold">USDC arrived on Base: {money(flow.received)}</p>
          <p>Now move it to Arc with Circle&rsquo;s CCTP: one confirmation in your browser wallet, paid in ETH on Base. Circle delivers it on Arc, so you need no Arc gas.</p>
          <button type="button" className="btn btn-primary w-fit" onClick={() => void moveToArc(flow.received)} data-testid="card-move-to-arc">
            Move it to Arc
          </button>
        </div>
      ) : null}

      {flow.phase === "bridging" ? (
        <div className="notice flex items-center gap-2 text-[0.8125rem]" role="status" aria-live="polite" data-testid="card-bridging">
          <span className="spinner text-accent" aria-hidden="true" />
          <span className="min-w-0 flex-1 text-text">{flow.label}</span>
        </div>
      ) : null}

      {flow.phase === "arrived" ? (
        <div className="notice grid gap-2" data-tone="ok" role="status" data-testid="card-arrived">
          <p className="text-[0.9375rem] font-semibold">
            {arrivedSym} arrived: <span className="num">{money(flow.received)}</span> {flow.where}
          </p>
          {flow.hash ? (
            <a className="link w-fit text-xs" href={`${cfg.explorerUrl}/tx/${flow.hash}`} target="_blank" rel="noreferrer">
              See it on the explorer
            </a>
          ) : null}
          <button type="button" className="btn btn-primary btn-lg" onClick={startTrading} data-testid="card-start-trading">
            Start trading
          </button>
          <button type="button" className="btn btn-sm btn-ghost w-fit" onClick={() => setFlow({ phase: "idle" })}>
            Add more
          </button>
        </div>
      ) : null}

      {flow.phase === "failed" ? (
        <p role="alert" className="notice text-[0.8125rem]" data-tone="error" data-testid="card-failed">
          {flow.error}
        </p>
      ) : null}
      {flow.phase === "cancelled" ? (
        <p className="notice text-[0.8125rem]" role="status" data-testid="card-cancelled">
          The payment was cancelled.
        </p>
      ) : null}
    </div>
  );
}
