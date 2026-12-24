// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Recomputes the commitment of a token note of the Anoma Resource Machine and its place in the
/// commitment tree of the AnomaPay protocol adapter. The layout follows `Resource::commitment` in anoma/arm-risc0
/// and `MerkleTree.sol` in anoma/pa-evm. Everything is SHA-256.
library AnomaNote {
    struct Note {
        bytes32 logicRef;
        bytes32 labelRef;
        uint128 quantity;
        bytes32 valueRef;
        bool isEphemeral;
        bytes32 nonce;
        bytes32 nkCommitment;
        bytes32 randSeed;
    }

    bytes16 private constant PRF_PERSONALIZATION = "RISC0_ExpandSeed";
    uint8 private constant PRF_RCM = 1;

    function commitment(Note memory n) internal pure returns (bytes32) {
        bytes32 rcm = sha256(abi.encodePacked(PRF_PERSONALIZATION, PRF_RCM, n.randSeed, n.nonce));
        return sha256(
            abi.encodePacked(
                n.logicRef, n.labelRef, n.quantity, n.valueRef, n.isEphemeral, n.nonce, n.nkCommitment, rcm
            )
        );
    }

    /// @notice The label of a wrapped ERC-20: which forwarder holds it and which token it is.
    function labelRef(address forwarder, address token) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(forwarder, token));
    }

    /// @notice The tree root that `leaf` at `index` gives with these siblings, from the leaf level up.
    function root(bytes32 leaf, uint256 index, bytes32[] memory siblings) internal pure returns (bytes32 node) {
        node = leaf;
        for (uint256 i = 0; i < siblings.length; ++i) {
            node = index & 1 == 1
                ? sha256(abi.encodePacked(siblings[i], node))
                : sha256(abi.encodePacked(node, siblings[i]));
            index >>= 1;
        }
    }
}
