"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocalStore } from "@/hooks/use-local-store";
import { IS_STATIC_BUILD } from "@/lib/config";
import { staticBaseUrl } from "@/lib/nav";
import { currentSubscription, optionalSettingsQuery, readPushRecord } from "@/lib/push";
import { reviewMinuteUtc } from "@/lib/retention-notify";
import { riskDesk } from "@/lib/retention-store";

const appBase = () => (IS_STATIC_BUILD ? staticBaseUrl(window.location) : `${window.location.origin}/`);

/**
 * Asks the push relay (keeper/src/push.mjs, POST /review) to send this browser's subscription the Monday reminder at
 * 09:00 local time, or to stop. Resolves to what happened, in words; never throws.
 */
async function setRelayReminder(relay: string, on: boolean): Promise<"on" | "off" | "no-push" | "unsupported" | "failed"> {
  try {
    const sub = await currentSubscription(appBase());
    const record = readPushRecord();
    if (!sub || !record || record.relay !== relay || record.endpoint !== sub.endpoint) return "no-push";
    const res = await fetch(`${relay}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ endpoint: sub.endpoint, on, at: reviewMinuteUtc(new Date().getTimezoneOffset()) }),
    });
    if (res.status === 404 || res.status === 405) return "unsupported";
    return res.ok ? (on ? "on" : "off") : "failed";
  } catch {
    return "failed";
  }
}

/**
 * The Monday review reminder, opt-in: in the app when it is open on Monday morning, and through the push relay while
 * the app is closed when notifications are on. Only for a week that had trades; never a nudge to trade.
 */
export function ReviewReminder() {
  const [desk] = useLocalStore(riskDesk);
  const settings = useQuery(optionalSettingsQuery(typeof window === "undefined" ? "" : appBase(), IS_STATIC_BUILD));
  const relay = settings.data?.pushRelayUrl ?? null;
  const [relayState, setRelayState] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const on = desk?.reviewReminder === true;
  const [hasPush, setHasPush] = useState(false);

  useEffect(() => {
    if (!relay) return;
    let live = true;
    void currentSubscription(appBase())
      .then((sub) => {
        const record = readPushRecord();
        if (live) setHasPush(!!sub && !!record && record.relay === relay && record.endpoint === sub.endpoint);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [relay]);

  const toggle = async (next: boolean) => {
    riskDesk.set((d) => (d ? { ...d, reviewReminder: next } : d));
    if (!relay || !hasPush) return;
    setBusy(true);
    const r = await setRelayReminder(relay, next);
    setBusy(false);
    setRelayState(
      r === "on"
        ? "The push relay sends it while the app is closed."
        : r === "off"
          ? "The push relay will not send it."
          : r === "unsupported"
            ? "This deployment's push relay does not send Monday reminders yet; the app reminds you when it is open."
            : r === "failed"
              ? "The push relay could not be reached; the app still reminds you when it is open."
              : null,
    );
  };

  return (
    <div className="mt-2">
      <label className="flex items-start gap-3 py-1">
        <input type="checkbox" className="check mt-0.5" checked={on} disabled={busy || !desk} onChange={(event) => void toggle(event.target.checked)} data-testid="review-reminder" />
        <span className="min-w-0">
          <span className="block text-[0.8125rem] text-text">Remind me on Mondays to review last week</span>
          <span className="block text-xs text-faint">
            {relay && hasPush
              ? "09:00 your time, by push while the app is closed, and in the app. Only after a week with trades."
              : "09:00 your time, in the app when it is open. Turn on notifications while the app is closed in Settings to get it as a push too."}
          </span>
        </span>
      </label>
      {relayState ? (
        <p className="text-xs text-faint" role="status">
          {relayState}
        </p>
      ) : null}
    </div>
  );
}
