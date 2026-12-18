/**
 * Builds the FHE backend for one wallet:
 *  - chain 31337 (local Hardhat node): @fhevm/sdk 0.14 cleartext client (see local-fhevm.ts for why).
 *  - chain 97 (BSC testnet): @zama-fhe/sdk with its `bscTestnet` preset and the shared Zama testnet relayer.
 * Both satisfy the `SdkLike` interface the client and the keeper use.
 */
import type { Account, Chain, PublicClient, Transport, WalletClient } from 'viem';

import { makeLocalSdk } from './local-fhevm.js';

export async function makeSdk(
  publicClient: PublicClient,
  walletClient: WalletClient<Transport, Chain | undefined, Account>,
  chainId: number,
  /** BSC testnet only: `web()` from '@zama-fhe/sdk/web' in the browser, `node()` from '@zama-fhe/sdk/node' in Node. */
  testnetRelayer?: () => Promise<unknown>,
) {
  if (chainId === 31337) return makeLocalSdk(publicClient, walletClient);
  if (chainId !== 97) throw new Error(`unsupported chain ${String(chainId)}`);
  if (!testnetRelayer) throw new Error('pass a relayer factory for BSC testnet');
  const { ZamaSDK, bscTestnet } = await import('@zama-fhe/sdk');
  const { createConfig } = await import('@zama-fhe/sdk/viem');
  // No API key in client code: the shared testnet relayer needs none, and a mainnet key must sit behind a backend
  // proxy (Zama SDK authentication guide).
  const config = createConfig({
    chains: [bscTestnet],
    relayers: { [bscTestnet.id]: await testnetRelayer() },
    publicClient: publicClient as never,
    walletClient: walletClient as never,
  } as never);
  return new ZamaSDK(config);
}
