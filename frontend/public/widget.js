/*! Dry Powder trade widget. Docs: https://github.com/0xAndersen/dry-powder/blob/main/docs/widget.md
 *
 *   <div data-dry-powder data-market="BTC-USD-TURBO" data-ref="0xYourAddress"></div>
 *   <script src="https://0xandersen.github.io/dry-powder/widget.js" async></script>
 *
 * Turns every element with data-dry-powder into a trade card for one market: an iframe of the app's embed/ page,
 * next to this script, sized to its content. Options (data-* or mount's second argument): market, side (up|down),
 * amount, ref (your address: you earn 10% of the fees your traders pay, they pay 5% less), theme (dark|light).
 * window.DryPowderWidget.mount(element, options) mounts one by hand and replaces the element's content.
 * The page around the widget receives only the card's height: the wallet, the passkey and the trade stay inside.
 */
(function () {
  "use strict";
  if (window.DryPowderWidget && window.DryPowderWidget.mount) {
    window.DryPowderWidget.scan();
    return;
  }
  var KEYS = ["market", "side", "amount", "ref", "theme"];
  var START = 640;
  var MIN = 120;
  var MAX = 4000;
  var src = (document.currentScript && document.currentScript.src) || lastScript();
  if (!src) return;
  // The app lives where this script does: same origin, same path.
  var base = new URL("./", src);
  var mounted = [];

  function lastScript() {
    var list = document.getElementsByTagName("script");
    for (var i = list.length - 1; i >= 0; i--) if (/\/widget\.js([?#]|$)/.test(list[i].src)) return list[i].src;
    return "";
  }

  function find(el) {
    for (var i = 0; i < mounted.length; i++) if (mounted[i].el === el) return i;
    return -1;
  }

  function unmount(el) {
    var at = find(el);
    if (at === -1) return;
    var frame = mounted[at].frame;
    if (frame.parentNode) frame.parentNode.removeChild(frame);
    mounted.splice(at, 1);
  }

  function mount(el, opts) {
    if (!el || el.nodeType !== 1) throw new Error("DryPowderWidget.mount needs an element");
    opts = opts || {};
    unmount(el);
    var url = new URL("embed/", base);
    for (var i = 0; i < KEYS.length; i++) {
      var value = opts[KEYS[i]];
      if (value !== undefined && value !== null && String(value) !== "") url.searchParams.set(KEYS[i], String(value));
    }
    var frame = document.createElement("iframe");
    frame.src = url.href;
    frame.title = "Dry Powder: trade " + (opts.market || "BTC-USD-TURBO");
    // Passkeys work inside the frame only with these; the clipboard is for copying an address.
    frame.setAttribute("allow", "publickey-credentials-get *; publickey-credentials-create *; clipboard-write");
    // A colour scheme matching the card's keeps the frame see-through around its rounded corners.
    var scheme = opts.theme === "dark" || opts.theme === "light" ? opts.theme : "light dark";
    frame.style.cssText = "display:block;width:100%;max-width:100%;height:" + START + "px;border:0;background:transparent;color-scheme:" + scheme;
    while (el.firstChild) el.removeChild(el.firstChild);
    el.appendChild(frame);
    mounted.push({ el: el, frame: frame });
    return {
      frame: frame,
      unmount: function () {
        unmount(el);
      },
    };
  }

  function optionsOf(el) {
    var opts = {};
    for (var i = 0; i < KEYS.length; i++) {
      var value = el.getAttribute("data-" + KEYS[i]);
      if (value !== null) opts[KEYS[i]] = value;
    }
    return opts;
  }

  function scan(root) {
    var list = (root || document).querySelectorAll("[data-dry-powder]");
    for (var i = 0; i < list.length; i++) if (find(list[i]) === -1) mount(list[i], optionsOf(list[i]));
  }

  // Heights come only from the app's origin, and only from one of these frames.
  window.addEventListener("message", function (event) {
    if (event.origin !== base.origin) return;
    var data = event.data;
    if (!data || data.type !== "dry-powder:height" || typeof data.height !== "number" || !isFinite(data.height)) return;
    for (var i = 0; i < mounted.length; i++) {
      if (mounted[i].frame.contentWindow === event.source) {
        mounted[i].frame.style.height = Math.max(MIN, Math.min(MAX, Math.ceil(data.height))) + "px";
        return;
      }
    }
  });

  window.DryPowderWidget = { mount: mount, unmount: unmount, scan: scan, version: 1 };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", function () { scan(); });
  else scan();
})();
