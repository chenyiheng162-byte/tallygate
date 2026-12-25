// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @dev TEST ONLY. Stands in for the RISC Zero verifier before any proof is made. `tallygate-prover dry` writes the
/// program and the journal hash that its proof would be about; AnomaPay's adapter must ask about exactly the same two.
contract RehearsalVerifier {
    error AnotherStatement(bytes32 imageId, bytes32 journalDigest);

    function verify(bytes calldata seal, bytes32 imageId, bytes32 journalDigest) external pure {
        if (keccak256(seal[4:]) != keccak256(abi.encode(imageId, journalDigest))) {
            revert AnotherStatement(imageId, journalDigest);
        }
    }

    function paused() external pure returns (bool) {
        return false;
    }
}
