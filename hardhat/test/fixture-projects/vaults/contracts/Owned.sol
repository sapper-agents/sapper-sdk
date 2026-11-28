// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

abstract contract Owned {
    address public owner;

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }
}
