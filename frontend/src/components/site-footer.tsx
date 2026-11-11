"use client";

import { AppLink } from "@/components/app-link";

const REPO = "https://github.com/0xAndersen/dry-powder";

/** One quiet line under every page of the terminal: where to check the venue, and its source. */
export function SiteFooter() {
  return (
    <footer className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-line px-1 py-3 text-xs text-faint" data-testid="site-footer">
      <AppLink route="solvency" className="hover:text-text" data-testid="footer-solvency">
        Solvency: can the vault pay every winner?
      </AppLink>
      <a className="hover:text-text" href={REPO} target="_blank" rel="noreferrer">
        Source code
      </a>
    </footer>
  );
}
