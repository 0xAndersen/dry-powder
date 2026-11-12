/**
 * A market order's trigger (the worst price it fills at) pulled just inside its take-profit. The engine refuses a
 * take-profit at or behind the trigger when the order is created, and at high leverage a target sits closer than the
 * slippage bound: +100% at 1000x is a 10 bp move, the default bound 30 bp. The order then fills only while the price
 * is still short of the target, which is when the target still means something; otherwise it rests as a limit.
 */
export function triggerInsideTarget(trigger: bigint, isLong: boolean, takeProfit: bigint): bigint {
  if (takeProfit <= 0n) return trigger;
  const step = takeProfit / 1_000_000n > 0n ? takeProfit / 1_000_000n : 1n; // 0.01 bp inside the target
  if (isLong) return trigger < takeProfit ? trigger : takeProfit - step;
  return trigger > takeProfit ? trigger : takeProfit + step;
}
