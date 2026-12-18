/**
 * The subset of the Darkstop ABI the keeper and the frontend use. Hand-written so neither depends on build
 * artifacts; `test/Keeper.test.ts` checks it against the compiled artifact so it cannot drift silently.
 */
export const darkstopAbi = [
  { type: 'function', name: 'phase', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint8' }] },
  { type: 'function', name: 'epochId', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'uint64' }] },
  { type: 'function', name: 'keeper', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
  { type: 'function', name: 'paused', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'bool' }] },
  {
    type: 'function',
    name: 'lastEpochStart',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint64' }],
  },
  {
    type: 'function',
    name: 'activeOrderCount',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'activeOrderIdAt',
    stateMutability: 'view',
    inputs: [{ name: 'i', type: 'uint256' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'unwrapRequestId',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'bytes32' }],
  },
  {
    type: 'function',
    name: 'params',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { name: 'minBatchOrders', type: 'uint32' },
      { name: 'minOrderSize', type: 'uint64' },
      { name: 'maxSellPerEpoch', type: 'uint64' },
      { name: 'maxSlippageBps', type: 'uint16' },
      { name: 'maxOracleAge', type: 'uint32' },
      { name: 'minEpochInterval', type: 'uint32' },
      { name: 'maxActiveOrders', type: 'uint32' },
      { name: 'kJitter', type: 'uint32' },
    ],
  },
  { type: 'function', name: 'startEpoch', stateMutability: 'nonpayable', inputs: [], outputs: [] },
  {
    type: 'function',
    name: 'processOrders',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'maxCount', type: 'uint32' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'settleEpoch',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'executed', type: 'uint64' },
      { name: 'decryptionProof', type: 'bytes' },
    ],
    outputs: [],
  },
  {
    type: 'function',
    name: 'distribute',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'maxCount', type: 'uint32' }],
    outputs: [],
  },
  {
    type: 'function',
    name: 'placeOrder',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'encAmount', type: 'bytes32' },
      { name: 'encTrigger', type: 'bytes32' },
      { name: 'encIsStop', type: 'bytes32' },
      { name: 'inputProof', type: 'bytes' },
    ],
    outputs: [{ name: 'orderId', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'cancelOrder',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'orderId', type: 'uint256' }],
    outputs: [],
  },
  { type: 'function', name: 'claim', stateMutability: 'nonpayable', inputs: [], outputs: [] },
  {
    type: 'function',
    name: 'getOrder',
    stateMutability: 'view',
    inputs: [{ name: 'orderId', type: 'uint256' }],
    outputs: [
      { name: 'owner', type: 'address' },
      { name: 'active', type: 'bool' },
      { name: 'amount', type: 'bytes32' },
      { name: 'trigger', type: 'bytes32' },
      { name: 'isStop', type: 'bytes32' },
    ],
  },
  {
    type: 'function',
    name: 'claimableOf',
    stateMutability: 'view',
    inputs: [{ name: 'user', type: 'address' }],
    outputs: [{ name: '', type: 'bytes32' }],
  },
  { type: 'function', name: 'cBase', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
  { type: 'function', name: 'cQuote', stateMutability: 'view', inputs: [], outputs: [{ name: '', type: 'address' }] },
  {
    type: 'event',
    name: 'OrderPlaced',
    inputs: [
      { name: 'orderId', type: 'uint256', indexed: true },
      { name: 'owner', type: 'address', indexed: true },
    ],
  },
  {
    type: 'event',
    name: 'OrderCancelled',
    inputs: [
      { name: 'orderId', type: 'uint256', indexed: true },
      { name: 'owner', type: 'address', indexed: true },
    ],
  },
] as const;

/** Phase enum of `Darkstop.Phase`. */
export const Phase = { Idle: 0, Accumulating: 1, Revealing: 2, Distributing: 3 } as const;
