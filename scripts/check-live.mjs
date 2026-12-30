// Asks AnomaPay's adapter on the live BNB Chain about the recorded deposit proofs. It only reads: an eth_call, with
// the test account's USDT and allowance set, and its code cleared (somebody has put
// delegation code on this public Hardhat key), for that one call. Nothing is signed or sent.
// Transactions 3 and 4 of the run spend notes that exist only on the fork, so only the two deposits can be asked.
import { readFileSync } from 'node:fs';
import { ContractFunctionRevertedError, createPublicClient, encodeAbiParameters, ExecutionRevertedError, http, keccak256, maxUint256, parseEther, toHex } from 'viem';
import { ADAPTER, PERMIT2, USDT, adapterAbi } from '../src/anomapay.js';
import { bscRpc } from '../src/rpc.js';

const client = createPublicClient({ transport: http(bscRpc()) });
const buyer = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'; // Hardhat's first test account
const slot = (address, at) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [address, at]));
const allowance = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [PERMIT2, slot(buyer, 2n)]));
const word = (n) => toHex(n, { size: 32 });
const stateOverride = [
  { address: buyer, code: '0x' },
  { address: USDT, stateDiff: [{ slot: slot(buyer, 1n), value: word(parseEther('100')) }, { slot: allowance, value: word(maxUint256) }] },
];
const VERIFICATION_FAILED = '0x439cc0cd'; // VerificationFailed()

async function ask(tx) {
  try {
    await client.simulateContract({ address: ADAPTER, abi: adapterAbi, functionName: 'execute', args: [tx], account: buyer, stateOverride });
    return 'accepted';
  } catch (e) {
    // Only a revert is the contract's answer. A rate limit or a lost connection says nothing about the proof.
    const revert = e.walk?.((x) => x instanceof ContractFunctionRevertedError || x instanceof ExecutionRevertedError);
    if (!revert) return `the node did not answer: ${e.shortMessage ?? e.message}`;
    if (!revert.raw || revert.raw === '0x') return 'refused without a reason';
    return `refused: ${revert.signature ?? revert.data?.errorName ?? revert.raw.slice(0, 10)}`;
  }
}

// A node that is down, or a mistyped BSC_RPC, gets one line, not a stack trace. The URL stays out of it: it may hold a key.
try {
  console.log(`chain ${await client.getChainId()}, block ${await client.getBlockNumber()}`);
} catch (e) {
  console.error(`the node did not answer: ${e.shortMessage ?? 'request failed'} Check BSC_RPC, or try again later.`);
  process.exit(1);
}
for (const n of [1, 2]) {
  const tx = JSON.parse(readFileSync(`evidence/real-proof/${n}.proof.json`, 'utf8'));
  const proof = tx.aggregationProof;
  const damaged = proof.slice(0, 100) + (proof[100] === '0' ? '1' : '0') + proof.slice(101);
  const good = await ask(tx);
  const bad = await ask({ ...tx, aggregationProof: damaged });
  console.log(`deposit ${n} as recorded: ${good}`);
  console.log(`deposit ${n} with one digit of the proof changed: ${bad}`);
  if (good !== 'accepted' || !bad.includes(VERIFICATION_FAILED)) process.exitCode = 1;
}
