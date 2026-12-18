// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @notice ANTI-PATTERN, test-only. A "private" stop whose per-check trigger bit is made publicly decryptable.
/// Exists solely so the test suite can demonstrate the binary-search attack Darkstop is designed to prevent.
contract NaiveRevealingStop is ZamaBscConfig {
    euint64 private _trigger;
    ebool public lastHit;

    function setTrigger(externalEuint64 t, bytes calldata proof) external {
        _trigger = FHE.fromExternal(t, proof);
        FHE.allowThis(_trigger);
    }

    /// @dev Anyone checks the stop at a price of their choosing (or a manipulable spot price).
    function check(uint64 price) external {
        lastHit = FHE.makePubliclyDecryptable(FHE.ge(_trigger, price));
    }
}
