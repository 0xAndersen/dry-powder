// Any screen can open the Risk Desk (it lives with the retention layer in the shell) without importing it:
// dispatch an event, the layer listens. The same pattern as the sign-in and funds sheets.

export const RISK_DESK_EVENT = "dp:open-risk-desk";

export function openRiskDesk(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(RISK_DESK_EVENT));
}
