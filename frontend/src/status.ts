/**
 * Public, wallet-free views: the contract addresses (with BscScan links on chain 97) and the live epoch state.
 * Reads only public storage; nothing here touches ciphertexts.
 */
import { formatUnits, parseAbi, type Address, type PublicClient } from 'viem';
import type { Deployment } from './client.js';

type Dep = Deployment & { oracle?: Address; router?: Address };

const EXPLORER: Record<number, string> = { 97: 'https://testnet.bscscan.com' };
const PHASES = ['Idle (orders open)', 'Accumulating', 'Revealing', 'Distributing'];

const statusAbi = parseAbi([
  'function phase() view returns (uint8)',
  'function epochId() view returns (uint64)',
  'function epochPrice() view returns (uint64)',
  'function lastEpochStart() view returns (uint64)',
  'function epochSize() view returns (uint32)',
  'function settledExecuted() view returns (uint64)',
  'function settledProceeds() view returns (uint64)',
]);
const oracleAbi = parseAbi(['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)']);

function row(tbody: HTMLElement, k: string, v: string | Node) {
  const tr = document.createElement('tr');
  const a = document.createElement('td');
  a.textContent = k;
  a.className = 'muted';
  const b = document.createElement('td');
  if (typeof v === 'string') b.textContent = v;
  else b.append(v);
  tr.append(a, b);
  tbody.append(tr);
}

function addr(chainId: number, a: Address): Node {
  const base = EXPLORER[chainId];
  if (!base) {
    const c = document.createElement('code');
    c.textContent = a;
    return c;
  }
  const l = document.createElement('a');
  l.href = `${base}/address/${a}`;
  l.target = '_blank';
  l.rel = 'noopener';
  l.textContent = a;
  l.className = 'mono';
  return l;
}

export function renderContracts(tbody: HTMLElement, d: Dep, quoteSym: string) {
  tbody.innerHTML = '';
  const list: [string, Address | undefined][] = [
    ['Darkstop', d.darkstop],
    ['cWBNB (confidential)', d.cBase],
    [`${quoteSym} (confidential)`, d.cQuote],
    ['WBNB', d.base],
    [quoteSym.replace(/^c/, ''), d.quote],
    ['Price oracle (BNB/USD)', d.oracle],
    ['DEX router', d.router],
  ];
  for (const [k, a] of list) if (a) row(tbody, k, addr(d.chainId, a));
}

const fmtUsd = (v: bigint) => `$${Number(formatUnits(v, 8)).toFixed(2)}`;
const fmt6 = (v: bigint) => Number(formatUnits(v, 6)).toString();

export async function refreshEpoch(tbody: HTMLElement, client: PublicClient, d: Dep, quoteSym = 'cUSDT') {
  const read = <T>(functionName: string) =>
    client.readContract({ address: d.darkstop, abi: statusAbi, functionName: functionName as never }) as Promise<T>;
  const [phase, id, price, start, size, exec, proceeds] = await Promise.all([
    read<number>('phase'),
    read<bigint>('epochId'),
    read<bigint>('epochPrice'),
    read<bigint>('lastEpochStart'),
    read<number>('epochSize'),
    read<bigint>('settledExecuted'),
    read<bigint>('settledProceeds'),
  ]);
  let spot: bigint | undefined;
  if (d.oracle) {
    const r = await client
      .readContract({ address: d.oracle, abi: oracleAbi, functionName: 'latestRoundData' })
      .catch(() => undefined);
    if (r) spot = r[1];
  }
  tbody.innerHTML = '';
  row(tbody, 'Phase', PHASES[phase] ?? String(phase));
  row(tbody, 'Epochs run', id.toString());
  if (spot !== undefined) row(tbody, 'BNB/USD now (Chainlink)', fmtUsd(spot));
  if (start > 0n) row(tbody, 'Last epoch started', new Date(Number(start) * 1000).toLocaleString());
  if (price > 0n) row(tbody, 'Last epoch price', fmtUsd(price));
  if (phase !== 0) row(tbody, 'Orders in this epoch', String(size));
  row(tbody, 'Last revealed aggregate sold', `${fmt6(exec)} cWBNB`);
  row(tbody, 'Last epoch proceeds', `${fmt6(proceeds)} ${quoteSym}`);
  row(tbody, 'Updated', new Date().toLocaleTimeString());
}
