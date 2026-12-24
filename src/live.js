// Runs Tallygate on a public BNB Chain node without deploying it. `eth_call` takes state overrides: the node puts
// the contract's code and one listed item at the gate's address, adds the root of a pretended payment to AnomaPay's
// set of roots, and then executes `check` against AnomaPay's deployed contracts. Nothing is written to the chain.
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytes, hex, uint } from './note.js';
import { ADAPTER } from './anomapay.js';

export const STATUS = ['Valid', 'NoSuchItem', 'AnomaPayPaused', 'LogicDenied', 'NotInPool', 'AlreadyUsed'];
const CHECK = '0x98f04897'; // check(uint256,address,(bytes32,bytes32,uint256,bytes32[]))
// The `_historicalRoots` mapping in CommitmentTree.sol of anoma/pa-evm, in its ERC-7201 namespace.
export const ROOTS_SLOT = 0x762a46a11c460b9bcb2bb98651da03b192a02e2a33ab26da9bf9ed53826bc903n;

const word = (v) => hex(uint(v, 32));
/** The storage slot of `mapping[key]`. */
export const slotOf = (key, mapping) => hex(keccak_256(bytes(word(key) + word(mapping).slice(2), 64)));

/** The `eth_call` parameters. `code` is the runtime code of the gate; `used` marks a note as already claimed. */
export function gateCall({ gate, code, item, order, receipt, root, used, block = 'latest' }) {
  const at = BigInt(slotOf(order.itemId, 0));
  const storage = {
    [word(at + 1n)]: word(item.token), [word(at + 2n)]: word(item.price),
    [word(at + 3n)]: item.valueRef, [word(at + 4n)]: item.nkCommitment,
    ...(used && { [slotOf(used, 2)]: word(1) }),
  };
  const data = [
    order.itemId, order.holder, 96, receipt.salt, receipt.nonce, receipt.leafIndex, 128, receipt.siblings.length, ...receipt.siblings,
  ].map((v) => word(v).slice(2)).join('');
  return [{ to: gate, data: CHECK + data }, block, {
    [gate]: { code, stateDiff: storage },
    ...(root && { [ADAPTER]: { stateDiff: { [slotOf(root, ROOTS_SLOT)]: word(1) } } }),
  }];
}

/** Reads the answer of `check`: the status and the commitment of the note the contract rebuilt. */
export function readAnswer(result) {
  const raw = bytes(result, 64);
  return { status: STATUS[Number(BigInt(hex(raw.subarray(0, 32))))], commitment: hex(raw.subarray(32)) };
}
