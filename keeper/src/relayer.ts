import type { Hex } from 'viem';

import type { PublicDecryptor } from './keeper.js';

/** The part of `ZamaSDK` (`@zama-fhe/sdk`) the keeper needs. */
export interface ZamaSdkLike {
  decryption: {
    decryptPublicValues(values: Hex[]): Promise<{
      clearValues: Readonly<Record<string, unknown>>;
      decryptionProof: Hex;
    }>;
  };
}

/** Public decryption through the Zama relayer (`sdk.decryption.decryptPublicValues`). */
export function relayerDecryptor(sdk: ZamaSdkLike): PublicDecryptor {
  return {
    async decryptUint64(handle) {
      const r = await sdk.decryption.decryptPublicValues([handle]);
      const key = Object.keys(r.clearValues).find((k) => k.toLowerCase() === handle.toLowerCase());
      const v = key === undefined ? undefined : r.clearValues[key];
      if (typeof v !== 'bigint' && typeof v !== 'number')
        throw new Error(`relayer returned no uint value for ${handle}`);
      const value = BigInt(v);
      if (value < 0n || value >= 2n ** 64n) throw new Error('decrypted value out of uint64 range');
      return { value, proof: r.decryptionProof };
    },
  };
}

/**
 * Relayer auth from the environment only. The shared Zama testnet relayer needs no key (docs: SDK configuration
 * guide), the hosted mainnet relayer requires one. The key is never logged and never written to disk.
 */
export function relayerAuthFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const key = env.ZAMA_RELAYER_API_KEY;
  if (key === undefined || key === '') return undefined;
  return { __type: 'ApiKeyHeader' as const, value: key };
}
