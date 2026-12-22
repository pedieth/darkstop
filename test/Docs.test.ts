import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
const STALE_CLAIMS = ['has not run on a live network', 'deploy-bsc-testnet.ts` (not run)'];
function checkDoc(name: string, text: string) {
  if (!text.trim()) throw new Error(`${name} is empty`);
  for (const claim of STALE_CLAIMS) {
    if (text.includes(claim)) throw new Error(`${name} carries stale claim: ${claim}`);
  }
  for (const match of text.matchAll(/\]\((https?:[^)\s]+)\)/g)) {
    new URL(match[1]);
  }
}
void describe('Docs guard', () => {
  void it('README and threat model carry no stale claims and link the live testnet proof', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const threat = readFileSync(new URL('../THREAT_MODEL.md', import.meta.url), 'utf8');
    checkDoc('README.md', readme);
    checkDoc('THREAT_MODEL.md', threat);
    assert.ok(readme.includes('https://darkstop.pages.dev'), 'README links the live app');
    assert.ok(
      readme.includes('0x284b5fa540ed8ea58cc5d4d81e3e4406a7e3b525995e4a1a32fa7ea70922d0a6'),
      'README links the settleEpoch proof tx',
    );
    assert.ok(readme.includes('chain 97'), 'README names BSC testnet chain 97');
    assert.ok(threat.includes('BSC testnet (chain 97'), 'threat model states the testnet run');
    assert.ok(threat.includes('never run on mainnet'), 'threat model keeps the mainnet boundary');
    assert.throws(() => {
      checkDoc('empty.md', '  \n');
    }, /is empty/);
    assert.throws(() => {
      checkDoc('stale.md', 'It has not run on a live network.');
    }, /stale claim/);
    assert.throws(() => {
      checkDoc('bad-link.md', '[x](https://[invalid])');
    }, /Invalid URL/);
  });
});
