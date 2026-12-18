/**
 * Local-node FHE backend. The Hardhat node (`npm run chain`) runs the @fhevm/host-contracts-cleartext stack
 * deployed by @fhevm/hardhat-plugin-v3, which pairs with @fhevm/sdk 0.14. @zama-fhe/sdk 3.9.2 still bundles
 * @fhevm/sdk 0.13.9, whose cleartext signer/gateway addresses do not match that stack (input proofs are rejected:
 * "not in the list of coprocessor signers"). So locally we talk to @fhevm/sdk 0.14 directly, exactly as the
 * Hardhat plugin does, behind the same `SdkLike` seam the app uses with @zama-fhe/sdk on BSC testnet.
 */
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';
import { getAddress } from 'viem';

/**
 * Deterministic addresses of the local cleartext stack (deployer 0x8B8f…0DF4, fixed start nonce). They match the
 * 31337 branch of @fhevm/solidity's ZamaConfig; test/Frontend.test.ts re-derives them from the plugin so a
 * package upgrade that moves them fails loudly.
 */
export const LOCAL_FHEVM = {
  acl: '0x50157CFfD6bBFA2DECe204a89ec419c23ef5755D',
  inputVerifier: '0x36772142b74871f255CbD7A3e89B401d3e45825f',
  kmsVerifier: '0x901F8942346f7AB3a01F6D7613119Bca447Bb030',
  protocolConfig: '0x44aA028fd264C76BF4A8f8B4d8A5272f6AE25CAc',
  gatewayChainId: 100733346448153,
  gatewayDecryption: '0xEaaA2FC6BC259dF015Aa7Dc8e59e0B67df622721',
  gatewayInputVerification: '0x6189F6c0c3E40B4a3c72ec86262295D78d845297',
} as const;

type TypedValueLike = { value: unknown };

/** The @fhevm/sdk 0.14 cleartext client methods this adapter uses (same calls as @fhevm/hardhat-plugin-v3). */
interface LocalFhevmClient {
  ready: Promise<unknown>;
  generateTransportKeyPair(): Promise<unknown>;
  signLegacyDecryptionPermit(p: {
    contractAddresses: Address[];
    startTimestamp: number;
    durationSeconds: number;
    signerAddress: Address;
    signer: unknown;
    transportKeyPair: unknown;
  }): Promise<unknown>;
  encryptValues(p: unknown): Promise<{ encryptedValues: readonly unknown[]; inputProof: unknown }>;
  decryptValues(p: {
    encryptedValues: Hex[];
    contractAddress: string;
    transportKeyPair: unknown;
    signedPermit: unknown;
  }): Promise<readonly TypedValueLike[]>;
  decryptPublicValuesWithSignatures(p: {
    encryptedValues: Hex[];
  }): Promise<{ clearValues: readonly TypedValueLike[]; checkSignaturesArgs: { decryptionProof: Hex } }>;
}

function toHex(v: unknown): Hex {
  if (typeof v === 'string') return v as Hex;
  if (v && typeof v === 'object' && 'bytes32Hex' in v) return (v as { bytes32Hex: Hex }).bytes32Hex;
  if (v instanceof Uint8Array) return `0x${Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  throw new Error('unknown encrypted value shape');
}

function clear(v: TypedValueLike | undefined): bigint | boolean {
  const x = v?.value;
  if (typeof x === 'bigint' || typeof x === 'boolean') return x;
  if (typeof x === 'number') return BigInt(x);
  throw new Error('unexpected decrypted value');
}

export async function makeLocalSdk(
  publicClient: PublicClient,
  walletClient: WalletClient<Transport, Chain | undefined, Account>,
) {
  const { hasFhevmRuntimeConfig, setFhevmRuntimeConfig } = await import('@fhevm/sdk/viem');
  const { createFhevmCleartextClient } = await import('@fhevm/sdk/viem/cleartext');
  const { defineFhevmChain } = await import('@fhevm/sdk/chains');
  if (!hasFhevmRuntimeConfig()) setFhevmRuntimeConfig({});
  const c = (a: string) => ({ address: getAddress(a) });
  const chain = defineFhevmChain({
    id: 31337,
    fhevm: {
      contracts: {
        acl: c(LOCAL_FHEVM.acl),
        inputVerifier: c(LOCAL_FHEVM.inputVerifier),
        kmsVerifier: c(LOCAL_FHEVM.kmsVerifier),
        protocolConfig: c(LOCAL_FHEVM.protocolConfig),
      },
      relayerUrl: 'http://localhost:8545', // required by the type, unused in cleartext mode
      gateway: {
        id: LOCAL_FHEVM.gatewayChainId,
        contracts: {
          decryption: c(LOCAL_FHEVM.gatewayDecryption),
          inputVerification: c(LOCAL_FHEVM.gatewayInputVerification),
        },
      },
    },
  } as never);
  const client = createFhevmCleartextClient({
    publicClient: publicClient as never,
    chain: chain,
  }) as unknown as LocalFhevmClient;
  await client.ready;

  const me = walletClient.account.address;
  let permitCache: { key: string; transportKeyPair: unknown; signedPermit: unknown } | undefined;

  async function permitFor(contractAddress: Address) {
    const key = contractAddress.toLowerCase();
    if (permitCache?.key === key) return permitCache;
    const transportKeyPair = await client.generateTransportKeyPair();
    const signedPermit = await client.signLegacyDecryptionPermit({
      contractAddresses: [contractAddress],
      startTimestamp: Math.floor(Date.now() / 1000) - 60,
      durationSeconds: 24 * 3600,
      signerAddress: me,
      signer: walletClient,
      transportKeyPair,
    });
    permitCache = { key, transportKeyPair, signedPermit };
    return permitCache;
  }

  return {
    async encrypt(p: {
      values: readonly { type: string; value: bigint | boolean }[];
      contractAddress: Address;
      userAddress: Address;
    }): Promise<{ encryptedValues: readonly Hex[]; inputProof: Hex }> {
      const r = await client.encryptValues(p);
      return { encryptedValues: r.encryptedValues.map(toHex), inputProof: toHex(r.inputProof) };
    },
    decryption: {
      /** User decryption: signs a short-lived permit with the wallet, one contract per call batch. */
      async decryptValues(items: { encryptedValue: Hex; contractAddress: Address }[]) {
        const out: Record<string, unknown> = {};
        const byContract = new Map<string, Hex[]>();
        for (const i of items)
          byContract.set(i.contractAddress, [...(byContract.get(i.contractAddress) ?? []), i.encryptedValue]);
        for (const [contractAddress, handles] of byContract) {
          const { transportKeyPair, signedPermit } = await permitFor(contractAddress as Address);
          const vals = await client.decryptValues({
            encryptedValues: handles,
            contractAddress,
            transportKeyPair,
            signedPermit,
          });
          handles.forEach((h, i) => (out[h] = clear(vals[i])));
        }
        return out;
      },
      /** Public decryption with KMS proof (what the keeper submits to settleEpoch). */
      async decryptPublicValues(handles: Hex[]) {
        const r = await client.decryptPublicValuesWithSignatures({ encryptedValues: handles });
        const clearValues: Record<string, unknown> = {};
        handles.forEach((h, i) => (clearValues[h] = clear(r.clearValues[i])));
        return { clearValues, decryptionProof: r.checkSignaturesArgs.decryptionProof };
      },
    },
  };
}
