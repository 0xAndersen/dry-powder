// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Multicall} from "@openzeppelin/contracts/utils/Multicall.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {IEngine} from "./interfaces/IEngine.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {OpenParams, LimitParams, OrderType, Position} from "./Types.sol";
import {TextFormat} from "./libraries/TextFormat.sol";

/// @title AgentAccount
/// @notice A trading account owned by one wallet that AI agents (or any bot) can trade from but never withdraw
///         from. The owner funds it with USDC and approves agent keys with a policy: expiry, maximum leverage and
///         maximum margin per call, optionally a daily margin budget and a list of markets. Agents can open and add
///         to positions, close them in whole or in part, add or take out margin, place, expire and cancel orders
///         and set take-profit/stop-loss. Everything the engine pays goes back to this account, and only the owner
///         can move tokens out. The owner approves a key with a transaction ({setAgent}), or with a signature that
///         anyone may relay through the factory ({AgentAccountFactory.createAccountWithAgentBySig}).
/// @dev Idea taken from Nexus (agent keys may place and cancel orders, never withdraw), rebuilt for Dry Powder's
///      on-chain engine as a thin forwarding account: the engine sees this contract as the trader.
///      {multicall} batches calls atomically (a ladder of orders, cancel-all, close-all). Each call is a
///      delegatecall to this contract, so it runs with the original caller as `msg.sender` and passes the same
///      access and policy checks as when made on its own; `multicall` is not payable, so no call in a batch
///      can spend `msg.value`.
///      What an agent can still do with a bad policy: lose the account's money trading, build a position larger
///      than its per-call margin cap through several calls, and earn the engine's execution fee by executing the
///      account's own triggered orders from its own address. Size the policy for that.
///      The account trusts whoever deployed it to approve keys only as the owner signed ({setAgentFromFactory}):
///      use the accounts of the venue's factory ({AgentAccountFactory.accountOf}), never one deployed by anyone
///      else.
contract AgentAccount is Multicall {
    using SafeERC20 for IERC20;

    /// @param expiry Unix time after which the agent can no longer trade; 0 means not approved.
    /// @param maxLeverage Largest `size / margin` the agent may open, in whole multiples.
    /// @param maxMargin Largest margin per call (an open, an order, or margin added), in 6-decimal USDC.
    struct Policy {
        uint64 expiry;
        uint16 maxLeverage;
        uint128 maxMargin;
    }

    /// @notice The collateral token; the engine may pull any amount of it from this account.
    IERC20 public immutable usdc;
    /// @notice The engine this account trades on.
    IEngine public immutable engine;
    /// @notice The wallet that owns the account: it alone approves agents and moves tokens out.
    address public immutable owner;
    /// @dev Whoever deployed the account (the factory). It alone may call {initAgent}, only while `_initOpen` is
    ///      set, which is in the deployment transaction, and {setAgentFromFactory}, which it calls only for a
    ///      set-up the owner signed.
    address private immutable _deployer;
    bool private transient _initOpen;

    /// @param perDay Most margin (6-decimal USDC) the agent may commit per UTC day, summed over opens, orders and
    ///               margin added; 0 means no daily limit. Margin coming back from closes does not refill it, so it
    ///               bounds what the agent can lose in a day.
    /// @param day The UTC day `spent` counts (days since 1970-01-01).
    /// @param spent Margin committed so far that day.
    struct Budget {
        uint128 perDay;
        uint32 day;
        uint96 spent;
    }

    /// @notice The policy of each agent; an expiry of 0 (or in the past) means it may not trade.
    mapping(address agent => Policy) public agents;
    /// @notice The daily margin budget of each agent and what it has committed today.
    mapping(address agent => Budget) public budgets;
    /// @notice When true, agents may only open in markets marked in {marketAllowed}. The owner is never restricted.
    bool public restrictMarkets;
    /// @notice The markets agents may open in while {restrictMarkets} is on.
    mapping(bytes32 marketId => bool) public marketAllowed;
    /// @notice When the current approval of `agent` began: set when a key that could not trade is approved, kept
    ///         when an active key's policy is replaced. An add-on (TWAP, strategy) started by a key before this time
    ///         was started under an approval that has since lapsed (revoked or expired), and stops.
    mapping(address agent => uint64) public agentSince;

    /// @notice `agent` is approved (or its policy replaced), by the owner or by a set-up the owner signed.
    event AgentSet(address indexed agent, uint64 expiry, uint16 maxLeverage, uint128 maxMargin);
    /// @notice `agent` can no longer trade; its budget is cleared.
    event AgentRevoked(address indexed agent);
    /// @notice `agent` may commit at most `perDay` of margin per UTC day (0: no daily cap).
    event AgentBudgetSet(address indexed agent, uint128 perDay);
    /// @notice Agents are (or are no longer) held to the market list.
    event MarketsRestricted(bool restricted);
    /// @notice `marketId` is added to (or removed from) the markets agents may open in.
    event MarketAllowed(bytes32 indexed marketId, bool allowed);
    /// @notice The owner moved `amount` of `token` out to `to`.
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    /// @notice `to` would not take back the `amount` of native value the oracle did not need; it stays in the account
    ///         (on Arc it is USDC, which the owner can withdraw) and the call goes ahead.
    event RefundKept(address indexed to, uint256 amount);

    /// @notice Only the owner may do this.
    error NotOwner();
    /// @notice The caller is neither the owner nor an agent whose approval is still running.
    error NotAuthorized();
    /// @notice A required address is zero.
    error ZeroAddress();
    /// @notice The policy is invalid: the owner as agent, an expiry not in the future, or a zero cap.
    error InvalidPolicy();
    /// @notice Beyond the agent's leverage cap.
    error LeverageCapExceeded();
    /// @notice Beyond the agent's margin cap per call.
    error MarginCapExceeded();
    /// @notice Beyond what the agent may still commit today (UTC).
    error DailyBudgetExceeded();
    /// @notice Agents may not open in this market.
    error MarketNotAllowed();
    /// @notice The key that started an add-on's order is no longer approved.
    error StarterNotApproved();
    /// @notice Too little gas to cancel the owner's pending signed set-ups along with the revocation: send more.
    error InsufficientGas();

    /// @notice Gas {revokeAgent} must have left before it cancels pending signed set-ups at the factory.
    uint256 public constant CANCEL_SETUPS_GAS = 60_000;
    /// @notice The agent did not accept the gas sent with its approval.
    error GasTopUpFailed();
    /// @notice Only the factory that deployed this account may do this.
    error NotFactory();

    constructor(IERC20 usdc_, IEngine engine_, address owner_) {
        if (address(usdc_) == address(0) || address(engine_) == address(0) || owner_ == address(0)) {
            revert ZeroAddress();
        }
        usdc = usdc_;
        engine = engine_;
        owner = owner_;
        _deployer = msg.sender;
        _initOpen = true;
        usdc_.forceApprove(address(engine_), type(uint256).max);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @dev Owner, or an agent whose approval has not expired.
    modifier onlyTrader() {
        if (msg.sender != owner && agents[msg.sender].expiry <= block.timestamp) revert NotAuthorized();
        _;
    }

    // ───────────────────────────── Owner ─────────────────────────────

    /// @notice Approves `agent` (or replaces its policy) and forwards any `msg.value` to it as gas, so a session
    ///         key can be approved and funded in one transaction. Use {revokeAgent} to remove it.
    function setAgent(address agent, uint64 expiry, uint16 maxLeverage, uint128 maxMargin) external payable onlyOwner {
        _setAgent(agent, expiry, maxLeverage, maxMargin);
    }

    /// @notice {setAgent} and {setAgentBudget} in one call, all or nothing: approves `agent` (or replaces its policy)
    ///         with a daily margin budget of `perDay` (above 0), forwarding any `msg.value` to it as gas. The budget is
    ///         written before the key is approved and paid, so the key never holds an approval without it.
    function setAgentWithBudget(address agent, uint64 expiry, uint16 maxLeverage, uint128 maxMargin, uint128 perDay)
        external
        payable
        onlyOwner
    {
        _setBudget(agent, perDay);
        _setAgent(agent, expiry, maxLeverage, maxMargin);
    }

    /// @notice {setAgent} for the deploying factory, in the deployment transaction only, so an account and its
    ///         first agent are set up in one transaction ({AgentAccountFactory.createAccountWithAgent}). Afterwards
    ///         only the owner sets policies: directly, or by signing a set-up the factory relays
    ///         ({setAgentFromFactory}).
    function initAgent(address agent, uint64 expiry, uint16 maxLeverage, uint128 maxMargin, uint128 perDay)
        external
        payable
    {
        if (msg.sender != _deployer || !_initOpen) revert NotOwner();
        _initOpen = false;
        _setBudget(agent, perDay);
        _setAgent(agent, expiry, maxLeverage, maxMargin);
    }

    /// @notice {setAgent} on the owner's behalf, callable only by the factory that deployed this account, at any
    ///         time. The factory calls it only for a set-up the owner signed, after checking the signature, its
    ///         deadline and the owner's nonce ({AgentAccountFactory.createAccountWithAgentBySig}). The policy is
    ///         validated as {setAgent} validates it, with its daily budget as {setAgentWithBudget} sets it, and
    ///         `msg.value` is forwarded to `agent` as gas.
    function setAgentFromFactory(address agent, uint64 expiry, uint16 maxLeverage, uint128 maxMargin, uint128 perDay)
        external
        payable
    {
        if (msg.sender != _deployer) revert NotFactory();
        _setBudget(agent, perDay);
        _setAgent(agent, expiry, maxLeverage, maxMargin);
    }

    /// @notice Removes `agent` at once. Its open positions and orders stay; the owner can manage them. TWAPs it
    ///         started end, and strategies it started pause, at their next poke. Also cancels every set-up the owner
    ///         signed and nobody relayed yet ({AgentAccountFactory.cancelSetupsFor}), so a pending signature cannot
    ///         approve the key again. That call never blocks the revocation: if the factory refuses, the key is
    ///         revoked all the same; only a transaction sent with too little gas to try it is refused
    ///         ({InsufficientGas}), so a wallet's estimate always leaves enough.
    function revokeAgent(address agent) external onlyOwner {
        delete agents[agent];
        delete budgets[agent];
        emit AgentRevoked(agent);
        _cancelPendingSetups();
    }

    /// @notice Caps the margin `agent` may commit per UTC day (0: no daily cap). Takes effect at once; what the
    ///         agent already committed today counts.
    function setAgentBudget(address agent, uint128 perDay) external onlyOwner {
        budgets[agent].perDay = perDay;
        emit AgentBudgetSet(agent, perDay);
    }

    /// @notice Records who referred this account on the engine (once): its fees get the referral discount and the
    ///         referrer earns a share of them. Owner only, since it is a lasting choice.
    function setReferrer(address referrer) external onlyOwner {
        engine.setReferrer(referrer);
    }

    /// @notice Holds agents to the markets marked in {marketAllowed} (`true`), or lets them open anywhere.
    function setRestrictMarkets(bool restricted) external onlyOwner {
        restrictMarkets = restricted;
        emit MarketsRestricted(restricted);
    }

    /// @notice Adds `marketId` to (or removes it from) the markets agents may open in while {restrictMarkets} is on.
    function setMarketAllowed(bytes32 marketId, bool allowed) external onlyOwner {
        marketAllowed[marketId] = allowed;
        emit MarketAllowed(marketId, allowed);
    }

    /// @notice Sends `amount` of `token` (USDC, the DRY loss rebates the engine mints here, anything else) to `to`.
    function withdraw(IERC20 token, address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        emit Withdrawn(address(token), to, amount);
        token.safeTransfer(to, amount);
    }

    // ───────────────────────────── Trading (owner or agent) ─────────────────────────────

    /// @notice {IEngine.openPosition} for this account, within the caller's policy. Adds to a position on the
    ///         same side; the policy applies to this call's margin and leverage.
    function openPosition(OpenParams calldata p, bytes[] calldata priceUpdate)
        external
        payable
        onlyTrader
        returns (bytes32 key)
    {
        _checkPolicy(msg.sender, p.priceId, p.margin, p.size);
        uint256 fee = _oracleFee(priceUpdate);
        key = engine.openPosition{value: fee}(p, priceUpdate);
        _refund(fee);
    }

    /// @notice {IEngine.createLimitOrder} for this account, within the caller's policy. A trigger at or through
    ///         the current price is a keeper-filled market order; `stopEntry` makes it a breakout order.
    function createLimitOrder(LimitParams calldata p) external onlyTrader returns (uint256 orderId) {
        _checkPolicy(msg.sender, p.priceId, p.margin, p.size);
        orderId = engine.createLimitOrder(p);
    }

    /// @notice {createLimitOrder} by an add-on (a TWAP or strategy contract approved as an agent) for the key that
    ///         started it: the order must fit the add-on's own policy and also, unless `starter` is the owner, the
    ///         policy of `starter` as it is now (approval running, margin and leverage caps, market list), and it
    ///         counts against both daily budgets. So an add-on never lets a key trade beyond its own limits, and
    ///         stops trading for a key once the key is revoked or expires.
    function createLimitOrderFor(address starter, LimitParams calldata p)
        external
        onlyTrader
        returns (uint256 orderId)
    {
        _checkPolicy(msg.sender, p.priceId, p.margin, p.size);
        if (starter != msg.sender && starter != owner) {
            if (agents[starter].expiry <= block.timestamp) revert StarterNotApproved();
            _checkPolicy(starter, p.priceId, p.margin, p.size);
        }
        orderId = engine.createLimitOrder(p);
    }

    /// @notice {IEngine.createLimitOrderUntil}: {createLimitOrder} that stops being executable after `expiresAt`.
    function createLimitOrderUntil(LimitParams calldata p, uint64 expiresAt)
        external
        onlyTrader
        returns (uint256 orderId)
    {
        _checkPolicy(msg.sender, p.priceId, p.margin, p.size);
        orderId = engine.createLimitOrderUntil(p, expiresAt);
    }

    /// @notice {IEngine.setOrderExpiry} for one of this account's orders (0: never expires).
    function setOrderExpiry(uint256 orderId, uint64 expiresAt) external onlyTrader {
        engine.setOrderExpiry(orderId, expiresAt);
    }

    /// @notice {IEngine.closePosition} for this account: `size` 0 closes everything.
    function closePosition(bytes32 marketId, uint256 size, uint256 acceptablePrice, bytes[] calldata priceUpdate)
        external
        payable
        onlyTrader
    {
        uint256 fee = _oracleFee(priceUpdate);
        engine.closePosition{value: fee}(marketId, size, acceptablePrice, priceUpdate);
        _refund(fee);
    }

    /// @notice {IEngine.addMargin} for this account. For an agent, `amount` counts against its margin cap, its
    ///         daily budget and the market list.
    function addMargin(bytes32 marketId, uint256 amount) external onlyTrader {
        _checkPolicy(msg.sender, marketId, amount, 0);
        engine.addMargin(marketId, amount);
    }

    /// @notice {IEngine.removeMargin} for this account: the margin comes back here. For an agent, the position must
    ///         stay within its leverage cap afterwards.
    function removeMargin(bytes32 marketId, uint256 amount, bytes[] calldata priceUpdate) external payable onlyTrader {
        if (msg.sender != owner) {
            Position memory pos = engine.getPosition(address(this), marketId);
            if (pos.size > (pos.margin - Math.min(amount, pos.margin)) * agents[msg.sender].maxLeverage) {
                revert LeverageCapExceeded();
            }
        }
        uint256 fee = _oracleFee(priceUpdate);
        engine.removeMargin{value: fee}(marketId, amount, priceUpdate);
        _refund(fee);
    }

    /// @notice Take-profit, stop-loss or keeper-executed close of `size` (0: all) of this account's position in
    ///         `marketId`.
    function setTriggerOrder(bytes32 marketId, OrderType orderType, uint256 triggerPrice, uint256 size)
        external
        onlyTrader
        returns (uint256 orderId)
    {
        orderId = engine.setTriggerOrder(marketId, orderType, triggerPrice, size);
    }

    /// @notice {IEngine.cancelOrder} for one of this account's orders: the escrow comes back to this account.
    function cancelOrder(uint256 orderId) external onlyTrader {
        engine.cancelOrder(orderId);
    }

    /// @notice Pulls payouts the engine could not deliver earlier into this account (never anywhere else).
    function claim() external onlyTrader {
        engine.claim();
    }

    // ───────────────────────────── Internal ─────────────────────────────

    /// @dev What of `msg.value` goes to the engine: exactly the oracle's fee for `priceUpdate` (all of `msg.value` if
    ///      that is less, and the engine refuses it). The engine refunds any excess to its caller, this account,
    ///      which could not take it; forwarding the exact fee keeps excess away from the engine.
    function _oracleFee(bytes[] calldata priceUpdate) private view returns (uint256 fee) {
        if (priceUpdate.length == 0 || msg.value == 0) return 0;
        fee = engine.pyth().getUpdateFee(priceUpdate);
        if (fee > msg.value) fee = msg.value;
    }

    /// @dev Returns what the oracle did not take to the caller. A caller that refuses it does not undo the call (an
    ///      exit must never fail on this): the value stays here ({RefundKept}).
    function _refund(uint256 fee) private {
        uint256 rest = msg.value - fee;
        if (rest == 0) return;
        (bool ok,) = msg.sender.call{value: rest}("");
        if (!ok) emit RefundKept(msg.sender, rest);
    }

    function _cancelPendingSetups() private {
        address factory = _deployer;
        if (factory.code.length == 0) return;
        uint256 gasBefore = gasleft();
        if (gasBefore < CANCEL_SETUPS_GAS) revert InsufficientGas();
        try AgentAccountFactory(factory).cancelSetupsFor(owner) {}
        catch {
            if (gasleft() <= gasBefore / 64) revert InsufficientGas();
        }
    }

    /// @dev A daily budget that set-ups require (0 would mean none).
    function _setBudget(address agent, uint128 perDay) private {
        if (perDay == 0) revert InvalidPolicy();
        budgets[agent].perDay = perDay;
        emit AgentBudgetSet(agent, perDay);
    }

    function _setAgent(address agent, uint64 expiry, uint16 maxLeverage, uint128 maxMargin) private {
        if (agent == address(0)) revert ZeroAddress();
        if (agent == owner || expiry <= block.timestamp || maxLeverage == 0 || maxMargin == 0) revert InvalidPolicy();
        if (agents[agent].expiry <= block.timestamp) agentSince[agent] = uint64(block.timestamp);
        agents[agent] = Policy(expiry, maxLeverage, maxMargin);
        emit AgentSet(agent, expiry, maxLeverage, maxMargin);
        if (msg.value != 0) {
            (bool ok,) = agent.call{value: msg.value}("");
            if (!ok) revert GasTopUpFailed();
        }
    }

    /// @dev Agents only: `margin` within the cap and the day's budget, `size` within the leverage cap, the market
    ///      allowed. Counts `margin` against the budget of `agent`.
    function _checkPolicy(address agent, bytes32 marketId, uint256 margin, uint256 size) internal {
        if (agent == owner) return;
        Policy memory p = agents[agent];
        if (margin > p.maxMargin) revert MarginCapExceeded();
        if (size > margin * p.maxLeverage) revert LeverageCapExceeded();
        if (restrictMarkets && !marketAllowed[marketId]) revert MarketNotAllowed();
        Budget storage b = budgets[agent];
        uint256 perDay = b.perDay;
        if (perDay == 0) return;
        uint32 today = uint32(block.timestamp / 1 days);
        uint256 spent = b.day == today ? b.spent + margin : margin;
        if (spent > perDay) revert DailyBudgetExceeded();
        b.day = today;
        b.spent = SafeCast.toUint96(spent);
    }
}

/// @title AgentAccountFactory
/// @notice Deploys one {AgentAccount} per owner at a predictable address, and sets up trading keys on them: with
///         one transaction from the owner ({createAccountWithAgent}), or with one signature from the owner that
///         anyone may send and pay the gas for ({createAccountWithAgentBySig}), so a new trader needs no gas and no
///         network switch to start.
/// @dev The signed set-up is a `personal_sign` (EIP-191) message rather than EIP-712 typed data, because wallets
///      sign EIP-712 only for the chain they are on. A wallet shows the message as it is, so the message spells out
///      what the owner approves (the key, its leverage and margin caps, when it ends), then a hash that binds every
///      parameter, this chain and this factory ({setupMessage}). A page that asks for another key or a wider
///      policy has to show it in the wallet, not only inside the hash.
contract AgentAccountFactory {
    /// @notice keccak256 of the set-up's type string, the first word {setupHash} hashes.
    bytes32 public constant SETUP_TYPEHASH = keccak256(
        "DryPowderAgentSetup(uint256 chainId,address factory,address owner,address agent,uint64 expiry,uint16 maxLeverage,uint128 maxMargin,uint128 perDay,uint256 nonce,uint256 deadline)"
    );
    /// @dev The lines every set-up message starts with; {setupMessage} follows them with the network, the factory,
    ///      the key, its policy, the signature's deadline and the set-up's hash.
    bytes private constant SETUP_TEXT = "Dry Powder\nLet this trading key trade for you. It can never withdraw.\n\n";
    /// @notice A signed set-up's deadline may be at most this far ahead when it is relayed.
    uint256 public constant MAX_SETUP_WINDOW = 1 hours;
    /// @notice How far {cancelSetupsFor} moves an owner's nonce: past any set-up signed ahead for a later nonce.
    uint256 public constant NONCE_JUMP = 1 << 64;

    /// @notice The collateral each account approves to the engine.
    IERC20 public immutable usdc;
    /// @notice The engine each account trades on.
    IEngine public immutable engine;

    /// @notice The account of `owner` (zero until it is created).
    mapping(address owner => address account) public accountOf;
    /// @notice The nonce the next signed set-up of `owner` must carry. Each relayed set-up uses one, so a
    ///         signature works once; {cancelSetupsFor} jumps it, cancelling every set-up signed and not yet relayed.
    mapping(address owner => uint256) public nonces;

    /// @notice The account of `owner` was created.
    event AccountCreated(address indexed owner, address indexed account);
    /// @notice `relayer` sent the set-up `owner` signed with `nonce`, approving `agent` on `account` (whose
    ///         {AgentAccount.AgentSet} event has the policy).
    event AgentSetBySig(
        address indexed owner, address indexed account, address indexed agent, address relayer, uint256 nonce
    );

    /// @notice Pending signed set-ups of `owner` were cancelled; the next must carry `nonce`.
    event SetupsCancelled(address indexed owner, uint256 nonce);

    /// @notice The owner already has an account.
    error AccountExists();
    /// @notice The signed set-up's deadline is more than {MAX_SETUP_WINDOW} ahead: sign one that ends sooner.
    error DeadlineTooFar(uint256 deadline, uint256 latest);
    /// @notice Only the owner or the owner's account may cancel the owner's set-ups.
    error NotAllowed();
    /// @notice The signed set-up is past its `deadline`: the owner signs a new one.
    error SignatureExpired(uint256 deadline);
    /// @notice The signature is not the owner's over this set-up at the owner's current nonce ({nonces}): signed by
    ///         someone else, for other parameters, for another chain or factory, or already used.
    error InvalidSignature();

    constructor(IERC20 usdc_, IEngine engine_) {
        usdc = usdc_;
        engine = engine_;
    }

    /// @notice Cancels every set-up `owner` signed that was not relayed yet, by jumping the owner's nonce by
    ///         {NONCE_JUMP}. The owner, or the owner's account (which calls it from {AgentAccount.revokeAgent}).
    function cancelSetupsFor(address owner) external {
        if (msg.sender != owner && msg.sender != accountOf[owner]) revert NotAllowed();
        uint256 nonce = nonces[owner] + NONCE_JUMP;
        nonces[owner] = nonce;
        emit SetupsCancelled(owner, nonce);
    }

    /// @notice Creates the account of `owner`. Anyone may call it for anyone; the owner is fixed at creation.
    function createAccount(address owner) external returns (address account) {
        account = _create(owner);
    }

    /// @notice Creates the caller's account (at the address `createAccount(msg.sender)` would give it) with
    ///         `agent` already approved under the given policy and daily budget, and forwards `msg.value` to `agent`
    ///         as gas: the whole set-up of a session key in one transaction. The policy is validated as
    ///         {AgentAccount.setAgent} validates it; `perDay` (6-decimal USDC of margin per UTC day) must be above 0
    ///         (`InvalidPolicy`).
    function createAccountWithAgent(address agent, uint64 expiry, uint16 maxLeverage, uint128 maxMargin, uint128 perDay)
        external
        payable
        returns (address account)
    {
        account = _create(msg.sender);
        AgentAccount(account).initAgent{value: msg.value}(agent, expiry, maxLeverage, maxMargin, perDay);
    }

    /// @notice Sets up a trading key from one signature of `owner`, sent by anyone (a relayer) who pays the gas:
    ///         checks the signature and its deadline, uses the owner's nonce, creates the owner's account unless it
    ///         exists (also when someone else created it, or it has agents already), approves `agent` under the
    ///         policy, validated as {AgentAccount.setAgent} validates it, with its daily budget (above 0), and forwards
    ///         `msg.value` to `agent` as gas. Nothing moves from the owner; the key can trade the account, never withdraw from it.
    /// @param owner The wallet that owns the account and signed {setupMessage} for these parameters, its current
    ///        {nonces} entry and `deadline`, with `personal_sign` (EIP-191). A wallet that is a contract is asked
    ///        through ERC-1271.
    /// @param agent The trading key to approve; the message shows its address.
    /// @param expiry Unix time the approval ends; the message shows the UTC minute it falls in.
    /// @param maxLeverage Largest leverage the key may open, in whole multiples; the message shows it.
    /// @param maxMargin Largest margin per call, in 6-decimal USDC; the message shows it in USDC.
    /// @param perDay Most margin the key may commit per UTC day, in 6-decimal USDC, above 0; the message shows it.
    /// @param deadline Last Unix time the signature may be used, at most {MAX_SETUP_WINDOW} after the relay; the
    ///        message shows the UTC minute it falls in.
    /// @param signature The owner's signature: 65 bytes `r, s, v` for a key, whatever its ERC-1271 check takes
    ///        for a contract.
    /// @return account The owner's account.
    function createAccountWithAgentBySig(
        address owner,
        address agent,
        uint64 expiry,
        uint16 maxLeverage,
        uint128 maxMargin,
        uint128 perDay,
        uint256 deadline,
        bytes calldata signature
    ) external payable returns (address account) {
        if (block.timestamp > deadline) revert SignatureExpired(deadline);
        if (deadline > block.timestamp + MAX_SETUP_WINDOW) {
            revert DeadlineTooFar(deadline, block.timestamp + MAX_SETUP_WINDOW);
        }
        uint256 nonce = nonces[owner];
        bytes32 digest = MessageHashUtils.toEthSignedMessageHash(
            setupMessage(owner, agent, expiry, maxLeverage, maxMargin, perDay, nonce, deadline)
        );
        if (!_signedBy(owner, digest, signature)) revert InvalidSignature();
        nonces[owner] = nonce + 1;

        account = accountOf[owner];
        if (account == address(0)) account = _create(owner);
        emit AgentSetBySig(owner, account, agent, msg.sender, nonce);
        AgentAccount(account).setAgentFromFactory{value: msg.value}(agent, expiry, maxLeverage, maxMargin, perDay);
    }

    /// @notice The hash that ends a set-up message: keccak256 of the ABI encoding of {SETUP_TYPEHASH}, this chain's
    ///         id, this factory, then the parameters. Pass the owner's current {nonces} entry as `nonce`.
    function setupHash(
        address owner,
        address agent,
        uint64 expiry,
        uint16 maxLeverage,
        uint128 maxMargin,
        uint128 perDay,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(
                SETUP_TYPEHASH,
                block.chainid,
                address(this),
                owner,
                agent,
                expiry,
                maxLeverage,
                maxMargin,
                perDay,
                nonce,
                deadline
            )
        );
    }

    /// @notice The exact bytes `owner` signs with `personal_sign` (EIP-191) to approve `agent`. A wallet shows them as
    ///         they are, so they say what is approved and where, in twelve lines joined by "\n" (no newline at the
    ///         end):
    ///
    ///             Dry Powder
    ///             Let this trading key trade for you. It can never withdraw.
    ///
    ///             Network: <networkName(chain)>
    ///             Factory: <this factory>
    ///             Key: <agent>
    ///             Up to <maxLeverage>x and <maxMargin> USDC an order
    ///             Daily budget: <perDay> USDC
    ///             Until <expiry> UTC
    ///             Signature valid until <deadline> UTC
    ///
    ///             Approval <setupHash>
    ///
    ///         The network is {networkName} of this chain; the factory and `agent` are 0x and 40 lowercase hex
    ///         digits; `maxLeverage` is in base 10; `maxMargin` and `perDay` are in whole USDC, with a fraction only
    ///         when it is not zero and without trailing zeros (1000000000 is "1000", 1500000 is "1.5", 1 is "0.000001"); `expiry`
    ///         and `deadline` are the UTC minute they fall in, "YYYY-MM-DD HH:MM", the year in full after 9999
    ///         ({TextFormat}); {setupHash} is 0x and 64 lowercase hex digits. The hash comes last and binds every
    ///         parameter, also those the text leaves out: the owner (who signs) and the nonce. Apps and relayers can
    ///         check what they show against it. Pass the owner's current {nonces} entry as `nonce`.
    function setupMessage(
        address owner,
        address agent,
        uint64 expiry,
        uint16 maxLeverage,
        uint128 maxMargin,
        uint128 perDay,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes memory) {
        bytes32 hash = setupHash(owner, agent, expiry, maxLeverage, maxMargin, perDay, nonce, deadline);
        bytes memory where = bytes.concat(
            SETUP_TEXT,
            "Network: ",
            bytes(networkName(block.chainid)),
            "\nFactory: ",
            bytes(Strings.toHexString(address(this))),
            "\nKey: ",
            bytes(Strings.toHexString(agent))
        );
        return bytes.concat(
            where,
            "\nUp to ",
            bytes(Strings.toString(maxLeverage)),
            "x and ",
            bytes(TextFormat.usdc(maxMargin)),
            " USDC an order\nDaily budget: ",
            bytes(TextFormat.usdc(perDay)),
            " USDC\nUntil ",
            bytes(TextFormat.utcMinute(expiry)),
            " UTC\nSignature valid until ",
            bytes(TextFormat.utcMinute(deadline)),
            " UTC\n\nApproval ",
            bytes(Strings.toHexString(uint256(hash), 32))
        );
    }

    /// @notice How a set-up message names chain `chainId`, so the owner sees whether real money is at stake:
    ///         5042 "Arc mainnet (chain 5042), Live: real USDC"; 5042002 "Arc Testnet (chain 5042002), Practice:
    ///         test money"; 31337 "a local test chain (chain 31337), Practice: test money"; any other "chain <id>".
    function networkName(uint256 chainId) public pure returns (string memory) {
        if (chainId == 5042) return "Arc mainnet (chain 5042), Live: real USDC";
        if (chainId == 5042002) return "Arc Testnet (chain 5042002), Practice: test money";
        if (chainId == 31337) return "a local test chain (chain 31337), Practice: test money";
        return string.concat("chain ", Strings.toString(chainId));
    }

    /// @notice Address the account of `owner` has, or will have once created.
    function predictAccount(address owner) external view returns (address) {
        bytes32 hash = keccak256(
            abi.encodePacked(
                bytes1(0xff),
                address(this),
                bytes32(uint256(uint160(owner))),
                keccak256(abi.encodePacked(type(AgentAccount).creationCode, abi.encode(usdc, engine, owner)))
            )
        );
        return address(uint160(uint256(hash)));
    }

    function _create(address owner) private returns (address account) {
        if (accountOf[owner] != address(0)) revert AccountExists();
        account = address(new AgentAccount{salt: bytes32(uint256(uint160(owner)))}(usdc, engine, owner));
        accountOf[owner] = account;
        emit AccountCreated(owner, account);
    }

    /// @dev Whether `signature` is `owner`'s over `digest`: an ECDSA signature by the owner's key (an EOA, also one
    ///      with an EIP-7702 delegation whose code may not answer ERC-1271), else, for an owner with code, one its
    ///      ERC-1271 `isValidSignature` accepts (OpenZeppelin SignatureChecker). Nobody holds a key for the address
    ///      of a contract deployed with CREATE or CREATE2, so trying ECDSA first lets no one sign for a smart wallet.
    function _signedBy(address owner, bytes32 digest, bytes calldata signature) private view returns (bool) {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
        if (err == ECDSA.RecoverError.NoError && signer == owner) return true;
        return owner.code.length != 0 && SignatureChecker.isValidERC1271SignatureNow(owner, digest, signature);
    }
}
