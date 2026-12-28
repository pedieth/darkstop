/**
 * Public epoch history from Darkstop's own events, with explorer links. Public BSC RPCs refuse or cap eth_getLogs,
 * so this asks an RPC that allows 10k-block ranges and scans the deployment window plus the most recent blocks.
 * Epochs that fall between those windows are located by binary-searching `epochId()` at past blocks (the same RPC
 * serves historical reads), then only their own blocks are scanned.
 */
import { createPublicClient, formatUnits, http, parseAbi, parseAbiItem, type Address, type Chain } from 'viem';
import { findEpochStartBlock, foldEpochLog, missingEpochIds, type EpochRow } from './epochs.js';

const LOGS_RPC: Record<number, string> = { 97: 'https://bsc-testnet-rpc.publicnode.com' };
const EXPLORER: Record<number, string> = { 97: 'https://testnet.bscscan.com' };
const SPAN = 9_999n;
const RECENT_CHUNKS = 40n; // ~400k blocks back from the tip

const started = parseAbiItem('event EpochStarted(uint64 indexed epochId, uint64 price, uint32 size)');
const executed = parseAbiItem(
  'event EpochExecuted(uint64 indexed epochId, uint64 executed, uint64 sold, uint64 proceeds, bool swapOk)',
);
const rolled = parseAbiItem('event EpochRolledOver(uint64 indexed epochId)');
const epochIdAbi = parseAbi(['function epochId() view returns (uint64)']);
const MAX_LOCATE = 6; // older epochs outside the scan windows to locate per page load

export async function renderHistory(
  tbody: HTMLElement,
  chain: Chain,
  chainId: number,
  darkstop: Address,
  fromBlock: bigint | undefined,
) {
  const url = LOGS_RPC[chainId];
  if (!url || fromBlock === undefined) {
    tbody.innerHTML = '<tr><td class="muted" colspan="5">History is shown on BSC testnet.</td></tr>';
    return;
  }
  const c = createPublicClient({ chain, transport: http(url) });
  const tip = await c.getBlockNumber();
  const ranges: [bigint, bigint][] = [];
  const push = (a: bigint) => {
    const b = a + SPAN > tip ? tip : a + SPAN;
    if (a <= tip && !ranges.some(([x]) => x === a)) ranges.push([a, b]);
  };
  const recentStart = tip > SPAN * RECENT_CHUNKS ? tip - SPAN * RECENT_CHUNKS : 0n;
  for (let a = fromBlock; a < fromBlock + SPAN * 3n; a += SPAN + 1n) push(a);
  for (let a = recentStart > fromBlock ? recentStart : fromBlock + SPAN * 3n; a <= tip; a += SPAN + 1n) push(a);

  const rows = new Map<bigint, EpochRow>();
  const scan = async (list: [bigint, bigint][]) => {
    for (let i = 0; i < list.length; i += 4) {
      await Promise.all(
        list.slice(i, i + 4).map(async ([a, b]) => {
          const logs = await c.getLogs({
            address: darkstop,
            events: [started, executed, rolled],
            fromBlock: a,
            toBlock: b,
          });
          for (const l of logs) foldEpochLog(rows, l);
        }),
      );
    }
  };
  await scan(ranges);
  draw(tbody, rows, chainId);

  // Epochs that happened between the two windows: find each one's start block, then scan just after it.
  const current = await c.readContract({ address: darkstop, abi: epochIdAbi, functionName: 'epochId' });
  const missing = missingEpochIds(rows, current, MAX_LOCATE);
  if (!missing.length) return;
  const at = (blockNumber: bigint) =>
    c.readContract({ address: darkstop, abi: epochIdAbi, functionName: 'epochId', blockNumber });
  let hi = tip;
  const extra: [bigint, bigint][] = [];
  for (const id of missing) {
    const start = await findEpochStartBlock(at, id, fromBlock, hi);
    if (start === undefined) continue;
    hi = start;
    for (let a = start; a <= tip && a < start + SPAN * 3n; a += SPAN + 1n) {
      extra.push([a, a + SPAN > tip ? tip : a + SPAN]);
    }
  }
  await scan(extra);
  draw(tbody, rows, chainId);
}

function draw(tbody: HTMLElement, rows: Map<bigint, EpochRow>, chainId: number) {
  const list = [...rows.values()].sort((x, y) => (x.id < y.id ? 1 : -1));
  tbody.innerHTML = '';
  if (!list.length) {
    tbody.innerHTML = '<tr><td class="muted" colspan="5">No epochs yet.</td></tr>';
    return;
  }
  for (const r of list) {
    const tr = document.createElement('tr');
    const cell = (t: string) => {
      const td = document.createElement('td');
      td.textContent = t;
      tr.append(td);
    };
    cell(`#${r.id.toString()}`);
    cell(r.price !== undefined ? `$${Number(formatUnits(r.price, 8)).toFixed(2)}` : '');
    cell(r.size !== undefined ? String(r.size) : '');
    cell(r.result ?? 'in progress');
    const td = document.createElement('td');
    if (r.tx) {
      const a = document.createElement('a');
      a.href = `${EXPLORER[chainId] ?? ''}/tx/${r.tx}`;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = `${r.tx.slice(0, 8)}…`;
      a.className = 'mono';
      td.append(a);
    }
    tr.append(td);
    tbody.append(tr);
  }
}
