/**
 * Public epoch history from Darkstop's own events, with explorer links. Public BSC RPCs refuse or cap eth_getLogs,
 * so this asks an RPC that allows 10k-block ranges and only scans the deployment window plus the most recent blocks.
 */
import { createPublicClient, formatUnits, http, parseAbiItem, type Address, type Chain } from 'viem';

const LOGS_RPC: Record<number, string> = { 97: 'https://bsc-testnet-rpc.publicnode.com' };
const EXPLORER: Record<number, string> = { 97: 'https://testnet.bscscan.com' };
const SPAN = 9_999n;
const RECENT_CHUNKS = 40n; // ~400k blocks back from the tip

const started = parseAbiItem('event EpochStarted(uint64 indexed epochId, uint64 price, uint32 size)');
const executed = parseAbiItem(
  'event EpochExecuted(uint64 indexed epochId, uint64 executed, uint64 sold, uint64 proceeds, bool swapOk)',
);
const rolled = parseAbiItem('event EpochRolledOver(uint64 indexed epochId)');

type Row = { id: bigint; price?: bigint; size?: number; result?: string; tx?: string };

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

  const rows = new Map<bigint, Row>();
  const get = (id: bigint): Row => {
    let r = rows.get(id);
    if (!r) {
      r = { id };
      rows.set(id, r);
    }
    return r;
  };
  for (let i = 0; i < ranges.length; i += 4) {
    await Promise.all(
      ranges.slice(i, i + 4).map(async ([a, b]) => {
        const logs = await c.getLogs({
          address: darkstop,
          events: [started, executed, rolled],
          fromBlock: a,
          toBlock: b,
        });
        for (const l of logs) {
          const id = l.args.epochId;
          if (id === undefined) continue;
          const r = get(id);
          if (l.eventName === 'EpochStarted') {
            r.price = l.args.price;
            r.size = l.args.size;
            r.tx ??= l.transactionHash;
          } else if (l.eventName === 'EpochExecuted') {
            r.result = `sold ${formatUnits(l.args.sold ?? 0n, 6)} cWBNB${l.args.swapOk ? '' : ' (swap failed, refunded)'}`;
            r.tx = l.transactionHash;
          } else {
            r.result = 'below k, rolled over';
            r.tx = l.transactionHash;
          }
        }
      }),
    );
  }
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
