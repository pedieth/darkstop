/**
 * Live smoke test of https://darkstop.pages.dev and everything it depends on, read-only (no wallet, no keys, no tx).
 * Run after every deploy and weekly from CI:  node --experimental-strip-types scripts/live-smoke.ts [siteUrl]
 *
 * Checks: the page and every JS/CSS/WASM chunk it can load (crawled from index.html), deployment.json matches the
 * committed BSC testnet deployment, every contract has code, the public views the page reads still answer, the logs
 * RPC still serves 10k-block eth_getLogs and historical eth_call (the epoch history needs both), and the Zama
 * testnet relayer answers. The oracle's age is reported, not failed on (testnet feeds pause).
 */
import fs from 'node:fs';
import { createPublicClient, http, parseAbi, type Address } from 'viem';
import { bscTestnet } from 'viem/chains';

export type Deployment = {
  chainId: number;
  darkstop: Address;
  cBase: Address;
  cQuote: Address;
  base: Address;
  quote: Address;
  oracle?: Address;
  router?: Address;
  deployBlock?: number;
};

const CHUNK = /["'`/]([A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(?:js|css|wasm))["'`]/g;

/** Hashed build files (vite names: name-xxxxxxxx.ext) referenced from an HTML page or a JS chunk. */
export function chunkRefs(text: string): string[] {
  return [...new Set([...text.matchAll(CHUNK)].map((m) => m[1]))].sort();
}

/** Differences between the deployment the site serves and the committed one (address case ignored). */
export function deploymentDiff(live: Partial<Deployment>, committed: Deployment): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(committed)) {
    const l = (live as Record<string, unknown>)[k];
    const same = typeof v === 'string' && typeof l === 'string' ? v.toLowerCase() === l.toLowerCase() : v === l;
    if (!same) out.push(`${k}: live ${JSON.stringify(l)} != committed ${JSON.stringify(v)}`);
  }
  return out;
}

const RPCS = ['https://bsc-testnet-dataseed.bnbchain.org', 'https://bsc-testnet-rpc.publicnode.com'];
const LOGS_RPC = 'https://bsc-testnet-rpc.publicnode.com'; // same as frontend/src/history.ts
const RELAYER_KEYURL = 'https://relayer.testnet.zama.org/v2/keyurl';

const viewAbi = parseAbi([
  'function phase() view returns (uint8)',
  'function epochId() view returns (uint64)',
  'function activeOrderCount() view returns (uint256)',
]);
const oracleAbi = parseAbi(['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)']);

async function get(url: string): Promise<Response> {
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'darkstop-live-smoke' } });
      if (r.ok) return r;
      last = new Error(`${url} -> HTTP ${String(r.status)}`);
    } catch (e) {
      last = e;
    }
    await new Promise((res) => setTimeout(res, 2000 * (i + 1)));
  }
  throw last instanceof Error ? last : new Error(String(last));
}

async function main(site: string) {
  const fails: string[] = [];
  const ok = (m: string) => {
    console.log(`ok   ${m}`);
  };
  const check = async (name: string, f: () => Promise<string | undefined>) => {
    try {
      const m = await f();
      ok(m ? `${name}: ${m}` : name);
    } catch (e) {
      const msg = e instanceof Error ? e.message.split('\n')[0] : String(e);
      fails.push(`${name}: ${msg}`);
      console.log(`FAIL ${name}: ${msg}`);
    }
  };

  // 1. Page + every chunk reachable from it.
  await check('site assets', async () => {
    const html = await (await get(site)).text();
    if (!html.includes('<title>')) throw new Error('index.html has no <title>');
    const seen = new Set<string>();
    const queue = chunkRefs(html);
    if (!queue.length) throw new Error('index.html references no build assets');
    while (queue.length) {
      const f = queue.pop();
      if (f === undefined || seen.has(f)) continue;
      seen.add(f);
      const r = await get(new URL(`/assets/${f}`, site).href);
      const body = await r.text();
      if (!body.length) throw new Error(`/assets/${f} is empty`);
      if (f.endsWith('.js')) queue.push(...chunkRefs(body));
    }
    return `${String(seen.size)} chunks load`;
  });

  // 2. Deployment served == deployment committed.
  const committed = JSON.parse(
    fs.readFileSync(new URL('../deploy/deployment.bsc-testnet.json', import.meta.url), 'utf8'),
  ) as Deployment;
  await check('deployment.json', async () => {
    const live = (await (await get(new URL('/deployment.json', site).href)).json()) as Partial<Deployment>;
    const diff = deploymentDiff(live, committed);
    if (diff.length) throw new Error(diff.join('; '));
    return `chain ${String(committed.chainId)}, Darkstop ${committed.darkstop}`;
  });

  // 3. Chain reads the page depends on, through each public RPC it uses.
  for (const url of RPCS) {
    await check(`rpc ${url}`, async () => {
      const c = createPublicClient({ chain: bscTestnet, transport: http(url, { retryCount: 2 }) });
      const addrs = Object.entries(committed).filter(([, v]) => typeof v === 'string' && v.startsWith('0x'));
      for (const [k, a] of addrs) {
        const code = await c.getCode({ address: a as Address });
        if (!code || code === '0x') throw new Error(`${k} ${String(a)} has no code`);
      }
      const [phase, epoch, open] = await Promise.all([
        c.readContract({ address: committed.darkstop, abi: viewAbi, functionName: 'phase' }),
        c.readContract({ address: committed.darkstop, abi: viewAbi, functionName: 'epochId' }),
        c.readContract({ address: committed.darkstop, abi: viewAbi, functionName: 'activeOrderCount' }),
      ]);
      return `${String(addrs.length)} contracts have code; phase ${String(phase)}, epoch ${String(epoch)}, ${String(open)} open orders`;
    });
  }

  // 4. Epoch history needs 10k-block getLogs and historical eth_call on the logs RPC.
  await check('history rpc', async () => {
    const c = createPublicClient({ chain: bscTestnet, transport: http(LOGS_RPC, { retryCount: 2 }) });
    const from = BigInt(committed.deployBlock ?? 0);
    const logs = await c.getLogs({ address: committed.darkstop, fromBlock: from, toBlock: from + 9_999n });
    const past = await c.readContract({
      address: committed.darkstop,
      abi: viewAbi,
      functionName: 'epochId',
      blockNumber: from + 1n,
    });
    return `getLogs over 10k blocks (${String(logs.length)} logs) and historical eth_call (epochId ${String(past)}) work`;
  });

  // 5. Zama relayer (encryption keys for placing orders, decryption for owners and the keeper).
  await check('zama relayer', async () => {
    const j = (await (await get(RELAYER_KEYURL)).json()) as { status?: string };
    if (j.status !== 'succeeded') throw new Error(`keyurl status ${String(j.status)}`);
    return 'keyurl answers';
  });

  // 6. Oracle freshness: informational only.
  if (committed.oracle) {
    const oracle = committed.oracle;
    await check('oracle (info)', async () => {
      const c = createPublicClient({ chain: bscTestnet, transport: http(RPCS[0], { retryCount: 2 }) });
      const r = await c.readContract({ address: oracle, abi: oracleAbi, functionName: 'latestRoundData' });
      const ageH = (Date.now() / 1000 - Number(r[3])) / 3600;
      return `BNB/USD ${(Number(r[1]) / 1e8).toFixed(2)}, updated ${ageH.toFixed(1)} h ago`;
    });
  }

  if (fails.length) {
    console.error(`\n${String(fails.length)} live check(s) failed`);
    process.exit(1);
  }
  console.log('\nall live checks passed');
}

if (process.argv[1] && import.meta.url === new URL(`file://${fs.realpathSync(process.argv[1])}`).href) {
  await main(process.argv[2] ?? 'https://darkstop.pages.dev/');
}
