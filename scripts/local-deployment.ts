/** Reads the local Ignition deployment and writes frontend/public/deployment.json (addresses only, no secrets). */
import fs from 'node:fs';
import path from 'node:path';

export function exportLocalDeployment(root = process.cwd()) {
  const f = path.join(root, 'ignition/deployments/chain-31337/deployed_addresses.json');
  const a = JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, `0x${string}`>;
  const get = (k: string) => {
    const v = a[`DarkstopLocal#${k}`] as `0x${string}` | undefined;
    if (v === undefined) throw new Error(`missing ${k} in ${f}`);
    return v;
  };
  const dep = {
    chainId: 31337,
    darkstop: get('Darkstop'),
    cBase: get('cWBNB'),
    cQuote: get('cUSDT'),
    base: get('WBNB'),
    quote: get('USDT'),
    oracle: get('MockAggregator'),
    router: get('MockPancakeRouter'),
  };
  const out = path.join(root, 'frontend/public/deployment.json');
  fs.writeFileSync(out, JSON.stringify(dep, null, 2) + '\n');
  return dep;
}

if (import.meta.url === `file://${process.argv[1] ?? ''}`) {
  console.log(exportLocalDeployment());
}
