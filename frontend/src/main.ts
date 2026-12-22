import {
  createPublicClient,
  createWalletClient,
  custom,
  formatUnits,
  http,
  parseUnits,
  type Chain,
  type EIP1193Provider,
  fallback,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { renderContracts, refreshEpoch } from './status.js';
import { renderHistory } from './history.js';
import { bscTestnet, hardhat } from 'viem/chains';

import { createDarkstopClient, type DarkstopClient, type Deployment } from './client.js';
import { makeSdk } from './sdk.js';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed DOM lookup helper
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const log = (m: string) => {
  $('log').textContent = `${new Date().toLocaleTimeString()}  ${m}\n` + $('log').textContent;
};

const BASE_DEC = 18; // WBNB
const C_DEC = 6; // confidential token units
// viem's default BSC testnet RPC is unreliable; these two answer with CORS enabled.
const rpc = () =>
  dep.chainId === 31337
    ? http('http://127.0.0.1:8545')
    : fallback([http('https://bsc-testnet-dataseed.bnbchain.org'), http('https://bsc-testnet-rpc.publicnode.com')]);
const PRICE_DEC = 8; // Chainlink-style oracle
let QSYM = 'cUSDT'; // confidential quote token symbol; cdUSD on BSC testnet
// Hardhat's PUBLIC dev mnemonic. Only offered when the deployment is the local node (chain 31337).
const DEV_MNEMONIC = 'test test test test test test test test test test test junk';

let dep: Deployment;
let chain: Chain;
let app: DarkstopClient | undefined;
// Decrypted values stay in memory only (never persisted), so a re-render does not throw them away.
const decrypted = new Map<bigint, { remaining: bigint; trigger: bigint; isStop: boolean }>();

async function busy<T>(btn: HTMLButtonElement, f: () => Promise<T>) {
  btn.disabled = true;
  try {
    return await f();
  } catch (e) {
    log(`error: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    return undefined;
  } finally {
    btn.disabled = false;
  }
}

let watchingWallet = false;

/** Switch the wallet to the deployment's chain, adding BSC testnet first if the wallet does not know it. */
async function ensureChain(eth: EIP1193Provider) {
  const hexId = `0x${dep.chainId.toString(16)}`;
  try {
    await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hexId }] });
  } catch (e) {
    const code = (e as { code?: number; data?: { originalError?: { code?: number } } }).code;
    const inner = (e as { data?: { originalError?: { code?: number } } }).data?.originalError?.code;
    if ((code === 4902 || inner === 4902) && dep.chainId === 97) {
      await eth.request({
        method: 'wallet_addEthereumChain',
        params: [
          {
            chainId: hexId,
            chainName: 'BNB Smart Chain Testnet',
            nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
            rpcUrls: ['https://bsc-testnet-dataseed.bnbchain.org', 'https://bsc-testnet-rpc.publicnode.com'],
            blockExplorerUrls: ['https://testnet.bscscan.com'],
          },
        ],
      });
    } else if (code === 4001)
      throw new Error(`network switch rejected; Darkstop runs on chain ${String(dep.chainId)}`, { cause: e });
  }
  const now = Number(await eth.request({ method: 'eth_chainId' }));
  if (now !== dep.chainId)
    throw new Error(`wallet is on chain ${String(now)}; switch it to chain ${String(dep.chainId)} and connect again`);
}

/** Parse a positive decimal amount from an input, with a readable error instead of a viem one. */
function amount(id: string, decimals: number, what: string) {
  const v = $<HTMLInputElement>(id).value.trim();
  let n = 0n;
  try {
    n = parseUnits(v, decimals);
  } catch {
    /* falls through to the error below */
  }
  if (!/^\d*\.?\d+$|^\d+\.$/.test(v) || n <= 0n) throw new Error(`enter a positive ${what}`);
  return n;
}

async function connect(walletClient: Parameters<typeof createDarkstopClient>[0]['walletClient']) {
  const publicClient = createPublicClient({ chain, transport: rpc() });
  const sdk = await makeSdk(publicClient, walletClient, dep.chainId, () =>
    import('@zama-fhe/sdk/web').then((m) => m.web()),
  );
  decrypted.clear();
  app = createDarkstopClient({ sdk: sdk, publicClient: publicClient, walletClient, deployment: dep });
  $('who').textContent = `Connected: ${walletClient.account.address} on chain ${String(dep.chainId)}`;
  document.querySelectorAll('.needs-wallet').forEach((e) => {
    e.classList.remove('disabled');
  });
  await refreshBalances();
  await refreshOrders();
}

async function refreshBalances() {
  if (!app) return;
  const pub = await app.publicBalances();
  $('balances').textContent =
    `Public WBNB: ${formatUnits(pub.base, BASE_DEC)}  ·  confidential balances: decrypt via "Refresh"`;
}

async function refreshOrders() {
  if (!app) return;
  const a = app;
  const orders = await a.myOrders();
  const tbody = $('orders');
  tbody.innerHTML = '';
  for (const o of orders) {
    const tr = document.createElement('tr');
    // Before decryption, show exactly what everyone else sees on-chain: opaque ciphertext handles.
    const h = (x: string) =>
      `<span class="mono muted" title="ciphertext handle (what the chain sees): ${x}">🔒 ${x.slice(0, 8)}…${x.slice(-4)}</span>`;
    tr.innerHTML = `<td>${o.id.toString()}</td><td>${h(o.amount)}</td><td>${h(o.trigger)}</td><td>${h(o.isStop)}</td><td></td>`;
    const actions = tr.lastElementChild as HTMLTableCellElement;
    const show = (d: { remaining: bigint; trigger: bigint; isStop: boolean }) => {
      const cells = tr.children;
      cells[1].textContent = `${formatUnits(d.remaining, C_DEC)} cWBNB`;
      cells[2].textContent = `$${formatUnits(d.trigger, PRICE_DEC)}`;
      cells[3].textContent = d.isStop ? 'stop-loss' : 'take-profit';
    };
    const dec = document.createElement('button');
    dec.textContent = 'Decrypt';
    dec.onclick = () =>
      void busy(dec, async () => {
        const d = await a.decryptOrder(o);
        decrypted.set(o.id, d);
        show(d);
      });
    // A cached value can be stale after an epoch filled the order; re-decrypt to refresh it.
    const cached = decrypted.get(o.id);
    if (cached) show(cached);
    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel';
    cancel.onclick = () =>
      void busy(cancel, async () => {
        if ((await a.phase()) !== 0) throw new Error('an epoch is running; cancel opens again when it ends');
        await a.cancel(o.id);
        log(`order ${o.id.toString()} cancelled, encrypted remainder returned`);
        await refreshOrders();
      });
    actions.append(dec, ' ', cancel);
    tbody.append(tr);
  }
  if (!orders.length) tbody.innerHTML = '<tr><td colspan="5" class="muted">No open orders.</td></tr>';
}

function setupDemo() {
  const hex = (n: number) =>
    Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join('');
  $<HTMLButtonElement>('btn-demo').onclick = () => {
    const kind =
      document.querySelector<HTMLInputElement>('input[name="dkind"]:checked')?.value === 'tp'
        ? 'Take-profit'
        : 'Stop-loss';
    const size = $<HTMLInputElement>('demo-size').value;
    const trig = $<HTMLInputElement>('demo-trigger').value;
    const out = $('demo-out');
    out.replaceChildren();
    const add = (t: string, mono = false) => {
      const p = document.createElement(mono ? 'code' : 'div');
      p.textContent = t;
      out.append(p);
      if (mono) out.append(document.createElement('br'));
    };
    add(`You chose: ${kind}, ${size} cWBNB, trigger $${trig}. Only you would know this.`);
    add('What the chain would see (random demo handles, not real):');
    add(`size    🔒 0x${hex(32)}`, true);
    add(`trigger 🔒 0x${hex(32)}`, true);
    add(`kind    🔒 0x${hex(32)}`, true);
    add(
      'At epoch end only one number is revealed: the total sold across all orders. This was a simulation: nothing was sent.',
    );
  };
}

async function main() {
  setupDemo();
  document.querySelectorAll('.needs-wallet').forEach((e) => {
    e.classList.add('disabled');
  });
  $<HTMLButtonElement>('btn-theme').onclick = () => {
    const t = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = t;
    try {
      localStorage.setItem('theme', t);
    } catch {
      /* private mode: theme just won't persist */
    }
  };
  const res = await fetch('/deployment.json');
  if (!res.ok) {
    log('deployment.json missing: deploy locally (npm run deploy:localhost) then run npm run frontend:deployment');
    return;
  }
  dep = (await res.json()) as Deployment;
  chain =
    dep.chainId === 31337
      ? hardhat
      : dep.chainId === 97
        ? bscTestnet
        : (() => {
            throw new Error('unsupported chain');
          })();
  log(`deployment loaded: Darkstop ${dep.darkstop} on chain ${String(dep.chainId)}`);
  if (dep.chainId === 97) {
    QSYM = 'cdUSD';
    $('start').hidden = false;
    $('net-pill').textContent = 'Live on BSC testnet';
  } else $('net-pill').textContent = 'Local dev chain';
  document.querySelectorAll('.qsym').forEach((e) => (e.textContent = QSYM));
  renderContracts($('contracts'), dep, QSYM);
  const statusClient = createPublicClient({ chain, transport: rpc() });
  const epoch = () =>
    void refreshEpoch($('epoch'), statusClient, dep, QSYM).catch((e: unknown) => {
      $('epoch').innerHTML = '<tr><td class="muted">RPC unreachable, retrying in 30s</td></tr>';
      log(`epoch status: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    });
  $<HTMLButtonElement>('btn-epoch').onclick = epoch;
  epoch();
  const deployBlock = (dep as { deployBlock?: number }).deployBlock;
  void renderHistory(
    $('history'),
    chain,
    dep.chainId,
    dep.darkstop,
    deployBlock === undefined ? undefined : BigInt(deployBlock),
  ).catch((e: unknown) => {
    $('history').innerHTML = '<tr><td class="muted" colspan="5">History unavailable right now.</td></tr>';
    log(`epoch history: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
  });
  setInterval(epoch, 30_000);

  if (dep.chainId === 31337) {
    $('dev-wrap').hidden = false;
    $('btn-faucet').hidden = false;
    const sel = $<HTMLSelectElement>('dev-index');
    for (let i = 2; i < 10; i++) sel.add(new Option(`#${String(i)}`, String(i)));
  }

  if (dep.chainId === 97) $('btn-wrap').hidden = false;
  $<HTMLButtonElement>('btn-wrap').onclick = () =>
    void busy($<HTMLButtonElement>('btn-wrap'), async () => {
      await app?.wrapNative(amount('shield-amt', BASE_DEC, 'amount'));
      log('wrapped tBNB into WBNB');
      await refreshBalances();
    });

  $<HTMLButtonElement>('btn-injected').onclick = () =>
    void busy($<HTMLButtonElement>('btn-injected'), async () => {
      const eth = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
      if (!eth)
        throw new Error(
          'no browser wallet found. Install MetaMask or another EVM wallet; the demo order above needs no wallet.',
        );
      const [addr] = await eth.request({ method: 'eth_requestAccounts' });
      await ensureChain(eth);
      await connect(createWalletClient({ chain, transport: custom(eth), account: addr }));
      // Switching network or account in the wallet invalidates the client; start clean.
      if (!watchingWallet) {
        watchingWallet = true;
        eth.on('chainChanged', () => {
          location.reload();
        });
        eth.on('accountsChanged', () => {
          location.reload();
        });
      }
    });
  $<HTMLButtonElement>('btn-dev').onclick = () =>
    void busy($<HTMLButtonElement>('btn-dev'), async () => {
      const i = Number($<HTMLSelectElement>('dev-index').value);
      const account = mnemonicToAccount(DEV_MNEMONIC, { addressIndex: i });
      await connect(createWalletClient({ chain, transport: http('http://127.0.0.1:8545'), account }));
    });

  $<HTMLButtonElement>('btn-faucet').onclick = () =>
    void busy($<HTMLButtonElement>('btn-faucet'), async () => {
      await app?.faucet(amount('shield-amt', BASE_DEC, 'amount'));
      await refreshBalances();
    });
  $<HTMLButtonElement>('btn-shield').onclick = () =>
    void busy($<HTMLButtonElement>('btn-shield'), async () => {
      // wrapper rate: 18-dec WBNB -> 6-dec cWBNB, so only whole 1e12 multiples wrap exactly
      const raw = amount('shield-amt', C_DEC, 'amount') * 10n ** BigInt(BASE_DEC - C_DEC);
      await app?.shield(raw);
      log('shielded; Darkstop is now an operator on your cWBNB');
      await refreshBalances();
    });
  $<HTMLButtonElement>('btn-place').onclick = () =>
    void busy($<HTMLButtonElement>('btn-place'), async () => {
      if (!app) return;
      const size = amount('size', C_DEC, 'size');
      const trigger = amount('trigger', PRICE_DEC, 'trigger price');
      const isStop = document.querySelector<HTMLInputElement>('input[name=kind]:checked')?.value !== 'tp';
      const id = await app.placeOrder(size, trigger, isStop);
      log(`order ${id.toString()} placed (size, trigger and kind encrypted)`);
      await refreshOrders();
    });
  $<HTMLButtonElement>('btn-refresh').onclick = () =>
    void busy($<HTMLButtonElement>('btn-refresh'), async () => {
      decrypted.clear(); // an epoch may have filled orders since; show fresh ciphertext state
      await refreshOrders();
      const b = await app?.confidentialBalances();
      if (b)
        $('balances').textContent =
          `cWBNB ${formatUnits(b.cBase, C_DEC)} · ${QSYM} ${formatUnits(b.cQuote, C_DEC)} (decrypted for you only)`;
    });
  $<HTMLButtonElement>('btn-claimable').onclick = () =>
    void busy($<HTMLButtonElement>('btn-claimable'), async () => {
      const c = await app?.claimable();
      if (c !== undefined) $('claimable').textContent = `${formatUnits(c, C_DEC)} ${QSYM} claimable`;
    });
  $<HTMLButtonElement>('btn-claim').onclick = () =>
    void busy($<HTMLButtonElement>('btn-claim'), async () => {
      await app?.claim();
      log(`claimed: proceeds moved to your confidential ${QSYM} balance`);
      $('claimable').textContent = '';
    });
}

void main();
