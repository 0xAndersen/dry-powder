# Trade widget

Put one Dry Powder market on any web page: a compact trade card (up or down, an amount, a leverage, the worst case
before the button) that trades from the visitor's own wallet. Put your address in it and you earn a share of the
fees every trader it brings pays, for good.

```html
<div data-dry-powder data-market="BTC-USD-TURBO" data-ref="0xYourAddress"></div>
<script src="https://0xandersen.github.io/dry-powder/widget.js" async></script>
```

The app writes this code for you, your address filled in: **Portfolio → Refer traders → Copy widget code**.

The script turns every element with `data-dry-powder` into an iframe of the app's `embed/` page and keeps the frame
as tall as the card. It is plain JavaScript (about 4 KB, no dependencies, no build step) and works with any number of
widgets on a page. A working page: [`examples/widget.html`](../examples/widget.html).

## Parameters

Set them as `data-` attributes, or pass them to `mount()`. Every one is optional.

| Attribute | Values | Default | What it does |
| --- | --- | --- | --- |
| `data-market` | A market symbol (`BTC-USD-TURBO`, `ETH-USD`, `EUR-USD-TURBO`, …) or market id | `BTC-USD-TURBO` | The market the card trades. The symbols are on the app's Markets page and in `deployments/arc-testnet.json`. |
| `data-side` | `up` or `down` (`long`, `short`, `buy` and `sell` work too) | none | The side the card starts on. The trader can change it. |
| `data-amount` | USDC, for example `25` or `12.5` | `50` | The amount the card starts with: one of the presets (10, 25, 50, 100, 250) or any other amount. |
| `data-ref` | Your address | none | The referrer the card offers the trader. See [Builder fees](#builder-fees). |
| `data-theme` | `dark` or `light` | the visitor's system setting | The card's colours. |

Leverage is the trader's choice: five presets, the last one the market's maximum for new trades right now (2000x on
BTC and ETH Turbo at launch, lower while the keeper's guard caps them; 5000x on euro Turbo), or the trader's own
leverage cap where that is lower. The card shows, before the button, how far the price can move before the trade
closes on its own, what each 1% is worth, the most it can win and lose, and the fees (in Turbo markets: none unless
the trade wins, then its leverage band's share of the profit).

### Mounting from code

For pages that add elements after load (single-page apps):

```js
const widget = window.DryPowderWidget.mount(document.getElementById("trade"), {
  market: "ETH-USD",
  side: "up",
  amount: 25,
  ref: "0xYourAddress",
  theme: "dark",
});
widget.frame;      // the iframe
widget.unmount();  // removes it

window.DryPowderWidget.scan();        // mounts any new [data-dry-powder] elements
window.DryPowderWidget.unmount(el);   // removes the widget in el
```

`mount()` replaces the element's content (a link inside the element makes a good fallback for visitors without
JavaScript) and remounts if the element already holds a widget.

### Without the script

The page can be framed directly; the frame then keeps whatever height you give it. Only the `embed/` page runs in
another site's frame: every other page of the app refuses to.

```html
<iframe
  src="https://0xandersen.github.io/dry-powder/embed/?market=BTC-USD-TURBO&ref=0xYourAddress"
  allow="publickey-credentials-get *; publickey-credentials-create *; clipboard-write"
  style="display:block;width:100%;max-width:520px;height:960px;border:0;color-scheme:light dark"
  title="Dry Powder: trade BTC-USD-TURBO"></iframe>
```

To size it yourself, listen for the one message the widget sends: `{ type: "dry-powder:height", height }`, from
the app's origin, whenever the card's height changes. Check `event.origin` and that `event.source` is your frame's
`contentWindow`, as `widget.js` does.

## Builder fees

`ref` is how a site, a wallet or an agent builder gets paid. When a trader places their first trade from your
widget, the card links your address as their referrer on the engine: one more transaction in that first trade, and
the card says so above the button ("This trade also links 0x12…ab as your referrer"), with a **Don't link** choice.

From then on, for every trade that trader makes anywhere (the widget, the app, the SDK, an agent):

- **the trader pays 5% less** on every fee: the open and close fees on Standard markets, and the house's share of
  a winning Turbo close (19% of the profit instead of 20%);
- **you earn 10% of every fee they pay**, credited on the engine as they trade (`ReferralFeePaid` events).

Collect what you have earned with **Collect** in the app's Portfolio (*Refer traders*), with the SDK's `claim()`, or
by calling `claim()` on the engine from your address. Keeper execution fees are not fees in this sense: they pay the
keeper that fills the order.

The rules are the engine's, the same for everyone:

- A trader's referrer is set once and can never be changed. If they already have one (from another site or link),
  the widget does not offer yours.
- A trader cannot refer themselves.
- The widget remembers the first `ref` it was opened with on your site (first touch wins), as the app does for
  `?ref=` links.
- The rates are engine parameters (`referralShareBps`, `referralDiscountBps`; 10% and 5% today).

## Theming

`theme=dark` or `theme=light` fixes the card's colours; without it the card follows the visitor's system setting.
The colours themselves are not configurable: green and red mean up and down, and the risk colours mean risk, in the
widget as in the app.

The page around the card is transparent and the card has its own rounded border, so it sits on any background. Give
the containing element the width you want: the card is designed for 320 to 520 px and centres itself in a wider
frame. Its height follows its content and `widget.js` sets it: about 900 to 950 px at 420 px wide, about 1,200 px
while the visitor holds a trade in that market (its card, with **Cash out**, shows above the form), and more while a
sign-in sheet is open.

`widget.js` also sets the frame's `color-scheme` to match the card's (`light dark` without a theme). If you frame the
page yourself, do the same: a browser paints an opaque background behind a frame whose colour scheme differs from
the page's, which shows at the card's rounded corners.

## What the host page can and cannot see

The widget is a separate origin inside your page. The browser keeps the two apart.

The page **can**:

- choose the market, the starting side and amount, the theme, and the referrer;
- see that the frame loaded, and the card's height (the only message the widget sends). The height follows what the
  card shows, so a page can tell a few states apart: signed in or not, whether the visitor holds a trade in this
  market (its card shows above the form), whether a sign-in sheet is open;
- size, move, cover or remove the frame.

The page **cannot**:

- read anything inside the card: the visitor's address, balance, amounts, what they type or choose;
- trade, sign, approve or connect a wallet by itself. Every trade is confirmed by the visitor, after the card has shown
  what it can cost: in a browser wallet's own window, which no page can draw over, or, with the passkey wallet or
  instant trading, inside the card. A page can draw over a frame and try to steer clicks into it, so in another
  site's frame a trade no wallet window follows takes a second click: a confirm button that arms only after 800 ms
  and a pointer movement on it (a key press or a touch on it counts too), and never while IntersectionObserver v2
  says something covers, fades or transforms it. A browser without IntersectionObserver v2 (Safari and Firefox
  today) gets **Place this trade in Dry Powder** instead, which opens the trade in the app's own tab. The key's caps
  (leverage and margin per order) still bound what instant trading can do;
- point the card at other contracts. A published build takes its deployment from `config.json` only, never from
  the address, and the widget ignores address overrides even in a review build, so the card always trades the
  deployment its own origin is configured for;
- send the card instructions. It acts on nothing a page posts to it.

Referrals are public on-chain: anyone can see which addresses linked yours and when (`ReferrerSet`,
`ReferralFeePaid`). The widget never tells the page who the visitor is, but a site that also watches the chain could
match a trade to a visit by its timing. Say so in your privacy notice if it matters to your visitors.

If your page sends a Content-Security-Policy, allow the app's origin in `script-src` (for `widget.js`) and in
`frame-src`.

## Wallets inside a frame

The card uses the app's own wallets.

- **Browser wallets** (MetaMask, Rabby and other extensions) usually reach frames. **Connect wallet to trade**
  connects one as the app does; the wallet asks to connect the app's site (the frame's origin), not yours.
- **When no browser wallet reaches the frame** (mobile browsers without an extension, in-app browsers, wallets that
  do not inject into frames), the card offers **Sign in with a passkey** and **Open in Dry Powder**, which opens the
  full app on the same market in a new tab, with your referral carried over.
- **Passkeys** need the frame's permission to use them: `widget.js` sets
  `allow="publickey-credentials-get *; publickey-credentials-create *; clipboard-write"`. A passkey belongs to the
  app's site, so the one a trader uses in the app works in every widget, and the reverse. Most current browsers allow
  passkeys in a frame that the page delegates them to; where one does not, **Open in Dry Powder** is the way.
- **Instant trading** (orders without a wallet pop-up, from a trading account the wallet owns) works in the card as
  in the app: **Trade without a wallet pop-up each time** sets it up with one signature and no gas while the
  venue's set-up relay is up, and with one wallet confirmation on Arc otherwise. Each trade it places in another
  site's frame takes the second click above.
- **Wrong network**: the card offers to switch the wallet to Arc.

Browsers keep a framed page's storage separate for each site it is framed on. Inside your widget the app therefore
starts fresh: an instant-trading key or a remembered passkey from the full app is not there (signing in with the
passkey still works: the browser offers every passkey it holds for the app's site), and what the trader sets up in
your widget stays with your site. Clearing your site's data clears it.

## Hosting your own copy

`widget.js` frames the `embed/` page next to itself: same origin, same path. To serve the widget from your own copy of
the app, host the static bundle (`frontend/`, `npm run build:static`; see `frontend/README.md`) and load `widget.js`
from there.
