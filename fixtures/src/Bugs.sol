// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// An upgrade that drops the owner check: VaultV2 lets anyone withdraw.
contract Proxy {
    bytes32 constant IMPL = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    bytes32 constant ADMIN = 0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103;
    event Upgraded(address indexed implementation);
    event AdminChanged(address previousAdmin, address newAdmin);
    constructor(address impl) { _set(IMPL, impl); _set(ADMIN, msg.sender); emit Upgraded(impl); }
    function upgradeTo(address impl) external { require(msg.sender == _get(ADMIN), "admin"); _set(IMPL, impl); emit Upgraded(impl); }
    function changeAdmin(address a) external { require(msg.sender == _get(ADMIN), "admin"); emit AdminChanged(_get(ADMIN), a); _set(ADMIN, a); }
    function _set(bytes32 slot, address v) private { assembly { sstore(slot, v) } }
    function _get(bytes32 slot) private view returns (address v) { assembly { v := sload(slot) } }
    fallback() external payable {
        address impl = _get(IMPL);
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            switch ok case 0 { revert(0, returndatasize()) } default { return(0, returndatasize()) }
        }
    }
}

contract VaultV1 {
    address public owner;
    function init(address o) external { require(owner == address(0), "init"); owner = o; }
    function withdraw(address to, uint256 amount) external { require(msg.sender == owner, "owner"); payable(to).transfer(amount); }
    function totalAssets() external view returns (uint256) { return address(this).balance; }
    receive() external payable {}
}

contract VaultV2 {
    address public owner;
    function init(address o) external { require(owner == address(0), "init"); owner = o; }
    function withdraw(address to, uint256 amount) external { payable(to).transfer(amount); }
    function totalAssets() external view returns (uint256) { return address(this).balance; }
    receive() external payable {}
}
