// Regression guards for the live epoch-history table (2026-12-28 fixes):
// 1. epoch #1 on BSC testnet passed the k-gate (aggregate 10000) but its swap failed; settleEpoch emitted
//    EpochExecuted then EpochRolledOver in one tx and the table wrongly showed "below k, rolled over".
// 2. epochs outside the two fixed log-scan windows were never shown; they are now located by binary search.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { findEpochStartBlock, foldEpochLog, missingEpochIds, type EpochRow } from '../frontend/src/epochs.js';

const TX1 = '0x35319e1567d181637e26f34632740e2ec9a63fd592fbc210625966aba2d4feac';

void describe('Epoch history', () => {
  void it('keeps "swap failed, refunded" when EpochRolledOver follows EpochExecuted in the same settlement', () => {
    const rows = new Map<bigint, EpochRow>();
    foldEpochLog(rows, {
      eventName: 'EpochStarted',
      args: { epochId: 1n, price: 44003293399n, size: 2 },
      transactionHash: '0xstart',
    });
    foldEpochLog(rows, {
      eventName: 'EpochExecuted',
      args: { epochId: 1n, executed: 10000n, sold: 0n, proceeds: 0n, swapOk: false },
      transactionHash: TX1,
    });
    foldEpochLog(rows, { eventName: 'EpochRolledOver', args: { epochId: 1n }, transactionHash: TX1 });
    const r = rows.get(1n);
    assert.ok(r);
    assert.equal(r.result, 'k reached (0.01 cWBNB), swap failed, refunded');
    assert.doesNotMatch(r.result, /below k/);
    assert.equal(r.tx, TX1);
    assert.equal(r.size, 2);
  });

  void it('labels a plain rollover as below k and a good swap as sold, in any replay order', () => {
    const rows = new Map<bigint, EpochRow>();
    foldEpochLog(rows, { eventName: 'EpochRolledOver', args: { epochId: 3n }, transactionHash: '0xr' });
    assert.equal(rows.get(3n)?.result, 'below k, rolled over');
    const sold = {
      eventName: 'EpochExecuted',
      args: { epochId: 2n, executed: 10000n, sold: 10000n, proceeds: 4198164n, swapOk: true },
      transactionHash: '0xs',
    } as const;
    foldEpochLog(rows, sold);
    foldEpochLog(rows, sold); // overlapping scan windows replay logs: folding is idempotent
    assert.equal(rows.get(2n)?.result, 'sold 0.01 cWBNB');
  });

  void it('lists epochs without a start row, newest first and capped', () => {
    const rows = new Map<bigint, EpochRow>([
      [1n, { id: 1n, price: 1n }],
      [4n, { id: 4n, price: 1n }],
      [5n, { id: 5n, result: 'below k, rolled over' }],
    ]);
    assert.deepEqual(missingEpochIds(rows, 6n, 10), [6n, 5n, 3n, 2n]);
    assert.deepEqual(missingEpochIds(rows, 6n, 2), [6n, 5n]);
    assert.deepEqual(missingEpochIds(new Map(), 0n, 6), []);
  });

  void it('binary-searches the first block where epochId reaches an id, in few reads', async () => {
    const starts = [149037723n, 150500000n, 151000001n]; // epoch 1..3 start blocks (strictly increasing)
    let reads = 0;
    const at = (b: bigint) => {
      reads++;
      return Promise.resolve(BigInt(starts.filter((s) => s <= b).length));
    };
    assert.equal(await findEpochStartBlock(at, 2n, 149014974n, 151144063n), 150500000n);
    assert.ok(reads <= 24, `took ${String(reads)} reads`);
    assert.equal(await findEpochStartBlock(at, 1n, 149014974n, 151144063n), 149037723n);
    assert.equal(await findEpochStartBlock(at, 3n, 149014974n, 151000001n), 151000001n);
    assert.equal(await findEpochStartBlock(at, 4n, 149014974n, 151144063n), undefined);
    assert.equal(await findEpochStartBlock(at, 1n, 10n, 5n), undefined);
  });
});
