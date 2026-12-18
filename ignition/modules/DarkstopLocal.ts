import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

/**
 * LOCAL ONLY: deploys mock WBNB/USDT, OpenZeppelin ERC-7984 wrappers, a mock Chainlink feed, a mock
 * PancakeSwap-style router and Darkstop. For BSC testnet, replace the mocks with real addresses (see README).
 */
export default buildModule('DarkstopLocal', (m) => {
  const deployer = m.getAccount(0);
  const keeper = m.getAccount(1);

  const wbnb = m.contract('MockERC20', ['Wrapped BNB', 'WBNB', 18], { id: 'WBNB' });
  const usdt = m.contract('MockERC20', ['Tether USD', 'USDT', 18], { id: 'USDT' });
  const cWbnb = m.contract('ConfidentialTokenWrapper', [wbnb, 'Confidential WBNB', 'cWBNB', ''], { id: 'cWBNB' });
  const cUsdt = m.contract('ConfidentialTokenWrapper', [usdt, 'Confidential USDT', 'cUSDT', ''], { id: 'cUSDT' });
  const oracle = m.contract('MockAggregator', [8, 600n * 10n ** 8n]);
  const router = m.contract('MockPancakeRouter');
  m.call(router, 'setPrice', [600n * 10n ** 8n]);
  m.call(usdt, 'mint', [router, 10n ** 30n], { id: 'fundRouter' });

  const darkstop = m.contract(
    'Darkstop',
    [
      cWbnb,
      cUsdt,
      oracle,
      router,
      keeper,
      {
        minBatchOrders: 3,
        minOrderSize: 100_000n, // 0.1 WBNB in 6-decimal confidential units
        maxSellPerEpoch: 0n,
        maxSlippageBps: 100,
        maxOracleAge: 3600,
        minEpochInterval: 60,
        maxActiveOrders: 64,
        kJitter: 4, // k_eff = 3 + U[0,4) per epoch, encrypted
      },
    ],
    { from: deployer },
  );

  return { wbnb, usdt, cWbnb, cUsdt, oracle, router, darkstop };
});
