// Regression guards for the frontend fixes of 2026-12-22 (wrong network, empty/zero amounts, no wallet,
// proceeds unit, mobile tx links). Pure helpers only: no browser, no chain.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  addChainParams,
  ensureChain,
  fmtToken,
  isUnknownChainError,
  NO_WALLET_MESSAGE,
  parseAmount,
  quoteSymbol,
  type ChainWallet,
} from '../frontend/src/helpers.js';

/** Fake EIP-1193 wallet: starts on `start`, knows `known` chains, records every call. */
function fakeWallet(start: number, known: number[], opts: { reject?: boolean; ignoreSwitch?: boolean } = {}) {
  let current = start;
  const chains = new Set(known);
  const calls: string[] = [];
  const wallet: ChainWallet = {
    request: ({ method, params }) => {
      calls.push(method);
      const id = () => Number((params as [{ chainId: string }])[0].chainId);
      if (method === 'wallet_switchEthereumChain') {
        if (opts.reject) return Promise.reject(Object.assign(new Error('user rejected'), { code: 4001 }));
        if (!chains.has(id())) return Promise.reject(Object.assign(new Error('unknown chain'), { code: 4902 }));
        if (!opts.ignoreSwitch) current = id();
        return Promise.resolve(null);
      }
      if (method === 'wallet_addEthereumChain') {
        chains.add(id());
        current = id();
        return Promise.resolve(null);
      }
      if (method === 'eth_chainId') return Promise.resolve(`0x${current.toString(16)}`);
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  };
  return { wallet, calls, now: () => current };
}

void describe('Frontend helpers (regression guards)', () => {
  void it('adds BSC testnet when the wallet does not know chain 97, then lands on it', async () => {
    const w = fakeWallet(1, [1]);
    await ensureChain(w.wallet, 97);
    assert.deepEqual(w.calls, ['wallet_switchEthereumChain', 'wallet_addEthereumChain', 'eth_chainId']);
    assert.equal(w.now(), 97);
  });

  void it('switches without adding when the wallet already knows chain 97', async () => {
    const w = fakeWallet(56, [56, 97]);
    await ensureChain(w.wallet, 97);
    assert.deepEqual(w.calls, ['wallet_switchEthereumChain', 'eth_chainId']);
  });

  void it('refuses to connect on the wrong chain, and explains a rejected switch', async () => {
    await assert.rejects(
      ensureChain(fakeWallet(1, [1, 97], { ignoreSwitch: true }).wallet, 97),
      /wallet is on chain 1/,
    );
    await assert.rejects(ensureChain(fakeWallet(1, [1, 97], { reject: true }).wallet, 97), /network switch rejected/);
  });

  void it('recognises a wrapped 4902 and only adds BSC testnet', () => {
    assert.ok(isUnknownChainError({ code: 4902 }));
    assert.ok(isUnknownChainError({ code: -32603, data: { originalError: { code: 4902 } } }));
    assert.ok(!isUnknownChainError({ code: 4001 }));
    assert.ok(!isUnknownChainError(undefined));
    const p = addChainParams(97);
    assert.ok(p);
    assert.equal(p.chainId, '0x61');
    assert.equal(p.nativeCurrency.decimals, 18);
    assert.ok(p.rpcUrls.length >= 1 && p.rpcUrls.every((u) => u.startsWith('https://')));
    assert.equal(addChainParams(31337), undefined);
  });

  void it('rejects empty, zero, negative and malformed amounts with a readable error', () => {
    for (const bad of ['', '   ', '0', '0.0', '.0', '-1', 'abc', '1e3', '1,5', '0.0000001']) {
      assert.throws(() => parseAmount(bad, 6, 'size'), /enter a positive size/, `"${bad}" must be rejected`);
    }
    assert.equal(parseAmount(' 1.5 ', 6, 'size'), 1_500_000n);
    assert.equal(parseAmount('.5', 6, 'size'), 500_000n);
    assert.equal(parseAmount('2.', 6, 'size'), 2_000_000n);
    assert.equal(parseAmount('612.34', 8, 'trigger price'), 61_234_000_000n);
  });

  void it('tells a visitor without a wallet what to do instead of a generic error', () => {
    assert.match(NO_WALLET_MESSAGE, /no browser wallet found/);
    assert.match(NO_WALLET_MESSAGE, /demo order/);
  });

  void it('shows proceeds with the deployment quote unit (cdUSD on chain 97)', () => {
    assert.equal(quoteSymbol(97), 'cdUSD');
    assert.equal(quoteSymbol(31337), 'cUSDT');
    assert.equal(fmtToken(1_500_000n, quoteSymbol(97)), '1.5 cdUSD');
    assert.equal(fmtToken(0n, 'cWBNB'), '0 cWBNB');
  });

  void it('keeps epoch-history tx links on one line on mobile', () => {
    const css = readFileSync(new URL('../frontend/src/style.css', import.meta.url), 'utf8');
    assert.match(css, /#history a\.mono\s*\{[^}]*white-space:\s*nowrap/);
  });
});
