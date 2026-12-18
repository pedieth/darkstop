/**
 * BSC testnet (chain 97) deployment of Darkstop. NOT RUN in this repo: nothing has been deployed.
 *
 *   BSC_TESTNET_RPC_URL=...  BSC_TESTNET_PRIVATE_KEY=...      (Hardhat config variables, read from the environment)
 *   DARKSTOP_KEEPER=0x...                                    keeper EOA (gas only, no decryption rights)
 *   DARKSTOP_QUOTE_UNDERLYING=0x...                          ERC-20 the batch is sold into (needs a WBNB pool)
 *   DARKSTOP_CQUOTE=0x...            optional: existing ERC-7984 wrapper of that token (e.g. Zama's cUSDCMock)
 *   DARKSTOP_CBASE=0x...             optional: existing ERC-7984 wrapper of WBNB (else one is deployed)
 *   DARKSTOP_CONFIRM_DEPLOY=yes      without this, the script only runs the read-only preflight and exits
 *
 *   npx hardhat run scripts/deploy-bsc-testnet.ts --network bscTestnet
 *
 * Every address below comes from an official source; see README "BSC testnet addresses".
 */
import { network } from 'hardhat';
import { getAddress, isAddress, parseAbi, type Address } from 'viem';

/** Chainlink BNB/USD proxy, BNB Chain Testnet (docs.chain.link price-feed addresses; 8 dec, 3600 s heartbeat). */
const CHAINLINK_BNB_USD = getAddress('0x2514895c72f50D8bd4B4F9b1110F0D6bD2c97526');
const CHAINLINK_HEARTBEAT = 3600;
/** PancakeSwap v2 router + factory, BSC Testnet (developer.pancakeswap.finance/contracts/v2/addresses). */
const PANCAKE_V2_ROUTER = getAddress('0xD99D1c33F9fC3444f8101754aBC46c52416550D1');
const PANCAKE_V2_FACTORY = getAddress('0x6725F303b657a9451d8BA641348b6761A6CC7a17');

const PARAMS = {
  minBatchOrders: 3,
  minOrderSize: 100_000n, // 0.1 WBNB (6-dec confidential units)
  maxSellPerEpoch: 5_000_000n, // 5 WBNB per swap; size to the pool's depth
  maxSlippageBps: 100,
  maxOracleAge: CHAINLINK_HEARTBEAT + 600,
  minEpochInterval: 300,
  maxActiveOrders: 64,
  kJitter: 4, // k_eff = 3 + U[0, 4)
};

function optAddress(name: string): Address | undefined {
  const v = process.env[name];
  if (v === undefined || v === '') return undefined;
  if (!isAddress(v)) throw new Error(`${name} is not an address`);
  return getAddress(v);
}

function needAddress(name: string): Address {
  const a = optAddress(name);
  if (a === undefined) throw new Error(`missing env ${name}`);
  return a;
}

const { viem } = await network.getOrCreate();
const pub = await viem.getPublicClient();
const chainId = await pub.getChainId();
if (chainId !== 97) throw new Error(`refusing to run on chain ${String(chainId)}: this script is for BSC testnet (97)`);

const keeper = needAddress('DARKSTOP_KEEPER');
const quoteUnderlying = needAddress('DARKSTOP_QUOTE_UNDERLYING');
const cQuoteExisting = optAddress('DARKSTOP_CQUOTE');
const cBaseExisting = optAddress('DARKSTOP_CBASE');

// ---------------------------------------------------------------- read-only preflight
const routerAbi = parseAbi(['function WETH() view returns (address)', 'function factory() view returns (address)']);
const wbnb = await pub.readContract({ address: PANCAKE_V2_ROUTER, abi: routerAbi, functionName: 'WETH' });
const factory = await pub.readContract({ address: PANCAKE_V2_ROUTER, abi: routerAbi, functionName: 'factory' });
if (getAddress(factory) !== PANCAKE_V2_FACTORY)
  throw new Error('router.factory() does not match the documented factory');

const feedAbi = parseAbi([
  'function decimals() view returns (uint8)',
  'function description() view returns (string)',
  'function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)',
]);
const [desc, dec, round, block] = await Promise.all([
  pub.readContract({ address: CHAINLINK_BNB_USD, abi: feedAbi, functionName: 'description' }),
  pub.readContract({ address: CHAINLINK_BNB_USD, abi: feedAbi, functionName: 'decimals' }),
  pub.readContract({ address: CHAINLINK_BNB_USD, abi: feedAbi, functionName: 'latestRoundData' }),
  pub.getBlock(),
]);
if (desc !== 'BNB / USD' || dec !== 8) throw new Error(`unexpected feed ${desc} / ${String(dec)} decimals`);
if (block.timestamp - round[3] > BigInt(PARAMS.maxOracleAge)) throw new Error('feed is stale: startEpoch would revert');

const pair = await pub.readContract({
  address: PANCAKE_V2_FACTORY,
  abi: parseAbi(['function getPair(address,address) view returns (address)']),
  functionName: 'getPair',
  args: [wbnb, quoteUnderlying],
});
if (BigInt(pair) === 0n) throw new Error(`no PancakeSwap v2 pair WBNB/${quoteUnderlying}: create and fund one first`);
const [r0, r1] = await pub.readContract({
  address: pair,
  abi: parseAbi(['function getReserves() view returns (uint112,uint112,uint32)']),
  functionName: 'getReserves',
});
if (r0 === 0n || r1 === 0n) throw new Error('pair has no liquidity');

if (cQuoteExisting) {
  const u = await pub.readContract({
    address: cQuoteExisting,
    abi: parseAbi(['function underlying() view returns (address)']),
    functionName: 'underlying',
  });
  if (getAddress(u) !== quoteUnderlying) throw new Error('DARKSTOP_CQUOTE does not wrap DARKSTOP_QUOTE_UNDERLYING');
}
console.log('preflight OK', { wbnb, pair, reserves: [r0, r1], feed: { desc, answer: round[1] }, keeper });

if (process.env.DARKSTOP_CONFIRM_DEPLOY !== 'yes') {
  console.log('dry run: set DARKSTOP_CONFIRM_DEPLOY=yes to deploy');
  process.exit(0);
}

// ---------------------------------------------------------------- deploy (sends transactions)
const symbol = await pub.readContract({
  address: quoteUnderlying,
  abi: parseAbi(['function symbol() view returns (string)']),
  functionName: 'symbol',
});
const cBase =
  cBaseExisting ??
  (await viem.deployContract('ConfidentialTokenWrapper', [wbnb, 'Confidential WBNB', 'cWBNB', ''])).address;
const cQuote =
  cQuoteExisting ??
  (await viem.deployContract('ConfidentialTokenWrapper', [quoteUnderlying, `Confidential ${symbol}`, `c${symbol}`, '']))
    .address;
const ds = await viem.deployContract('Darkstop', [cBase, cQuote, CHAINLINK_BNB_USD, PANCAKE_V2_ROUTER, keeper, PARAMS]);
console.log('deployed', { darkstop: ds.address, cBase, cQuote, oracle: CHAINLINK_BNB_USD, router: PANCAKE_V2_ROUTER });
