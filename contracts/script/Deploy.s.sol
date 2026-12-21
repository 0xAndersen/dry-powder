// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPyth} from "@pythnetwork/pyth-sdk-solidity/IPyth.sol";

import {EngineLens} from "../src/EngineLens.sol";
import {HouseVault} from "../src/HouseVault.sol";
import {PerpEngine} from "../src/PerpEngine.sol";
import {PerpEngineExt} from "../src/PerpEngineExt.sol";
import {IEngine} from "../src/interfaces/IEngine.sol";
import {PythOracle} from "../src/PythOracle.sol";
import {RewardToken} from "../src/RewardToken.sol";
import {IHouseVault} from "../src/interfaces/IHouseVault.sol";
import {IRewardToken} from "../src/interfaces/IRewardToken.sol";
import {PublisherOracle} from "../src/testnet/PublisherOracle.sol";
import {TestUSDC} from "../src/testnet/TestUSDC.sol";
import {AgentAccountFactory} from "../src/AgentAccount.sol";
import {AgentRegistry} from "../src/AgentRegistry.sol";
import {PrizeDistributor} from "../src/PrizeDistributor.sol";
import {Strategies} from "../src/Strategies.sol";
import {TrailingStops} from "../src/TrailingStops.sol";
import {TwapOrders} from "../src/TwapOrders.sol";
import {FeeMode, LeverageBand, MarketConfig} from "../src/Types.sol";
import {GovernanceHandover} from "./GovernanceHandover.sol";

/// @notice Deploys the protocol (PythOracle adapter, HouseVault, RewardToken, the engine as PerpEngineExt plus
///         PerpEngine, EngineLens, agent accounts and the order add-ons) and lists the twelve launch markets: eight
///         Standard markets and four Turbo markets (Upside fee mode: no fee unless you win, up to 5000x, priced by
///         leverage band).
///
/// BTC and ETH Turbo list their 3000x and 5000x bands closed: the markets open at 2000x, which stays ahead for the
/// house even with a keeper held to one price a second. The bands above it are priced for a keeper that fills on the
/// first price past a liquidation within about 0.5 s and a median-of-three price whose noise stays at or below 0.5 bp.
/// They open together, with one owner call per market (one Safe batch for both), once all three hold:
///   - the live keeper's /health (published as status/keeper.json) shows `latency.liquidation.p95Ms` at most 500,
///   - and the median's noise estimate for BTC and ETH at most 0.5 bp (the larger of `noise.<feed>.etaAcBp` and
///     `etaSigBp`; `sd1sBp` is the plain 1 s move, not noise),
///   - and the volatility guard has armed and cleared on testnet (a `LeverageGuardSet` from the guardian with a cap,
///     then one with none).
///   cast send <engine> "setMarket(bytes32,bool,uint16,uint256,uint256)" $(cast keccak BTC-USD-TURBO) true 5000 \
///     1000000000000000 1000000000000000          # and the same with ETH-USD-TURBO
/// The guardian cannot open them (it can only cap leverage below the market's maximum, for an hour at a time), and
/// `setMarket(..., 2000, ...)` closes them again.
///
/// Usage (Arc Testnet):
///   forge script script/Deploy.s.sol:Deploy --rpc-url arc_testnet --broadcast --account <keystore-name>
///
/// Optional environment overrides:
///   ORACLE_MODE            "pyth" (default): use the Pyth contract at PYTH_ADDRESS.
///                          "publisher": deploy a PublisherOracle (owner = deployer) and use it in Pyth's place.
///                          TESTNET ONLY: whoever holds a publisher key decides every price.
///   PYTH_ADDRESS           pyth mode only. Default: Pyth on Arc Testnet; required on any other chain.
///   PUBLISHER_ADDRESS      publisher mode only. The first authorised price signer. Default: the deployer.
///   COLLATERAL             "usdc" (default): use USDC_ADDRESS. "test": deploy an open-mint TestUSDC and use
///                          that (TESTNET ONLY).
///   USDC_ADDRESS           default: Arc native USDC ERC-20 interface (test chains only; required elsewhere)
///   OWNER_ADDRESS          test chains without the hand-over only. Default: the deployer. If different, engine
///                          ownership is offered via Ownable2Step and the new owner must call acceptOwnership().
///   WITHDRAW_LOCK_SECONDS  default: 3600
///   EPOCH_SECONDS          default: 86400 (minimum time between staker-yield settlements)
///   STREAM_SECONDS         default: 86400 (time over which each settled amount is streamed to stakers)
///   MAX_PRICE_AGE_SECONDS  default: 10 (maximum age of an oracle price accepted by the engine)
///   KEEPER_ADDRESS         the engine's guardian, which may cap a market's leverage for up to an hour at a time
///                          (the keeper does when volatility spikes or it falls behind). Default on test chains:
///                          the deployer; required elsewhere, and not the deployer. Zero is refused. The deploy workflow derives it from the deployer key (keeper/scripts/forge-deployment.mjs).
///   FUTURE_EXPIRY          unix time at which the dated BTC future expires. Default (unset or 0): the next
///                          Friday 08:00 UTC that is strictly more than 24 hours away.
///   GOVERNANCE             "handover": hand every owner role to a Safe and a 48 h timelock (GovernanceHandover,
///                          docs/mainnet/governance.md). Optional on test chains, always on elsewhere.
///   SAFE_OWNERS            hand-over only: the Safe's owners, comma-separated (a set: order does not matter), >= 3.
///   SAFE_THRESHOLD         hand-over only: signatures the Safe needs, >= 2.
///   SAFE_SINGLETON         hand-over only: the v1.4.1 singleton, SafeL2 (default) or Safe.
///   SAFE_ADDRESS           hand-over only, optional: must be the Safe's deterministic address (it is checked).
///
/// Test chains are Arc Testnet (5042002) and a local chain (31337). Everywhere else (Arc mainnet is 5042) the script
/// refuses, before broadcasting anything: the publisher oracle and test collateral, a missing PYTH_ADDRESS (on Arc it
/// must be Pyth Core), USDC_ADDRESS or KEEPER_ADDRESS, a keeper that is the deployer, OWNER_ADDRESS, and a Safe that
/// is not the clean one SAFE_OWNERS and SAFE_THRESHOLD give. KEEPER_ADDRESS=0 is refused on every chain.
///
/// SEC-11 (pending the account-tier feature, which is not on this branch): once tiers exist, this script gives
/// account tiers 3 to 7 tier 0's caps, so the guardian can only move an account to the default or a stricter tier.
/// See record 0201.
///
/// @dev Vault, token and engine reference each other immutably, so their addresses are predicted from the
///      deployer's nonce: vault, token, the engine's extension, then the engine. Nothing else may be broadcast from
///      the deployer between those four creations. No contract here links an external library (which forge would
///      deploy from the same account and shift the nonce); keep it that way.
contract Deploy is GovernanceHandover {
    /// @dev Arc's native USDC, ERC-20 interface (6 decimals). Same address on every Arc network.
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    /// @dev Pyth price feed contract on Arc Testnet (chain id 5042002).
    address internal constant ARC_TESTNET_PYTH = 0x2880aB155794e7179c9eE2e38200202908C17B43;

    uint256 internal constant ARC_TESTNET_CHAIN_ID = 5042002;
    uint256 internal constant LOCAL_CHAIN_ID = 31337;
    uint256 internal constant ARC_CHAIN_ID = 5042;
    /// @dev Pyth Core on Arc (owner to confirm: docs/mainnet/values-to-confirm.md).
    address internal constant ARC_PYTH_CORE = 0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a;

    // Pyth stable-channel feed ids.
    bytes32 internal constant BTC_USD = 0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43;
    bytes32 internal constant ETH_USD = 0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace;
    bytes32 internal constant SOL_USD = 0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d;
    bytes32 internal constant EUR_USD = 0xa995d00bb36a63cef7fd2c287dc105fc8f3d93779f062f09551b0af3e81ec30b;
    /// @dev Pyth publishes USD/JPY only. The JPY-USD market is listed on this feed with `invert = true`.
    bytes32 internal constant USD_JPY = 0xef2c98c804ba503c6a707e38be4dfbb16683775f195b091252bf24693042fd52;
    bytes32 internal constant XAU_USD = 0x765d2ba906dbc32ca17cc11f5310a89e9ee1f6420508c63861f2f8ba4ee34bb2;

    uint256 internal constant MAX_OI_PER_SIDE = 1_000_000e6;
    uint256 internal constant SKEW_SCALE = 250_000e6;
    /// @dev Turbo markets run at up to 5000x, where notional is thousands of times margin. The vault cap measures
    ///      exposure (capped profit) rather than notional, so the per-side notional cap is set far out of the way,
    ///      and a large skew scale keeps funding negligible for positions that live minutes, not days.
    uint256 internal constant TURBO_MAX_OI_PER_SIDE = 1_000_000_000e6;
    uint256 internal constant TURBO_SKEW_SCALE = 1_000_000_000e6;
    /// @dev No one Turbo position above $5M of notional, so a farm needs hundreds of accounts to hold a side.
    uint256 internal constant TURBO_MAX_POSITION_SIZE = 5_000_000e6;
    /// @dev Where BTC and ETH Turbo open: their 2000x band; the 3000x and 5000x bands wait for the owner (see above).
    uint16 internal constant TURBO_OPEN_LEVERAGE = 2000;
    uint256 internal constant MARKET_COUNT = 12;

    struct Deployment {
        address usdc; // collateral actually used (a fresh TestUSDC when COLLATERAL=test)
        address pyth; // Pyth, or the PublisherOracle standing in for it
        PublisherOracle publisherOracle; // zero in pyth mode
        PythOracle oracle;
        HouseVault vault;
        RewardToken rewardToken;
        IEngine engine;
        PerpEngineExt engineExt;
        EngineLens lens;
        AgentAccountFactory agentFactory;
        TrailingStops trailingStops;
        TwapOrders twapOrders;
        Strategies strategies;
        AgentRegistry agentRegistry;
        PrizeDistributor prizes;
        address guardian;
        uint64 futureExpiry;
        bytes32[] marketIds;
        string[] marketSymbols;
        address safe; // hand-over only: the multisig (proposer, canceller, PAUSER)
        address timelock; // hand-over only: owns everything (48 h)
        address accessManager; // hand-over only: owns the engine; the timelock is its admin
    }

    /// @dev The script's inputs (`config()` reads them from the environment; tests pass them directly).
    struct Config {
        string oracleMode;
        string collateral;
        address usdc;
        bool usdcSet;
        address pyth; // zero: the Arc Testnet default (test chains only)
        address publisher; // zero: the deployer
        address owner; // zero: the deployer (test chains without the hand-over only)
        address keeper;
        bool keeperSet;
        uint256 withdrawLock;
        uint256 epoch;
        uint256 stream;
        uint256 maxPriceAge;
        uint256 futureExpiry; // zero: the default
        uint256 vaultSeed;
        bool handover;
        SafeSpec safe;
        address safeAddress;
    }

    function run() external returns (Deployment memory d) {
        return deploy(config());
    }

    /// @notice The inputs, from the environment (see the contract notes).
    function config() public view returns (Config memory c) {
        c.oracleMode = vm.envOr("ORACLE_MODE", string("pyth"));
        c.collateral = vm.envOr("COLLATERAL", string("usdc"));
        c.usdcSet = vm.envExists("USDC_ADDRESS");
        c.usdc = vm.envOr("USDC_ADDRESS", ARC_USDC);
        c.pyth = vm.envOr("PYTH_ADDRESS", address(0));
        c.publisher = vm.envOr("PUBLISHER_ADDRESS", address(0));
        c.owner = vm.envOr("OWNER_ADDRESS", address(0));
        c.keeperSet = vm.envExists("KEEPER_ADDRESS");
        c.keeper = vm.envOr("KEEPER_ADDRESS", address(0));
        c.withdrawLock = vm.envOr("WITHDRAW_LOCK_SECONDS", uint256(1 hours));
        c.epoch = vm.envOr("EPOCH_SECONDS", uint256(1 days));
        c.stream = vm.envOr("STREAM_SECONDS", uint256(1 days));
        c.maxPriceAge = vm.envOr("MAX_PRICE_AGE_SECONDS", uint256(10));
        c.futureExpiry = vm.envOr("FUTURE_EXPIRY", uint256(0));
        c.vaultSeed = vm.envOr("VAULT_SEED", uint256(0));
        string memory governance = vm.envOr("GOVERNANCE", string(isTestChain(block.chainid) ? "none" : "handover"));
        require(_eq(governance, "handover") || _eq(governance, "none"), "Deploy: GOVERNANCE must be handover or none");
        c.handover = _eq(governance, "handover");
        c.safe.owners = vm.envOr("SAFE_OWNERS", ",", new address[](0));
        c.safe.threshold = vm.envOr("SAFE_THRESHOLD", uint256(0));
        c.safe.singleton = vm.envOr("SAFE_SINGLETON", SAFE_L2_SINGLETON);
        c.safeAddress = vm.envOr("SAFE_ADDRESS", address(0));
    }

    /// @notice Arc Testnet and a local chain. Every other chain is treated as mainnet.
    function isTestChain(uint256 chainId) public pure returns (bool) {
        return chainId == ARC_TESTNET_CHAIN_ID || chainId == LOCAL_CHAIN_ID;
    }

    /// @notice Every check that does not need a transaction, run before anything is broadcast. Resolves `c.pyth`,
    ///         `c.futureExpiry` and (hand-over) the Safe's address and whether it already exists.
    function checkConfig(Config memory c, address deployer) public view returns (address safe, bool safeExists) {
        bool publisherMode = _eq(c.oracleMode, "publisher");
        require(publisherMode || _eq(c.oracleMode, "pyth"), "Deploy: ORACLE_MODE must be pyth or publisher");
        bool testCollateral = _eq(c.collateral, "test");
        require(testCollateral || _eq(c.collateral, "usdc"), "Deploy: COLLATERAL must be usdc or test");
        bool testChain = isTestChain(block.chainid);
        if (!publisherMode) {
            if (c.pyth == address(0)) {
                // The built-in default is only right for Arc Testnet (and for local simulation). Anywhere else
                // a wrong oracle would be wired in immutably, so the address must be given explicitly.
                require(testChain, "Deploy: set PYTH_ADDRESS");
                c.pyth = ARC_TESTNET_PYTH;
            }
            require(block.chainid != ARC_CHAIN_ID || c.pyth == ARC_PYTH_CORE, "Deploy: PYTH_ADDRESS is not Pyth Core");
            // The adapter treats a failing Pyth call as "no price", but a call to an address without code is
            // not a failing call: it would revert every valuation. Refuse to wire that in.
            require(c.pyth.code.length != 0, "Deploy: no contract at PYTH_ADDRESS");
        }
        if (c.futureExpiry == 0) c.futureExpiry = defaultFutureExpiry(block.timestamp);
        require(c.futureExpiry > block.timestamp, "Deploy: FUTURE_EXPIRY is in the past");
        // A zero guardian would silently switch the volatility guard off.
        require(!c.keeperSet || c.keeper != address(0), "Deploy: KEEPER_ADDRESS is zero");

        if (!testChain) {
            require(!publisherMode, "Deploy: the publisher oracle is for test chains only");
            require(!testCollateral, "Deploy: test collateral is for test chains only");
            require(c.usdcSet, "Deploy: set USDC_ADDRESS");
            require(c.usdc.code.length != 0, "Deploy: no contract at USDC_ADDRESS");
            require(c.keeperSet, "Deploy: set KEEPER_ADDRESS");
            require(c.keeper != deployer, "Deploy: the keeper must not be the deployer");
            require(c.handover, "Deploy: off test chains the hand-over is required");
        }
        if (c.handover) {
            require(c.owner == address(0), "Deploy: OWNER_ADDRESS conflicts with the hand-over");
            (safe, safeExists) = checkSafe(c.safe, c.safeAddress);
        }
    }

    /// @notice Deploys with `c`. Checks everything first; with the hand-over, ends with no role on the deployer.
    function deploy(Config memory c) public returns (Deployment memory d) {
        bool publisherMode = _eq(c.oracleMode, "publisher");
        bool testCollateral = _eq(c.collateral, "test");

        // Every check first, outside the broadcast: a refusal leaves nothing sent. (With one signer and no --sender,
        // forge makes that signer the script's sender, so the caller here is the deployer.)
        (, address deployer,) = vm.readCallers();
        (address safe, bool safeExists) = checkConfig(c, deployer);
        vm.startBroadcast(deployer);
        d.usdc = c.usdc;
        d.pyth = c.pyth;
        d.futureExpiry = uint64(c.futureExpiry);
        address owner = c.owner == address(0) ? deployer : c.owner;

        // The multisig first: if someone else creates the same (clean) Safe first, a rerun accepts it before
        // anything else exists.
        Governance memory g;
        if (c.handover) {
            if (!safeExists) _createSafe(c.safe, safe);
            g = _createGovernance(deployer, safe);
        }

        if (testCollateral) d.usdc = address(new TestUSDC());
        if (publisherMode) {
            d.publisherOracle = new PublisherOracle(deployer, c.publisher == address(0) ? deployer : c.publisher);
            d.pyth = address(d.publisherOracle);
        }
        d.oracle = new PythOracle(IPyth(d.pyth));
        _deployCore(d, deployer, c);
        d.lens = new EngineLens(d.engine);
        d.agentFactory = new AgentAccountFactory(IERC20(d.usdc), d.engine);
        d.trailingStops = new TrailingStops(d.engine, d.agentFactory);
        d.twapOrders = new TwapOrders(d.engine, d.agentFactory);
        d.strategies = new Strategies(d.engine, d.agentFactory);
        d.agentRegistry = new AgentRegistry(d.agentFactory);
        d.prizes = new PrizeDistributor(IERC20(d.usdc), c.handover ? deployer : owner);
        _listMarkets(d);
        d.guardian = c.keeperSet ? c.keeper : deployer;
        d.engine.setGuardian(d.guardian);
        if (testCollateral) _seedVault(d, deployer, c.vaultSeed);

        // Price staleness window. The engine's built-in 3s suits keeper-submitted transactions; a person
        // approving in a browser wallet needs longer, at the cost of a wider stale-price window (SECURITY.md).
        d.engine.setRiskParams(c.maxPriceAge, 50, 30_000, 5e6);

        Governed memory t;
        if (c.handover) {
            t = Governed(address(d.engine), address(d.engineExt), address(d.prizes), address(d.publisherOracle));
            _scheduleHandover(t, g, deployer);
            _afterHandoverScheduled(t, g);
            _executeHandover(t, g);
            (d.safe, d.timelock, d.accessManager) = (g.safe, address(g.timelock), address(g.manager));
            owner = address(g.timelock);
        } else if (owner != deployer) {
            d.engine.transferOwnership(owner);
        }
        vm.stopBroadcast();
        if (c.handover) checkHandover(t, g, deployer);

        _report(d, c.oracleMode, c.collateral, owner);
    }

    /// @dev The three mutually-referencing contracts, at addresses predicted from the deployer's nonce.
    function _deployCore(Deployment memory d, address deployer, Config memory c) internal {
        uint256 nonce = vm.getNonce(deployer);
        address predictedVault = vm.computeCreateAddress(deployer, nonce);
        address predictedToken = vm.computeCreateAddress(deployer, nonce + 1);
        // nonce + 2 is the engine's extension.
        address predictedEngine = vm.computeCreateAddress(deployer, nonce + 3);

        d.vault = new HouseVault(IERC20(d.usdc), predictedEngine, predictedToken, c.withdrawLock, c.epoch);
        d.rewardToken = new RewardToken(predictedVault, predictedEngine, c.stream);
        d.engineExt =
            new PerpEngineExt(IERC20(d.usdc), d.oracle, IHouseVault(predictedVault), IRewardToken(predictedToken));
        d.engine = IEngine(
            address(
                new PerpEngine(
                    IERC20(d.usdc),
                    d.oracle,
                    IHouseVault(predictedVault),
                    IRewardToken(predictedToken),
                    deployer,
                    d.engineExt
                )
            )
        );
        require(
            address(d.vault) == predictedVault && address(d.rewardToken) == predictedToken
                && address(d.engine) == predictedEngine,
            "Deploy: address prediction failed"
        );
    }

    /// @dev The launch markets. A plain perpetual is listed under its Pyth feed id; the cross, the dated future and
    ///      the Turbo markets (which share a feed with a Standard market) under the hash of their symbol.
    function _listMarkets(Deployment memory d) internal {
        d.marketIds = new bytes32[](MARKET_COUNT);
        d.marketSymbols = new string[](MARKET_COUNT);
        string memory futureSymbol = string.concat("BTC-USD-", expiryTag(d.futureExpiry));

        // Standard markets: fees on notional. Majors go to 1000x (above 100x: keeper orders only, see
        // PerpEngine.DIRECT_MAX_LEVERAGE).
        _list(d, 0, BTC_USD, MarketConfig("BTC-USD", BTC_USD, 0, false, 1000, 0, MAX_OI_PER_SIDE, SKEW_SCALE));
        _list(d, 1, ETH_USD, MarketConfig("ETH-USD", ETH_USD, 0, false, 1000, 0, MAX_OI_PER_SIDE, SKEW_SCALE));
        _list(d, 2, SOL_USD, MarketConfig("SOL-USD", SOL_USD, 0, false, 500, 0, MAX_OI_PER_SIDE, SKEW_SCALE));
        _list(d, 3, EUR_USD, MarketConfig("EUR-USD", EUR_USD, 0, false, 500, 0, MAX_OI_PER_SIDE, SKEW_SCALE));
        _list(d, 4, USD_JPY, MarketConfig("JPY-USD", USD_JPY, 0, true, 100, 0, MAX_OI_PER_SIDE, SKEW_SCALE));
        _list(d, 5, XAU_USD, MarketConfig("XAU-USD", XAU_USD, 0, false, 500, 0, MAX_OI_PER_SIDE, SKEW_SCALE));
        _list(
            d,
            6,
            keccak256("ETH-BTC"),
            MarketConfig("ETH-BTC", ETH_USD, BTC_USD, false, 100, 0, MAX_OI_PER_SIDE, SKEW_SCALE)
        );
        _list(
            d,
            7,
            keccak256(bytes(futureSymbol)),
            MarketConfig(futureSymbol, BTC_USD, 0, false, 250, d.futureExpiry, MAX_OI_PER_SIDE, SKEW_SCALE)
        );
        // Turbo markets: Upside fee mode (no fee unless you win, mid-price fills, keeper orders only), priced by
        // leverage band. Between two keeper actions the price can run past a liquidation. With no spread and no fee, a
        // hedged pair on two accounts keeps that overshoot on its winning leg while the liquidated leg loses only its
        // margin, and the overshoot grows with leverage: so each band up keeps more of a win and liquidates sooner.
        // The v3.3 model (a keeper acting within 0.5 s, a day twice as volatile, self-referred pairs) leaves the house
        // at least 0.10 of a margin per hedged pair in every BTC and ETH band (SECURITY.md). A position is also held
        // before a voluntary close (5 s up to 1000x, 10 s above), against traders who see the next price coming on
        // faster venues, and the guardian (the keeper) caps new opens at 1000x when volatility spikes or the keeper
        // falls behind. BTC and ETH open at 2000x; the 3000x and 5000x bands wait for the owner (see the contract notes).
        // EUR at 5000x and gold at 2500x stay a loss for the pair on the v3.2 terms: one band each, at those terms.
        _listTurbo(d, 8, "BTC-USD-TURBO", BTC_USD, TURBO_OPEN_LEVERAGE, turboBands(false));
        _listTurbo(d, 9, "ETH-USD-TURBO", ETH_USD, TURBO_OPEN_LEVERAGE, turboBands(true));
        _listTurbo(d, 10, "EUR-USD-TURBO", EUR_USD, 5000, oneBand(5000));
        _listTurbo(d, 11, "XAU-USD-TURBO", XAU_USD, 2500, oneBand(2500));
    }

    function _listTurbo(
        Deployment memory d,
        uint256 i,
        string memory symbol,
        bytes32 feed,
        uint16 maxLeverage,
        LeverageBand[] memory bands
    ) internal {
        bytes32 id = keccak256(bytes(symbol));
        _list(d, i, id, MarketConfig(symbol, feed, 0, false, maxLeverage, 0, TURBO_MAX_OI_PER_SIDE, TURBO_SKEW_SCALE));
        d.engine.setMarketFeeMode(id, FeeMode.Upside);
        d.engine.setLeverageBands(id, bands);
        d.engine.setMaxPositionSize(id, TURBO_MAX_POSITION_SIZE);
    }

    /// @notice The BTC (`eth` false) and ETH Turbo bands, up to 1000x / 2000x / 3000x / 5000x: liquidation at a loss
    ///         of 90% / 90% / 80% / 80% of margin; the house keeps 20% / 26% / 26% / 42% of a win on BTC and 20% / 29%
    ///         / 31% / 48% on ETH; held 5 / 10 / 10 / 10 s. The model's BTC 3000x share is 25%, below its 2000x band's
    ///         26%; a band never keeps less than the one below it, so it is listed at 26%. The 1000x band's 5 s hold
    ///         halves what a trader who sees the next price 0.3 bp ahead makes per round trip on a normal day, and
    ///         leaves nothing of it on a volatile one.
    function turboBands(bool eth) public pure returns (LeverageBand[] memory b) {
        b = new LeverageBand[](4);
        b[0] = LeverageBand(1000, 9000, 2000, 5);
        b[1] = LeverageBand(2000, 9000, eth ? 2900 : 2600, 10);
        b[2] = LeverageBand(3000, 8000, eth ? 3100 : 2600, 10);
        b[3] = LeverageBand(5000, 8000, eth ? 4800 : 4200, 10);
    }

    /// @notice One band up to `maxLeverage` on the v3.2 terms: liquidation at a 90% loss, 20% of a win, no hold.
    function oneBand(uint16 maxLeverage) public pure returns (LeverageBand[] memory b) {
        b = new LeverageBand[](1);
        b[0] = LeverageBand(maxLeverage, 9000, 2000, 0);
    }

    /// @dev Test collateral only: mints `amount` (TestUSDC caps each mint at 1,000,000) and deposits it as the house.
    function _seedVault(Deployment memory d, address deployer, uint256 amount) internal {
        if (amount == 0) return;
        for (uint256 left = amount; left > 0;) {
            uint256 chunk = left > 1_000_000e6 ? 1_000_000e6 : left;
            TestUSDC(d.usdc).mint(deployer, chunk);
            left -= chunk;
        }
        IERC20(d.usdc).approve(address(d.vault), amount);
        d.vault.deposit(amount, deployer);
    }

    function _list(Deployment memory d, uint256 i, bytes32 marketId, MarketConfig memory cfg) internal {
        d.engine.addMarket(marketId, cfg);
        d.marketIds[i] = marketId;
        d.marketSymbols[i] = cfg.symbol;
    }

    function _report(Deployment memory d, string memory oracleMode, string memory collateral, address owner) internal {
        console2.log("Collateral:          ", d.usdc);
        console2.log("Pyth / publisher:    ", d.pyth);
        console2.log("PythOracle (adapter):", address(d.oracle));
        console2.log("HouseVault  (dpUSDC):", address(d.vault));
        console2.log("RewardToken (DRY): ", address(d.rewardToken));
        console2.log("PerpEngine:          ", address(d.engine));
        console2.log("PerpEngineExt:       ", address(d.engineExt));
        console2.log("EngineLens:          ", address(d.lens));
        console2.log("AgentAccountFactory: ", address(d.agentFactory));
        console2.log("TrailingStops:       ", address(d.trailingStops));
        console2.log("TwapOrders:          ", address(d.twapOrders));
        console2.log("Strategies:          ", address(d.strategies));
        console2.log("AgentRegistry:       ", address(d.agentRegistry));
        console2.log("PrizeDistributor:    ", address(d.prizes));
        console2.log("Guardian:            ", d.guardian);
        console2.log("Dated future:        ", d.marketSymbols[7]);
        if (d.timelock != address(0)) {
            console2.log("Safe (multisig):     ", d.safe);
            console2.log("Timelock (48 h):     ", d.timelock);
            console2.log("AccessManager:       ", d.accessManager);
        }

        string memory json = "deployment";
        vm.serializeUint(json, "chainId", block.chainid);
        vm.serializeString(json, "oracleMode", oracleMode);
        vm.serializeString(json, "collateral", collateral);
        vm.serializeAddress(json, "owner", owner);
        vm.serializeAddress(json, "usdc", d.usdc);
        vm.serializeAddress(json, "pyth", d.pyth);
        vm.serializeAddress(json, "publisherOracle", address(d.publisherOracle));
        vm.serializeAddress(json, "pythOracle", address(d.oracle));
        vm.serializeAddress(json, "houseVault", address(d.vault));
        vm.serializeAddress(json, "rewardToken", address(d.rewardToken));
        vm.serializeAddress(json, "perpEngine", address(d.engine));
        vm.serializeAddress(json, "perpEngineExt", address(d.engineExt));
        vm.serializeAddress(json, "engineLens", address(d.lens));
        vm.serializeAddress(json, "agentFactory", address(d.agentFactory));
        vm.serializeAddress(json, "trailingStops", address(d.trailingStops));
        vm.serializeAddress(json, "twapOrders", address(d.twapOrders));
        vm.serializeAddress(json, "strategies", address(d.strategies));
        vm.serializeAddress(json, "agentRegistry", address(d.agentRegistry));
        vm.serializeAddress(json, "prizeDistributor", address(d.prizes));
        vm.serializeAddress(json, "guardian", d.guardian);
        vm.serializeString(json, "governance", d.timelock != address(0) ? "handover" : "none");
        vm.serializeAddress(json, "safe", d.safe);
        vm.serializeAddress(json, "timelock", d.timelock);
        vm.serializeAddress(json, "accessManager", d.accessManager);
        vm.serializeUint(json, "futureExpiry", d.futureExpiry);
        vm.serializeBytes32(json, "marketIds", d.marketIds);
        string memory out = vm.serializeString(json, "marketSymbols", d.marketSymbols);
        vm.writeJson(out, string.concat("./deployments/", vm.toString(block.chainid), ".json"));
    }

    // ───────────────────────────── Helpers ─────────────────────────────

    /// @notice The next Friday 08:00 UTC that is strictly more than 24 hours after `timestamp`.
    function defaultFutureExpiry(uint256 timestamp) public pure returns (uint64) {
        uint256 day = timestamp / 1 days;
        // 1970-01-01 was a Thursday, so (day + 4) % 7 is the weekday with Sunday = 0 and Friday = 5.
        uint256 daysToFriday = (12 - ((day + 4) % 7)) % 7;
        uint256 expiry = (day + daysToFriday) * 1 days + 8 hours;
        if (expiry <= timestamp + 24 hours) expiry += 7 days;
        return uint64(expiry);
    }

    /// @notice The UTC date of `timestamp` as YYMMDD, the tag in the dated future's symbol.
    function expiryTag(uint256 timestamp) public pure returns (string memory) {
        // Days since 1970-01-01 to a civil date (H. Hinnant's algorithm, valid for the whole uint64 range).
        uint256 z = timestamp / 1 days + 719_468;
        uint256 era = z / 146_097;
        uint256 dayOfEra = z - era * 146_097;
        uint256 yearOfEra = (dayOfEra - dayOfEra / 1_460 + dayOfEra / 36_524 - dayOfEra / 146_096) / 365;
        uint256 dayOfYear = dayOfEra - (365 * yearOfEra + yearOfEra / 4 - yearOfEra / 100);
        uint256 monthIndex = (5 * dayOfYear + 2) / 153; // 0 = March
        uint256 day = dayOfYear - (153 * monthIndex + 2) / 5 + 1;
        uint256 month = monthIndex < 10 ? monthIndex + 3 : monthIndex - 9;
        uint256 year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
        return string.concat(_twoDigits(year % 100), _twoDigits(month), _twoDigits(day));
    }

    function _twoDigits(uint256 value) internal pure returns (string memory) {
        bytes memory out = new bytes(2);
        out[0] = bytes1(uint8(48 + value / 10));
        out[1] = bytes1(uint8(48 + value % 10));
        return string(out);
    }

    function _eq(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}
