// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {StdInvariant} from "forge-std/StdInvariant.sol";
import {Test} from "forge-std/Test.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Base} from "./Base.t.sol";
import {HouseVault} from "../src/HouseVault.sol";
import {MockUSDC} from "./mocks/MockUSDC.sol";

/// @notice AUD-C-3: LP entries and exits priced on a current mark; queued requests when it is not.
contract VaultRequestsTest is Base {
    address internal dave = makeAddr("dave");

    function setUp() public override {
        super.setUp();
        _fund(dave, 1_000_000e6);
        // Mainnet rules: sync only on a mark published this second.
        vm.prank(owner);
        vault.setMarkRules(0, 1 hours);
    }

    function _one(address a) internal pure returns (address[] memory list) {
        list = new address[](1);
        list[0] = a;
    }

    /// @dev Settles `who` in the next block, pushing every feed at its last price stamped now.
    function _settleNextBlock(address who) internal returns (uint256) {
        vm.roll(block.number + 1);
        skip(1);
        return vault.settle{value: PYTH_FEE * 4}(_one(who), _allFresh());
    }

    function _allFresh() internal view returns (bytes[] memory data) {
        data = new bytes[](4);
        bytes32[4] memory ids = [BTC, ETH, EUR, JPY];
        for (uint256 i; i < 4; ++i) {
            data[i] = _fresh(ids[i], lastPrice[ids[i]], lastConf[ids[i]], lastExpo[ids[i]])[0];
        }
    }

    function test_withoutOpenInterest_syncCallsWork() public {
        skip(1 hours);
        assertTrue(vault.syncOpen(), "no open interest: nothing to mark");
        vm.prank(dave);
        vault.deposit(1_000e6, dave);
    }

    function test_withOpenInterest_mainnetDefaultClosesSyncCalls_andRequestsSettleOnALaterPrice() public {
        _open(alice, BTC, true, 1_000e6, 10_000e6);
        skip(1);
        assertFalse(vault.syncOpen());
        assertEq(vault.maxDeposit(dave), 0);
        assertEq(vault.maxMint(dave), 0);
        assertEq(vault.maxWithdraw(lp), 0);
        assertEq(vault.maxRedeem(lp), 0);
        vm.prank(dave);
        vm.expectRevert(abi.encodeWithSelector(ERC4626.ERC4626ExceededMaxDeposit.selector, dave, 1_000e6, 0));
        vault.deposit(1_000e6, dave);

        vm.prank(dave);
        vault.requestDeposit(1_000e6);
        assertEq(vault.pendingDeposits(), 1_000e6);
        // Not in the block it was asked in, even with a fresh price.
        skip(1);
        vault.settle{value: PYTH_FEE * 4}(_one(dave), _allFresh());
        assertEq(vault.balanceOf(dave), 0, "same block: waits");
        // Next block, a price published after the request: it settles at the entry value.
        uint256 expected = vault.previewDeposit(1_000e6);
        assertEq(_settleNextBlock(dave), 1);
        assertApproxEqRel(vault.balanceOf(dave), expected, 1e15);
        assertEq(vault.pendingDeposits(), 0);
        assertEq(vault.withdrawUnlockTime(dave), block.timestamp + LOCK, "locked like a sync deposit");
    }

    function test_aRequestDoesNotSettleOnAPriceFromBeforeIt() public {
        _open(alice, BTC, true, 1_000e6, 10_000e6);
        vm.prank(dave);
        vault.requestDeposit(1_000e6);
        vm.roll(block.number + 1);
        // No price pushed: the stored prices were published at or before the request.
        assertEq(vault.settle(_one(dave), _noBytes()), 0);
        assertEq(vault.pendingDeposits(), 1_000e6);
    }

    function test_entryAtTheHigherValue_exitAtTheLower() public {
        _flatFees();
        // Alice's long is losing: the marked value is above the realised balance.
        _open(alice, BTC, true, 10_000e6, 100_000e6);
        _setBtc(95_000);
        assertGt(vault.markedValue(), vault.totalHouseBalance());
        vm.prank(dave);
        vault.requestDeposit(100_000e6);
        uint256 atEntry = Math.mulDiv(100_000e6, vault.totalSupply() + 1e12, vault.entryValue() + 1);
        uint256 atRealised = Math.mulDiv(100_000e6, vault.totalSupply() + 1e12, vault.totalHouseBalance() + 1);
        _settleNextBlock(dave);
        assertEq(vault.balanceOf(dave), atEntry, "shares bought at the higher, marked value");
        assertLt(atEntry, atRealised);

        // Bob's short is winning a little later: the exit uses the lower value.
        _setBtc(100_000);
        skip(LOCK);
        vm.startPrank(lp);
        uint256 shares = vault.balanceOf(lp) / 10;
        vault.requestRedeem(shares);
        vm.stopPrank();
        assertEq(vault.balanceOf(address(vault)), shares, "the shares wait in the vault");
        assertEq(vault.pendingRedeemShares(), shares);
        uint256 before = usdc.balanceOf(lp);
        vm.roll(block.number + 1);
        skip(1);
        uint256 expected = vault.previewRedeem(shares);
        vault.settle{value: PYTH_FEE * 4}(_one(lp), _allFresh());
        assertEq(usdc.balanceOf(lp) - before, expected, "paid at the exit value");
        assertEq(vault.pendingRedeemShares(), 0);
    }

    function test_lockedSharesCannotBeQueued_andRequestsCanBeCancelled() public {
        vm.prank(dave);
        vault.deposit(1_000e6, dave);
        _open(alice, BTC, true, 1_000e6, 10_000e6);
        vm.startPrank(dave);
        uint256 shares = vault.balanceOf(dave);
        vm.expectRevert(abi.encodeWithSelector(HouseVault.SharesLocked.selector, block.timestamp + LOCK));
        vault.requestRedeem(shares);
        skip(LOCK);
        vault.requestRedeem(shares);
        assertEq(vault.balanceOf(dave), 0);
        vault.cancelRedeem();
        assertEq(vault.balanceOf(dave), shares);
        vm.expectRevert(HouseVault.NoRequest.selector);
        vault.cancelRedeem();

        uint256 cash = usdc.balanceOf(dave);
        vault.requestDeposit(500e6);
        vault.requestDeposit(250e6);
        (uint128 queued,,) = vault.depositRequests(dave);
        assertEq(queued, 750e6);
        vault.cancelDeposit();
        assertEq(usdc.balanceOf(dave), cash);
        assertEq(vault.pendingDeposits(), 0);
        vm.stopPrank();
    }

    function test_aRedeemerThatRefusesUsdcWaits_withoutBlockingTheBatch() public {
        vm.prank(dave);
        vault.deposit(1_000e6, dave);
        skip(LOCK);
        _refreshAll();
        _open(alice, BTC, true, 1_000e6, 10_000e6);
        uint256 daveShares = vault.balanceOf(dave);
        vm.prank(dave);
        vault.requestRedeem(daveShares);
        vm.prank(lp);
        vault.requestRedeem(1e18);
        MockUSDC(address(usdc)).setBlocklisted(dave, true);

        address[] memory both = new address[](2);
        both[0] = dave;
        both[1] = lp;
        vm.roll(block.number + 1);
        skip(1);
        vm.expectEmit(true, false, false, false, address(vault));
        emit HouseVault.RedeemWaiting(dave);
        assertEq(vault.settle{value: PYTH_FEE * 4}(both, _allFresh()), 1);
        (uint128 left,,) = vault.redeemRequests(dave);
        assertGt(left, 0, "dave waits");
        (left,,) = vault.redeemRequests(lp);
        assertEq(left, 0, "lp is paid");
    }

    function test_settleRefundsWhatThePriceDidNotCost() public {
        vm.deal(carol, 1 ether);
        uint256 before = carol.balance;
        bytes[] memory data = _allFresh();
        vm.prank(carol);
        vault.settle{value: 1000}(_one(dave), data);
        assertEq(before - carol.balance, PYTH_FEE * 4);
        skip(1);
        data = _allFresh();
        vm.expectRevert(HouseVault.InsufficientFee.selector);
        vault.settle{value: 1}(_one(dave), data);
    }

    function test_markRules_ownerOnly_andBounded() public {
        vm.expectRevert(HouseVault.NotOwner.selector);
        vault.setMarkRules(0, 1 hours);
        vm.startPrank(owner);
        vm.expectRevert(HouseVault.InvalidMarkRules.selector);
        vault.setMarkRules(1 days + 1, 1 hours);
        vm.expectRevert(HouseVault.InvalidMarkRules.selector);
        vault.setMarkRules(0, 5 minutes - 1);
        vm.expectRevert(HouseVault.InvalidMarkRules.selector);
        vault.setMarkRules(0, 1 days + 1);
        vault.setMarkRules(1 days, 5 minutes);
        vm.stopPrank();
        assertEq(vault.syncMaxAge(), 1 days);
        assertEq(vault.requestTimeout(), 5 minutes);
    }

    function test_testChainRules_letSyncCallsUseAnHourOldMark() public {
        vm.prank(owner);
        vault.setMarkRules(1 hours, 1 hours);
        _open(alice, BTC, true, 1_000e6, 10_000e6);
        skip(30 minutes);
        assertTrue(vault.syncOpen());
        skip(31 minutes);
        assertFalse(vault.syncOpen());
    }
}

/// @notice Drives requests, cancels, settles, trades and price moves at random; the vault's books must hold.
contract VaultRequestsHandler is Test {
    VaultRequestsInvariant internal t;
    HouseVault internal vault;
    address[] internal actors;

    constructor(VaultRequestsInvariant t_, HouseVault vault_, address[] memory actors_) {
        t = t_;
        vault = vault_;
        actors = actors_;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function requestDeposit(uint256 seed, uint256 amount) external {
        amount = bound(amount, 1, 50_000e6);
        vm.prank(_actor(seed));
        vault.requestDeposit(amount);
    }

    function requestRedeem(uint256 seed, uint256 fraction) external {
        address a = _actor(seed);
        uint256 bal = vault.balanceOf(a);
        if (bal == 0 || block.timestamp < vault.withdrawUnlockTime(a)) return;
        uint256 shares = bound(fraction, 1, bal);
        vm.prank(a);
        vault.requestRedeem(shares);
    }

    function cancel(uint256 seed, bool deposit) external {
        address a = _actor(seed);
        vm.prank(a);
        if (deposit) {
            try vault.cancelDeposit() {} catch {}
        } else {
            try vault.cancelRedeem() {} catch {}
        }
    }

    function settle(uint256 wait) external {
        vm.roll(block.number + 1);
        skip(bound(wait, 1, 2 hours));
        t.settleAll();
    }

    function trade(uint256 seed, bool isLong, uint256 margin) external {
        t.trade(seed, isLong, bound(margin, 10e6, 5_000e6));
    }

    function move(uint256 usd) external {
        t.moveBtc(bound(usd, 80_000, 120_000));
    }
}

contract VaultRequestsInvariant is StdInvariant, Base {
    VaultRequestsHandler internal handler;
    address[] internal actors;

    function setUp() public override {
        super.setUp();
        vm.prank(owner);
        vault.setMarkRules(0, 1 hours);
        actors.push(makeAddr("a1"));
        actors.push(makeAddr("a2"));
        actors.push(lp);
        for (uint256 i; i < 2; ++i) {
            _fund(actors[i], 1_000_000e6);
        }
        handler = new VaultRequestsHandler(this, vault, actors);
        targetContract(address(handler));
    }

    function settleAll() external {
        _refreshAll();
        vault.settle(actors, _noBytes());
    }

    function trade(uint256 seed, bool isLong, uint256 margin) external {
        address who = seed % 2 == 0 ? alice : bob;
        if (engine.getPosition(who, BTC).trader != address(0)) {
            try this.closeAs(who) {} catch {}
            return;
        }
        _refreshAll();
        try this.openAs(who, isLong, margin) {} catch {}
    }

    function openAs(address who, bool isLong, uint256 margin) external {
        _open(who, BTC, isLong, margin, margin * 10);
    }

    function closeAs(address who) external {
        _refreshAll();
        _close(who, BTC);
    }

    function moveBtc(uint256 usd) external {
        _setBtc(usd);
    }

    function invariant_theVaultHoldsEverythingItOwes() public view {
        assertGe(
            usdc.balanceOf(address(vault)),
            vault.totalHouseBalance() + vault.pendingStakerYield() + vault.pendingDeposits(),
            "USDC covers the house, staker yield and queued deposits"
        );
    }

    function invariant_queuedSharesAreHeldByTheVault() public view {
        assertEq(vault.balanceOf(address(vault)), vault.pendingRedeemShares());
        uint256 shares;
        uint256 assets;
        for (uint256 i; i < actors.length; ++i) {
            (uint128 s,,) = vault.redeemRequests(actors[i]);
            (uint128 a,,) = vault.depositRequests(actors[i]);
            shares += s;
            assets += a;
        }
        assertEq(shares, vault.pendingRedeemShares(), "the queue adds up (shares)");
        assertEq(assets, vault.pendingDeposits(), "the queue adds up (USDC)");
    }
}
