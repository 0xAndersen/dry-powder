"use client";

import { useAppNavigate } from "@/hooks/use-app-navigate";
import { useLocalStore } from "@/hooks/use-local-store";
import { MODE_HOME, uiMode, type UiMode } from "@/lib/ui-mode";

/** Simple / Advanced. Remembers the choice and goes to that mode's home, without a page load. */
export function ModeSwitch({ current, className = "" }: { current: UiMode; className?: string }) {
  const [, setMode] = useLocalStore(uiMode);
  const nav = useAppNavigate();
  const go = (mode: UiMode) => {
    setMode(mode);
    if (mode !== current) nav.go(MODE_HOME[mode]);
  };
  return (
    <div className={`mode-switch ${className}`} role="group" aria-label="Simple or Advanced" data-testid="mode-switch">
      {(["simple", "advanced"] as const).map((mode) => (
        <button key={mode} type="button" aria-pressed={current === mode} onClick={() => go(mode)} data-testid={`mode-${mode}`}>
          {mode === "simple" ? "Simple" : "Advanced"}
        </button>
      ))}
    </div>
  );
}
