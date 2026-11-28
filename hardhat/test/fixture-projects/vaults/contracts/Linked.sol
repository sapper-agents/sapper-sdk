// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

library Fees {
    function cut(uint256 amount) public pure returns (uint256) {
        return amount / 100;
    }
}

contract UsesFees {
    function fee(uint256 amount) external pure returns (uint256) {
        return Fees.cut(amount);
    }
}
