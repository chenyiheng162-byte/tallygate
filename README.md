# Tallygate

A contract that gives a pass for a private [AnomaPay](https://anomapay.app) payment on BNB Chain.

A shop lists an item. A buyer pays the shop inside AnomaPay's shielded pool, then opens the gate with any wallet. The contract checks that the shop got the right amount. The chain does not show which wallet paid.

The name comes from the tally stick, an old receipt: notch a stick, split it, and only the two true halves fit.

## The idea

Every AnomaPay note has a 32-byte random seed, and AnomaPay's circuits accept any value there. Tallygate puts a hash of the order into it:

```
seed = sha256(domain, chain id, gate, item, pass holder, secret salt)
```

So the note commitment that AnomaPay stores on chain also commits to the order. It looks like every other commitment. To claim, the buyer shows the salt and the note's place in the tree. `Tallygate.check` then

1. rebuilds the note from the shop's keys, the listed price, the token and the seed;
2. computes the root that the Merkle path leads to;
3. asks AnomaPay's protocol adapter whether that was ever a root of its tree.

The contract holds no money, has no owner, and calls nothing in AnomaPay that writes. AnomaPay's proofs already guarantee that a note in the tree is backed by tokens.

| Attempt | Why the gate stays shut |
| --- | --- |
| Copy a claim from the mempool for another wallet | The seed names the pass holder |
| Pay less, or pay yourself | The contract fills in the listed price and the shop's keys |
| Withdraw to yourself and show that commitment | Withdrawals are ephemeral notes; the contract rebuilds a persistent one |
| Use a receipt twice | Each commitment counts once |
| Pay while AnomaPay is paused or its logic is denied | The gate shuts until AnomaPay runs again |

## Use it

```solidity
uint256 id = gate.list(USDT, 5 ether, valueRef, nkCommitment); // the shop, once
gate.claim(id, holder, receipt);                               // anybody, for the holder
require(gate.passes(id, msg.sender) > 0);                      // your contract
```

`sellerKeys` in `src/note.js` reads `valueRef` and `nkCommitment` from a Pay Address. `bindToOrder` in `src/anomapay.js` puts the seed into a resource made with AnomaPay's SDK. `TreeEdge` computes the Merkle path from the hashes that the adapter stores, so the buyer does not download the other notes: read `commitmentCount` and `commitmentTreeLeftSiblings` just before the payment, then add the commitments created since.

A shop that delivers off chain can call `check` with `eth_call`. Then the receipt is never published.

## What ran

| | Real | Replaced |
| --- | --- | --- |
| `npm test` | Seeds, commitments, nullifiers and Pay Address keys give the same values as AnomaPay's SDK 2.0.1 | |
| `npm run test:fork` | On a local fork of BNB Smart Chain: AnomaPay's deployed adapter, tree, nullifier set, balance check and ERC-20 forwarder, plus Permit2 and USDT. Deposit, private payment, claim, withdrawal by the shop, and the attempts above | The RISC Zero verifier accepts any proof |
| `npm run test:page` | The page in headless Chrome at two widths | The payment, as the page says |
| `real proof` workflow | First the purchase through AnomaPay's circuits without a proof, then the same with Groth16 proofs and nothing replaced | **Written, but neither compiled nor run yet** |

The recorded fork run is in `evidence/fork-run.json`: 261,245 gas for the deposit, 187,806 for the private payment and 141,367 for the claim. The first two would cost more with a real proof.

The fork test also compares AnomaPay's deployed RISC Zero verifier with the version `prover/Cargo.lock` pins: version, selector and control roots agree, so it should accept proofs from this prover. No such proof has been made yet.

Not done: no deployment on a public chain, no payment with real money, no audit.

## Run it

Node 22 or later.

```
npm ci
npm test
npm run test:fork
npm run web && CHROME=/path/to/chrome npm run test:page
```

`BSC_RPC` sets the node to fork from. The real proof needs x86-64 Linux with Docker; see `.github/workflows/real-proof.yml`.

## Limits

- **AnomaPay's own app cannot choose the seed today.** The buyer needs a client built on the SDK. With a wrong seed the shop still gets the money, but the gate stays shut and only the shop can refund.
- **A claim is public.** It shows the item, the price, the pass holder and which note paid. It does not show who made that note.
- **Deposits and withdrawals are public.** Deposit exactly the price just before you pay, and the link is easy to guess.
- **Upgrades.** AnomaPay's adapter can be upgraded. Tallygate reads the current logic from the forwarder, so when AnomaPay moves to a new token circuit, unclaimed receipts for old notes stop working. Claim soon after paying.
- **Availability.** AnomaPay decides where its app and services may be used. Tallygate does not change that, and the adapter's own checks still apply to every payment.

## Credits and licence

The contracts, `src`, `web` and tests are MIT. `prover` links AnomaPay's GPL-3.0 circuits, so it is GPL-3.0. The note and tree layouts come from [arm-risc0](https://github.com/anoma/arm-risc0), [pa-evm](https://github.com/anoma/pa-evm), [anomapay-erc20-forwarder](https://github.com/anoma/anomapay-erc20-forwarder) and [anomapay-erc20-resource](https://github.com/anoma/anomapay-erc20-resource).

This is an independent project, not run by AnomaPay or Heliax. It was built with AI assistance (Claude): design, code, tests and text.
