// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Owned} from "./Owned.sol";

contract Vault is Owned {
    uint256 public immutable MAX_PAYOUT;

    constructor(uint256 maxPayout) {
        MAX_PAYOUT = maxPayout;
    }

    function initialize(address owner_) external {
        owner = owner_;
    }

    function fund() external payable {}

    function pay(address to, uint256 amount) external onlyOwner {
        require(amount <= MAX_PAYOUT, "above max");
        payable(to).transfer(amount);
    }

    function reserves() external view returns (uint256) {
        return address(this).balance;
    }
}
