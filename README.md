# Tallygate

A contract that gives a pass for a private [AnomaPay](https://anomapay.app) payment on BNB Chain.

**Try it, no wallet needed: https://chenyiheng162-byte.github.io/tallygate/** Type the address that should get the pass and press "Pay privately": the gate opens. Then press "Steal it for another wallet": it stays shut. Both answers come from a public BNB Chain node that runs this contract against AnomaPay's live contracts. ([77 second video](https://chenyiheng162-byte.github.io/tallygate/pitch.mp4), no sound.)

![The page after a pretended payment: both halves of the stick fit and the gate is open](docs/page.png)

**Who it is for.** Anybody who sells access for USDT: tickets, memberships, downloads. With a normal transfer the buyer's wallet is public, and so are its balance and its other payments. AnomaPay hides which wallet paid, but then a contract cannot tell that anybody paid. Tallygate closes that gap: the shop lists an item, the buyer pays the shop inside AnomaPay's shielded pool, and any wallet the buyer names gets the pass. As long as a relayer sends the payment, the chain does not show which wallet paid.

**How far it is.** A prototype. A whole purchase ran on a local fork of BNB Chain against AnomaPay's deployed contracts, with nothing of AnomaPay's replaced: every AnomaPay transaction carried a real Groth16 proof, and the deployed verifier accepted it. On the page the payment is pretended. Not deployed, no real money, no audit. [What ran](#what-ran) lists what is real and what is replaced.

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

`sellerKeys` in `src/note.js` reads `valueRef` and `nkCommitment` from a Pay Address. The buyer's client makes the payment with AnomaPay's SDK and adds one step, `bindToOrder`:

```js
const order = { chainId: 56, gate, itemId, holder, salt };            // salt: 32 random bytes, keep them
const paid = logic.createTransferResource({                           // AnomaPay's SDK, as always
  forwarderAddress: FORWARDER, token: USDT, quantity: price, receiverPublicKeys: shopKeys,
});
const bound = bindToOrder(Resource, paid, orderSeed(order));          // the one extra step
```

The first step runs offline today, with no wallet, signing or sending:

```
npm run bind-order -- --gate 0x… --item 0 --holder 0x…
```

It makes the salt (keep it secret), prints the seed and the remaining buyer steps. What does not exist yet is the rest of that client: building and relaying the SDK payment around `bindToOrder`. Until somebody ships it, a buyer cannot pay from AnomaPay's official app, because the app cannot choose the seed; with a wrong seed the shop still gets the money and only the shop can refund.

From there the payment goes on as usual. `test/sdk.test.mjs` runs these lines with the SDK and compares the commitment with ours. `TreeEdge` computes the Merkle path from the hashes that the adapter stores, so the buyer does not download the other notes: read `commitmentCount` and `commitmentTreeLeftSiblings` just before the payment, then add the commitments created since.

A shop that delivers off chain can call `check` with `eth_call`. Then the receipt never goes on the chain, but the node that answers sees it: ask your own. `check` writes nothing, so such a shop must do two things itself: remember the commitments it has served (`check` returns them), and have the buyer sign with the holder's wallet, because anybody who has a copy of the receipt can show it.

## What ran

| | Real | Replaced |
| --- | --- | --- |
| `npm test` | Seeds, commitments, nullifiers and Pay Address keys give the same values as AnomaPay's SDK 2.0.1 | |
| `npm run test:fork` | On a local fork of BNB Smart Chain: AnomaPay's deployed adapter, tree, nullifier set, balance check and ERC-20 forwarder, plus Permit2 and USDT. Deposit, private payment, claim, withdrawal by the shop, and the attempts above. Before the replacement, the deployed verifier refuses an empty proof | The RISC Zero verifier accepts any proof |
| `npm run test:page` | The page in headless Chrome at three widths. A wrong address is refused. For every button a public BNB Chain node runs the compiled contract against AnomaPay's live contracts. If no node answers, the test checks instead that the page says so; `NODE_MUST_ANSWER=1` makes that a failure | The payment: `eth_call` state overrides place the contract, the item and the root of the pretended payment, for that one read |
| `npm run test:circuits` | The fork test again, with every transaction first run through AnomaPay's published compliance and token circuits (2.1.0). They accept the payment with our seed, and refuse a withdrawal that carries the shop's keys | The circuits run as plain Rust code, without making a proof. The verifier still accepts any proof |
| `real proof` workflow | The purchase on the same kind of fork with Groth16 proofs made with AnomaPay's public circuits, checked by AnomaPay's deployed RISC Zero verifier. The run is in `evidence/real-proof` | Nothing in AnomaPay. The chain is a local fork and the keys are made up for the test |

In the fork test a relayer sends the private payment, and a second deposit, made from the same test account, comes between the buyer's deposit and the payment, so the payment does not spend from the root of the first one. The recorded run is in `evidence/fork-run.json`: 279,248 gas for the deposit, 223,873 for the private payment and 141,368 for the claim. With real proofs (`evidence/real-proof/run.json`) the three took 502,114, 449,426 and 143,593 gas.

The fork test also compares AnomaPay's deployed RISC Zero verifier with the version `prover/Cargo.lock` pins: version, selector and control roots agree, and the deployed verifier accepted the proofs in `evidence/real-proof`.

Not done: no deployment on a public chain, no payment with real money, no audit.

## Run it

Node 22 or later.

```
npm ci
npm test
npm run test:fork
npm run test:circuits   # needs Rust
npm run test:proofs     # the recorded run with real proofs, repeated on a fork
npm run check:live      # the two deposit proofs against the live adapter
npm run web && npm run test:page   # 375, 390 and 1280 px wide; CHROME=/path/to/chrome if yours is not found
```

`test:page` finds Chrome itself (PATH, the usual Linux/macOS spots, Playwright's cache under `~/.cache/ms-playwright`) and adds `--no-sandbox` when run as root; set `CHROME=/path/to/chrome` to point it elsewhere, or `CHROME_NO_SANDBOX=1` to force that flag. If Chrome fails to start, the error includes its stderr.

`BSC_RPC` sets the node to fork from, and the node `check:live` asks. Unset, both use the default in `src/rpc.js`, `https://bsc-rpc.publicnode.com`. **The fork tests need an archive node**: they read state at an old block, and a node without archive answers `missing trie node` (the old default, `bsc-dataseed.binance.org`, also timed out in review). If you set `BSC_RPC`, point it at an archive-capable node. `npm run test:fork` took about three minutes in one measured run (173s; your network will differ), most of it waiting on that node. `npm run check:live` is a read-only `eth_call` against the live adapter (below), so it needs no archive. `npm run test:proofs` replays the recorded real-proof run on a fork; leave `BSC_RPC` unset for it, as explained under "With real proofs".

`check:live` sends nothing. It is an `eth_call` on BNB Smart Chain, with the test account's USDT and allowance set, and the code at that account cleared, for that one read (the account is Hardhat's public test key, which carries delegation code on BNB Chain): AnomaPay's deployed adapter accepts the two deposit transactions of the recorded run, and refuses each with one digit of the proof changed. The other two spend notes that exist only on the fork.

### With real proofs

Making a Groth16 proof needs x86-64 Linux with Docker, so `.github/workflows/real-proof.yml` does it on GitHub's free runners: one run writes down the four transactions and rehearses them without proofs, four runners prove one each, and a last run repeats the purchase on the same block against the deployed verifier. Checking those proofs needs neither: the run is in `evidence/real-proof`, so `npm run test:proofs` works on any machine. Leave `BSC_RPC` unset for that: the state of the forked block is saved with the proofs under the default node's address, and the node only has to say which chain it is on and its newest block. The keys in it are made up for the test.

## AnomaPay's contracts on BNB Smart Chain

| | |
| --- | --- |
| Protocol adapter | [`0x96F77C57a9fD3C3bD9fa249dEd3D81335BFD053b`](https://bscscan.com/address/0x96F77C57a9fD3C3bD9fa249dEd3D81335BFD053b) |
| ERC-20 forwarder | [`0x4902fDf89CaA9F5957892367FE6ef2fa65Daa607`](https://bscscan.com/address/0x4902fDf89CaA9F5957892367FE6ef2fa65Daa607) |
| RISC Zero verifier router | [`0x7C1B7b8fEB636eA9Ecd32152Bce2744a0EEf39C7`](https://bscscan.com/address/0x7C1B7b8fEB636eA9Ecd32152Bce2744a0EEf39C7) |

## Limits

- **AnomaPay's own app cannot choose the seed today.** The buyer needs a client built on the SDK. With a wrong seed the shop still gets the money, but the gate stays shut and only the shop can refund.
- **A claim is public.** It shows the item, the price, the pass holder and which note paid. It does not show who made that note.
- **The buyer must not send the payment.** A claim names the note, and the chain shows which account sent the transaction that made it. Let a relayer send it. Spend from the newest tree root too: a payment names the root it spends from, and an old one points at the deposit.
- **Deposits and withdrawals are public.** Deposit exactly the price just before you pay, and the link is easy to guess.
- **Upgrades.** AnomaPay's adapter can be upgraded. Tallygate reads the current logic from the forwarder, so when AnomaPay moves to a new token circuit, unclaimed receipts for old notes stop working. Claim soon after paying.
- **Availability.** AnomaPay decides where its app and services may be used. Tallygate does not change that, and the adapter's own checks still apply to every payment.

## Credits and licence

The contracts, `src`, `web` and tests are MIT. `prover` links AnomaPay's GPL-3.0 circuits, so it is GPL-3.0. The note and tree layouts come from [arm-risc0](https://github.com/anoma/arm-risc0), [pa-evm](https://github.com/anoma/pa-evm), [anomapay-erc20-forwarder](https://github.com/anoma/anomapay-erc20-forwarder) and [anomapay-erc20-resource](https://github.com/anoma/anomapay-erc20-resource).

This is an independent project, not run by AnomaPay or Heliax. It was built with AI assistance (Claude): design, code, tests and text.
