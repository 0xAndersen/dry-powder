"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useSearchParams } from "next/navigation";
import { useConnect, useDisconnect, useSwitchChain } from "wagmi";
import { zeroAddress } from "viem";
import { InstantTradingSheet } from "@/components/instant-trading";
import { FundsSheet } from "@/components/onboarding/funds-sheet";
import { FUNDS_EVENT, SIGN_IN_EVENT, type FundsTab } from "@/components/onboarding/open-sheets";
import { SignInSheet } from "@/components/onboarding/sign-in-sheet";
import { useApp } from "@/components/providers";
import { useReferrerOf } from "@/components/referral/referral";
import { PositionCard } from "@/components/simple/position-card";
import { SimpleTradeAction, SimpleTradeFields, useSimpleTrade } from "@/components/simple/simple-trade";
import { TxStatus } from "@/components/tx-status";
import { useAccountData } from "@/hooks/use-account-data";
import { useTradeContext } from "@/hooks/use-action-context";
import { useLocalStore } from "@/hooks/use-local-store";
import { useLogFeed } from "@/hooks/use-log-feed";
import { useChainNow, useMarketData, useMarketPrice } from "@/hooks/use-market-data";
import { useRiskLimits } from "@/hooks/use-risk-limits";
import { useTx } from "@/hooks/use-tx";
import { useAccountView, useWallet } from "@/hooks/use-wallet";
import { fullAppUrl, heightMessage, readEmbedParams, type EmbedParams } from "@/lib/embed";
import { framing } from "@/lib/framing";
import { UserFacingError, humanizeError } from "@/lib/errors";
import { closeFlow } from "@/lib/flows";
import { fmtBps, shortAddress } from "@/lib/format";
import { findBySlug, marketSlug, type Instrument } from "@/lib/instruments";
import { staticBaseUrl } from "@/lib/nav";
import { PASSKEY_CONNECTOR_ID } from "@/lib/passkey-wallet";
import { valuePosition } from "@/lib/position";
import { prefs } from "@/lib/prefs";
import { dismissReferral, referralDismissed, referralStore } from "@/lib/referral";
import { tradeSettings } from "@/lib/storage";

/**
 * Tells the page that frames the widget how tall the card is, whenever that changes (public/widget.js sizes the
 * frame from it). An open sheet sits in the page's flow (globals.css), so it counts too. Nothing else is posted.
 */
function useFrameHeight(card: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    if (window.parent === window) return;
    let last = -1;
    const measure = () => {
      const el = card.current;
      if (!el) return;
      let height = el.getBoundingClientRect().height;
      for (const panel of document.querySelectorAll<HTMLElement>(".sheet-panel")) height = Math.max(height, panel.getBoundingClientRect().height + 16);
      const px = Math.ceil(height);
      if (px === last) return;
      last = px;
      window.parent.postMessage(heightMessage(px), "*");
    };
    const sizes = new ResizeObserver(measure);
    if (card.current) sizes.observe(card.current);
    const portals = new MutationObserver(() => {
      for (const panel of document.querySelectorAll<HTMLElement>(".sheet-panel")) sizes.observe(panel);
      measure();
    });
    portals.observe(document.body, { childList: true });
    measure();
    return () => {
      sizes.disconnect();
      portals.disconnect();
    };
  }, [card]);
}

/** A browser wallet that reached this frame (some inject late, so look again after a moment). */
function useInjectedWallet(): boolean {
  const present = () => typeof window !== "undefined" && !!(window as { ethereum?: unknown }).ethereum;
  const [found, setFound] = useState(present);
  useEffect(() => {
    if (found) return;
    const check = () => setFound(present());
    window.addEventListener("ethereum#initialized", check, { once: true });
    const timer = setTimeout(check, 1_500);
    return () => {
      window.removeEventListener("ethereum#initialized", check);
      clearTimeout(timer);
    };
  }, [found]);
  return found;
}

function Mark() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
      <rect x="2.75" y="2.75" width="18.5" height="18.5" rx="5" fill="none" stroke="currentColor" strokeWidth="2" />
      <rect x="6.5" y="12.25" width="11" height="5.25" rx="1.5" fill="var(--color-accent)" />
    </svg>
  );
}

/**
 * The trade widget: one market's Simple-mode card, framed by other sites (public/widget.js). The same trade logic
 * and fields as Simple mode's sheet, the app's own wallets (a browser wallet that reaches the frame, the passkey
 * wallet, instant trading), the builder's referral, and a link to the full app on the same market.
 */
export function EmbedScreen() {
  const searchParams = useSearchParams();
  const wanted = useMemo(() => readEmbedParams(searchParams.toString()), [searchParams]);
  const { instruments, loading, error } = useMarketData();
  const card = useRef<HTMLDivElement>(null);
  useFrameHeight(card);

  useEffect(() => {
    // Also set before first paint (layout.tsx); kept in step here.
    const root = document.documentElement;
    root.dataset.embed = "";
    if (wanted.theme) root.dataset.theme = wanted.theme;
    else delete root.dataset.theme;
  }, [wanted.theme]);

  const instrument = findBySlug(instruments, wanted.market);
  const fullApp = fullAppUrl(staticBaseUrl(window.location), instrument ? marketSlug(instrument) : wanted.market, wanted.ref);

  let body: ReactNode;
  if (instrument) body = <EmbedTrade key={instrument.id} instrument={instrument} wanted={wanted} fullApp={fullApp} />;
  else if (instruments.length === 0 && (loading || !error)) {
    body = (
      <div className="flex min-h-[34rem] items-center justify-center gap-2 text-sm text-muted" role="status">
        <span className="spinner" aria-hidden="true" /> Loading {wanted.market}
      </div>
    );
  } else {
    body = (
      <div className="grid gap-3 py-8 text-center" role="status" data-testid="embed-unavailable">
        <p className="text-[0.9375rem]">
          {error && instruments.length === 0 ? "Can't reach the venue right now. Retrying." : `This venue does not list ${wanted.market}.`}
        </p>
        <a className="s-choice inline-flex items-center justify-center px-4" href={fullApp} target="_blank" rel="noopener">
          Open Dry Powder
        </a>
      </div>
    );
  }

  return (
    <div ref={card} className="embed-card" data-testid="embed">
      {body}
      {instrument ? null : <PoweredBy href={fullApp} />}
    </div>
  );
}

function PoweredBy({ href, children }: { href: string; children?: ReactNode }) {
  return (
    <footer className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-line pt-3 text-xs text-muted">
      <span className="min-w-0">{children}</span>
      <a
        className="inline-flex items-center gap-1.5 underline-offset-2 hover:text-text hover:underline"
        href={href}
        target="_blank"
        rel="noopener"
        title="Opens the full app on this market in a new tab"
        data-testid="embed-powered-by"
      >
        <Mark /> Powered by Dry Powder <span aria-hidden="true">↗</span>
      </a>
    </footer>
  );
}

function EmbedTrade({ instrument, wanted, fullApp }: { instrument: Instrument; wanted: EmbedParams; fullApp: string }) {
  const { config: cfg, chain } = useApp();
  const { params } = useMarketData();
  const price = useMarketPrice(instrument.id);
  const chainNow = useChainNow(5_000);
  const view = useAccountView();
  const wallet = useWallet();
  const account = useAccountData(view.address);
  const actionContext = useTradeContext();
  const exit = useTx({ autoDismissMs: 15_000 });
  const [settings] = useLocalStore(tradeSettings);
  const [preferences] = useLocalStore(prefs);
  const [stored, setStored] = useLocalStore(referralStore);
  const { connect, connectors, isPending: connecting, error: connectError } = useConnect();
  const { switchChain, isPending: switching } = useSwitchChain();
  const { disconnect } = useDisconnect();
  const injected = useInjectedWallet();
  const [panel, setPanel] = useState<null | "sign-in" | "instant">(null);
  // In another site's frame, instant trades take a deliberate second click (lib/framing.ts: clickjacking).
  const [framed] = useState(() => framing() === "cross-origin");
  const [funds, setFunds] = useState<FundsTab | null>(null);

  // The trader's own limits (daily loss, cool-off), read from its history only when one is set.
  const limited = preferences.dailyLossLimit !== null || preferences.coolOffMinutes !== null;
  const feed = useLogFeed({ enabled: limited && view.address !== undefined, trader: view.address, lookbackSeconds: 6 * 3_600 });
  const lossLimit = useRiskLimits(feed, chainNow);
  const trade = useSimpleTrade(instrument, { lossLimit, start: { dir: wanted.side, amount: wanted.amount } });

  // The sign-in and funds sheets usually live with the header's wallet button, which a frame does not have.
  useEffect(() => {
    const onSignIn = () => setPanel("sign-in");
    const onFunds = (event: Event) => setFunds((event as CustomEvent<FundsTab | undefined>).detail ?? "add");
    window.addEventListener(SIGN_IN_EVENT, onSignIn);
    window.addEventListener(FUNDS_EVENT, onFunds);
    return () => {
      window.removeEventListener(SIGN_IN_EVENT, onSignIn);
      window.removeEventListener(FUNDS_EVENT, onFunds);
    };
  }, []);

  // The builder's referral (?ref=, remembered by the app's referral capture, first touch wins): linked with the
  // first trade when this trader has no referrer yet, unless they say not to.
  const trader = view.watching ? undefined : view.address;
  const current = useReferrerOf(trader);
  const discount = params?.referralDiscountBps ?? null;
  const referrer =
    stored && !referralDismissed(stored, cfg.chainId, cfg.network === "practice") && trader && view.canTrade && discount !== null && current === zeroAddress && stored.referrer.toLowerCase() !== trader.toLowerCase()
      ? stored.referrer
      : null;

  const held = account.data?.positions.find((p) => p.position.priceId.toLowerCase() === instrument.id);
  const value = held ? valuePosition(held, price.mark, params?.maxProfitMultiple ?? 10n) : null;
  const cashOut = (half: boolean) => {
    if (!held || !params) return;
    void exit.run(async (api) => {
      const ctx = actionContext(api);
      if (!ctx) throw new UserFacingError("Sign in first.");
      await closeFlow(ctx, {
        instrument,
        view: held,
        reference: price.reference,
        slippageBps: settings.slippageBps,
        executionFee: params.executionFee,
        balance: account.data?.balance,
        size: half ? held.position.size / 2n : undefined,
      });
      return half ? `Cashing out half of ${trade.name}.` : `Cashing out ${trade.name}. A keeper closes it at the next price.`;
    });
  };

  const browser = connectors.find((c) => c.id !== PASSKEY_CONNECTOR_ID);
  let gate: ReactNode = null;
  if (!view.instant && !wallet.connected) {
    gate =
      injected && browser ? (
        <div className="grid gap-2">
          <button type="button" className="s-go" onClick={() => connect({ connector: browser, chainId: chain.id })} disabled={connecting} data-testid="embed-connect">
            {connecting ? "Connecting…" : "Connect wallet to trade"}
          </button>
          <button type="button" className="self-center text-xs text-muted underline-offset-2 hover:text-text hover:underline" onClick={() => setPanel("sign-in")} data-testid="embed-passkey">
            Use a passkey instead
          </button>
          {connectError ? (
            <p role="alert" className="notice text-[0.8125rem]" data-tone="error">
              {humanizeError(connectError)}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="grid gap-2" data-testid="embed-no-wallet">
          <p className="text-xs text-muted">No browser wallet reaches this widget. Sign in with a passkey here, or trade in the full app.</p>
          <button type="button" className="s-go" onClick={() => setPanel("sign-in")} data-testid="embed-passkey">
            Sign in with a passkey
          </button>
          <a className="s-choice inline-flex items-center justify-center" href={fullApp} target="_blank" rel="noopener" data-testid="embed-open-app">
            Open in Dry Powder
          </a>
        </div>
      );
  } else if (!view.instant && wallet.wrongNetwork) {
    gate = (
      <button type="button" className="s-go" onClick={() => switchChain({ chainId: chain.id })} disabled={switching} data-testid="embed-switch">
        {switching ? "Switching…" : `Switch to ${chain.name} to trade`}
      </button>
    );
  }

  return (
    <>
      <header className="min-w-0">
        <h1 className="s-name truncate text-[1.0625rem]">{trade.name}</h1>
        <p className="text-xs text-muted">{instrument.upside ? `Up to ${instrument.maxLeverage}x. No trading fee unless you win.` : `${instrument.symbol}, up to ${instrument.maxLeverage}x`}</p>
      </header>

      {held && value ? (
        <div className="grid gap-2">
          <PositionCard
            view={held}
            value={value}
            instrument={instrument}
            price={price}
            sym={cfg.collateralSymbol}
            shareBps={params?.profitShareBps ?? null}
            busy={exit.busy}
            canTrade={view.canTrade}
            onCashOut={() => cashOut(false)}
            onCashOutHalf={() => cashOut(true)}
          />
          <TxStatus state={exit.state} onDismiss={exit.reset} />
        </div>
      ) : null}

      <SimpleTradeFields trade={trade} compact />

      {referrer ? (
        <p className="text-xs text-muted" data-testid="embed-referral">
          This trade also links <span className="num text-text">{shortAddress(referrer)}</span> as your referrer, once and for good: you pay {fmtBps(discount ?? 0n)} less on every
          fee.{" "}
          <button type="button" className="underline underline-offset-2 hover:text-text" onClick={() => stored && setStored(dismissReferral(stored, cfg.chainId))} data-testid="embed-referral-skip">
            Don&apos;t link
          </button>
        </p>
      ) : null}

      {/* The status line under the button confirms the order; the trade's own card appears above once it fills. */}
      <SimpleTradeAction trade={trade} gate={gate} referrer={referrer} guarded={framed ? { openHref: fullApp } : undefined} onPlaced={() => undefined} onSetUpInstant={() => setPanel("instant")} />

      <PoweredBy href={fullApp}>
        {wallet.connected && wallet.address ? (
          <>
            Signed in as <span className="num text-text">{shortAddress(wallet.address)}</span>
            {view.instant ? ", instant trading on" : ""}.{" "}
            <button type="button" className="underline underline-offset-2 hover:text-text" onClick={() => disconnect()} data-testid="embed-sign-out">
              Sign out
            </button>
          </>
        ) : cfg.collateralIsTest ? (
          "Practice money on Arc Testnet."
        ) : null}
      </PoweredBy>

      {panel === "sign-in" ? <SignInSheet onClose={() => setPanel(null)} /> : null}
      {panel === "instant" ? <InstantTradingSheet onClose={() => setPanel(null)} /> : null}
      {funds ? <FundsSheet initialTab={funds} onClose={() => setFunds(null)} /> : null}
    </>
  );
}
