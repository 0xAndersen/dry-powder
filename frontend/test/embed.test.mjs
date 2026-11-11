// The trade widget: the embed page's parameters (src/lib/embed.ts) and the loader (public/widget.js), the loader run
// in a VM against a minimal fake DOM so its frame address and its origin and source checks run without a browser.
// Run from frontend/ with: node --test test/embed.test.mjs   (Node 22.18+ strips the TypeScript types on import)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { EMBED_DEFAULT_MARKET, HEIGHT_MESSAGE, fullAppUrl, heightMessage, readEmbedParams } from "../src/lib/embed.ts";

const REF = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const REF_CHECKSUMMED = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

test("embed parameters: market, side, amount, ref and theme are read and checked", () => {
  assert.deepEqual(readEmbedParams(`?market=ETH-USD&side=down&amount=25&ref=${REF}&theme=dark`), { market: "ETH-USD", side: "down", amount: 25, ref: REF_CHECKSUMMED, theme: "dark" });
  assert.deepEqual(readEmbedParams(""), { market: EMBED_DEFAULT_MARKET, side: null, amount: null, ref: null, theme: null });
  assert.equal(EMBED_DEFAULT_MARKET, "BTC-USD-TURBO");
  for (const [raw, side] of [["up", "up"], ["LONG", "up"], ["buy", "up"], ["short", "down"], ["sell", "down"], ["sideways", null]]) assert.equal(readEmbedParams(`side=${raw}`).side, side, raw);
  for (const [raw, amount] of [["12.5", 12.5], ["0", null], ["-5", null], ["1e3", null], ["abc", null], ["10.1234567", null]]) assert.equal(readEmbedParams(`amount=${raw}`).amount, amount, raw);
  assert.equal(readEmbedParams("ref=0x1234").ref, null, "not an address");
  assert.equal(readEmbedParams(`ref=0x${"0".repeat(40)}`).ref, null, "the zero address refers no one");
  assert.equal(readEmbedParams("theme=blue").theme, null);
  assert.equal(readEmbedParams("theme=LIGHT").theme, "light");
  assert.equal(readEmbedParams("market=<script>").market, EMBED_DEFAULT_MARKET);
  assert.equal(readEmbedParams(`market=0x${"a".repeat(64)}`).market, `0x${"a".repeat(64)}`, "a market id");
  assert.equal(readEmbedParams(new URLSearchParams({ market: "XAU-USD-TURBO" })).market, "XAU-USD-TURBO");
});

test("the height message and the full-app link", () => {
  assert.deepEqual(heightMessage(612.2), { type: HEIGHT_MESSAGE, height: 613 });
  assert.equal(HEIGHT_MESSAGE, "dry-powder:height");
  assert.equal(fullAppUrl("https://x.test/app/", "BTC-USD-TURBO", REF_CHECKSUMMED), `https://x.test/app/?m=BTC-USD-TURBO&market=BTC-USD-TURBO&ref=${REF_CHECKSUMMED}`);
  assert.equal(fullAppUrl("https://x.test/", "ETH-USD", null), "https://x.test/?m=ETH-USD&market=ETH-USD");
});

// ── The loader, in a VM ──

class FakeElement {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this.attrs = { ...attrs };
    this.children = [];
    this.parentNode = null;
    const props = {};
    this.style = new Proxy(props, {
      set(target, key, value) {
        if (key === "cssText") {
          for (const decl of String(value).split(";")) {
            const [k, ...rest] = decl.split(":");
            if (k?.trim()) target[k.trim().replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = rest.join(":").trim();
          }
        } else target[key] = value;
        return true;
      },
    });
    if (this.tagName === "IFRAME") this.contentWindow = { frame: true };
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    this.children = this.children.filter((c) => c !== child);
    child.parentNode = null;
    return child;
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
}

function load({ src = "https://app.example/dry-powder/widget.js", hosts = [], readyState = "complete" } = {}) {
  const listeners = {};
  const document = {
    readyState,
    currentScript: { src },
    getElementsByTagName: () => [{ src }],
    querySelectorAll: (selector) => {
      assert.equal(selector, "[data-dry-powder]");
      return hosts.filter((h) => h.getAttribute("data-dry-powder") !== null);
    },
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn) => (listeners[`document:${type}`] = fn),
  };
  const window = { addEventListener: (type, fn) => (listeners[type] = fn) };
  vm.runInNewContext(readFileSync(new URL("../public/widget.js", import.meta.url), "utf8"), { window, document, URL });
  const post = (data, origin, source) => listeners.message({ data, origin, source });
  return { window, document, listeners, post };
}

test("the loader frames embed/ next to itself for every data-dry-powder element, with the options and the passkey permissions", () => {
  const fallback = new FakeElement("a");
  const host = new FakeElement("div", { "data-dry-powder": "", "data-market": "ETH-USD", "data-ref": REF, "data-theme": "dark", "data-side": "up" });
  host.appendChild(fallback);
  const plain = new FakeElement("div", { "data-dry-powder": "" });
  const other = new FakeElement("div", { "data-market": "BTC-USD" });
  const { window } = load({ hosts: [host, plain, other] });
  const frame = host.children[0];
  assert.equal(host.children.length, 1, "the fallback content is replaced");
  assert.equal(frame.tagName, "IFRAME");
  const url = new URL(frame.src);
  assert.equal(`${url.origin}${url.pathname}`, "https://app.example/dry-powder/embed/");
  assert.deepEqual(Object.fromEntries(url.searchParams), { market: "ETH-USD", side: "up", ref: REF, theme: "dark" });
  assert.equal(frame.getAttribute("allow"), "publickey-credentials-get *; publickey-credentials-create *; clipboard-write");
  assert.equal(frame.style.height, "640px");
  assert.equal(frame.style.colorScheme, "dark");
  assert.equal(frame.style.border, "0");
  assert.match(frame.title, /ETH-USD/);
  assert.equal(plain.children[0].src, "https://app.example/dry-powder/embed/", "no options: the defaults apply in the app");
  assert.equal(plain.children[0].style.colorScheme, "light dark");
  assert.equal(other.children.length, 0, "only data-dry-powder elements");
  assert.equal(typeof window.DryPowderWidget.mount, "function");
  window.DryPowderWidget.scan();
  assert.equal(host.children[0], frame, "a second scan leaves mounted widgets alone");
});

test("the loader resizes a frame only from the app's origin and that frame's own window", () => {
  const host = new FakeElement("div", { "data-dry-powder": "" });
  const { post } = load({ hosts: [host] });
  const frame = host.children[0];
  const message = (height) => ({ type: "dry-powder:height", height });
  post(message(733.2), "https://app.example", frame.contentWindow);
  assert.equal(frame.style.height, "734px");
  post(message(90), "https://evil.example", frame.contentWindow);
  assert.equal(frame.style.height, "734px", "another origin is ignored");
  post(message(90), "https://app.example", { someone: "else" });
  assert.equal(frame.style.height, "734px", "another window of the same origin is ignored");
  post({ type: "other", height: 90 }, "https://app.example", frame.contentWindow);
  post(message("90"), "https://app.example", frame.contentWindow);
  post(message(Number.NaN), "https://app.example", frame.contentWindow);
  post(null, "https://app.example", frame.contentWindow);
  assert.equal(frame.style.height, "734px", "only well-formed height messages count");
  post(message(10), "https://app.example", frame.contentWindow);
  assert.equal(frame.style.height, "120px", "kept to a sane range");
  post(message(1e9), "https://app.example", frame.contentWindow);
  assert.equal(frame.style.height, "4000px");
});

test("mount by hand, a script address with a query, waiting for the document, and unmount", () => {
  const { window, listeners } = load({ src: "https://cdn.example/a/b/widget.js?v=2#x", readyState: "loading" });
  assert.equal(typeof listeners["document:DOMContentLoaded"], "function", "scans once the document is parsed");
  const el = new FakeElement("section");
  const handle = window.DryPowderWidget.mount(el, { market: "XAU-USD-TURBO", amount: 25, side: undefined, theme: "light" });
  assert.equal(handle.frame.src, "https://cdn.example/a/b/embed/?market=XAU-USD-TURBO&amount=25&theme=light");
  assert.equal(handle.frame.style.colorScheme, "light");
  const again = window.DryPowderWidget.mount(el, { market: "BTC-USD" });
  assert.equal(el.children.length, 1, "mounting again replaces the frame");
  assert.equal(new URL(again.frame.src).searchParams.get("market"), "BTC-USD");
  again.unmount();
  assert.equal(el.children.length, 0);
  assert.throws(() => window.DryPowderWidget.mount(null), /needs an element/);
});
