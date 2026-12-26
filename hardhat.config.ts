import toolbox from '@nomicfoundation/hardhat-toolbox-viem';
import { defineConfig } from 'hardhat/config';
import { bscRpc } from './src/rpc.js';

export default defineConfig({
  plugins: [toolbox],
  solidity: { version: '0.8.27', settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun' } },
  chainDescriptors: { 56: { name: 'BNB Smart Chain', chainType: 'l1', hardforkHistory: { osaka: { blockNumber: 0 } } } },
  networks: {
    bscFork: {
      type: 'edr-simulated',
      chainType: 'l1',
      chainId: 56,
      hardfork: 'osaka',
      forking: { url: bscRpc() },
    },
  },
});
