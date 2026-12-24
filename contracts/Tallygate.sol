// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AnomaNote} from "./AnomaNote.sol";

/// @notice The parts of AnomaPay's protocol adapter that Tallygate reads (anoma/pa-evm).
interface IAnomaProtocolAdapter {
    function isCommitmentTreeRootHistorical(bytes32 root) external view returns (bool);
    function isLogicRefDenied(bytes32 logicRef, bool consumed) external view returns (bool);
    function paused() external view returns (bool);
    function riscZeroVerifierPaused() external view returns (bool);
}

/// @notice The parts of AnomaPay's ERC-20 forwarder that Tallygate reads.
interface IAnomaForwarder {
    function getProtocolAdapter() external view returns (address);
    function getLogicRef() external view returns (bytes32);
}

/// @title Tallygate
/// @notice Opens for a private payment. A seller lists an item with a price and the keys of an AnomaPay Pay Address.
/// A buyer pays that address inside AnomaPay's shielded pool and puts the order into the random seed of the note
/// that the payment creates. The buyer then shows this contract the receipt. The contract rebuilds the note, checks
/// that AnomaPay's commitment tree contains it, and gives a pass to the account named in the order.
/// @dev It never holds money, has no owner and calls nothing that writes. AnomaPay's proof already guarantees that a
/// note in the tree is backed by tokens; a receipt only shows which note it is.
contract Tallygate {
    struct Item {
        address seller;
        address token;
        uint128 price;
        bytes32 valueRef;
        bytes32 nkCommitment;
    }

    /// @param salt The buyer's secret random value. Without it nobody can tell which order a note pays for.
    /// @param nonce The nonce of the note, which AnomaPay derives from the nullifiers of the payment.
    /// @param leafIndex The index of the note in the commitment tree.
    /// @param siblings The Merkle path, from the leaf level up.
    struct Receipt {
        bytes32 salt;
        bytes32 nonce;
        uint256 leafIndex;
        bytes32[] siblings;
    }

    enum Status {
        Valid,
        NoSuchItem,
        AnomaPayPaused,
        LogicDenied,
        NotInPool,
        AlreadyUsed
    }

    bytes32 public constant ORDER_DOMAIN = keccak256("Tallygate order v1");

    IAnomaForwarder public immutable FORWARDER;
    IAnomaProtocolAdapter public immutable ADAPTER;

    mapping(uint256 itemId => Item) private _items;
    uint256 public itemCount;
    mapping(bytes32 commitment => bool) public used;
    mapping(uint256 itemId => mapping(address holder => uint256)) public passes;

    event Listed(uint256 indexed itemId, address indexed seller, address token, uint128 price);
    event Claimed(uint256 indexed itemId, address indexed holder, bytes32 indexed commitment);

    error BadItem();
    error BadReceipt(Status status);

    constructor(IAnomaForwarder forwarder) {
        FORWARDER = forwarder;
        ADAPTER = IAnomaProtocolAdapter(forwarder.getProtocolAdapter());
    }

    /// @notice Lists an item. It cannot be changed later, so a buyer cannot be charged a new price after paying.
    /// @param valueRef SHA-256 of the authority key (65 bytes) and the encryption key (33 bytes) of the Pay Address.
    /// @param nkCommitment The nullifier key commitment of the Pay Address.
    function list(address token, uint128 price, bytes32 valueRef, bytes32 nkCommitment)
        external
        returns (uint256 itemId)
    {
        if (token == address(0) || price == 0 || valueRef == 0 || nkCommitment == 0) revert BadItem();
        itemId = itemCount++;
        _items[itemId] = Item(msg.sender, token, price, valueRef, nkCommitment);
        emit Listed(itemId, msg.sender, token, price);
    }

    function item(uint256 itemId) external view returns (Item memory) {
        return _items[itemId];
    }

    /// @notice The random seed the payment note must carry. It ties the note to one chain, one gate, one item and one
    /// holder, so a receipt copied from the mempool is useless to anybody else.
    function orderSeed(uint256 itemId, address holder, bytes32 salt) public view returns (bytes32) {
        return sha256(abi.encode(ORDER_DOMAIN, block.chainid, address(this), itemId, holder, salt));
    }

    /// @notice Checks a receipt without writing anything. A seller's server can call this with `eth_call` and
    /// deliver off chain; then the receipt never appears on the chain.
    function check(uint256 itemId, address holder, Receipt memory receipt)
        public
        view
        returns (Status status, bytes32 commitment)
    {
        Item memory it = _items[itemId];
        if (it.price == 0) return (Status.NoSuchItem, 0);
        // While AnomaPay is stopped, a note in its tree may be one that a broken verifier let in.
        if (ADAPTER.paused() || ADAPTER.riscZeroVerifierPaused()) return (Status.AnomaPayPaused, 0);

        bytes32 logicRef = FORWARDER.getLogicRef();
        // Denied for creation: such a note may be forged. Denied for consumption: the seller could not spend it.
        if (ADAPTER.isLogicRefDenied(logicRef, false) || ADAPTER.isLogicRefDenied(logicRef, true)) {
            return (Status.LogicDenied, 0);
        }

        commitment = AnomaNote.commitment(
            AnomaNote.Note({
                logicRef: logicRef,
                labelRef: AnomaNote.labelRef(address(FORWARDER), it.token),
                quantity: it.price,
                valueRef: it.valueRef,
                // An ephemeral note is a deposit or a withdrawal, not money the seller holds.
                isEphemeral: false,
                nonce: receipt.nonce,
                nkCommitment: it.nkCommitment,
                randSeed: orderSeed(itemId, holder, receipt.salt)
            })
        );
        bytes32 root = AnomaNote.root(commitment, receipt.leafIndex, receipt.siblings);
        if (!ADAPTER.isCommitmentTreeRootHistorical(root)) return (Status.NotInPool, commitment);
        if (used[commitment]) return (Status.AlreadyUsed, commitment);
        return (Status.Valid, commitment);
    }

    /// @notice Gives `holder` the pass. Anybody may send this for them, so the holder needs no gas.
    function claim(uint256 itemId, address holder, Receipt calldata receipt) external {
        (Status status, bytes32 commitment) = check(itemId, holder, receipt);
        if (status != Status.Valid) revert BadReceipt(status);
        used[commitment] = true;
        ++passes[itemId][holder];
        emit Claimed(itemId, holder, commitment);
    }
}
