// Asks AnomaPay's adapter on the live BNB Chain about the recorded deposit proofs. It only reads: an eth_call, with
// the test account's USDT and allowance set, and its code cleared (somebody has put
// delegation code on this public Hardhat key), for that one call. Nothing is signed or sent.
// Transactions 3 and 4 of the run spend notes that exist only on the fork, so only the two deposits can be asked.
import { readFileSync } from 'node:fs';
import { createPublicClient, encodeAbiParameters, http, keccak256, maxUint256, parseEther, toHex } from 'viem';
import { ADAPTER, PERMIT2, USDT, adapterAbi } from '../src/anomapay.js';

const client = createPublicClient({ transport: http(process.env.BSC_RPC || 'https://bsc-dataseed.binance.org') });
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
    return `refused: ${e.cause?.signature ?? e.cause?.data?.errorName ?? e.shortMessage}`;
  }
}

console.log(`chain ${await client.getChainId()}, block ${await client.getBlockNumber()}`);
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
