/**
 * Framework-free Darkstop client used by the static frontend (and by scripts/frontend-e2e.ts, which drives the
 * exact same code headlessly against a local Hardhat node). Encryption and user decryption go through the Zama
 * SDK (`@zama-fhe/sdk`): `cleartext()` relayer on the local node, `web()` + the hosted relayer on BSC testnet.
 */
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';

import { darkstopAbi } from '../../keeper/src/abi.js';

export const erc20Abi = [
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 's', type: 'address' },
      { name: 'a', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'a', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint8' }] },
  { type: 'function', name: 'symbol', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'string' }] },
] as const;

/** Local MockERC20 only: open mint, used as a dev faucet. */
export const mockMintAbi = [
  {
    type: 'function',
    name: 'mint',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'a', type: 'uint256' },
    ],
    outputs: [],
  },
] as const;

export const wrapperAbi = [
  {
    type: 'function',
    name: 'wrap',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bytes32' }],
  },
  {
    type: 'function',
    name: 'setOperator',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'operator', type: 'address' },
      { name: 'until', type: 'uint48' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'isOperator',
    stateMutability: 'view',
    inputs: [
      { name: 'holder', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'confidentialBalanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'a', type: 'address' }],
    outputs: [{ name: '', type: 'bytes32' }],
  },
  { type: 'function', name: 'rate', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint256' }] },
  {
    type: 'function',
    name: 'underlying',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'address' }],
  },
] as const;

export type Deployment = {
  chainId: number;
  darkstop: Address;
  cBase: Address;
  cQuote: Address;
  base: Address;
  quote: Address;
};

/** What the client needs from `ZamaSDK`. */
export interface SdkLike {
  encrypt(p: {
    values: readonly ({ type: 'euint64'; value: bigint } | { type: 'ebool'; value: boolean })[];
    contractAddress: Address;
    userAddress: Address;
  }): Promise<{ encryptedValues: readonly Hex[]; inputProof: Hex }>;
  decryption: {
    decryptValues(i: { encryptedValue: Hex; contractAddress: Address }[]): Promise<Record<string, unknown>>;
  };
}

export type MyOrder = { id: bigint; active: boolean; amount: Hex; trigger: Hex; isStop: Hex };
export type DecryptedOrder = { id: bigint; remaining: bigint; trigger: bigint; isStop: boolean };

const ZERO = /^0x0*$/;
const FAR_FUTURE = 2 ** 47; // uint48 operator expiry

function toBig(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(v);
  throw new Error('decryption returned no integer');
}

function pick(rec: Record<string, unknown>, h: Hex): unknown {
  const k = Object.keys(rec).find((x) => x.toLowerCase() === h.toLowerCase());
  return k === undefined ? undefined : rec[k];
}

export type BookOrder = { id: bigint; owner: Address; amount: Hex; trigger: Hex; isStop: Hex };

/**
 * Every open order exactly as any observer can read it from public storage: id, owner and three ciphertext
 * handles. Wallet-free. Walks the on-chain active-order list instead of scanning OrderPlaced logs: public BSC RPCs
 * reject or cap eth_getLogs ranges, and only active orders matter. The list is bounded by params.maxActiveOrders.
 */
export async function readBook(publicClient: PublicClient, at: Address): Promise<BookOrder[]> {
  const n = await publicClient.readContract({ address: at, abi: darkstopAbi, functionName: 'activeOrderCount' });
  const ids = await Promise.all(
    Array.from({ length: Number(n) }, (_, i) =>
      publicClient.readContract({ address: at, abi: darkstopAbi, functionName: 'activeOrderIdAt', args: [BigInt(i)] }),
    ),
  );
  const rows = await Promise.all(
    ids.map((id) => publicClient.readContract({ address: at, abi: darkstopAbi, functionName: 'getOrder', args: [id] })),
  );
  const out: BookOrder[] = [];
  rows.forEach(([owner, active, amount, trigger, isStop], i) => {
    if (active) out.push({ id: ids[i], owner, amount, trigger, isStop });
  });
  out.sort((a, b) => (a.id < b.id ? -1 : 1));
  return out;
}

export function createDarkstopClient(o: {
  sdk: SdkLike;
  publicClient: PublicClient;
  walletClient: WalletClient<Transport, Chain | undefined, Account>;
  deployment: Deployment;
}) {
  const { sdk, publicClient, walletClient, deployment: d } = o;
  const me = walletClient.account.address;

  async function send(address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) {
    const { request } = await publicClient.simulateContract({
      address,
      abi: abi as never,
      functionName: functionName,
      args: args,
      account: walletClient.account,
    });
    const hash = await walletClient.writeContract(request as never);
    const rc = await publicClient.waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new Error(`${functionName} reverted`);
    return rc;
  }

  async function decryptMany(items: { h: Hex; contract: Address }[]) {
    const live = items.filter((i) => !ZERO.test(i.h));
    const rec = live.length
      ? await sdk.decryption.decryptValues(live.map((i) => ({ encryptedValue: i.h, contractAddress: i.contract })))
      : {};
    return items.map((i) => (ZERO.test(i.h) ? 0n : pick(rec, i.h)));
  }

  return {
    address: me,

    /** BSC testnet: wrap native tBNB into WBNB (WBNB.deposit, payable). */
    async wrapNative(wei: bigint) {
      const { request } = await publicClient.simulateContract({
        address: d.base,
        abi: [{ type: 'function', name: 'deposit', stateMutability: 'payable', inputs: [], outputs: [] }] as never,
        functionName: 'deposit' as never,
        value: wei,
        account: walletClient.account,
      } as never);
      const hash = await walletClient.writeContract(request as never);
      const rc = await publicClient.waitForTransactionReceipt({ hash });
      if (rc.status !== 'success') throw new Error('deposit reverted');
      return rc;
    },

    /** Local node only: mint mock WBNB to yourself. */
    async faucet(rawAmount: bigint) {
      return send(d.base, mockMintAbi, 'mint', [me, rawAmount]);
    },

    async publicBalances() {
      const [base, quote] = await Promise.all([
        publicClient.readContract({ address: d.base, abi: erc20Abi, functionName: 'balanceOf', args: [me] }),
        publicClient.readContract({ address: d.quote, abi: erc20Abi, functionName: 'balanceOf', args: [me] }),
      ]);
      return { base, quote };
    },

    /** Shield: wrap underlying WBNB (18 dec) into cWBNB (6 dec) and authorize Darkstop as operator. */
    async shield(rawAmount: bigint) {
      await send(d.base, erc20Abi, 'approve', [d.cBase, rawAmount]);
      await send(d.cBase, wrapperAbi, 'wrap', [me, rawAmount]);
      const isOp = await publicClient.readContract({
        address: d.cBase,
        abi: wrapperAbi,
        functionName: 'isOperator',
        args: [me, d.darkstop],
      });
      if (!isOp) await send(d.cBase, wrapperAbi, 'setOperator', [d.darkstop, FAR_FUTURE]);
    },

    /**
     * Place an encrypted order. size: cBase units (6 dec). trigger: oracle units (8 dec). isStop: true = stop-loss
     * (sell when price <= trigger), false = take-profit (sell when price >= trigger). All three are encrypted
     * client-side in one input bound to (Darkstop, you).
     */
    async placeOrder(size: bigint, trigger: bigint, isStop: boolean): Promise<bigint> {
      const enc = await sdk.encrypt({
        values: [
          { type: 'euint64', value: size },
          { type: 'euint64', value: trigger },
          { type: 'ebool', value: isStop },
        ],
        contractAddress: d.darkstop,
        userAddress: me,
      });
      const [a, t, s] = enc.encryptedValues;
      const rc = await send(d.darkstop, darkstopAbi, 'placeOrder', [a, t, s, enc.inputProof]);
      const placed = rc.logs.find((l) => l.address.toLowerCase() === d.darkstop.toLowerCase() && l.topics.length === 3);
      if (!placed?.topics[1]) throw new Error('OrderPlaced not found');
      return BigInt(placed.topics[1]);
    },

    /** Your orders that are still open (cancelled ones are deleted on-chain). */
    async myOrders(): Promise<MyOrder[]> {
      const book = await readBook(publicClient, d.darkstop);
      return book
        .filter((b) => b.owner.toLowerCase() === me.toLowerCase())
        .map(({ id, amount, trigger, isStop }) => ({ id, active: true, amount, trigger, isStop }));
    },

    /** User decryption (needs your signature on a permit the first time). Only you can do this. */
    async decryptOrder(order: MyOrder): Promise<DecryptedOrder> {
      const [remaining, trigger, isStop] = await decryptMany([
        { h: order.amount, contract: d.darkstop },
        { h: order.trigger, contract: d.darkstop },
        { h: order.isStop, contract: d.darkstop },
      ]);
      return { id: order.id, remaining: toBig(remaining), trigger: toBig(trigger), isStop: Boolean(isStop) };
    },

    async claimable(): Promise<bigint> {
      const h = await publicClient.readContract({
        address: d.darkstop,
        abi: darkstopAbi,
        functionName: 'claimableOf',
        args: [me],
      });
      return toBig((await decryptMany([{ h, contract: d.darkstop }]))[0]);
    },

    async confidentialBalances() {
      const [hb, hq] = await Promise.all([
        publicClient.readContract({
          address: d.cBase,
          abi: wrapperAbi,
          functionName: 'confidentialBalanceOf',
          args: [me],
        }),
        publicClient.readContract({
          address: d.cQuote,
          abi: wrapperAbi,
          functionName: 'confidentialBalanceOf',
          args: [me],
        }),
      ]);
      const [b, q] = await decryptMany([
        { h: hb, contract: d.cBase },
        { h: hq, contract: d.cQuote },
      ]);
      return { cBase: toBig(b), cQuote: toBig(q) };
    },

    async cancel(id: bigint) {
      return send(d.darkstop, darkstopAbi, 'cancelOrder', [id]);
    },

    async claim() {
      return send(d.darkstop, darkstopAbi, 'claim');
    },

    async phase() {
      return publicClient.readContract({ address: d.darkstop, abi: darkstopAbi, functionName: 'phase' });
    },
  };
}

export type DarkstopClient = ReturnType<typeof createDarkstopClient>;
