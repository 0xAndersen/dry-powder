"use client";

import { useId, useMemo, useState, type ReactNode } from "react";
import { keepPreviousData } from "@tanstack/react-query";
import { useAccount, useReadContract } from "wagmi";
import type { Address } from "viem";
import { GuardedPlace } from "@/components/frame-guard";
import { EligibilitySheet, useEligibility } from "@/components/network/eligibility";
import { PracticeMark } from "@/components/network/practice-mark";
import { useApp } from "@/components/providers";
import { Fuse } from "@/components/simple/fuse";
import { GasLine, useGasForNextStep } from "@/components/simple/gas-line";
import { TxStatus } from "@/components/tx-status";
import { Sparkline } from "@/components/ui/sparkline";
import { useAccountData } from "@/hooks/use-account-data";
import { useTradeContext } from "@/hooks/use-action-context";
import { useDayStats } from "@/hooks/use-day-stats";
import { useLocalStore } from "@/hooks/use-local-store";
import { useChainNow, useMarketData, useMarketPrice } from "@/hooks/use-market-data";
import { usePracticeSignOnce } from "@/hooks/use-practice-sign-once";
import { useSignIn } from "@/hooks/use-sign-in";
import { useTradingAccount } from "@/hooks/use-trading-account";
import { useTx } from "@/hooks/use-tx";
import { useAccountView, useWallet } from "@/hooks/use-wallet";
import { perpEngineAbi } from "@/lib/abi";
import { TEST_MINT_AMOUNT, submitSetReferrer, submitTestMint } from "@/lib/actions";
import { UserFacingError, humanizeError } from "@/lib/errors";
import { ELIGIBILITY_ABOVE, defaultLeverage, leverageCeiling } from "@/lib/first-trade";
import { openFlow } from "@/lib/flows";
import { PASSKEY_CONNECTOR_ID } from "@/lib/passkey-wallet";
import { USDC_DECIMALS, fmtBps, fmtNum, fmtPrice, fmtUsdc, parseAmount } from "@/lib/format";
import { isExpired, isSettled, type Instrument } from "@/lib/instruments";
import { BPS, DIRECT_MAX_LEVERAGE, absDiff, baseFee, liquidationPrice, maxOpenFee, needsKeeperOrders, positionTerms, ratio } from "@/lib/math";
import { prefs } from "@/lib/prefs";
import { dismissReferral, referralStore } from "@/lib/referral";
import { AMOUNT_STEPS, bandTermsLine, leverageSteps, movePct, simpleName, simpleSubject } from "@/lib/simple";
import { tradeSettings } from "@/lib/storage";
import { firstTrades, memoryKey } from "@/lib/trade-memory";

const UNIT = 1_000_000n;

/** Where a card starts: a side and an amount (a preset, or any other amount). */
export type SimpleTradeStart = { dir?: "up" | "down" | null; amount?: number | null };

const isPreset = (amount: number) => (AMOUNT_STEPS as readonly number[]).includes(amount);

/** Stop-loss levels: the share of what was put in that the stop gives up (all inside the 80-90% fuse). */
const STOP_PCTS = [25, 50, 75] as const;
type StopPct = (typeof STOP_PCTS)[number];
/** Take-profit levels: the gain on what was put in (all well inside the 10x profit cap). */
const TAKE_PCTS = [50, 100, 200] as const;
type TakePct = (typeof TAKE_PCTS)[number];

/** The wallet said no (EIP-1193 code 4001), anywhere in the error's cause chain. */
function rejectedInWallet(error: unknown): boolean {
  let current = error as { code?: unknown; name?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; current && typeof current === "object" && depth < 10; depth += 1) {
    if (current.code === 4001 || current.name === "UserRejectedRequestError") return true;
    current = current.cause as typeof current;
  }
  return false;
}

/**
 * One market, one decision: up or down, how much, how much leverage. Everything the trade can do is worked out here
 * before the button: what you put in, what each 1% is worth, the most you can win, how far the price can go against
 * you (the fuse) and the fees. A keeper-filled market order underneath, like the terminal's. Shared by Simple mode's
 * trade sheet and the trade widget.
 */
export function useSimpleTrade(instrument: Instrument, { lossLimit, start }: { lossLimit: string | null; start?: SimpleTradeStart }) {
  const { config: cfg } = useApp();
  const { params, error: paramsError } = useMarketData();
  const price = useMarketPrice(instrument.id);
  const chainNow = useChainNow(5_000);
  const view = useAccountView();
  const wallet = useWallet();
  const trading = useTradingAccount();
  const account = useAccountData(view.address);
  const actionContext = useTradeContext();
  const tx = useTx({ autoDismissMs: 15_000 });
  const [settings] = useLocalStore(tradeSettings);
  const [preferences] = useLocalStore(prefs);
  const { signIn, connecting, error: signInError } = useSignIn();
  const eligibility = useEligibility();
  const [firsts] = useLocalStore(firstTrades);
  const day = useDayStats(instrument, price.display);
  const sym = cfg.collateralSymbol;
  const name = simpleName(instrument);
  const subject = simpleSubject(instrument);

  // The market's leverage for new trades right now (the guardian may cap it for a while), or the trader's own cap;
  // then (Live only) 1000x until leverage above it is earned: an eligibility, not a reward.
  const marketMax = instrument.maxLeverageNow;
  const ownMax = preferences.maxLeverage !== null ? Math.max(1, Math.min(marketMax, preferences.maxLeverage)) : marketMax;
  const maxLev = leverageCeiling({ live: eligibility.applies, marketMax, personalCap: preferences.maxLeverage, eligible: eligibility.eligible });
  const aboveLocked = maxLev < ownMax;
  const steps = useMemo(() => leverageSteps(maxLev), [maxLev]);
  // The first trade on this network starts at the lowest preset, with the stop-loss on at −50%.
  const firstTrade = !(view.address && firsts[memoryKey(cfg.chainId, view.address)] !== undefined) && (account.data?.positions.length ?? 0) === 0;
  const [dir, setDir] = useState<"up" | "down" | null>(start?.dir ?? null);
  const [amountPick, setAmountPick] = useState<number | "other">(() => (start?.amount ? (isPreset(start.amount) ? start.amount : "other") : 50));
  const [otherText, setOtherText] = useState(() => (start?.amount && !isPreset(start.amount) ? String(start.amount) : ""));
  const [lev, setLev] = useState(() => defaultLeverage(steps, firstTrade));
  const [protect, setProtect] = useState(true);
  // How much of what was put in the stop gives up, and the take-profit's gain on it (off until the trader turns it on).
  const [stopPct, setStopPct] = useState<StopPct>(50);
  const [takeOn, setTakeOn] = useState(false);
  const [takePct, setTakePct] = useState<TakePct>(100);

  const isLong = dir !== "down";
  // Turbo (Upside fee mode): no fee to open or close, fills at the mid, keeper orders only, and the house keeps a
  // share of a winning close's profit.
  const upside = instrument.upside;
  const margin = amountPick === "other" ? (parseAmount(otherText, USDC_DECIMALS) ?? 0n) : BigInt(amountPick) * UNIT;
  const size = margin * BigInt(lev);
  const position = account.data?.positions.find((p) => p.position.priceId.toLowerCase() === instrument.id);
  // v3.3: the terms of the leverage band the trade puts the position in (the stricter of its own and the merged
  // position's band when it adds to one): the liquidation threshold, the house's share of a win, the minimum hold.
  const held = position && dir !== null && position.position.isLong === isLong ? position : undefined;
  const terms = positionTerms(instrument.bands, size + (held?.position.size ?? 0n), margin + (held?.position.margin ?? 0n), {
    held: held ? { liquidationThresholdBps: Number(held.liquidationThresholdBps), profitShareBps: Number(held.profitShareBps), minHold: held.position.minHold } : null,
    defaultShareBps: Number(params?.profitShareBps ?? 2_000n),
  });
  const shareBps = upside ? BigInt(terms.profitShareBps) : 0n;
  const afterShare = (gain: bigint) => (upside ? gain - (gain * shareBps) / BPS : gain);
  const reference = price.reference;
  const entry = reference ? (upside ? reference.mid : isLong ? reference.ask : reference.bid) : null;
  const balance = account.data?.balance;

  // The fuse: how far the price can move against the trade before it closes on its own.
  const liq = entry && size > 0n ? liquidationPrice(entry, margin, size, isLong, 0n, terms.liquidationThresholdBps) : null;
  const liqMove = entry && liq !== null ? (liq === 0n ? null : ratio(absDiff(entry, liq), entry)) : null;
  const perPercent = afterShare(size / 100n);
  const maxWinGross = params ? margin * params.maxProfitMultiple : null;
  const maxWin = maxWinGross !== null ? afterShare(maxWinGross) : null;
  const capMove = maxWinGross !== null && size > 0n ? ratio(maxWinGross, size) : null;
  // Above 1000x the band's terms in one line: how far the price may move, what the house keeps, the hold.
  const bandLine = lev > 1000 && liqMove !== null ? bandTermsLine(lev, liqMove, upside ? terms.profitShareBps : null, terms.minHold) : null;

  // The exits, at every leverage: a stop that closes the trade once it has lost `stopPct`% of what was put in (on by
  // default, inside the fuse: the band liquidates at 80-90%), and a take-profit at +`takePct`% (off by default). Above
  // 1000x both wait out the band's minimum hold; liquidation never does.
  const protectable = !isSettled(instrument);
  const priceMove = (pct: number): bigint => (size > 0n ? (margin * BPS * BigInt(pct)) / 100n / size : 0n); // basis points of price
  const stopLoss =
    protect && protectable && entry && size > 0n
      ? (() => {
          const move = priceMove(stopPct);
          return isLong ? (entry * (BPS - move)) / BPS : (entry * (BPS + move)) / BPS;
        })()
      : 0n;
  const takeProfit =
    takeOn && protectable && entry && size > 0n
      ? (() => {
          const move = priceMove(takePct);
          return isLong ? (entry * (BPS + move)) / BPS : move >= BPS ? 0n : (entry * (BPS - move)) / BPS;
        })()
      : 0n;

  const feeQuote = useReadContract({
    abi: perpEngineAbi,
    address: cfg.perpEngine,
    chainId: cfg.chainId,
    functionName: "quoteOpenFee",
    args: [instrument.id, size, isLong, margin],
    query: { enabled: !upside && size > 0n && margin > 0n, refetchInterval: 5_000, placeholderData: keepPreviousData },
  });
  const keeperOrder = upside || cfg.oracleMode === "publisher" || (size > 0n && needsKeeperOrders(size, margin));
  const executions = (keeperOrder ? 1 : 0) + (stopLoss ? 1 : 0) + (takeProfit ? 1 : 0);
  const executionFees = params ? params.executionFee * BigInt(executions) : null;
  const openFee = upside ? 0n : (feeQuote.data ?? (params && size > 0n ? baseFee(size, params.baseFeeBps, margin) : null));
  const feeEscrow = upside || !params ? 0n : maxOpenFee(size, params.baseFeeBps, params.maxSkewFeeBps, margin);
  const required = params && executionFees !== null && size > 0n ? margin + feeEscrow + executionFees : null;
  const fees = openFee !== null && executionFees !== null ? openFee + executionFees : null;
  // A Turbo trade also closes through a keeper order: one more execution fee when you cash out.
  const closeExecution = upside && params ? params.executionFee : 0n;
  // The worst case, first: what you put in plus the fees (Turbo: plus keeper fees), and roughly where the stop leaves it.
  const maxLoss = margin + (fees ?? 0n) + closeExecution;
  const lossAtStop = stopLoss ? (margin * BigInt(stopPct)) / 100n + (fees ?? 0n) + closeExecution : null;

  // Who pays for the next transaction: the instant-trading key, or the wallet. Without gas the sheet says so in a line.
  const payer = view.watching ? undefined : view.instant ? trading.session?.agent : wallet.connected ? wallet.address : undefined;
  const gas = useGasForNextStep(payer);
  // Practice with a healthy set-up relay and no trading account yet: one signature instead of gas and a wallet mint.
  const signOnce = usePracticeSignOnce();

  const expired = isExpired(instrument, chainNow);
  const settled = isSettled(instrument);
  const sideOi = isLong ? instrument.longOi : instrument.shortOi;
  const full = size > 0n && sideOi + size > instrument.maxOiPerSide;
  const tooLarge = instrument.maxPositionSize > 0n && size + (held?.position.size ?? 0n) > instrument.maxPositionSize;
  const opposite = position !== undefined && dir !== null && position.position.isLong !== isLong;
  const needsFunds = balance !== undefined && required !== null && required > balance;

  const blocking: string | null = (() => {
    if (view.watching) return "Watching someone else: trading is off";
    if (paramsError) return "Can't reach the venue right now";
    if (!params) return "Loading";
    if (params.paused) return "Trading is paused";
    if (settled || expired) return "This future has ended";
    if (!instrument.enabled) return "This market is closed to new trades";
    if (!reference) return "Waiting for a price";
    if (lossLimit) return lossLimit;
    if (dir === null) return "Choose up or down";
    if (margin === 0n) return "Choose an amount";
    if (margin < params.minMargin) return `Put in at least ${fmtUsdc(params.minMargin, 0)} ${sym}`;
    if (opposite) return `You already have ${position!.position.isLong ? "an up" : "a down"} trade here: cash it out first`;
    if (full) return "Too big for this market right now: try less";
    if (tooLarge) return `At most ${fmtUsdc(instrument.maxPositionSize, 0)} ${sym} of exposure in one trade here: try less`;
    if (lev > marketMax) return `Up to ${marketMax}x for now: choose less`;
    if (view.canTrade && balance === undefined) return "Loading your balance";
    return null;
  })();

  const getPractice = () => {
    void tx.run(async (api) => {
      if (signOnce) {
        await signOnce.run(api);
        return `Your trading account is open with ${signOnce.dollars} practice ${sym}. Trades go out without pop-ups.`;
      }
      const ctx = actionContext(api);
      if (!ctx) throw new UserFacingError("Sign in first.");
      await submitTestMint(ctx, `Get ${fmtUsdc(TEST_MINT_AMOUNT, 0)} practice ${sym}`);
      return `${fmtUsdc(TEST_MINT_AMOUNT, 0)} practice ${sym} added.`;
    });
  };

  /**
   * Places the trade. With `referrer`, links it on the engine first (once, for good: every fee is lower from then
   * on); if that does not go through, the trade still does, and a rejection in the wallet counts as "don't link".
   */
  const place = ({ onPlaced, referrer = null }: { onPlaced: (message: string) => void; referrer?: Address | null }) => {
    if (blocking || !entry || !reference || required === null || dir === null) return;
    void (async () => {
      const ok = await tx.run(async (api) => {
        const ctx = actionContext(api);
        if (!ctx) throw new UserFacingError("Sign in first.");
        let unlinked = false;
        if (referrer) {
          try {
            await submitSetReferrer(ctx, referrer, "Link your referrer");
          } catch (error) {
            unlinked = true;
            if (rejectedInWallet(error)) {
              const stored = referralStore.get();
              if (stored) referralStore.set(dismissReferral(stored, cfg.chainId));
            }
          }
        }
        await openFlow(ctx, {
          instrument,
          isLong,
          margin,
          size,
          type: "market",
          limitPrice: 0n,
          reference,
          slippageBps: settings.slippageBps,
          takeProfit,
          stopLoss,
          required,
        });
        return `${dir === "up" ? "Up" : "Down"} on ${name} with ${fmtUsdc(margin)} ${sym} at ${lev}x. It fills at the next price.${unlinked ? " Your referrer was not linked." : ""}`;
      });
      if (!ok) return;
      const who = view.address;
      if (who) {
        const key = memoryKey(cfg.chainId, who);
        firstTrades.set((map) => (map[key] !== undefined ? map : { ...map, [key]: Math.floor(Date.now() / 1000) }));
      }
      // The plan, acknowledged; nothing to celebrate yet.
      onPlaced(
        `${dir === "up" ? "Up" : "Down"} on ${name}. ${stopLoss ? `Stop-loss at −${stopPct}% in place. ` : ""}${takeProfit ? `Take-profit at +${takePct}% in place. ` : ""}Most you can lose: ${fmtUsdc(maxLoss)} ${sym}.`,
      );
    })();
  };

  const levNote =
    lev === 1
      ? "No leverage: the trade moves one for one with the price."
      : `${lev}x: every 1% ${subject} moves is ${lev}% of what you put in.`;

  return {
    instrument, cfg, sym, name, subject, params, price, day, view, wallet, trading, tx, connecting, signIn, signInError, getPractice, place,
    steps, dir, setDir, amountPick, setAmountPick, otherText, setOtherText, lev, setLev, protect, setProtect,
    stopPct, setStopPct, takeOn, setTakeOn, takePct, setTakePct, takeProfit,
    isLong, upside, shareBps, margin, entry, liq, liqMove, perPercent, maxWin, capMove, protectable, stopLoss,
    fees, closeExecution, required, needsFunds, balance, blocking, levNote, terms, bandLine,
    firstTrade, maxLoss, lossAtStop, payer, gas, signOnce, aboveLocked, eligibility,
  };
}

export type SimpleTrade = ReturnType<typeof useSimpleTrade>;

/**
 * The card's body: the price, up or down, the amount, the leverage, the worst case (the fuse, what each 1% is worth,
 * the most you can win and lose, the fees) and the stop. `compact` is the trade widget's tighter layout.
 */
export function SimpleTradeFields({ trade, compact = false }: { trade: SimpleTrade; compact?: boolean }) {
  const ids = useId();
  const [eligibilityOpen, setEligibilityOpen] = useState(false);
  const { instrument, sym, name, subject, params, price, day, view, cfg } = trade;
  const { dir, setDir, amountPick, setAmountPick, otherText, setOtherText, lev, setLev, steps, protect, setProtect } = trade;
  const { stopPct, setStopPct, takeOn, setTakeOn, takePct, setTakePct, takeProfit } = trade;
  const { isLong, upside, shareBps, margin, entry, liq, liqMove, perPercent, maxWin, capMove, protectable, stopLoss, fees, closeExecution, balance, levNote, bandLine } = trade;
  const { firstTrade, maxLoss, lossAtStop, aboveLocked, eligibility } = trade;
  const change = day.change;
  const extra = (fees ?? 0n) + closeExecution;

  return (
    <div className={`flex flex-col ${compact ? "gap-4" : "gap-5"}`}>
      <div className="flex items-end justify-between gap-3 outline-none" tabIndex={-1} data-autofocus>
        <div className="min-w-0">
          <p className={`s-display ${compact ? "text-[1.875rem]" : "text-[2.25rem] sm:text-[2.6rem]"}`} data-testid="simple-price">
            {price.display !== null ? fmtNum(price.display, instrument.priceDecimals) : "—"}
          </p>
          <p className={`s-num text-sm ${change === null ? "text-muted" : change >= 0 ? "text-long" : "text-short"}`}>
            {change === null ? "Today: no data yet" : `${change >= 0 ? "+" : "−"}${Math.abs(change * 100).toFixed(2)}% today`}
          </p>
        </div>
        <Sparkline values={day.closes} width={compact ? 104 : 132} height={compact ? 38 : 44} tone={change === null ? "flat" : change >= 0 ? "up" : "down"} label={`${name} over the last day`} />
      </div>

      <div className="grid grid-cols-2 gap-2" role="group" aria-label="Which way">
        <button type="button" className={`s-dir ${compact ? "s-dir-compact" : ""}`} data-dir="up" aria-pressed={dir === "up"} onClick={() => setDir("up")} data-testid="simple-up">
          <span aria-hidden="true">▲</span> Up
        </button>
        <button type="button" className={`s-dir ${compact ? "s-dir-compact" : ""}`} data-dir="down" aria-pressed={dir === "down"} onClick={() => setDir("down")} data-testid="simple-down">
          <span aria-hidden="true">▼</span> Down
        </button>
      </div>

      <div>
        <p className="mb-2 text-ui font-medium text-muted" id={`${ids}-amount`}>
          How much to put in, in {sym}
        </p>
        <div className={`grid gap-2 ${compact ? "grid-cols-3 min-[380px]:grid-cols-6" : "grid-cols-3 sm:grid-cols-6"}`} role="group" aria-labelledby={`${ids}-amount`}>
          {AMOUNT_STEPS.map((a) => (
            <button key={a} type="button" className={`s-choice s-num ${compact ? "h-10" : ""}`} aria-pressed={amountPick === a} onClick={() => setAmountPick(a)}>
              {a}
            </button>
          ))}
          <button type="button" className={`s-choice ${compact ? "h-10" : ""}`} aria-pressed={amountPick === "other"} onClick={() => setAmountPick("other")}>
            Other
          </button>
        </div>
        {amountPick === "other" ? (
          <div className="field mt-2">
            <input
              inputMode="decimal"
              autoComplete="off"
              placeholder="Amount"
              aria-label={`Amount in ${sym}`}
              value={otherText}
              onChange={(event) => setOtherText(event.target.value)}
              data-testid="simple-amount"
            />
            <span className="field-unit">{sym}</span>
          </div>
        ) : null}
      </div>

      <div>
        <div className="mb-2 flex items-baseline justify-between gap-2">
          <p className="text-ui font-medium text-muted" id={`${ids}-lev`}>
            Leverage
          </p>
          <p className="s-num text-sm">{lev}x</p>
        </div>
        <div className="grid grid-cols-5 gap-2" role="group" aria-labelledby={`${ids}-lev`}>
          {steps.map((x) => {
            // The move against the trade that ends it at this leverage (its band's threshold), shown before the tap.
            const unit = 1_000_000n;
            const ends = positionTerms(instrument.bands, unit * BigInt(x), unit, { defaultShareBps: 0 }).liquidationThresholdBps / 100 / x;
            const endsText = `−${ends >= 1 ? ends.toFixed(0) : String(Number(ends.toPrecision(2)))}%`;
            return (
              <button
                key={x}
                type="button"
                className={`s-choice s-num flex flex-col items-center justify-center leading-tight ${compact ? "h-10" : "h-14"}`}
                aria-pressed={lev === x}
                aria-label={`${x}x: closes on its own after a ${endsText.slice(1)} move against you`}
                onClick={() => setLev(x)}
                data-testid={`simple-lev-${x}`}
              >
                <span>{x}x</span>
                {compact ? null : (
                  <span className="text-2xs font-normal opacity-70" aria-hidden="true">
                    {endsText}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {/* The widget leaves the sentence out: "Each 1% up is worth" below says the same in numbers. */}
        {compact ? null : <p className="mt-2 text-xs text-muted">{levNote}</p>}
        {firstTrade && lev === steps[0] ? (
          <p className="mt-1 text-xs text-muted" data-testid="simple-first-trade">
            Your first trade starts at {lev}x with a stop-loss at −50%, so you see what leverage does before you choose more.
          </p>
        ) : null}
        {aboveLocked ? (
          <p className="mt-1 text-xs text-muted" data-testid="simple-eligibility">
            {eligibility.state.state === "pending" ? (
              <>Above {ELIGIBILITY_ABOVE}x opens 24 hours after your check. </>
            ) : (
              <>
                Above {ELIGIBILITY_ABOVE}x is for traders who have shown they know what it does.{" "}
                <button type="button" className="link" onClick={() => setEligibilityOpen(true)} data-testid="simple-eligibility-open">
                  Take the check
                </button>
              </>
            )}
          </p>
        ) : null}
        {eligibilityOpen ? <EligibilitySheet onClose={() => setEligibilityOpen(false)} /> : null}
      </div>

      <div className="rounded-sheet border border-line bg-raised p-3.5">
        {/* Worst case first: the most this trade can cost, before what it can make. */}
        <div className="mb-3 border-b border-line pb-3" data-testid="simple-risk-lead">
          <div className="flex items-baseline justify-between gap-3">
            <p className="text-lead font-semibold">Most you can lose</p>
            <p className="s-num text-[1.125rem] font-semibold text-short" data-testid="simple-max-loss">
              {fmtUsdc(maxLoss)} {sym}
            </p>
          </div>
          <p className="mt-0.5 text-xs text-muted">
            {margin > 0n
              ? `The ${fmtUsdc(margin)} you put in, plus ${upside ? "" : "about "}${fmtUsdc(extra)} in ${upside ? "keeper fees" : "fees"}.`
              : "Choose an amount: this is what you put in, plus fees."}
            {lossAtStop !== null ? ` With the stop at −${stopPct}%, about ${fmtUsdc(lossAtStop)} if it is hit.` : ""}
          </p>
          <PracticeMark className="mt-1.5" />
        </div>
        <Fuse distance={liqMove} label={liqMove === null ? "This trade cannot close on its own" : `${subject} can move ${movePct(liqMove)} against you`} />
        <p className="mt-1.5 text-ui" data-testid="simple-fuse-text">
          {liqMove === null
            ? entry && liq === 0n
              ? `At 1x up, this only closes on its own if ${subject} goes to zero.`
              : "Choose an amount to see how far the price can go against you."
            : `If ${subject} ${isLong ? "falls" : "rises"} ${movePct(liqMove)}, this closes on its own and you lose the ${fmtUsdc(margin)} ${sym} you put in.`}
        </p>
        {bandLine ? (
          <p className="mt-1.5 text-ui font-medium" data-testid="simple-band-terms">
            {bandLine}
          </p>
        ) : null}
        <dl className="mt-3 grid gap-1.5 text-ui">
          <div className="flex justify-between gap-3">
            <dt className="text-muted">Each 1% {isLong ? "up" : "down"} is worth</dt>
            <dd className="s-num text-long">+{fmtUsdc(perPercent)} {sym}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="text-muted">Most you can win</dt>
            <dd className="s-num text-right">{maxWin !== null ? `${fmtUsdc(maxWin)} ${sym}${capMove !== null ? `, at a ${movePct(capMove)} ${isLong ? "rise" : "fall"}` : ""}` : "—"}</dd>
          </div>
          {upside ? (
            <>
              <div className="flex justify-between gap-3">
                <dt className="text-muted">Fee</dt>
                <dd className="s-num text-right" data-testid="simple-turbo-fee">
                  Only if you win: {fmtBps(shareBps)} of profit
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-muted">Keeper orders</dt>
                <dd className="s-num text-right">{params ? `${fmtUsdc(params.executionFee)} ${sym} each, in and out` : "—"}</dd>
              </div>
            </>
          ) : (
            <div className="flex justify-between gap-3">
              <dt className="text-muted">Fees</dt>
              <dd className="s-num">{fees !== null ? `about ${fmtUsdc(fees)} ${sym}` : "—"}</dd>
            </div>
          )}
        </dl>
        {upside ? <p className="mt-2 text-xs text-muted">Wins are shown after the house&apos;s {fmtBps(shareBps)} share. Turbo fills at the mid price, both ways.</p> : null}
      </div>

      {protectable ? (
        <div className="grid gap-2.5" data-testid="simple-exits">
          <div className="grid gap-1.5">
            <label className="flex items-start gap-3 text-ui">
              <input type="checkbox" className="check mt-0.5" checked={protect} onChange={(event) => setProtect(event.target.checked)} data-testid="simple-protect" />
              <span>
                <span className="font-medium">Stop-loss</span>
                <span className="block text-xs text-muted">
                  {stopLoss && entry
                    ? `Close it if ${subject} ${isLong ? "falls" : "rises"} to ${fmtPrice(stopLoss, instrument.priceDecimals)}, after losing about ${stopPct}% of what you put in.`
                    : "Close it once it has lost part of what you put in, before the fuse runs out."}
                </span>
              </span>
            </label>
            {protect ? (
              <div className="ml-7 flex gap-1" role="group" aria-label="Stop-loss: the share of what you put in that it gives up">
                {STOP_PCTS.map((p) => (
                  <button key={p} type="button" className="chip s-num" aria-pressed={stopPct === p} onClick={() => setStopPct(p)} data-testid={`simple-stop-${p}`}>
                    −{p}%
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          <div className="grid gap-1.5">
            <label className="flex items-start gap-3 text-ui">
              <input type="checkbox" className="check mt-0.5" checked={takeOn} onChange={(event) => setTakeOn(event.target.checked)} data-testid="simple-take" />
              <span>
                <span className="font-medium">Take-profit</span>
                <span className="block text-xs text-muted">
                  {takeProfit && entry
                    ? `Close it if ${subject} ${isLong ? "rises" : "falls"} to ${fmtPrice(takeProfit, instrument.priceDecimals)}, up about ${takePct}% on what you put in${upside ? ", before the house's share" : ""}.`
                    : "Close it once it is up a set share of what you put in."}
                </span>
              </span>
            </label>
            {takeOn ? (
              <div className="ml-7 flex gap-1" role="group" aria-label="Take-profit: the gain on what you put in">
                {TAKE_PCTS.map((p) => (
                  <button key={p} type="button" className="chip s-num" aria-pressed={takePct === p} onClick={() => setTakePct(p)} data-testid={`simple-take-${p}`}>
                    +{p}%
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          {lev > DIRECT_MAX_LEVERAGE ? <p className="text-xs text-faint">It closes at the next price once the level is crossed; liquidation still comes first if the price runs past the fuse.</p> : null}
        </div>
      ) : null}

      {balance !== undefined && view.canTrade ? (
        <p className="text-xs text-muted">
          You have <span className="s-num text-text">{fmtUsdc(balance)} {sym}</span>
          {cfg.collateralIsTest ? " of practice money." : "."}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The card's button and its status: sign in, get practice money, or place the trade. `gate` replaces the button
 * while the trader cannot trade yet (the widget's own sign-in choices); `referrer` is linked with the trade.
 */
export function SimpleTradeAction({
  trade,
  onPlaced,
  onSetUpInstant,
  gate,
  referrer,
  guarded,
}: {
  trade: SimpleTrade;
  onPlaced: (message: string) => void;
  onSetUpInstant?: () => void;
  gate?: ReactNode;
  referrer?: Address | null;
  /** In another site's frame: a trade no wallet window follows needs a deliberate second click (lib/framing.ts);
   *  `openHref` is the trade in the full app, for browsers that cannot judge visibility. */
  guarded?: { openHref: string };
}) {
  const { view, wallet, trading, tx, connecting, signIn, signInError, getPractice, place, cfg, sym, blocking, needsFunds, required, dir, margin, lev, payer, gas, signOnce } = trade;
  // No wallet window follows the click with instant trading, nor with the passkey wallet (its approval is in-page).
  const { connector } = useAccount();
  const silent = view.instant || connector?.id === PASSKEY_CONNECTOR_ID;

  let action: ReactNode;
  if (gate) {
    action = gate;
  } else if (!view.instant && !wallet.connected) {
    action = (
      <>
        <button type="button" className="s-go" onClick={signIn} disabled={connecting} data-testid="simple-sign-in">
          {connecting ? "Signing in…" : "Sign in to trade"}
        </button>
        {signInError ? (
          <p role="alert" className="notice text-ui" data-tone="error">
            {humanizeError(signInError)}
          </p>
        ) : null}
      </>
    );
  } else if (signOnce && cfg.collateralIsTest && (gas.short || (needsFunds && !blocking))) {
    // Practice with a healthy set-up relay: one signature opens a trading account with the practice money in it, so
    // an empty wallet needs neither the faucet nor a transaction.
    action = (
      <button type="button" className="s-go" onClick={getPractice} disabled={tx.busy} data-testid="simple-get-practice">
        {tx.busy ? "Opening your account…" : `Sign once for ${signOnce.dollars} practice ${sym}`}
      </button>
    );
  } else if (gas.short && payer && !tx.busy) {
    // Every step from here is a transaction: say what is missing, and carry on by itself once the gas lands.
    action = (
      <>
        <GasLine address={payer} payer={view.instant ? "key" : "wallet"} onTopUpKey={onSetUpInstant} />
        <button type="button" className="s-go" disabled data-testid="simple-wait-gas">
          Waiting for gas
        </button>
      </>
    );
  } else if (needsFunds && cfg.collateralIsTest && !blocking) {
    action = (
      <button type="button" className="s-go" onClick={getPractice} disabled={tx.busy} data-testid="simple-get-practice">
        {tx.busy ? "Adding…" : `Get ${fmtUsdc(TEST_MINT_AMOUNT, 0)} practice ${sym} to trade`}
      </button>
    );
  } else if (guarded && silent) {
    const order = `${dir === "up" ? "Up" : "Down"} with ${fmtUsdc(margin)} at ${lev}x`;
    action = (
      <GuardedPlace
        label={blocking ?? (needsFunds ? `Not enough ${sym}: ${fmtUsdc(required!)} needed` : order)}
        confirmLabel={order}
        dir={blocking || needsFunds ? undefined : dir ?? undefined}
        disabled={blocking !== null || needsFunds}
        busy={tx.busy}
        onPlace={() => place({ onPlaced, referrer })}
        openHref={guarded.openHref}
      />
    );
  } else {
    // A neutral confirm button, whichever way: no green "go" (behavioural research: colour nudges the size of a bet).
    action = (
      <button
        type="button"
        className="s-go"
        disabled={blocking !== null || needsFunds || tx.busy}
        onClick={() => place({ onPlaced, referrer })}
        data-testid="simple-place"
      >
        {tx.busy ? "Placing…" : blocking ?? (needsFunds ? `Not enough ${sym}: ${fmtUsdc(required!)} needed` : `${dir === "up" ? "Up" : "Down"} with ${fmtUsdc(margin)} at ${lev}x`)}
      </button>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {action}
      <TxStatus state={tx.state} onDismiss={tx.reset} />
      {onSetUpInstant && !view.instant && wallet.connected && trading.supported ? (
        <button type="button" className="self-center text-xs text-muted underline-offset-2 hover:text-text hover:underline" onClick={onSetUpInstant} data-testid="simple-set-up-instant">
          Trade without a wallet pop-up each time
        </button>
      ) : null}
    </div>
  );
}
