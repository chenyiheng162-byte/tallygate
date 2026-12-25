// AnomaPay's contracts on BNB Smart Chain, from anoma/pa-evm and anoma/anomapay-erc20-forwarder.
export const ADAPTER = '0x96F77C57a9fD3C3bD9fa249dEd3D81335BFD053b';
export const FORWARDER = '0x4902fDf89CaA9F5957892367FE6ef2fa65Daa607';
export const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
export const USDT = '0x55d398326f99059fF775485246999027B3197955';

const blob = [{ name: 'deletionCriterion', type: 'uint8' }, { name: 'blob', type: 'bytes' }];
const blobs = (name) => ({ name, type: 'tuple[]', components: blob });
const fn = (name, inputs, outputs, stateMutability = 'view') => ({
  type: 'function', name, stateMutability,
  inputs: inputs.map((type) => (typeof type === 'string' ? { type } : type)), outputs: outputs.map((type) => ({ type })),
});

export const adapterAbi = [
  fn('commitmentCount', [], ['uint256']),
  fn('commitmentTreeLeftSiblings', [], ['bytes32[]']),
  fn('latestCommitmentTreeRoot', [], ['bytes32']),
  fn('isCommitmentTreeRootHistorical', ['bytes32'], ['bool']),
  fn('paused', [], ['bool']),
  fn('owner', [], ['address']),
  fn('pause', [], [], 'nonpayable'),
  fn('denyLogicRefs', [{ type: 'tuple[]', components: [{ name: 'logicRef', type: 'bytes32' }, { name: 'consumed', type: 'bool' }] }], [], 'nonpayable'),
  fn('RISC_ZERO_VERIFIER_ROUTER', [], ['address']),
  fn('RISC_ZERO_VERIFIER_SELECTOR', [], ['bytes4']),
  fn('EMPTY_KIND_TREE_ROOT', [], ['bytes32']),
  fn('execute', [{
    name: 'transaction', type: 'tuple', components: [
      { name: 'actions', type: 'tuple[]', components: [
        { name: 'resources', type: 'tuple[]', components: [
          { name: 'consumed', type: 'bool' }, { name: 'tag', type: 'bytes32' }, { name: 'logicRef', type: 'bytes32' },
          { name: 'commitmentTreeRoot', type: 'bytes32' },
          { name: 'appData', type: 'tuple', components: ['resourcePayload', 'discoveryPayload', 'externalPayload', 'applicationPayload'].map(blobs) },
        ] },
        { name: 'unitDelta', type: 'tuple', components: [{ name: 'x', type: 'uint256' }, { name: 'y', type: 'uint256' }] },
        { name: 'actionTreeRoot', type: 'bytes32' },
      ] },
      { name: 'deltaProof', type: 'bytes' }, { name: 'aggregationProof', type: 'bytes' }, { name: 'kindTreeRoot', type: 'bytes32' },
    ],
  }], [], 'nonpayable'),
  { type: 'event', name: 'ActionExecuted', inputs: [
    { name: 'actionTreeRoot', type: 'bytes32' }, { name: 'nullifiers', type: 'bytes32[]' }, { name: 'consumedLogicRefs', type: 'bytes32[]' },
    { name: 'commitments', type: 'bytes32[]' }, { name: 'createdLogicRefs', type: 'bytes32[]' },
  ] },
];
export const forwarderAbi = [fn('getProtocolAdapter', [], ['address']), fn('getLogicRef', [], ['bytes32'])];
export const routerAbi = [fn('getVerifier', ['bytes4'], ['address']), fn('verify', ['bytes', 'bytes32', 'bytes32'], [])];
export const verifierAbi = [
  fn('verifier', [], ['address']), fn('VERSION', [], ['string']), fn('SELECTOR', [], ['bytes4']),
  fn('CONTROL_ROOT_0', [], ['bytes16']), fn('CONTROL_ROOT_1', [], ['bytes16']), fn('BN254_CONTROL_ID', [], ['bytes32']),
];

/**
 * Puts an order into a payment note built with the official SDK: call it on the resource that
 * `TransferLogic.createTransferResource` returns, before `PayloadBuilder` sets the nonce.
 * `Resource` is the class from `@anomaorg/arm-bindings`.
 */
export function bindToOrder(Resource, resource, seed) {
  const raw = seed.slice(2).match(/../g).map((x) => parseInt(x, 16));
  return Resource.decode({ ...resource.encode(), randSeed: btoa(String.fromCharCode(...raw)) });
}
