/**
 * Pure epoch-history logic (no DOM, no network), so the History table's rules are tested in node.
 *
 * - `foldEpochLog` turns Darkstop's epoch events into one row per epoch. `settleEpoch` emits EpochExecuted and then
 *   EpochRolledOver in the same tx when the k-gate passed but the swap failed or was refused; that row must keep
 *   saying "swap failed, refunded", not "below k".
 * - `findEpochStartBlock` binary-searches the first block where `epochId() >= id` using historical reads, so an epoch
 *   outside the fixed log-scan windows can still be located with a handful of calls.
 */
import { formatUnits } from 'viem';

export type EpochRow = { id: bigint; price?: bigint; size?: number; result?: string; tx?: string; final?: boolean };

export type EpochLog =
  | { eventName: 'EpochStarted'; args: { epochId?: bigint; price?: bigint; size?: number }; transactionHash: string }
  | {
      eventName: 'EpochExecuted';
      args: { epochId?: bigint; executed?: bigint; sold?: bigint; proceeds?: bigint; swapOk?: boolean };
      transactionHash: string;
    }
  | { eventName: 'EpochRolledOver'; args: { epochId?: bigint }; transactionHash: string };

const C_DEC = 6; // confidential token units

export function foldEpochLog(rows: Map<bigint, EpochRow>, l: EpochLog): void {
  const id = l.args.epochId;
  if (id === undefined) return;
  let r = rows.get(id);
  if (!r) {
    r = { id };
    rows.set(id, r);
  }
  if (l.eventName === 'EpochStarted') {
    r.price = l.args.price;
    r.size = l.args.size;
    r.tx ??= l.transactionHash;
  } else if (l.eventName === 'EpochExecuted') {
    const sold = l.args.sold ?? 0n;
    r.result =
      l.args.swapOk && sold > 0n
        ? `sold ${formatUnits(sold, C_DEC)} cWBNB`
        : `k reached (${formatUnits(l.args.executed ?? 0n, C_DEC)} cWBNB), swap failed, refunded`;
    r.tx = l.transactionHash;
    r.final = true;
  } else {
    // An EpochExecuted in the same settlement already says what happened; never overwrite it with "below k".
    if (!r.final) {
      r.result = 'below k, rolled over';
      r.tx = l.transactionHash;
    }
    r.final = true;
  }
}

/** Epoch ids 1..current that have no EpochStarted row yet, newest first, at most `limit`. */
export function missingEpochIds(rows: Map<bigint, EpochRow>, current: bigint, limit: number): bigint[] {
  const out: bigint[] = [];
  for (let id = current; id >= 1n && out.length < limit; id--) {
    if (rows.get(id)?.price === undefined) out.push(id);
  }
  return out;
}

/**
 * First block in [lo, hi] at which `epochIdAt(block) >= id`, or undefined if it never gets there.
 * epochId only ever increases, so this is a plain lower-bound binary search (~log2(hi - lo) reads).
 */
export async function findEpochStartBlock(
  epochIdAt: (block: bigint) => Promise<bigint>,
  id: bigint,
  lo: bigint,
  hi: bigint,
): Promise<bigint | undefined> {
  if (hi < lo || (await epochIdAt(hi)) < id) return undefined;
  while (lo < hi) {
    const mid = lo + (hi - lo) / 2n;
    if ((await epochIdAt(mid)) >= id) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}
