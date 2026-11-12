"use client";

import { useAppNavigate } from "@/hooks/use-app-navigate";
import { useLocalStore } from "@/hooks/use-local-store";
import { MODE_HOME, uiMode, type UiMode } from "@/lib/ui-mode";

const LABEL: Record<UiMode, string> = { simple: "Simple", advanced: "Advanced" };

/**
 * Simple / Advanced. Remembers the choice and goes to that mode's home, without a page load. `tight` (the Advanced
 * header): narrower segments below the widest screens, and between the laptop breakpoints, where the nav takes the
 * room, only the way out ("Simple") shows.
 */
export function ModeSwitch({ current, className = "", tight = false }: { current: UiMode; className?: string; tight?: boolean }) {
  const [, setMode] = useLocalStore(uiMode);
  const nav = useAppNavigate();
  const go = (mode: UiMode) => {
    setMode(mode);
    if (mode !== current) nav.go(MODE_HOME[mode]);
  };
  return (
    <div className={`mode-switch ${className}`} role="group" aria-label="Simple or Advanced" data-tight={tight ? "collapse" : undefined} data-testid="mode-switch">
      {(["simple", "advanced"] as const).map((mode) => (
        <button
          key={mode}
          type="button"
          aria-pressed={current === mode}
          title={current === mode ? undefined : `Switch to ${LABEL[mode]}`}
          onClick={() => go(mode)}
          data-testid={`mode-${mode}`}
        >
          {LABEL[mode]}
        </button>
      ))}
    </div>
  );
}
