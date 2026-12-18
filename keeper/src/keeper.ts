import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from 'viem';

import { darkstopAbi, Phase } from './abi.js';

/** Recommended pages, measured against the per-tx HCU limit on the local stack (README). */
export const DEFAULT_PROCESS_PAGE = 16;
export const DEFAULT_DISTRIBUTE_PAGE = 4;

/** Public decryption of one euint64 handle, with the KMS proof `settleEpoch` verifies on-chain. */
export interface PublicDecryptor {
  decryptUint64(handle: Hex): Promise<{ value: bigint; proof: Hex }>;
}

export interface KeeperOptions {
  darkstop: Address;
  publicClient: PublicClient;
  walletClient: WalletClient<Transport, Chain | undefined, Account>;
  decryptor: PublicDecryptor;
  processPage?: number;
  distributePage?: number;
  /** Public decryption is asynchronous on a real network (coprocessor + KMS). Retry this many times. */
  decryptRetries?: number;
  decryptDelayMs?: number;
  log?: (msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export type EpochReport = {
  epochId: bigint;
  started: boolean;
  processTxs: number;
  executed: bigint | undefined;
  distributeTxs: number;
  finalPhase: number;
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Retry a public decryption until the relayer/KMS returns it. On the local mock it resolves at once; on a real
 * network the handle only becomes decryptable once the coprocessor has computed it and the ACL change propagated.
 */
export async function waitForPublicDecryption(
  decryptor: PublicDecryptor,
  handle: Hex,
  opts: { retries: number; delayMs: number; sleep?: (ms: number) => Promise<void>; log?: (m: string) => void },
) {
  const sleep = opts.sleep ?? defaultSleep;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= opts.retries; attempt++) {
    try {
      return await decryptor.decryptUint64(handle);
    } catch (e) {
      lastErr = e;
      opts.log?.(`decryption not ready (attempt ${String(attempt + 1)}/${String(opts.retries + 1)})`);
      if (attempt < opts.retries) await sleep(opts.delayMs * Math.min(2 ** attempt, 16));
    }
  }
  throw new Error(`public decryption of ${handle} failed after ${String(opts.retries + 1)} attempts`, {
    cause: lastErr,
  });
}

/**
 * Drives one Darkstop epoch to completion. Resumable: it reads the on-chain phase and continues from there, so a
 * crashed keeper (or a third party that already ran part of the pipeline) is picked up where it left off.
 * processOrders / settleEpoch / distribute are permissionless; only startEpoch needs the keeper role.
 */
export class DarkstopKeeper {
  readonly #o: Required<Omit<KeeperOptions, 'log'>> & { log: (m: string) => void };

  constructor(opts: KeeperOptions) {
    this.#o = {
      processPage: DEFAULT_PROCESS_PAGE,
      distributePage: DEFAULT_DISTRIBUTE_PAGE,
      decryptRetries: 30,
      decryptDelayMs: 2_000,
      sleep: defaultSleep,
      log: () => undefined,
      ...opts,
    };
    if (this.#o.processPage < 1 || this.#o.distributePage < 1) throw new Error('page sizes must be >= 1');
  }

  async #read<T>(functionName: string, args: readonly unknown[] = []): Promise<T> {
    return await this.#o.publicClient.readContract({
      address: this.#o.darkstop,
      abi: darkstopAbi,
      functionName: functionName as never,
      args: args,
    });
  }

  async #write(functionName: string, args: readonly unknown[] = []) {
    const { request } = await this.#o.publicClient.simulateContract({
      address: this.#o.darkstop,
      abi: darkstopAbi,
      functionName: functionName as never,
      args: args,
      account: this.#o.walletClient.account,
    });
    const hash = await this.#o.walletClient.writeContract(request as never);
    const rc = await this.#o.publicClient.waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new Error(`${functionName} reverted (${hash})`);
    return rc;
  }

  phase() {
    return this.#read<number>('phase');
  }

  /** True when an epoch can be started now (keeper role, not paused, has orders, pacing elapsed). */
  async canStart(now?: bigint): Promise<boolean> {
    const [phase, paused, count, last, params, keeper] = await Promise.all([
      this.phase(),
      this.#read<boolean>('paused'),
      this.#read<bigint>('activeOrderCount'),
      this.#read<bigint>('lastEpochStart'),
      this.#read<readonly [number, bigint, bigint, number, number, number, number, number]>('params'),
      this.#read<Address>('keeper'),
    ]);
    if (phase !== Phase.Idle || paused || count === 0n) return false;
    if (keeper.toLowerCase() !== this.#o.walletClient.account.address.toLowerCase()) return false;
    const ts = now ?? (await this.#o.publicClient.getBlock()).timestamp;
    return last === 0n || ts >= last + BigInt(params[5]);
  }

  /**
   * Start an epoch if idle (and `start` is true), then push it through process -> reveal -> settle -> distribute.
   * Returns once the contract is back to Idle.
   */
  async runEpoch({ start = true }: { start?: boolean } = {}): Promise<EpochReport> {
    const log = this.#o.log;
    let started = false;
    let processTxs = 0;
    let distributeTxs = 0;
    let executed: bigint | undefined;

    let phase = await this.phase();
    if (phase === Phase.Idle) {
      if (!start)
        return {
          epochId: await this.#read('epochId'),
          started,
          processTxs,
          executed,
          distributeTxs,
          finalPhase: phase,
        };
      await this.#write('startEpoch');
      started = true;
      phase = await this.phase();
      log(`epoch ${String(await this.#read<bigint>('epochId'))} started`);
    }

    while (phase === Phase.Accumulating) {
      await this.#write('processOrders', [this.#o.processPage]);
      processTxs++;
      phase = await this.phase();
    }

    if (phase === Phase.Revealing) {
      const handle = await this.#read<Hex>('unwrapRequestId');
      const { value, proof } = await waitForPublicDecryption(this.#o.decryptor, handle, {
        retries: this.#o.decryptRetries,
        delayMs: this.#o.decryptDelayMs,
        sleep: this.#o.sleep,
        log,
      });
      executed = value;
      try {
        await this.#write('settleEpoch', [value, proof]);
      } catch (e) {
        // Someone else may have settled first (settlement is permissionless). Only rethrow if still revealing.
        if ((await this.phase()) === Phase.Revealing) throw e;
        log('epoch already settled by another caller');
      }
      log(`epoch revealed: executed=${value.toString()}`);
      phase = await this.phase();
    }

    while (phase === Phase.Distributing) {
      await this.#write('distribute', [this.#o.distributePage]);
      distributeTxs++;
      phase = await this.phase();
    }

    return { epochId: await this.#read('epochId'), started, processTxs, executed, distributeTxs, finalPhase: phase };
  }

  /** Long-running loop: run an epoch whenever one may start; resume any half-finished epoch first. */
  async loop({ intervalMs, signal }: { intervalMs: number; signal?: AbortSignal }) {
    while (!signal?.aborted) {
      try {
        if ((await this.phase()) !== Phase.Idle) await this.runEpoch({ start: false });
        else if (await this.canStart()) await this.runEpoch();
      } catch (e) {
        this.#o.log(`keeper error: ${e instanceof Error ? e.message : String(e)}`);
      }
      await this.#o.sleep(intervalMs);
    }
  }
}
