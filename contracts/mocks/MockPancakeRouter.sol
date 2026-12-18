// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPancakeRouter} from "../interfaces/IPancakeRouter.sol";

/// @notice Fixed-price two-token "DEX" with the PancakeSwap V2 router ABI, for local tests only.
/// Pays `amountIn * price / 1e8` (decimal-adjusted) out of its own pre-funded balance.
contract MockPancakeRouter is IPancakeRouter {
    using SafeERC20 for IERC20;

    uint256 public price; // quote per base, 8 decimals
    bool public broken;

    error Expired();
    error InsufficientOutputAmount();
    error BadPath();
    error Broken();

    function setPrice(uint256 price_) external {
        price = price_;
    }

    function setBroken(bool broken_) external {
        broken = broken_;
    }

    function quote(address tokenIn, address tokenOut, uint256 amountIn) public view returns (uint256) {
        uint8 dIn = _decimals(tokenIn);
        uint8 dOut = _decimals(tokenOut);
        return (amountIn * price * (10 ** dOut)) / (1e8 * (10 ** dIn));
    }

    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external override returns (uint256[] memory amounts) {
        if (broken) revert Broken();
        if (block.timestamp > deadline) revert Expired();
        if (path.length != 2) revert BadPath();
        uint256 out = quote(path[0], path[1], amountIn);
        if (out < amountOutMin) revert InsufficientOutputAmount();
        IERC20(path[0]).safeTransferFrom(msg.sender, address(this), amountIn);
        IERC20(path[1]).safeTransfer(to, out);
        amounts = new uint256[](2);
        amounts[0] = amountIn;
        amounts[1] = out;
    }

    function _decimals(address token) private view returns (uint8) {
        (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSignature("decimals()"));
        return ok && data.length == 32 ? abi.decode(data, (uint8)) : 18;
    }
}
