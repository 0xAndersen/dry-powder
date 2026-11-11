"use client";

import { SimpleTradeAction, SimpleTradeFields, useSimpleTrade, type SimpleTradeStart } from "@/components/simple/simple-trade";
import { Sheet } from "@/components/ui/sheet";
import type { Instrument } from "@/lib/instruments";

/**
 * One market, one decision: up or down, how much, how much leverage. Everything the trade can do is said in
 * words before the button: what you put in, what each 1% is worth, the most you can win, how far the price can go
 * against you (the fuse) and the fees. A keeper-filled market order underneath, like the terminal's. The logic and
 * the fields are simple-trade.tsx's, which the trade widget shares.
 */
export function TradeSheet({
  instrument,
  lossLimit,
  onClose,
  onPlaced,
  onSetUpInstant,
  start,
}: {
  instrument: Instrument;
  /** The trader's own limit (daily loss, cool-off) when it refuses new positions. */
  lossLimit: string | null;
  onClose: () => void;
  onPlaced: (message: string) => void;
  onSetUpInstant: () => void;
  /** Opened from a tile's Up or Down: that side is already chosen. */
  start?: SimpleTradeStart;
}) {
  const trade = useSimpleTrade(instrument, { lossLimit, start });
  return (
    <Sheet
      title={trade.name}
      description={instrument.upside ? `Up to ${instrument.maxLeverage}x. No trading fee unless you win.` : `${instrument.symbol}, up to ${instrument.maxLeverage}x`}
      onClose={onClose}
      testId="simple-trade"
      footer={<SimpleTradeAction trade={trade} onPlaced={onPlaced} onSetUpInstant={onSetUpInstant} />}
    >
      <SimpleTradeFields trade={trade} />
    </Sheet>
  );
}
