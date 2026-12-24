// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @dev TEST ONLY. The fork test puts this code at the address of the RISC Zero verifier of the forked chain, because
/// the real proof needs a prover. Every other contract in that test is the real mainnet one.
contract AcceptAnyProof {
    function verify(bytes calldata, bytes32, bytes32) external pure {}

    function paused() external pure returns (bool) {
        return false;
    }
}
