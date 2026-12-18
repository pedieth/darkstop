// Optional headless UI smoke test of the built frontend against the local node. Needs `npm i -D playwright` +
// `npx playwright install chromium` (not a project dependency). Run after `npm run chain`, `npm run deploy:localhost`,
// `npm run frontend:deployment`, `npm run frontend:build && npm run frontend:preview`.
import { chromium } from 'playwright';
const b = await chromium.launch();
const p = await b.newPage();
const errors = [];
p.on('pageerror', (e) => errors.push(e.message));
p.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});
await p.goto('http://127.0.0.1:4173/');
await p.waitForFunction(() => document.getElementById('log').textContent.includes('deployment loaded'));
await p.selectOption('#dev-index', '8');
await p.click('#btn-dev');
await p.waitForFunction(() => document.getElementById('who').textContent.startsWith('Connected'), null, {
  timeout: 30000,
});
const step = async (btn, until) => {
  await p.click(btn);
  await p.waitForFunction(until, null, { timeout: 30000 });
};
await p.fill('#shield-amt', '2');
await step('#btn-faucet', () => document.getElementById('balances').textContent.includes('Public WBNB: 2'));
await step('#btn-shield', () => document.getElementById('log').textContent.includes('shielded'));
await p.fill('#size', '1.5');
await p.fill('#trigger', '612.34');
await p.check('input[value=tp]');
await step('#btn-place', () => document.getElementById('log').textContent.includes('placed'));
await p.waitForSelector('#orders button');
await p.click('#orders button:text("Decrypt")');
await p.waitForFunction(() => document.querySelector('#orders tr td:nth-child(3)').textContent.includes('$'), null, {
  timeout: 30000,
});
const row = await p.textContent('#orders tr');
await step('#btn-refresh', () => document.getElementById('balances').textContent.includes('cWBNB'));
await p.click('#orders button:text("Decrypt")');
await p.waitForFunction(() => document.querySelector('#orders tr td:nth-child(3)').textContent.includes('$'), null, {
  timeout: 30000,
});
const bal = await p.textContent('#balances');
await p.screenshot({ path: 'docs/frontend-local.png', fullPage: true });
await p.click('#orders button:text("Cancel")');
await p.waitForFunction(() => document.getElementById('log').textContent.includes('cancelled'), null, {
  timeout: 30000,
});
await step('#btn-claimable', () => document.getElementById('claimable').textContent.includes('claimable'));
console.log(
  JSON.stringify(
    {
      row,
      bal,
      claimable: await p.textContent('#claimable'),
      errors,
      log: (await p.textContent('#log')).split('\n').slice(0, 8),
    },
    null,
    1,
  ),
);
await b.close();
