import { network } from 'hardhat';
import { parseEventLogs, type Abi, type Address, type Hex, type Log } from 'viem';

export const PRICE_DEC = 8n;
export const TOKEN = 1_000_000n; // 1 whole token in confidential (6-decimal) units
export const RATE = 10n ** 12n; // 18-decimal ERC-20 -> 6-decimal ERC-7984 wrapper rate
export const px = (usd: number | bigint) => BigInt(usd) * 10n ** PRICE_DEC;
export const MAX_U64 = 2n ** 64n - 1n;

export type Params = {
  minBatchOrders: number;
  minOrderSize: bigint;
  maxSellPerEpoch: bigint;
  maxSlippageBps: number;
  maxOracleAge: number;
  minEpochInterval: number;
  maxActiveOrders: number;
  kJitter: number;
};

export const defaultParams: Params = {
  minBatchOrders: 2,
  minOrderSize: TOKEN, // 1 token
  maxSellPerEpoch: 0n,
  maxSlippageBps: 100,
  maxOracleAge: 3600,
  minEpochInterval: 0,
  maxActiveOrders: 64,
  kJitter: 0,
};

const FAR_FUTURE = 2n ** 47n;

/** Fresh chain + full deployment. Each call gets its own network so addresses are reproducible. */
export async function setup(overrides: Partial<Params> = {}, startPrice = 600) {
  const connection = await network.create();
  const { viem, fhevm } = connection;
  const wallets = await viem.getWalletClients();
  const [deployer, keeper, alice, bob, carol, dave, eve, mallory] = wallets;
  const publicClient = await viem.getPublicClient();
  const testClient = await viem.getTestClient();

  const base = await viem.deployContract('MockERC20', ['Wrapped BNB', 'WBNB', 18]);
  const quote = await viem.deployContract('MockERC20', ['Tether USD', 'USDT', 18]);
  const cBase = await viem.deployContract('ConfidentialTokenWrapper', [base.address, 'Confidential WBNB', 'cWBNB', '']);
  const cQuote = await viem.deployContract('ConfidentialTokenWrapper', [
    quote.address,
    'Confidential USDT',
    'cUSDT',
    '',
  ]);
  const oracle = await viem.deployContract('MockAggregator', [8, px(startPrice)]);
  const router = await viem.deployContract('MockPancakeRouter');
  await router.write.setPrice([px(startPrice)]);
  await quote.write.mint([router.address, 10n ** 40n]);

  const params = { ...defaultParams, ...overrides };
  const ds = await viem.deployContract('Darkstop', [
    cBase.address,
    cQuote.address,
    oracle.address,
    router.address,
    keeper.account.address,
    params,
  ]);

  type W = (typeof wallets)[number];

  async function wait(hash: Hex) {
    return publicClient.waitForTransactionReceipt({ hash });
  }

  /** Mint underlying, wrap into cBase, and authorize Darkstop as operator. `amount` in 6-dec units. */
  async function fund(user: W, amount: bigint) {
    await base.write.mint([user.account.address, amount * RATE]);
    await base.write.approve([cBase.address, amount * RATE], { account: user.account });
    await cBase.write.wrap([user.account.address, amount * RATE], { account: user.account });
    await cBase.write.setOperator([ds.address, Number(FAR_FUTURE)], { account: user.account });
  }

  async function place(user: W, amount: bigint, trigger: bigint, isStop: boolean) {
    const enc = await fhevm.client.encryptValues({
      values: [
        { type: 'euint64', value: amount },
        { type: 'euint64', value: trigger },
        { type: 'ebool', value: isStop },
      ],
      contractAddress: ds.address,
      userAddress: user.account.address,
    });
    const h = enc.encryptedValues.map((v) => handleHex(v));
    const r = await wait(await ds.write.placeOrder([h[0], h[1], h[2], enc.inputProof], { account: user.account }));
    const ev = parseEventLogs({ abi: ds.abi, logs: r.logs, eventName: 'OrderPlaced' });
    return ev[0].args.orderId;
  }

  async function decrypt(handle: Hex, contract: Address, user: W) {
    return fhevm.helpers.decryptUint64({
      euint64: handle,
      contractAddress: contract,
      userAddress: user.account.address,
    });
  }

  async function orderAmount(id: bigint, user: W) {
    const o = await ds.read.getOrder([id]);
    return decrypt(o[2], ds.address, user);
  }

  async function claimable(user: W) {
    const h = await ds.read.claimableOf([user.account.address]);
    if (BigInt(h) === 0n) return 0n;
    return decrypt(h, ds.address, user);
  }

  async function cBaseBalance(user: Address, as: W) {
    const h = await cBase.read.confidentialBalanceOf([user]);
    if (BigInt(h) === 0n) return 0n;
    return fhevm.helpers.decryptUint64({ euint64: h, contractAddress: cBase.address, userAddress: as.account.address });
  }

  async function cQuoteBalance(user: W) {
    const h = await cQuote.read.confidentialBalanceOf([user.account.address]);
    if (BigInt(h) === 0n) return 0n;
    return decrypt(h, cQuote.address, user);
  }

  /** Test-only god view (bypasses ACL) — used for solvency checks, never by the protocol. */
  async function godRead(handle: Hex) {
    if (BigInt(handle) === 0n) return 0n;
    return fhevm.cleartextDb.readUint64({ euint64: handle });
  }

  /** Test-only god view of a euint32 (e.g. the epoch's jittered threshold). */
  async function godRead32(handle: Hex) {
    return fhevm.cleartextDb.readUint32({ euint32: handle });
  }

  const receiptsAbi = [...ds.abi, ...cBase.abi, ...router.abi, ...base.abi] as Abi;

  /** Run one full epoch at `price`. Returns the single publicly revealed value and all receipts. */
  async function runEpoch(price: number | bigint, opts: { page?: number; dexPrice?: bigint } = {}) {
    const p = typeof price === 'bigint' ? price : px(price);
    await oracle.write.setAnswer([p]);
    await router.write.setPrice([opts.dexPrice ?? p]);
    const receipts = [];
    receipts.push(await wait(await ds.write.startEpoch({ account: keeper.account })));
    const page = opts.page ?? 100;
    while ((await ds.read.phase()) === 1) {
      receipts.push(await wait(await ds.write.processOrders([page])));
    }
    const reqId = await ds.read.unwrapRequestId();
    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicUint64WithSignatures({
      euint64: reqId,
    });
    receipts.push(await wait(await ds.write.settleEpoch([clearValue, checkSignaturesArgs.decryptionProof])));
    while ((await ds.read.phase()) === 3) {
      receipts.push(await wait(await ds.write.distribute([page])));
    }
    return { executed: clearValue, receipts, reqId };
  }

  function events(receipt: { logs: Log[] }) {
    return parseEventLogs({ abi: receiptsAbi, logs: receipt.logs });
  }

  return {
    connection,
    viem,
    fhevm,
    publicClient,
    testClient,
    deployer,
    keeper,
    alice,
    bob,
    carol,
    dave,
    eve,
    mallory,
    base,
    quote,
    cBase,
    cQuote,
    oracle,
    router,
    ds,
    params,
    wait,
    fund,
    place,
    decrypt,
    orderAmount,
    claimable,
    cBaseBalance,
    cQuoteBalance,
    godRead,
    godRead32,
    runEpoch,
    events,
  };
}

export function handleHex(v: unknown): Hex {
  if (typeof v === 'string') return v as Hex;
  if (v && typeof v === 'object' && 'bytes32Hex' in v) return (v as { bytes32Hex: Hex }).bytes32Hex;
  if (v instanceof Uint8Array) return ('0x' + Buffer.from(v).toString('hex')) as Hex;
  throw new Error('unknown handle shape');
}
