/**
 * Pure, DOM-free helpers used by the frontend. Kept separate so each one is unit-tested in
 * `test/FrontendHelpers.test.ts`: every bug fixed here has a test that fails if it comes back.
 */
import { formatUnits, parseUnits } from 'viem';

/** Minimal EIP-1193 surface ensureChain needs (lets tests pass a fake wallet). */
export type ChainWallet = { request: (args: { method: string; params?: unknown }) => Promise<unknown> };

export const BSC_TESTNET_ID = 97;

/** `wallet_addEthereumChain` params for BSC testnet. */
export function addChainParams(chainId: number) {
  if (chainId !== BSC_TESTNET_ID) return undefined;
  return {
    chainId: toHexChainId(chainId),
    chainName: 'BNB Smart Chain Testnet',
    nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
    rpcUrls: ['https://bsc-testnet-dataseed.bnbchain.org', 'https://bsc-testnet-rpc.publicnode.com'],
    blockExplorerUrls: ['https://testnet.bscscan.com'],
  };
}

export const toHexChainId = (id: number) => `0x${id.toString(16)}`;

/** True when a wallet error means "this chain is not added yet" (code 4902, sometimes wrapped by MetaMask mobile). */
export function isUnknownChainError(e: unknown) {
  const err = e as { code?: number; data?: { originalError?: { code?: number } } } | null | undefined;
  return err?.code === 4902 || err?.data?.originalError?.code === 4902;
}

/**
 * Switch the wallet to `chainId`, adding BSC testnet first when the wallet does not know it, then
 * re-read the wallet's chain and refuse to continue on any other chain.
 */
export async function ensureChain(eth: ChainWallet, chainId: number) {
  const hexId = toHexChainId(chainId);
  try {
    await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hexId }] });
  } catch (e) {
    const add = addChainParams(chainId);
    if (isUnknownChainError(e) && add) {
      await eth.request({ method: 'wallet_addEthereumChain', params: [add] });
    } else if ((e as { code?: number } | null)?.code === 4001)
      throw new Error(`network switch rejected; Darkstop runs on chain ${String(chainId)}`, { cause: e });
  }
  const now = Number(await eth.request({ method: 'eth_chainId' }));
  if (now !== chainId)
    throw new Error(`wallet is on chain ${String(now)}; switch it to chain ${String(chainId)} and connect again`);
}

/** Parse a strictly positive decimal amount, with a readable error instead of a viem one. */
export function parseAmount(raw: string, decimals: number, what: string) {
  const v = raw.trim();
  let n = 0n;
  try {
    n = parseUnits(v, decimals);
  } catch {
    /* falls through to the error below */
  }
  if (!/^\d*\.?\d+$|^\d+\.$/.test(v) || n <= 0n) throw new Error(`enter a positive ${what}`);
  return n;
}

export const NO_WALLET_MESSAGE =
  'no browser wallet found. Install MetaMask or another EVM wallet; the demo order above needs no wallet.';

/** Confidential quote token symbol shown in the UI: cdUSD on the BSC testnet deployment, cUSDT locally. */
export const quoteSymbol = (chainId: number) => (chainId === BSC_TESTNET_ID ? 'cdUSD' : 'cUSDT');

/** 6-decimal confidential-token amount with its unit, e.g. "1.5 cdUSD". The unit is never dropped. */
export const fmtToken = (v: bigint, symbol: string) => `${Number(formatUnits(v, 6)).toString()} ${symbol}`;

/* ------------------------------------------------------------------ Observer view */

export type SealedOrder = { id: bigint; owner: string; amount: string; trigger: string; isStop: string };
export type PlainOrder = { remaining: bigint; trigger: bigint; isStop: boolean };
export type View = 'observer' | 'owner';
export type ObserverRow = {
  id: bigint;
  owner: string;
  mine: boolean;
  /** What every chain watcher reads: three opaque ciphertext handles. */
  sealed: { size: string; trigger: string; kind: string };
  /** Only in the owner view, only for your own orders, only after you decrypted them in this tab. */
  plain?: { size: string; trigger: string; kind: string };
};

export const shortHex = (h: string, head = 10, tail = 4) =>
  h.length > head + tail + 1 ? `${h.slice(0, head)}…${h.slice(-tail)}` : h;

/**
 * Rows for the "Observer vs owner" table. In the observer view no plaintext is ever produced, even for your own
 * decrypted orders; in the owner view plaintext appears only on rows you own and have decrypted. Pure, so the
 * privacy boundary of the UI is unit-tested.
 */
export function observerRows(
  book: readonly SealedOrder[],
  me: string | undefined,
  decrypted: ReadonlyMap<bigint, PlainOrder>,
  view: View,
): ObserverRow[] {
  return book.map((o) => {
    const mine = me?.toLowerCase() === o.owner.toLowerCase();
    const row: ObserverRow = {
      id: o.id,
      owner: o.owner,
      mine,
      sealed: { size: shortHex(o.amount, 6), trigger: shortHex(o.trigger, 6), kind: shortHex(o.isStop, 6) },
    };
    const d = decrypted.get(o.id);
    if (view === 'owner' && mine && d)
      row.plain = {
        size: `${formatUnits(d.remaining, 6)} cWBNB`,
        trigger: `$${formatUnits(d.trigger, 8)}`,
        kind: d.isStop ? 'stop-loss' : 'take-profit',
      };
    return row;
  });
}

/** One-line summary of what a watcher can and cannot learn from the open book. */
export function observerSummary(book: readonly SealedOrder[]) {
  const owners = new Set(book.map((o) => o.owner.toLowerCase())).size;
  const n = book.length;
  return `${String(n)} open order${n === 1 ? '' : 's'} from ${String(owners)} address${owners === 1 ? '' : 'es'}. Visible: which address placed each order. Hidden: every size, trigger price and side (stop-loss or take-profit).`;
}
