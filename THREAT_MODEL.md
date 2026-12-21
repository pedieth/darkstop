# Darkstop threat model

Darkstop is a confidential stop-loss / take-profit engine on the Zama Protocol (FHEVM), targeting BNB Smart Chain.
This document says what stays secret, who can see what, what still leaks, and what limits that leak. It covers the
code in `contracts/Darkstop.sol` as tested locally and in one full epoch on BSC testnet (chain 97, 2026-12-17; see the README table). It has not been audited and has never run on mainnet.

## Adversaries

| Adversary                  | Can do                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Stop hunter / MEV searcher | Reads all chain state, events and mempool; can trade on the DEX; may control several addresses (sybils) and lock real capital. |
| Price manipulator          | Can move a DEX spot price within a block. Cannot move a Chainlink aggregate cheaply.                                           |
| Keeper                     | Starts epochs (timing within `minEpochInterval`). Holds no decryption rights.                                                  |
| Owner                      | Sets params and keeper, pauses new orders/epochs. Cannot decrypt, cannot move user funds, cannot block cancel or claim.        |
| Griefer                    | Calls any permissionless function, including `cBase.finalizeUnwrap` on Darkstop's request.                                     |

## What stays encrypted

| Value                                        | Type      | Who can decrypt                                                                                   |
| -------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------- |
| Order size (remaining)                       | `euint64` | Order owner (user decryption via ACL `FHE.allow`) and Darkstop (`allowThis`, compute only)        |
| Trigger price                                | `euint64` | Order owner                                                                                       |
| Order kind (stop-loss vs take-profit)        | `ebool`   | Order owner                                                                                       |
| Per-order "triggered this epoch" (`pending`) | `euint64` | Nobody. Contract-only, never `allow`ed, never made public.                                        |
| Epoch aggregate (all triggered size)         | `euint64` | Nobody, unless the k-gate passes (see below).                                                     |
| Epoch eligible-trigger count                 | `euint32` | Nobody. Only the gated aggregate is revealed, never the count or the bit `count >= k` on its own. |
| Epoch threshold `k_eff = k + r` (jitter)     | `euint32` | Nobody. Contract-only ACL, fresh `r` each epoch, never revealed (tested).                         |
| Accrued proceeds per user                    | `euint64` | That user                                                                                         |
| User cBase / cQuote balances                 | ERC-7984  | That user                                                                                         |

The keeper and owner are never added to any ACL. The test `per-order ciphertexts are never publicly decryptable and
strangers cannot user-decrypt them` checks that public decryption of order handles fails, and that the keeper and an
unrelated account cannot user-decrypt them.

## The leak Darkstop is designed around

A naive confidential stop evaluates `trigger >= price` per order and publicly decrypts the result so it can act on
it. That bit is a comparison oracle. Anyone who can choose or push the price being evaluated (a manipulable spot
price, a permissionless `check(price)`, or just patience while the price moves) binary-searches the "encrypted" stop.
`test/NaiveLeak.test.ts` recovers a stop exactly in at most 40 probes.

Darkstop never decrypts a per-order result. Per epoch, exactly one value becomes publicly decryptable:

```
exec = select(count_eligible_hits >= k_eff, sum_i select(hit_i, amount_i, 0), 0)
k_eff = k + r,   r = FHE.randEuint32(kJitter)  (encrypted, drawn fresh at every startEpoch; r = 0 when kJitter <= 1)
```

It is revealed through the cBase wrapper's own unwrap request. That is the only reason it needs to be public: the
batch has to leave the confidential token to be sold on a public DEX. Every processed order then gets the same
encrypted update whether it triggered or not, and an order's public `active` flag does not change on fill.

`test/Darkstop.test.ts › binary-search leak prevention` runs the same sequence of 7 probe prices against a lone victim
whose stop is crossed 4 times, and against one whose stop is never crossed. It asserts that the full public
transcripts are identical: revealed values, every event with handles masked, and the exact sequence of every log
(including one coprocessor event per FHE op).

## What still leaks

1. **Executed aggregate per epoch.** When at least k eligible orders trigger, `exec` is public: the total size sold
   in that epoch. Also public: the DEX swap amount, the proceeds, and the unsold remainder under `maxSellPerEpoch`.
   With exactly k participants, each one's share is hidden, but the sum is not.
2. **The bit "something executed".** `exec == 0` against `exec > 0` reveals whether at least k eligible orders
   triggered at that epoch's price. It does not say which orders.
3. **Order metadata.** Who placed or cancelled an order and when, the number of active orders, and the fact that a
   user holds cBase. The size, trigger and kind are hidden. Deposits into the cBase wrapper (`wrap`) are plaintext
   amounts at the edge of the system, so users should wrap ahead of time and in round lots.
4. **Behavioural timing.** A user who cancels or claims right after an executed epoch hints that they were filled.
   Claims and cancels reveal nothing cryptographically, but timing correlates.
5. **Sybil k-defeat (the important one), now with encrypted threshold jitter.** The attack: place k−1 eligible
   decoy orders (each ≥ `minOrderSize`, real capital) that always trigger, so that with a lone victim the k-gate
   becomes a per-victim bit: `exec > 0` means "the victim's stop is crossed at this oracle price", and
   `exec − decoys` is the victim's size. Without jitter this is a perfect oracle, and every "no" probe is free
   because nothing executes (`test/SybilJitter.test.ts › baseline`).

   **Mitigation in the code:** each epoch uses `k_eff = k + r` with `r` uniform in `[0, J)` (`kJitter = J`, a
   power of two), drawn with Zama's on-chain encrypted randomness at `startEpoch` and never revealed. With k−1
   decoys, a crossed victim yields `exec > 0` only when `r = 0`, i.e. with probability 1/J per epoch. A "0" is
   returned in both worlds, so one probe no longer answers the question. Tested with k = 3, J = 8 over 32 epochs:
   every outcome matches `exec > 0 ⇔ 3 ≥ k_eff`, most crossed probes read as 0 (typically 26–30 of 32 in our
   runs, ≈ 7/8 expected), the uncrossed world only ever reads 0, `k_eff` varies per epoch, and nobody (public,
   keeper, owner, users) can decrypt it.

   **What remains (honestly):**
   - **It slows the attack, it does not stop it.** A "yes" is still conclusive: `exec > 0` with k−1 decoys can only
     happen if the victim triggered, and then `exec − decoys` is the victim's exact size. Repeating at a price that
     stays crossed, detection after n epochs is `1 − (1 − 1/J)^n`. With J = 4 that is ≈ 90% after 8 epochs (40
     minutes at `minEpochInterval = 300 s`). The protection is the ~J× extra time/epochs, during which the
     attacker cannot choose the Chainlink price.
   - **More decoys buy reliability back, but no longer for free.** With s ≥ k + J − 2 decoys every crossed probe
     executes. The decoys alone then pass `k_eff` in a fraction `(s − k + 1)/J` of epochs, so the attacker's own
     orders get sold (swap fees, slippage, re-buy and re-place) on most probes, and it must lock
     `(k + J − 2) · minOrderSize` of capital. Jitter turns "free 'no' probes" into paid ones; it does not make
     the attack impossible.
   - **Liveness cost for honest users.** A batch with k ≤ count < k + J − 1 eligible hits executes only with
     probability `(count − k + 1)/J` per epoch, so small books wait longer. For a stop-loss in a fast crash that
     latency is real. J is an owner parameter (0/1 disables it); the testnet script uses k = 3, J = 4.
   - **Randomness trust.** We rely on Zama's statement that `FHE.randEuintX` values are unknown to everyone,
     including the contract, until decrypted ([docs](https://docs.zama.org/protocol/solidity-guides/confidential-smart-contracts/operations/random)).
     The seed itself is derived from public data (`blockhash`, `timestamp`, a counter) in `FHEVMExecutor`, so a
     block producer can grind the seed, but per those docs cannot learn `r` without the FHE key. We have not
     verified this independently, and the local cleartext mock stores `r` in plaintext (tests read it only through
     the test-only god view).
   - **Decoy-resistant counting** (distinct owners, minimum resting time) is still not built; see roadmap.

6. **Rounding dust.** At most one unit per order per epoch stays in the pool. It reveals nothing.
7. **Gas (mock only).** In the local mock, gas differs between triggered and untriggered runs because the mock
   writes every plaintext to an on-chain `CleartextDB` (zero and non-zero SSTOREs cost differently). The production
   host executor emits events only, and Darkstop's control flow is value-independent. The leak test therefore pins
   the log/op sequence instead of gas. Re-check on testnet.

## Mitigations in the code

- **k-anonymity gate, computed under encryption** (`minBatchOrders`), with only the gated aggregate revealed.
- **Encrypted threshold jitter** (`kJitter`): `k_eff = k + FHE.randEuint32(J)` per epoch, contract-only, so a
  k−1 sybil gets a noisy 1/J-per-epoch signal instead of a yes/no oracle (see leak 5 for what remains).
- **`minOrderSize` gate on the count.** Zero-size orders count toward nothing: ERC-7984 moves an encrypted 0 when
  the balance is short, and that result is used as the order size. Dust orders still trade but don't count toward k.
  Faking k needs (k−1)·minOrderSize of locked capital (tested).
- **Oracle-only pricing.** The evaluation price is a Chainlink-style feed with a staleness bound, snapshotted at
  `startEpoch`. No caller-supplied price, and no DEX spot price.
- **Keeper-only epochs with `minEpochInterval`.** Limits how many comparison bits exist per unit of time.
- **Encrypted order kind.** Observers can't even tell whether an order is a stop below the price or a take-profit
  above it, which halves any search and defeats "stops cluster below support" priors.
- **No per-order public status change** on fill. Every processed order gets identical FHE ops.
- **Slippage bound against the oracle** (`maxSlippageBps`), so a sandwich cannot fill the batch at a bad price. A
  failed or refused swap rolls back atomically and re-wraps everything.

## Mitigations not yet built (roadmap)

- **Decoy-resistant counting.** Count distinct owners rather than orders, or require each order to have been resting
  for at least N epochs before it counts toward k.
- **Randomised epoch timing** (keeper commit-reveal or VRF), so epochs cannot be aligned with price wicks.
- **Aggregate noise.** Execute `exec` plus an encrypted random protocol-owned top-up, so even the public volume is
  blurred.
- **Private routing.** Sell via an encrypted-amount venue (a confidential AMM, or a batch auction against other
  Zama apps) instead of a public DEX. That would remove leak (1) entirely.

## Off-chain components (keeper, frontend)

- **Keeper bot** (`keeper/`) holds only a gas key. It is not on any ACL and cannot decrypt orders. It submits the
  one public value per epoch with the KMS proof, which the contract checks against its stored handle, so a lying
  keeper can only stall (and every step after `startEpoch` is permissionless). The relayer API key, when used, is
  read from `ZAMA_RELAYER_API_KEY` only, never logged or written to disk; the shared testnet relayer needs none.
- **Frontend** (`frontend/`) encrypts size, trigger and kind in the browser in one input bound to (Darkstop, user),
  and user-decrypts with a short-lived permit signed by the user's wallet. Decrypted values live in page memory
  only. The "local dev account" option uses Hardhat's public test mnemonic and is only offered when the
  deployment is the local node (chain 31337). On BSC testnet it uses the Zama SDK `web()` relayer with no key in
  client code.

## Funds safety (non-privacy)

- **Solvency.** `remaining_i = amount_i − p_i + ⌊p_i·unsold/exec⌋` and `claim_i += ⌊p_i·proceeds/exec⌋`, both
  rounded down. The pool always holds at least what it owes. This is tested with odd sizes and an odd cap.
- **Overflow.**
  - cBase total supply is capped at 2^64−1 by the wrapper, so the encrypted aggregate cannot wrap.
  - `FHE.mulDiv` widens to 128 bits.
  - Proceeds that could not be re-wrapped into cQuote (uint64 cap) make the swap revert inside `try/catch`, and the
    epoch rolls back.
  - All three are tested at 2^63 scale.
- **Proof binding.**
  - `settleEpoch` verifies the KMS signature against the stored handle, never one supplied by the caller.
  - A forged value or a replayed proof from an earlier epoch reverts, and so does a second settlement.
  - Settlement is permissionless.
  - Front-running `cBase.finalizeUnwrap` (griefing) is tolerated.
- **Liveness.** `processOrders`, `settleEpoch` and `distribute` are permissionless. Pause blocks only new orders and
  new epochs. Cancel and claim are always open between epochs.
- **Trust.**
  - The router and oracle are immutable constructor arguments, so the owner cannot swap in a malicious router later.
    A malicious router at deploy time could still lie. The balance delta is measured and checked against `minOut`.
  - Reentrancy guards cover every state-changing entry point.
