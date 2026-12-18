// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.27;

import {FHE, ebool, euint32, euint64, externalEbool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/interfaces/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {IAggregatorV3} from "./interfaces/IAggregatorV3.sol";
import {IPancakeRouter} from "./interfaces/IPancakeRouter.sol";

/**
 * @title Darkstop: hunt-proof confidential stop-loss / take-profit orders.
 *
 * @notice Users deposit a confidential ERC-7984 token (`cBase`, e.g. cWBNB) and place sell orders whose size,
 * trigger price and kind (stop-loss vs take-profit) are all encrypted. Orders are evaluated in epochs against a
 * plaintext oracle price.
 *
 * Core privacy rule: per-order trigger results are NEVER decrypted. Each epoch:
 *  1. `startEpoch`     keeper snapshots the oracle price.
 *  2. `processOrders`  for every order, encrypted `hit = isStop ? trigger >= price : trigger <= price`;
 *                      `pending_i = select(hit, amount_i, 0)` is added to an encrypted aggregate, and an encrypted
 *                      counter of eligible (size >= minOrderSize) hits is kept.
 *                      At the end: `exec = select(count >= k, aggregate, 0)` is unwrapped from cBase, which makes
 *                      ONLY that single value publicly decryptable (the unwrap request).
 *  3. `settleEpoch`    anyone submits the KMS-signed cleartext of `exec`. If 0 the epoch rolls over untouched.
 *                      Otherwise one swap sells the aggregate on a PancakeSwap-style router; proceeds are re-wrapped
 *                      into cQuote and any unsold part (cap / failed swap) is re-wrapped into cBase.
 *  4. `distribute`     every processed order (not only the triggered ones) is updated identically:
 *                      amount_i  = amount_i - pending_i + pending_i * unsold / exec
 *                      claim_i  += pending_i * proceeds / exec
 *                      (FHE.mulDiv with plaintext multiplier and divisor, 128-bit intermediate).
 *
 * An order's public status never changes on fill, so observers cannot tell which orders traded.
 */
contract Darkstop is ZamaBscConfig, Ownable2Step, Pausable, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------ types

    enum Phase {
        Idle,
        Accumulating,
        Revealing,
        Distributing
    }

    struct Order {
        address owner;
        uint32 index; // position in `_activeIds`
        bool active;
        euint64 amount; // remaining cBase size (6 decimals)
        euint64 trigger; // trigger price, oracle decimals
        ebool isStop; // true: sell when price <= trigger; false (take-profit): sell when price >= trigger
        euint64 pending; // scratch: amount triggered in the current epoch
    }

    struct Params {
        uint32 minBatchOrders; // k: minimum number of eligible triggered orders before anything executes
        uint64 minOrderSize; // orders smaller than this still trade but do not count toward k (cBase units)
        uint64 maxSellPerEpoch; // cap on cBase units sold per epoch (0 = no cap); the rest stays open (partial fill)
        uint16 maxSlippageBps; // vs. the epoch oracle price
        uint32 maxOracleAge; // seconds
        uint32 minEpochInterval; // seconds between epoch starts
        uint32 maxActiveOrders; // bounds per-epoch work
        uint32 kJitter; // 0 or 1 = off; else a power of two J: each epoch uses k_eff = k + r, r ~ U[0, J) encrypted
    }

    // ------------------------------------------------------------------ immutables

    ERC7984ERC20Wrapper public immutable cBase;
    ERC7984ERC20Wrapper public immutable cQuote;
    IERC20 public immutable base;
    IERC20 public immutable quote;
    IAggregatorV3 public immutable oracle;
    IPancakeRouter public immutable router;
    uint256 private immutable _baseRate;
    uint256 private immutable _quoteRate;
    uint8 private immutable _baseDecimals;
    uint8 private immutable _quoteDecimals;
    uint8 private immutable _priceDecimals;

    uint16 private constant BPS = 10_000;
    uint32 private constant MAX_K_JITTER = 1 << 16;

    // ------------------------------------------------------------------ storage

    Params public params;
    address public keeper;

    mapping(uint256 orderId => Order) private _orders;
    uint256[] private _activeIds;
    uint256 public nextOrderId = 1;
    mapping(address user => euint64) private _claimable;

    // epoch state
    Phase public phase;
    uint64 public epochId;
    uint64 public epochPrice;
    uint64 public lastEpochStart;
    uint32 public epochSize; // number of active orders snapshotted at epoch start
    uint32 public cursor;
    euint64 private _epochAggregate;
    euint32 private _epochCount;
    euint32 private _epochThreshold; // k_eff for the current epoch: encrypted, contract-only, never revealed
    bytes32 public unwrapRequestId; // == handle of the only value revealed per epoch
    uint64 public settledExecuted;
    uint64 public settledUnsold;
    uint64 public settledProceeds;

    // ------------------------------------------------------------------ events

    event OrderPlaced(uint256 indexed orderId, address indexed owner);
    event OrderCancelled(uint256 indexed orderId, address indexed owner);
    event Claimed(address indexed user);
    event EpochStarted(uint64 indexed epochId, uint64 price, uint32 size);
    event EpochRevealRequested(uint64 indexed epochId, bytes32 unwrapRequestId);
    event EpochRolledOver(uint64 indexed epochId);
    event EpochExecuted(uint64 indexed epochId, uint64 executed, uint64 sold, uint64 proceeds, bool swapOk);
    event EpochDistributed(uint64 indexed epochId);
    event KeeperSet(address indexed keeper);
    event ParamsSet(Params params);

    // ------------------------------------------------------------------ errors

    error NotKeeper();
    error NotOrderOwner();
    error OrderNotActive();
    error WrongPhase(Phase expected, Phase actual);
    error TooEarly();
    error NoOrders();
    error TooManyOrders();
    error StaleOracle();
    error BadOraclePrice();
    error BadParams();
    error OnlySelf();
    error ProceedsOverflow();
    error NothingToClaim();
    error BadSwapOutput();
    error ZeroAddress();

    modifier onlyKeeper() {
        if (msg.sender != keeper) revert NotKeeper();
        _;
    }

    modifier inPhase(Phase p) {
        if (phase != p) revert WrongPhase(p, phase);
        _;
    }

    constructor(
        ERC7984ERC20Wrapper cBase_,
        ERC7984ERC20Wrapper cQuote_,
        IAggregatorV3 oracle_,
        IPancakeRouter router_,
        address keeper_,
        Params memory params_
    ) Ownable(msg.sender) {
        if (
            address(cBase_) == address(0) ||
            address(cQuote_) == address(0) ||
            address(oracle_) == address(0) ||
            address(router_) == address(0) ||
            keeper_ == address(0)
        ) revert ZeroAddress();
        cBase = cBase_;
        cQuote = cQuote_;
        base = IERC20(cBase_.underlying());
        quote = IERC20(cQuote_.underlying());
        oracle = oracle_;
        router = router_;
        _baseRate = cBase_.rate();
        _quoteRate = cQuote_.rate();
        _baseDecimals = IERC20Metadata(address(base)).decimals();
        _quoteDecimals = IERC20Metadata(address(quote)).decimals();
        _priceDecimals = oracle_.decimals();
        keeper = keeper_;
        _setParams(params_);
        emit KeeperSet(keeper_);
    }

    // ------------------------------------------------------------------ admin

    function setKeeper(address keeper_) external onlyOwner {
        if (keeper_ == address(0)) revert ZeroAddress();
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    /// @dev Params can only change between epochs so an in-flight epoch is evaluated under one rule set.
    function setParams(Params calldata params_) external onlyOwner inPhase(Phase.Idle) {
        _setParams(params_);
    }

    /// @dev Pausing blocks new orders and new epochs only. Cancels and claims always stay open (user exit).
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function _setParams(Params memory p) private {
        if (p.minBatchOrders == 0 || p.maxSlippageBps > BPS || p.maxOracleAge == 0 || p.maxActiveOrders == 0) {
            revert BadParams();
        }
        // FHE.randEuint32(upperBound) needs a power of two. Cap J so k + J stays far from uint32 overflow and the
        // liveness cost (honest batches of size < k + J - 1 may wait) stays bounded.
        if (p.kJitter > MAX_K_JITTER || (p.kJitter > 1 && (p.kJitter & (p.kJitter - 1)) != 0)) revert BadParams();
        if (uint256(p.minBatchOrders) + p.kJitter > type(uint32).max) revert BadParams();
        params = p;
        emit ParamsSet(p);
    }

    // ------------------------------------------------------------------ user actions

    /**
     * @notice Place an encrypted stop-loss / take-profit sell order.
     * @dev Caller must first `cBase.setOperator(address(this), until)`. The order size is what the token actually
     * moved (ERC-7984 moves an encrypted 0 instead of reverting on insufficient balance).
     */
    function placeOrder(
        externalEuint64 encAmount,
        externalEuint64 encTrigger,
        externalEbool encIsStop,
        bytes calldata inputProof
    ) external nonReentrant whenNotPaused returns (uint256 orderId) {
        if (_activeIds.length >= params.maxActiveOrders) revert TooManyOrders();

        euint64 requested = FHE.fromExternal(encAmount, inputProof);
        euint64 trigger = FHE.fromExternal(encTrigger, inputProof);
        ebool isStop = FHE.fromExternal(encIsStop, inputProof);

        FHE.allowTransient(requested, address(cBase));
        euint64 moved = cBase.confidentialTransferFrom(msg.sender, address(this), requested);

        orderId = nextOrderId++;
        Order storage o = _orders[orderId];
        o.owner = msg.sender;
        o.index = uint32(_activeIds.length);
        o.active = true;
        o.amount = moved;
        o.trigger = trigger;
        o.isStop = isStop;
        _activeIds.push(orderId);

        _grant(moved, msg.sender);
        _grant(trigger, msg.sender);
        FHE.allowThis(isStop);
        FHE.allow(isStop, msg.sender);

        emit OrderPlaced(orderId, msg.sender);
    }

    /// @notice Cancel an order and get its remaining encrypted size back. Only between epochs.
    function cancelOrder(uint256 orderId) external nonReentrant inPhase(Phase.Idle) {
        Order storage o = _orders[orderId];
        if (!o.active) revert OrderNotActive();
        if (o.owner != msg.sender) revert NotOrderOwner();

        euint64 amount = o.amount;
        _removeActive(o.index);
        delete _orders[orderId];

        FHE.allowTransient(amount, address(cBase));
        cBase.confidentialTransfer(msg.sender, amount);
        emit OrderCancelled(orderId, msg.sender);
    }

    /// @notice Withdraw all accumulated encrypted cQuote proceeds.
    function claim() external nonReentrant {
        euint64 c = _claimable[msg.sender];
        if (!FHE.isInitialized(c)) revert NothingToClaim();
        FHE.allowTransient(c, address(cQuote));
        euint64 sent = cQuote.confidentialTransfer(msg.sender, c);
        euint64 rest = FHE.sub(c, sent);
        _grant(rest, msg.sender);
        _claimable[msg.sender] = rest;
        emit Claimed(msg.sender);
    }

    // ------------------------------------------------------------------ epoch pipeline

    /// @notice Snapshot the oracle price and open an epoch over the currently active orders.
    function startEpoch() external nonReentrant onlyKeeper whenNotPaused inPhase(Phase.Idle) {
        if (block.timestamp < uint256(lastEpochStart) + params.minEpochInterval && lastEpochStart != 0) {
            revert TooEarly();
        }
        uint256 n = _activeIds.length;
        if (n == 0) revert NoOrders();

        epochPrice = _readOracle();
        epochSize = uint32(n);
        cursor = 0;
        lastEpochStart = uint64(block.timestamp);
        epochId++;

        _epochAggregate = FHE.asEuint64(0);
        _epochCount = FHE.asEuint32(0);
        FHE.allowThis(_epochAggregate);
        FHE.allowThis(_epochCount);

        // Sybil mitigation: a fresh encrypted threshold per epoch. Sampled here (not on the reveal page) so the
        // last processOrders page keeps its HCU budget. Same op sequence whether or not jitter is drawn high.
        euint32 kEff = FHE.asEuint32(params.minBatchOrders);
        if (params.kJitter > 1) kEff = FHE.add(kEff, FHE.randEuint32(params.kJitter));
        FHE.allowThis(kEff);
        _epochThreshold = kEff;

        phase = Phase.Accumulating;
        emit EpochStarted(epochId, epochPrice, uint32(n));
    }

    /**
     * @notice Evaluate up to `maxCount` orders against the epoch price, entirely under encryption.
     * Permissionless (deterministic) so a stalled keeper cannot lock funds. Paged to respect per-tx HCU limits.
     */
    function processOrders(uint32 maxCount) external nonReentrant inPhase(Phase.Accumulating) {
        uint32 end = cursor + maxCount;
        if (end > epochSize) end = epochSize;

        uint64 price = epochPrice;
        uint64 minSize = params.minOrderSize;
        euint64 zero64 = FHE.asEuint64(0);
        euint32 zero32 = FHE.asEuint32(0);
        euint32 one32 = FHE.asEuint32(1);
        euint64 agg = _epochAggregate;
        euint32 cnt = _epochCount;

        for (uint32 i = cursor; i < end; ++i) {
            Order storage o = _orders[_activeIds[i]];
            // stop-loss: price <= trigger ; take-profit: price >= trigger
            ebool hit = FHE.select(o.isStop, FHE.ge(o.trigger, price), FHE.le(o.trigger, price));
            euint64 p = FHE.select(hit, o.amount, zero64);
            FHE.allowThis(p);
            o.pending = p;
            agg = FHE.add(agg, p);
            ebool counted = FHE.and(hit, FHE.ge(o.amount, minSize));
            cnt = FHE.add(cnt, FHE.select(counted, one32, zero32));
        }
        FHE.allowThis(agg);
        FHE.allowThis(cnt);
        _epochAggregate = agg;
        _epochCount = cnt;
        cursor = end;

        if (end == epochSize) _requestReveal();
    }

    /// @dev k-anonymity gate + the single public reveal of the epoch (via the wrapper's unwrap request).
    function _requestReveal() private {
        ebool enough = FHE.ge(_epochCount, _epochThreshold);
        euint64 exec = FHE.select(enough, _epochAggregate, FHE.asEuint64(0));
        FHE.allowTransient(exec, address(cBase));
        // Burns `exec` cBase from this contract and marks the burnt amount publicly decryptable.
        unwrapRequestId = cBase.unwrap(address(this), address(this), exec);
        phase = Phase.Revealing;
        emit EpochRevealRequested(epochId, unwrapRequestId);
    }

    /**
     * @notice Submit the KMS-signed cleartext of the epoch's executable aggregate and run the single swap.
     * @dev Permissionless: the proof binds the value to the stored handle. Tolerates a third party having already
     * called `cBase.finalizeUnwrap` for our request (griefing).
     */
    function settleEpoch(uint64 executed, bytes calldata decryptionProof)
        external
        nonReentrant
        inPhase(Phase.Revealing)
    {
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = unwrapRequestId;
        FHE.checkSignatures(handles, abi.encode(executed), decryptionProof);

        if (cBase.unwrapRequester(unwrapRequestId) != address(0)) {
            cBase.finalizeUnwrap(unwrapRequestId, executed, decryptionProof);
        }

        if (executed == 0) {
            // fewer than k eligible orders triggered (or none at all): nothing moved, roll over.
            phase = Phase.Idle;
            emit EpochRolledOver(epochId);
            return;
        }

        uint64 sold = executed;
        if (params.maxSellPerEpoch != 0 && sold > params.maxSellPerEpoch) sold = params.maxSellPerEpoch;

        uint256 out = 0;
        bool swapOk = false;
        if (sold > 0) {
            try this.executeSwap(uint256(sold) * _baseRate, _minOut(uint256(sold) * _baseRate)) returns (uint256 o) {
                out = o;
                swapOk = true;
            } catch {
                sold = 0;
            }
        }

        uint64 unsold = executed - sold;
        if (unsold > 0) {
            uint256 raw = uint256(unsold) * _baseRate;
            base.forceApprove(address(cBase), raw);
            cBase.wrap(address(this), raw);
        }

        uint64 proceeds = 0;
        if (out > 0) {
            proceeds = SafeCast.toUint64(out / _quoteRate);
            quote.forceApprove(address(cQuote), out);
            cQuote.wrap(address(this), out);
        }

        emit EpochExecuted(epochId, executed, sold, proceeds, swapOk);
        if (sold == 0) {
            // swap refused/failed: everything was re-wrapped, every order keeps its size. Skip distribution.
            phase = Phase.Idle;
            emit EpochRolledOver(epochId);
            return;
        }
        settledExecuted = executed;
        settledUnsold = unsold;
        settledProceeds = proceeds;
        cursor = 0;
        phase = Phase.Distributing;
    }

    /**
     * @dev External only so it can be wrapped in try/catch: a revert undoes the approval and the swap atomically.
     * Also refuses a swap whose proceeds could not be re-wrapped into cQuote (uint64 supply cap).
     */
    function executeSwap(uint256 amountIn, uint256 minOut) external returns (uint256 out) {
        if (msg.sender != address(this)) revert OnlySelf();
        address[] memory path = new address[](2);
        path[0] = address(base);
        path[1] = address(quote);
        uint256 before = quote.balanceOf(address(this));
        base.forceApprove(address(router), amountIn);
        router.swapExactTokensForTokens(amountIn, minOut, path, address(this), block.timestamp);
        base.forceApprove(address(router), 0);
        out = quote.balanceOf(address(this)) - before;
        if (out < minOut) revert BadSwapOutput(); // defensive: never trust the router's return value
        if (out / _quoteRate + cQuote.inferredTotalSupply() > cQuote.maxTotalSupply()) revert ProceedsOverflow();
    }

    /**
     * @notice Apply the epoch result to up to `maxCount` processed orders. Every processed order gets the same
     * sequence of FHE ops whether or not it triggered, so the transaction reveals nothing per order.
     */
    function distribute(uint32 maxCount) external nonReentrant inPhase(Phase.Distributing) {
        uint32 end = cursor + maxCount;
        if (end > epochSize) end = epochSize;

        uint64 executed = settledExecuted;
        uint64 unsold = settledUnsold;
        uint64 proceeds = settledProceeds;

        for (uint32 i = cursor; i < end; ++i) {
            Order storage o = _orders[_activeIds[i]];
            euint64 p = o.pending;
            euint64 remaining = FHE.sub(o.amount, p); // p <= amount by construction
            if (unsold > 0) remaining = FHE.add(remaining, FHE.mulDiv(p, unsold, executed));
            _grant(remaining, o.owner);
            o.amount = remaining;

            if (proceeds > 0) {
                euint64 c = FHE.add(_claimable[o.owner], FHE.mulDiv(p, proceeds, executed));
                _grant(c, o.owner);
                _claimable[o.owner] = c;
            }
        }
        cursor = end;
        if (end == epochSize) {
            phase = Phase.Idle;
            emit EpochDistributed(epochId);
        }
    }

    // ------------------------------------------------------------------ views

    function getOrder(uint256 orderId)
        external
        view
        returns (address owner, bool active, euint64 amount, euint64 trigger, ebool isStop)
    {
        Order storage o = _orders[orderId];
        return (o.owner, o.active, o.amount, o.trigger, o.isStop);
    }

    /// @notice Handle of this epoch's encrypted k_eff. Nobody holds decryption rights on it (contract-only ACL).
    function epochThreshold() external view returns (euint32) {
        return _epochThreshold;
    }

    function claimableOf(address user) external view returns (euint64) {
        return _claimable[user];
    }

    function activeOrderCount() external view returns (uint256) {
        return _activeIds.length;
    }

    function activeOrderIdAt(uint256 i) external view returns (uint256) {
        return _activeIds[i];
    }

    function priceDecimals() external view returns (uint8) {
        return _priceDecimals;
    }

    // ------------------------------------------------------------------ internals

    function _grant(euint64 v, address user) private {
        FHE.allowThis(v);
        FHE.allow(v, user);
    }

    function _removeActive(uint32 idx) private {
        uint256 last = _activeIds.length - 1;
        if (idx != last) {
            uint256 moved = _activeIds[last];
            _activeIds[idx] = moved;
            _orders[moved].index = idx;
        }
        _activeIds.pop();
    }

    function _readOracle() private view returns (uint64) {
        (, int256 answer, , uint256 updatedAt, ) = oracle.latestRoundData();
        if (answer <= 0 || uint256(answer) > type(uint64).max) revert BadOraclePrice();
        if (updatedAt > block.timestamp || block.timestamp - updatedAt > params.maxOracleAge) revert StaleOracle();
        return uint64(uint256(answer));
    }

    /// @dev Expected quote out at the epoch oracle price, minus max slippage.
    function _minOut(uint256 baseIn) private view returns (uint256) {
        uint256 fair = Math.mulDiv(
            baseIn * epochPrice,
            10 ** _quoteDecimals,
            (10 ** _priceDecimals) * (10 ** _baseDecimals)
        );
        return (fair * (BPS - params.maxSlippageBps)) / BPS;
    }
}
