// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice The subset of the PancakeSwap V2 router (Uniswap V2 ABI) that Darkstop uses.
interface IPancakeRouter {
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}
