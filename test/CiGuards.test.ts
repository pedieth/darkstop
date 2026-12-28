// Guards for the safety net itself (2026-12-28): if someone weakens CI, drops the security gate, the weekly
// health job or the post-deploy smoke test, or pins an action back to the deprecated Node 20 runtime, this fails.
// Also guards dependency compatibility and unit-tests the pure parts of scripts/slither-gate.ts and scripts/live-smoke.ts.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { chunkRefs, deploymentDiff, type Deployment } from '../scripts/live-smoke.js';
import { countFindings, findingKey, newFindings, type Baseline } from '../scripts/slither-gate.js';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// Majors that still run on Node 20 (deprecated on GitHub runners); never go back to them.
const NODE20_ACTIONS = [
  'actions/checkout@v4',
  'actions/setup-node@v4',
  'actions/setup-python@v5',
  'cloudflare/wrangler-action@v3',
  'github/codeql-action/init@v3',
  'github/codeql-action/analyze@v3',
];

void describe('CI safety net', () => {
  const ci = read('.github/workflows/ci.yml');
  const deploy = read('.github/workflows/deploy.yml');
  const weekly = read('.github/workflows/weekly.yml');
  const codeql = read('.github/workflows/codeql.yml');

  void it('CI runs on every PR and on main, with build, lint, tests and frontend build', () => {
    assert.match(ci, /^\s{2}pull_request:/m);
    assert.match(ci, /^\s{2}push:\n\s{4}branches: \[main\]/m);
    for (const step of ['npm ci', 'npx hardhat build', 'npm run lint', 'npm test', 'npm run frontend:build']) {
      assert.ok(ci.includes(`run: ${step}`), `ci.yml runs ${step}`);
    }
  });

  void it('CI has a security job: dependency audit and the Slither baseline gate', () => {
    assert.match(ci, /^\s{2}security:/m);
    assert.ok(ci.includes('npm audit --omit=dev --audit-level=high'));
    assert.ok(ci.includes('npm audit --audit-level=critical'));
    assert.ok(ci.includes('scripts/slither-gate.ts slither.json'));
    assert.doesNotMatch(ci, /slither-gate\.ts[^\n]*\|\|\s*true/, 'the gate itself must be able to fail the job');
  });

  void it('every deploy and the weekly job smoke-test the live site; weekly also checks deps and links', () => {
    assert.ok(deploy.includes('scripts/live-smoke.ts https://darkstop.pages.dev/'));
    assert.match(weekly, /schedule:\n\s+- cron: '[^']+'/);
    assert.ok(weekly.includes('scripts/live-smoke.ts https://darkstop.pages.dev/'));
    assert.ok(weekly.includes('rm package-lock.json'), 'weekly installs fresh dependency versions');
    assert.ok(weekly.includes('npm test'));
    assert.ok(weekly.includes('lycheeverse/lychee-action'));
    // 2026-12-28: the first weekly run failed on frontend/index.html's root-relative /src/style.css (no root dir).
    assert.ok(weekly.includes('--root-dir ${{ github.workspace }}/frontend'), 'lychee resolves /src/... links');
    assert.ok(codeql.includes('github/codeql-action/analyze@v4'));
    assert.ok(existsSync(new URL('../.github/dependabot.yml', import.meta.url)), 'dependabot config exists');
    const dependabot = read('.github/dependabot.yml');
    assert.match(
      dependabot,
      /fhe-sdk-and-viem:\n\s+patterns: \['@zama-fhe\/\*', '@fhevm\/\*', 'viem'\]/,
      'FHE SDKs move with viem',
    );
    assert.match(dependabot, /dependency-name: '@types\/node'\n\s+update-types: \[version-update:semver-major\]/);
  });

  void it('no workflow pins an action to a Node 20 major', () => {
    for (const [name, text] of Object.entries({ ci, deploy, weekly, codeql })) {
      for (const bad of NODE20_ACTIONS) assert.ok(!text.includes(`uses: ${bad}`), `${name} uses ${bad}`);
    }
  });
});

/** Compare dotted versions numerically: -1, 0 or 1. */
function cmp(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1;
  return 0;
}

void describe('Dependency compatibility', () => {
  // 2026-12-28: @zama-fhe/sdk 3.10.0 (inside the old ^3.9.2 range) requires viem >= 2.58.13 while viem is pinned
  // at 2.55.19, which broke the keeper type-check on a fresh install. The SDK is now held at ~3.9.2; whoever bumps
  // it must bump viem with it, and this test says so.
  void it('the installed FHE SDKs accept the pinned viem', () => {
    const pkg = JSON.parse(read('package.json')) as { devDependencies: Record<string, string> };
    const viem = (JSON.parse(read('node_modules/viem/package.json')) as { version: string }).version;
    assert.equal(viem, pkg.devDependencies.viem, 'viem is pinned exactly and installed at that version');
    for (const dep of ['@zama-fhe/sdk', '@fhevm/sdk']) {
      const meta = JSON.parse(read(`node_modules/${dep}/package.json`)) as {
        version: string;
        peerDependencies?: Record<string, string>;
      };
      const want = /^>=\s*(\d+(?:\.\d+){0,2})$/.exec(meta.peerDependencies?.viem ?? '>=0');
      assert.ok(want, `${dep} viem peer range is a plain >= (got ${String(meta.peerDependencies?.viem)})`);
      assert.ok(
        cmp(viem, want[1]) >= 0,
        `${dep}@${meta.version} needs viem >= ${want[1]} but viem is pinned at ${viem}: bump both together`,
      );
    }
  });
});

void describe('Slither gate', () => {
  const f = (check: string, impact: string, name: string, file = 'contracts/Darkstop.sol') => ({
    check,
    impact,
    elements: [{ type: 'function', name, source_mapping: { filename_relative: file } }],
  });

  void it('keys ignore line numbers and count repeats', () => {
    const counts = countFindings({
      success: true,
      results: { detectors: [f('timestamp', 'Low', 'startEpoch'), f('timestamp', 'Low', 'startEpoch')] },
    });
    assert.equal(
      findingKey(f('timestamp', 'Low', 'startEpoch')),
      'timestamp|Low|contracts/Darkstop.sol|function:startEpoch',
    );
    assert.deepEqual(counts, { 'timestamp|Low|contracts/Darkstop.sol|function:startEpoch': 2 });
  });

  void it('passes the reviewed baseline and fails on a new finding or one more of a known kind', () => {
    const base: Baseline = { 'a|High|x|function:f': 1 };
    assert.deepEqual(newFindings(base, { 'a|High|x|function:f': 1 }), []);
    assert.equal(newFindings(base, { 'a|High|x|function:f': 2 }).length, 1);
    assert.equal(newFindings(base, { 'b|Low|x|function:g': 1 }).length, 1);
  });

  void it('treats a crashed Slither run as a failure, not as zero findings', () => {
    assert.throws(() => countFindings({ success: false, error: 'compile failed' }), /slither failed/);
  });

  void it('the committed baseline holds the 33 triaged findings and nothing High beyond executeSwap', () => {
    const base = JSON.parse(read('docs/slither-baseline.json')) as Baseline;
    assert.equal(
      Object.values(base).reduce((a, b) => a + b, 0),
      33,
    );
    const high = Object.keys(base).filter((k) => k.split('|')[1] === 'High');
    assert.deepEqual(high, ['reentrancy-balance|High|contracts/Darkstop.sol|function:executeSwap']);
  });
});

void describe('Live smoke helpers', () => {
  void it('finds every hashed chunk referenced from html and js, in any quote style', () => {
    const html =
      '<script type="module" src="/assets/index-d5woI-cd.js"></script><link href="/assets/index-D6zaNSPC.css">';
    assert.deepEqual(chunkRefs(html), ['index-D6zaNSPC.css', 'index-d5woI-cd.js']);
    const js = `import("./ccip-Csf2O2xP.js");new URL('tfhe_bg-AbCdEf12.wasm',import.meta.url);const w=\`./web-CzZ94GaF.js\``;
    assert.deepEqual(chunkRefs(js), ['ccip-Csf2O2xP.js', 'tfhe_bg-AbCdEf12.wasm', 'web-CzZ94GaF.js']);
    assert.deepEqual(chunkRefs('import x from "viem"; const a = "./not-a-chunk.js"'), []);
  });

  void it('flags a site serving a different chain or contract than the committed deployment', () => {
    const committed = JSON.parse(read('deploy/deployment.bsc-testnet.json')) as Deployment;
    const lower = Object.fromEntries(
      Object.entries(committed).map(([k, v]) => [k, typeof v === 'string' ? v.toLowerCase() : v]),
    );
    assert.deepEqual(deploymentDiff(lower, committed), [], 'address case does not matter');
    assert.equal(deploymentDiff({ ...committed, chainId: 56 }, committed).length, 1);
    assert.equal(
      deploymentDiff({ ...committed, darkstop: '0x0000000000000000000000000000000000000001' }, committed).length,
      1,
    );
    assert.equal(deploymentDiff({}, committed).length, Object.keys(committed).length);
  });
});
