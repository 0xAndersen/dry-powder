# Examples

Built on [`@dry-powder/sdk`](../sdk). Testnet only: use throwaway keys.

```bash
cd ../sdk && npm ci && npm run build && cd ../examples && npm install
```

| Script | What it does |
| --- | --- |
| `quickstart.mjs` | Read-only. Lists every market and its fee model, and shows what 10 USDC of margin risks at 5x to 1000x on BTC-USD, up to 1000x on BTC-USD-TURBO (which opens at 2000x and is priced by band to 5000x) and up to 5000x on EUR-USD-TURBO: size, the move that liquidates it, the most it can lose and make. No key. |
| `turbo-stop.mjs` | One Turbo trade (no fee unless you win, mid-price fills, on its leverage band's terms): quotes the worst case, refuses a stop past liquidation, places a keeper order good for 30 s with the stop attached, holds it, closes (in BTC and ETH Turbo a position cannot close for 5 s after it fills, 10 s above 1000x). `KEY=0x… node turbo-stop.mjs`; `MARKET`, `SIDE`, `LEVERAGE`, `STOP_BPS`, `TP_BPS`, `HOLD_SECONDS`, `AGENT_ACCOUNT`, `REFERRER`. |
| `strategy-launcher.mjs` | Launches an on-chain trend (12/26 EMA) or copy strategy for the owner's agent account: approves the Strategies contract with per-order caps and a daily margin budget, starts it (owner, or `AGENT_KEY` inside its own caps), optionally lists the account in the agent registry, and watches it. `OWNER_KEY=0x… node strategy-launcher.mjs`; `KIND=copy LEADER=0x…`, `MARKET`, `MARGIN`, `LEVERAGE`, `DAILY_BUDGET`, `REGISTER=1`, `POKE=1`, `STOP_ON_EXIT=1`. |
| `risk-capped-agent.mjs` | A trend agent that sizes every trade from a risk budget and a stop (`RISK_PER_TRADE` of balance lost if the stop fills). Leverage is an output of the stop, never an input. `KEY=0x… node risk-capped-agent.mjs`, or add `AGENT_ACCOUNT=0x…` to trade from an agent account it can't withdraw from. |
| `swarm.mjs` | Runs N of those agents in parallel, each with its own wallet and parameters (market, stop distance, risk per trade, lookback), then prints a leaderboard. `FUNDER_KEY=0x… AGENTS=8 node swarm.mjs` |
| `widget.html` | The trade widget on an ordinary page: one card from data attributes, one mounted from code, dark. Open it in a browser; add your address as `data-ref` to earn builder fees. In another site's frame, a trade with instant trading or the passkey wallet takes a second click on a confirm that arms after 800 ms and a pointer movement; a browser without IntersectionObserver v2 gets a link that places it in the app's own tab. See [`docs/widget.md`](../docs/widget.md). |

Each agent applies the venue's own risk rules before it trades: it refuses a trade whose stop sits past the
liquidation price, and above 100x and in the Turbo markets it goes through keeper-filled orders (the SDK does
this for you).

An agent account can also be set up from one owner signature, with no gas for the owner: the owner signs the SDK's
`agentSetupMessage(…)` with `personal_sign` and anyone sends
`AgentAccountFactory.createAccountWithAgentBySig(owner, agent, expiry, maxLeverage, maxMargin, perDay, deadline, signature)`
(see [`sdk/README.md`](../sdk/README.md#agent-accounts)).

For agents that speak MCP rather than code, see [`../mcp`](../mcp).
