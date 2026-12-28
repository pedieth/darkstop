[![CI](https://github.com/pedieth/darkstop/actions/workflows/ci.yml/badge.svg)](https://github.com/pedieth/darkstop/actions/workflows/ci.yml)

# Darkstop: hunt-proof stop-loss / take-profit on BNB Chain

Stop-losses get hunted because they are visible. Darkstop keeps the **size, trigger price and kind** (stop-loss or
take-profit) of every order encrypted with the Zama Protocol (FHEVM), and executes them in batches so that no
per-order result is ever decrypted.

> Status: **prototype, running on BSC testnet.** 60/60 tests pass on the FHEVM mock stack (Hardhat 3), and one full
> epoch (4 encrypted orders → process → settle → distribute → withdraw) ran on BSC testnet (chain 97) on
> 2026-12-17 through the real Zama testnet relayer. It has not been audited. See "Live on BSC testnet" below.

- **Live app (BSC testnet):** https://darkstop.pages.dev
- **Demo video (2:37):** https://youtu.be/oyotxXLW1Sc
- **Announcement:** https://x.com/Pedi_eth/status/2133794924759839194

## Judge quick check (2 minutes, no wallet)

1. Open the live app: https://darkstop.pages.dev — no wallet needed. **What the chain sees** lists every open order
   on the live book exactly as a chain watcher reads it: owner address plus three ciphertext handles (size, trigger,
   side). Flip to **Owner view** to see that only the owner, after decrypting, gets the numbers. Epoch history shows
   the one value each epoch reveals.
2. Verify the settled epoch on BscScan: `settleEpoch` tx [0x284b5fa540ed8ea58cc5d4d81e3e4406a7e3b525995e4a1a32fa7ea70922d0a6](https://testnet.bscscan.com/tx/0x284b5fa540ed8ea58cc5d4d81e3e4406a7e3b525995e4a1a32fa7ea70922d0a6) (BSC testnet, chain 97).
3. Run the proof locally: `npm install`, then `npx hardhat test` (60 tests, no keys). The leak transcript and sybil-jitter tests cover the privacy core; [THREAT_MODEL.md](THREAT_MODEL.md) states what still leaks.

## Why the obvious design leaks

If each order's encrypted check `trigger >= price` is decrypted to decide whether to sell, that public bit is a
comparison oracle. Anyone who can choose or push the evaluated price binary-searches the "private" stop.
`test/NaiveLeak.test.ts` recovers a stop of $543.21 exactly in at most 40 probes.

**Darkstop's rule: never decrypt a per-order result.** Each epoch reveals one number, the k-gated aggregate:

```
hit_i   = isStop_i ? (trigger_i >= price) : (trigger_i <= price)          // FHE.ge / FHE.le / FHE.select
p_i     = select(hit_i, amount_i, 0)                                      // stays encrypted, contract-only
agg     = Σ p_i                                                           // encrypted
count   = Σ select(hit_i AND amount_i >= minOrderSize, 1, 0)              // encrypted
k_eff   = k + FHE.randEuint32(kJitter)                                    // encrypted, fresh every epoch
exec    = select(count >= k_eff, agg, 0)                                  // the ONLY value made public
```

If fewer than k_eff real orders triggered, `exec` is 0. Nothing moves, and the epoch rolls over. The test suite proves
that the full public transcript is identical whether or not a lone order's stop was crossed.

## Architecture

```
 user ──wrap──> cWBNB (ERC-7984, OpenZeppelin)  ──setOperator(Darkstop)
 user ──placeOrder(enc size, enc trigger, enc isStop, proof)──> Darkstop  (pulls cWBNB, stores handles, ACL: owner)

 keeper  startEpoch()            snapshot Chainlink-style price (staleness-checked)
 anyone  processOrders(n)        encrypted compare / select / sum, paged (HCU per-tx limit)
                                 └─ last page: cWBNB.unwrap(self, exec)  -> exec becomes publicly decryptable
 anyone  settleEpoch(exec, kmsProof)
            FHE.checkSignatures on the stored handle → finalizeUnwrap → WBNB
            exec == 0 → roll over
            else ONE PancakeSwap-style swap (min(exec, maxSellPerEpoch), oracle-bounded slippage, try/catch)
                 proceeds USDT → wrap to cUSDT; unsold WBNB → re-wrap to cWBNB
 anyone  distribute(n)           for EVERY processed order (same ops whether hit or not):
                                   amount_i  = amount_i − p_i + mulDiv(p_i, unsold, exec)
                                   claim_i  += mulDiv(p_i, proceeds, exec)
 user    claim()                 cUSDT proceeds (encrypted transfer)
 user    cancelOrder(id)         encrypted remainder back (between epochs)
```

| File                                     | What                                                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contracts/Darkstop.sol`                 | The engine. Inherits `ZamaBscConfig` (BSC mainnet 56, BSC testnet 97, local 31337).                                                               |
| `contracts/ConfidentialTokenWrapper.sol` | A plain OpenZeppelin `ERC7984ERC20Wrapper` (WBNB→cWBNB, USDT→cUSDT).                                                                              |
| `contracts/interfaces/`                  | Chainlink `AggregatorV3` and the PancakeSwap V2 router subset.                                                                                    |
| `contracts/mocks/`                       | Local-only ERC-20, price feed, fixed-price router, plus `NaiveRevealingStop` (the anti-pattern, test-only).                                       |
| `test/`                                  | node:test + viem on the `@fhevm/hardhat-plugin-v3` mock stack.                                                                                    |
| `keeper/`                                | Keeper bot (TypeScript, viem + `@zama-fhe/sdk` relayer). Pages 16 / 4, waits for public decryption.                                               |
| `frontend/`                              | Static Vite app: shield, place encrypted SL/TP, decrypt own order, cancel, claim.                                                                 |
| `scripts/`                               | `deploy-bsc-testnet.ts` (run 2026-12-17, see "Live on BSC testnet" below), `frontend-e2e.ts` (local node), `local-deployment.ts`, `ui-smoke.mjs`. |
| `THREAT_MODEL.md`                        | What is encrypted, who decrypts, what leaks, mitigations.                                                                                         |
| `docs/slither.txt`                       | Static-analysis output and triage.                                                                                                                |
| `ignition/modules/DarkstopLocal.ts`      | One-shot local deployment of mocks + Darkstop.                                                                                                    |

Design choices worth noting:

- **The public reveal is the wrapper's own unwrap request.** The batch must leave the confidential token to hit a
  public DEX anyway, so the one public value is exactly the amount unwrapped. It needs one KMS proof per epoch.
- **Encrypted order kind.** Stop-losses and take-profits live in one book, and an observer can't tell which side of
  the price an order sits on.
- **Fill does not change public order status.** Users learn about fills by decrypting their own order or proceeds.
- **Partial fills.** `maxSellPerEpoch` caps the size of each swap. Each triggered order fills pro-rata and the rest
  stays open. A failed or over-slippage swap re-wraps everything and rolls over.
- **Rounding** always favours the pool (solvent by construction). **Overflow:** the wrapper caps supply at 2^64−1,
  `FHE.mulDiv` widens to 128 bits, and proceeds that can't be re-wrapped make the swap revert atomically.

## Run it

Node ≥ 22.

```bash
npm install
npx hardhat build
npx hardhat test                 # 60 tests (contracts, sybil jitter, keeper, frontend client + helpers, epoch history, CI guards, docs guard)
npx hardhat test --coverage      # Darkstop.sol ~98% lines
npm run deploy:local             # in-memory deployment of mocks + Darkstop
npm run lint                     # eslint (strict type-checked) + prettier
npm run slither                  # needs slither-analyzer (pip)
```

End to end against a local node (three terminals, still no keys: Hardhat's public dev accounts):

```bash
npm run chain                                    # Hardhat node with the cleartext FHEVM stack
npm run deploy:localhost && npm run frontend:deployment
npm run e2e:local                                # keeper + frontend client, headless: place, decrypt, epoch, claim, cancel
npm run frontend:dev                             # http://localhost:5173 (or frontend:build + frontend:preview)
```

No keys, RPC URLs or secrets are needed for any of the above. The `bscTestnet` network in `hardhat.config.ts` reads
`BSC_TESTNET_RPC_URL` / `BSC_TESTNET_PRIVATE_KEY` from Hardhat config variables (environment), and only when you
target it.

## Test results (local mock)

```
Darkstop: happy path
  ✔ stop-losses rest while price is above, then fill together as one batch with pro-rata proceeds
  ✔ encrypted order kind: stop-loss and take-profit share one book, observers cannot tell them apart
Darkstop: binary-search leak prevention
  ✔ lone triggered order leaks nothing: transcripts identical for a crossed vs never-crossed stop
  ✔ per-order ciphertexts are never publicly decryptable and strangers cannot user-decrypt them
Darkstop: k-anonymity and sybil dust
  ✔ a lone trigger rolls over across epochs untouched, then executes when a second order triggers
  ✔ zero-size and sub-minimum orders cannot be used to fake the k threshold
Darkstop: pro-rata math and partial fills
  ✔ caps per-epoch sell size; unsold part stays open and fills next epoch
  ✔ rounding never makes the pool insolvent (odd sizes, odd cap)
Darkstop: overflow edges
  ✔ aggregate at the uint64 supply ceiling: proceeds that cannot be re-wrapped roll back safely
  ✔ huge orders with a partial-fill cap: mulDiv stays exact at 2^63 scale
Darkstop: cancel
  ✔ returns the encrypted remainder and removes the order; only owner, only between epochs
  ✔ cancel after a partial fill returns exactly the unfilled remainder
Darkstop: settlement safety
  ✔ rejects a forged cleartext, a replayed proof, and a second settlement
  ✔ survives a griefer finalizing the unwrap request directly on the wrapper
  ✔ broken router or excess slippage: swap rolls back, every order keeps its full size
  ✔ zero aggregate: nothing triggered -> no swap, no token movement, back to idle
  ✔ pages large books and ignores orders placed mid-epoch
Darkstop: access control and guards
  ✔ enforces keeper, owner, phase, self-call, oracle freshness, pacing, pause and capacity
Frontend client (local FHE backend, in-process chain)
  ✔ hard-coded local FHEVM addresses match the stack the Hardhat plugin deploys
  ✔ shield, encrypted place, own-only decrypt, keeper epoch via SDK public decrypt, claim, cancel
HCU budget (per-tx homomorphic op limit)
  ✔ recommended page sizes fit for a 16-order book with a partial fill
  ✔ processOrders(24) exceeds the per-tx HCU limit, so the keeper must page
Keeper bot (local mock)
  ✔ hand-written keeper/frontend ABI matches the compiled Darkstop artifact
  ✔ pages evaluation by 16 and distribution by 4 over a 20-order book, waits for decryption, settles
  ✔ resumes a half-finished epoch started by someone else and tolerates a third-party settlement
  ✔ does not start when paused, empty, too early, or not the keeper; gives up on a dead relayer
  ✔ relayer adapter maps sdk.decryption.decryptPublicValues; API key only from env
Anti-pattern: per-order trigger reveal
  ✔ binary search recovers a "confidential" stop price exactly
Sybil k-1 attack vs encrypted k-jitter
  ✔ baseline (no jitter): k-1 decoys turn the batch reveal into a perfect per-victim oracle
  ✔ with jitter J=8: a triggered victim mostly reads as "no", so one probe is not a yes/no oracle
  ✔ the jittered threshold is never decryptable: not publicly, not by keeper, owner or users
  ✔ rejects a non-power-of-two or oversized jitter; 0 and 1 both mean off
  ✔ honest flow still executes under jitter once the batch clears k + J - 1
Docs guard
  ✓ README and threat model carry no stale claims and link the live testnet proof
Frontend helpers (regression guards)
  ✔ adds BSC testnet when the wallet does not know chain 97, then lands on it
  ✔ switches without adding when the wallet already knows chain 97
  ✔ refuses to connect on the wrong chain, and explains a rejected switch
  ✔ recognises a wrapped 4902 and only adds BSC testnet
  ✔ rejects empty, zero, negative and malformed amounts with a readable error
  ✔ tells a visitor without a wallet what to do instead of a generic error
  ✔ shows proceeds with the deployment quote unit (cdUSD on chain 97)
  ✔ keeps epoch-history tx links on one line on mobile
Observer vs owner view
  ✔ observer view never shows plaintext, not even your own decrypted orders
  ✔ owner view shows plaintext only on your own decrypted rows
  ✔ summary says what is visible and what is hidden
Epoch history
  ✔ keeps "swap failed, refunded" when EpochRolledOver follows EpochExecuted in the same settlement
  ✔ labels a plain rollover as below k and a good swap as sold, in any replay order
  ✔ lists epochs without a start row, newest first and capped
  ✔ binary-searches the first block where epochId reaches an id, in few reads
CI safety net
  ✔ CI runs on every PR and on main, with build, lint, tests and frontend build
  ✔ CI has a security job: dependency audit and the Slither baseline gate
  ✔ every deploy and the weekly job smoke-test the live site; weekly also checks deps and links
  ✔ no workflow pins an action to a Node 20 major
Dependency compatibility
  ✔ the installed FHE SDKs accept the pinned viem
Slither gate
  ✔ keys ignore line numbers and count repeats
  ✔ passes the reviewed baseline and fails on a new finding or one more of a known kind
  ✔ treats a crashed Slither run as a failure, not as zero findings
  ✔ the committed baseline holds the 33 triaged findings and nothing High beyond executeSwap
Live smoke helpers
  ✔ finds every hashed chunk referenced from html and js, in any quote style
  ✔ flags a site serving a different chain or contract than the committed deployment
60 passing
```

### What the mock cannot tell you (honest limits)

- **It computes in cleartext.** It checks logic, ACL and the KMS-proof flow, but not real ciphertext latency or
  coprocessor cost.
- **Its gas is not representative.** The mock writes every plaintext on-chain, which inflates gas: about 0.67M per
  order in `processOrders`. That also makes gas value-dependent, which is a mock artifact and is documented in the
  threat model. The leak test compares the log/op sequence instead.
- **HCU limits are enforced locally by the same `HCULimit` logic, but the per-network values must be re-measured on
  BSC testnet.** Measured locally:

  | Function                                 | Largest page that passed | First page that failed |
  | ---------------------------------------- | ------------------------ | ---------------------- |
  | `processOrders`                          | 22 orders                | 24                     |
  | `distribute`, full fill                  | 8 orders                 | 10                     |
  | `distribute`, partial fill (2× `mulDiv`) | 4 orders                 | 5                      |

  Recommended keeper pages: **16 / 4**.

- **Decryption is instant in tests.** In production, public decryption goes through the relayer/KMS asynchronously.
  The keeper polls for the decryption, then calls `settleEpoch`.

## BSC testnet addresses (official sources only)

Looked up on 2026-12-17. "On-chain check" means a read-only `eth_call` / `eth_getCode` against the public BSC
testnet RPC `https://data-seed-prebsc-1-s1.bnbchain.org:8545`; no transaction was sent.

| What                                                | Address                                                   | Source                                                                                                                                                                                                                                                                                    | On-chain check                                                                                              |
| --------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Chainlink **BNB / USD** (proxy)                     | `0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526`              | [Chainlink price-feed addresses, BNB Chain Testnet](https://docs.chain.link/data-feeds/price-feeds/addresses?network=bnb-chain&page=1) (data: [feeds-bsc-testnet.json](https://reference-data-directory.vercel.app/feeds-bsc-testnet.json)): 8 decimals, heartbeat 3600 s, deviation 0.3% | `description()` = "BNB / USD", `decimals()` = 8, last update ~15 min before the check                       |
| PancakeSwap **V2 router**                           | `0xD99D1c33F9fC3444f8101754aBC46c52416550D1`              | [PancakeSwap v2 addresses](https://developer.pancakeswap.finance/contracts/v2/addresses) (BSC Testnet, Periphery)                                                                                                                                                                         | `factory()` matches the documented factory; `WETH()` = `0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd`         |
| PancakeSwap V2 factory                              | `0x6725F303b657a9451d8BA641348b6761A6CC7a17`              | same page (BSC Testnet, Core)                                                                                                                                                                                                                                                             | `getPair(WBNB, USDCMock)` = `0x0` (**no pool**)                                                             |
| WBNB used by that router                            | `0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd`              | **not from a docs page**: read on-chain from the documented router's `WETH()`                                                                                                                                                                                                             | —                                                                                                           |
| Zama **cUSDCMock** (test conf. stablecoin)          | `0xbD875FBC6048461f703691793049Da082CeF9e78`              | [Zama testnet apps & tokens](https://docs.zama.org/protocol/addresses/testnet/apps) and [zama-ai/protocol-registry testnet](https://github.com/zama-ai/protocol-registry/blob/main/testnet.md) (`BNB_CONFIDENTIAL_USDC_MOCK`)                                                             | EIP-1967 proxy → impl `0xc2200ccdb8900a7678f0223528536332c2496795`; `symbol()` cUSDCMock, 6 dec, `rate()` 1 |
| its underlying USDCMock                             | `0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC`              | same Zama pages                                                                                                                                                                                                                                                                           | `symbol()` USDCMock, 6 decimals                                                                             |
| Zama wrappers registry                              | `0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43`              | same Zama pages (also the `bscTestnet` preset of `@zama-fhe/sdk` 3.9.2)                                                                                                                                                                                                                   | —                                                                                                           |
| Zama host contracts (ACL / executor / KMS verifier) | `0x9Adac873…ac36` / `0x24f6bBCd…ce08` / `0x1F7CAD0c…cdcB` | [Zama testnet core contracts](https://docs.zama.org/protocol/addresses/testnet/core); already wired via `ZamaBscConfig`                                                                                                                                                                   | —                                                                                                           |

**Does cUSDCMock expose what Darkstop calls?** At the selector level, yes. The implementation bytecode contains all
of: `underlying()`, `rate()`, `decimals()`, `confidentialTransfer(address,bytes32)`,
`confidentialTransferFrom(address,address,bytes32)`, `unwrap(address,address,bytes32)`,
`unwrapRequester(bytes32)`, `finalizeUnwrap(bytes32,uint64,bytes)`, `wrap(address,uint256)`,
`inferredTotalSupply()`, `maxTotalSupply()`, `setOperator(address,uint48)`, `isOperator(address,address)`,
`confidentialBalanceOf(address)` (selectors taken from our compiled OpenZeppelin 0.5.3 wrapper).

**Still unknown (as of 2026-12-22):**

- Whether cUSDCMock's _semantics_ match OpenZeppelin `ERC7984ERC20Wrapper` 0.5.3 (for example that `unwrap`
  returns the request id Darkstop stores). Selector presence is not proof.
- It is an upgradeable proxy owned by the Zama testnet DAO, so its behaviour can change under us.
- There is no registry wrapper for WBNB on BSC testnet, so cBase must be our `ConfidentialTokenWrapper`.

**Resolved:** the live deployment does not depend on cUSDCMock. cBase is our `ConfidentialTokenWrapper` over WBNB
and cQuote is our wrapper over our own 6-decimal test token `dUSD`, with our own funded PancakeSwap V2 dUSD/WBNB
pool (see "Live on BSC testnet"). On 2026-12-22 the factory also returns a WBNB/USDCMock pair
(`0x728eA9E857F4504daBfF9d97c0b831D9635CB43D`, non-zero reserves); it is not used. `scripts/deploy-bsc-testnet.ts`
still refuses to deploy until the chosen pair exists with liquidity.

## Live on BSC testnet (chain 97)

Deployed and run on 2026-12-17. Every contract below has bytecode on chain and every transaction has receipt
status 1 (checked read-only against `https://bsc-testnet-dataseed.bnbchain.org`).

| Contract                      | Address                                                                                                                        | Notes                                                          |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Darkstop                      | [`0x70e2c676d056ad2d7d82108ab4c012db6d8157a5`](https://testnet.bscscan.com/address/0x70e2c676d056ad2d7d82108ab4c012db6d8157a5) | the engine                                                     |
| cWBNB                         | [`0x89a82f12fcf3d1c688ed18fe383e418909369bea`](https://testnet.bscscan.com/address/0x89a82f12fcf3d1c688ed18fe383e418909369bea) | confidential WBNB (our `ConfidentialTokenWrapper`, 6 decimals) |
| cdUSD                         | [`0x62c8d789ebe20a4febc39d7d48c7397280d5e2f3`](https://testnet.bscscan.com/address/0x62c8d789ebe20a4febc39d7d48c7397280d5e2f3) | confidential dUSD (our wrapper, 6 decimals)                    |
| dUSD                          | [`0x52D1532af1AA6b67F9D1e81d50A91c2766AB03B7`](https://testnet.bscscan.com/address/0x52D1532af1AA6b67F9D1e81d50A91c2766AB03B7) | test quote token (6 decimals)                                  |
| PancakeSwap V2 pair dUSD/WBNB | [`0xf4AdeDcCc64b41C2FB867033286F103816819768`](https://testnet.bscscan.com/address/0xf4AdeDcCc64b41C2FB867033286F103816819768) | token0 dUSD, token1 WBNB `0xae13…a7cd`                         |

Epoch #1 (orders 1 and 2 only) cleared k and revealed an aggregate of 10000 (0.01 cWBNB), but its swap failed, so
the contract re-wrapped everything, every order kept its full size, and the epoch rolled over (`EpochExecuted` with
`swapOk = false`, then `EpochRolledOver`, in
[`0x35319e15…d4feac`](https://testnet.bscscan.com/tx/0x35319e1567d181637e26f34632740e2ec9a63fd592fbc210625966aba2d4feac)). Orders 3
and 4 were then added, and epoch #2 ran in full over all 4 orders:

| Step                                                 | Transaction                                                                                                              | Block     | Gas used  |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------- | --------- |
| 1. Place order 3 (encrypted size, trigger, kind)     | [`0x14e41f9d…859672`](https://testnet.bscscan.com/tx/0x14e41f9d00038b320bbcab0a57e9deb117887b7d97a7cf7c1ba11baebe859672) | 149037669 | 903,042   |
| 2. Place order 4                                     | [`0xc5761e4a…bad20d`](https://testnet.bscscan.com/tx/0xc5761e4a437c299db537c5cf13a43ca0e5c02b9dd255de20c4a4fa14afbad20d) | 149037713 | 903,030   |
| 3. `startEpoch`                                      | [`0xa9b8c82e…4cff6d`](https://testnet.bscscan.com/tx/0xa9b8c82e6e0ab1f8eebcbd674dd0ad94695b9695109d04eea6684807284cff6d) | 149037723 | 228,610   |
| 4. `processOrders`                                   | [`0x98d0cb0a…c9f809`](https://testnet.bscscan.com/tx/0x98d0cb0a5fe62afa3fc3a515a850575f61304ee98447a5917180ba2940c9f809) | 149037733 | 1,441,702 |
| 5. `settleEpoch` (public decryption via relayer/KMS) | [`0x284b5fa5…22d0a6`](https://testnet.bscscan.com/tx/0x284b5fa540ed8ea58cc5d4d81e3e4406a7e3b525995e4a1a32fa7ea70922d0a6) | 149037758 | 1,126,833 |
| 6. `distribute`                                      | [`0x22741db0…02f1e5`](https://testnet.bscscan.com/tx/0x22741db0139920674e9cb1f95ab0daab3a83b41d907208aa02da43890f02f1e5) | 149037769 | 844,122   |
| 7. Withdraw                                          | [`0x406739c0…5b9d2e`](https://testnet.bscscan.com/tx/0x406739c02b6062383c015cb0252545728c32e3e774fdd9e3a7c299a3445b9d2e) | 149037808 | 500,643   |

Notes from the run:

- **Quote token.** There is no PancakeSwap V2 WBNB/USDCMock pool on testnet, so the run uses its own
  6-decimal test token `dUSD` and its own dUSD/WBNB pool. cUSDCMock was not used.
- **Relayer.** `@zama-fhe/sdk` ≥ 3.9 with the `bscTestnet` preset and `web()`/`node()` (not `cleartext()`), no API
  key. A temporary hang of the Zama testnet relayer on input proofs for chain 97 resolved on its own.
- **Real gas** is in the table above: ~0.90M per `placeOrder`, 1.44M for a 2-order `processOrders` page,
  1.13M for `settleEpoch`. HCU-limited page sizes at larger books are still to be re-measured on testnet.

### Verified source

Darkstop, cWBNB and cdUSD are verified with an **exact match** (creation and runtime bytecode, metadata hash
included) on Sourcify and on BscScan testnet (the address links above open the verified source), from the same
solc 0.8.27 standard-JSON input as `artifacts/build-info` (optimizer 200 runs, `cancun`). Sourcify:

- Darkstop: https://repo.sourcify.dev/97/0x70e2c676d056ad2d7d82108ab4c012db6d8157a5
- cWBNB: https://repo.sourcify.dev/97/0x89a82f12fcf3d1c688ed18fe383e418909369bea
- cdUSD: https://repo.sourcify.dev/97/0x62c8d789ebe20a4febc39d7d48c7397280d5e2f3

`dUSD` (`0x52D1…03B7`) is a plain test token whose source is not in this repo, so it is not verified.

## CI and deploys

- `.github/workflows/ci.yml` runs on every PR and every push to `main`, and `main` only merges when it is green:
  - `test`: `hardhat build`, `npm run lint` (TypeScript for the node code and the frontend, ESLint strict,
    Prettier), `npm test` (all 60 tests) and `npm run frontend:build`.
  - `security`: `npm audit` (runtime dependencies at high, everything at critical) and
    [Slither](https://github.com/crytic/slither) gated by `scripts/slither-gate.ts`: the 33 reviewed findings
    (`docs/slither.txt`, keys in `docs/slither-baseline.json`) pass, any new one fails the build. The deployed
    contracts are verified byte-for-byte, so they are not edited just to silence a detector.
- `.github/workflows/codeql.yml`: GitHub CodeQL code scanning of the TypeScript and the workflows (PRs, `main`, weekly).
- `.github/workflows/deploy.yml` runs after CI passes on `main`: it builds the site with the public
  `deploy/deployment.bsc-testnet.json`, publishes it to Cloudflare Pages (project `darkstop`), then runs
  `scripts/live-smoke.ts` against the live site. Secrets: `CLOUDFLARE_API_TOKEN` (Pages: Edit only) and
  `CLOUDFLARE_ACCOUNT_ID`. It can also be run by hand (workflow_dispatch).
- `.github/workflows/weekly.yml` (Mondays, and by hand): live smoke test, a fresh install of the newest dependency
  versions `package.json` allows followed by the full build and tests, `npm audit`, and a
  [lychee](https://github.com/lycheeverse/lychee) dead-link check of the docs and the page.
- `.github/dependabot.yml`: weekly dependency and action update PRs, each of which has to pass CI.
- `scripts/live-smoke.ts` (read-only, no keys): the page and every JS/CSS/WASM chunk it can load,
  `deployment.json` equal to the committed deployment, code at every contract, the views the page reads on both
  public RPCs, 10k-block `eth_getLogs` and historical `eth_call` on the history RPC, and the Zama testnet relayer.
  Run it locally with `node --experimental-strip-types scripts/live-smoke.ts`.

## Keeper bot (`keeper/`)

- `keeper/src/keeper.ts`: `DarkstopKeeper.runEpoch()` reads the on-chain phase and resumes from it. It runs
  `startEpoch` (keeper role), then `processOrders(16)` until Revealing, waits for the public decryption of
  `unwrapRequestId` (retries with backoff; on a real network the coprocessor + KMS are asynchronous), then
  `settleEpoch(value, proof)` (tolerates a third party settling first), then `distribute(4)` until Idle.
  `loop()` polls, finishes any half-done epoch first, and starts a new one only when not paused, orders exist,
  `minEpochInterval` has passed, and its account is the keeper.
- `keeper/src/relayer.ts`: the public decryptor over `@zama-fhe/sdk` (`sdk.decryption.decryptPublicValues`).
  `ZAMA_RELAYER_API_KEY` is read from the environment only, sent as the `x-api-key` header, never logged. Per
  [Zama's SDK configuration guide](https://docs.zama.org/protocol/sdk/guides/configuration) the shared testnet
  relayer needs no key; the hosted mainnet relayer requires one.
- `keeper/src/main.ts`: the BSC testnet service (`npm run keeper:start`, env: `KEEPER_RPC_URL`,
  `KEEPER_PRIVATE_KEY`, `DARKSTOP_ADDRESS`, optional `ZAMA_RELAYER_API_KEY`, `KEEPER_INTERVAL_MS`).
- Tested on the local mock (`test/Keeper.test.ts`): a 20-order book → 2 process txs + 5 distribute txs, 3
  "not ready" decryption retries, resume after a stranger ran a page, a racing third-party settlement, start
  guards, a dead relayer giving up, and the hand-written ABI checked against the compiled artifact. It also runs
  against a real local node in `npm run e2e:local`, decrypting through the SDK-style adapter.

## Frontend (`frontend/`)

Static Vite app, no framework. `npm run frontend:build` → `frontend/dist`.

- **Wallet:** injected browser wallet, or (local node only) one of Hardhat's public dev accounts.
- **Shield:** approve + `wrap` WBNB → cWBNB, then `setOperator(Darkstop)`. A local-only faucet mints mock WBNB.
- **Place:** size, trigger and kind encrypted in one input bound to (Darkstop, user), then `placeOrder`.
- **What the chain sees (Observer / Owner view):** wallet-free, reads the whole open book from public storage
  (`activeOrderCount`, `activeOrderIdAt`, `getOrder`) and shows each order as a chain watcher sees it: owner and
  three ciphertext handles. Owner view swaps in plaintext only on your own orders, only after you decrypted them in
  this tab. The rule is a pure function (`observerRows` in `frontend/src/helpers.ts`) with tests.
- **My orders:** your open orders from the same on-chain active-order list; **Decrypt** user-decrypts remaining size,
  trigger and kind with a short-lived permit; **Cancel** (between epochs) returns the encrypted remainder.
- **Claim:** decrypt claimable proceeds, then `claim()` to your confidential cUSDT balance.
- **FHE backend:** on chain 31337 it uses `@fhevm/sdk` 0.14's cleartext client, the same library and stack the
  Hardhat plugin uses. `@zama-fhe/sdk` 3.9.2 bundles `@fhevm/sdk` 0.13.9, whose cleartext signer and gateway
  addresses do not match the plugin's 0.14 stack (input proofs fail with "not in the list of coprocessor
  signers"). On chain 97 it uses `@zama-fhe/sdk` (`bscTestnet` preset, `web()` relayer). Both sit behind one small
  `SdkLike` interface.
- **Verified locally:** `test/Frontend.test.ts` (in-process chain: shield, place, own-only decrypt, keeper epoch,
  claim, cancel), `npm run e2e:local` against a running node, and `scripts/ui-smoke.mjs` driving the built page in
  headless Chromium (connect, faucet, shield, place a take-profit, decrypt it, cancel, decrypt claimable: no page
  errors). Screenshot: `docs/frontend-local.png`. Against the live BSC testnet deployment (2026-12-22, headless
  Chromium at 390 px and 1280 px): epoch status, history and the observer view load with no console errors, and a
  mock wallet on another chain is switched to chain 97 after `wallet_addEthereumChain`. Placing an order through
  the browser relayer (`web()`) with a real wallet is not covered by an automated test.

## Testnet checklist (how the run above was done)

1. **Deployer wallet with test BNB** on BSC testnet (chain 97): `BSC_TESTNET_RPC_URL` and
   `BSC_TESTNET_PRIVATE_KEY` in the environment (Hardhat config variables). Never commit them (`.env` is ignored).
2. **Zama host contracts.** Nothing to configure: `ZamaBscConfig` already points to the addresses above.
3. **A quote token with a funded PancakeSwap V2 WBNB pool.** Done for the live run with our own `dUSD` and the
   dUSD/WBNB pair `0xf4AdeDcCc64b41C2FB867033286F103816819768` (see above).
4. **Deploy:** `DARKSTOP_KEEPER=… DARKSTOP_QUOTE_UNDERLYING=… npm run deploy:bscTestnet` runs a read-only
   preflight (chain id 97, router ↔ factory, feed description/decimals/freshness, pair + reserves, cQuote
   underlying). Only with `DARKSTOP_CONFIRM_DEPLOY=yes` does it deploy the wrapper(s) and Darkstop with
   k = 3, kJitter = 4, minOrderSize 0.1 WBNB, maxSellPerEpoch 5 WBNB, slippage 1%, maxOracleAge 4200 s,
   minEpochInterval 300 s.
5. **Keeper:** `npm run keeper:start` with the env above.
6. **Re-measure HCU page sizes and real gas** on testnet (the jitter adds one `randEuint32` + one `add` at
   `startEpoch` and makes the final gate an encrypted-encrypted `ge`; locally `processOrders(22)` still fits).
7. **Frontend:** the public addresses live in `deploy/deployment.bsc-testnet.json`; CI copies it to
   `frontend/public/deployment.json` and publishes the site (see "CI and deploys").
8. **Before mainnet:** an external audit, plus the remaining roadmap items in `THREAT_MODEL.md`.

## Static analysis

Slither 0.11.6 runs over `contracts/` (dependencies and mocks excluded) and reports 33 findings (31 before the k-jitter change; the 2 new ones are the same FHE-library reentrancy/unused-return classes), all triaged in
`docs/slither.txt`:

- Reentrancy flags on calls into the Zama FHE library and the trusted, immutable wrapper tokens. Every
  state-changing entry point is `nonReentrant`.
- Unused return values from `FHE.allow*`, which return the handle.
- `block.timestamp` comparisons in the oracle staleness check and epoch pacing, which are intended.

## License

BSD-3-Clause-Clear (Darkstop contracts), MIT (wrapper, mocks, interfaces).
