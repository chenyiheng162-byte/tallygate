import toolbox from '@nomicfoundation/hardhat-toolbox-viem';
import { defineConfig } from 'hardhat/config';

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
      forking: { url: process.env.BSC_RPC ?? 'https://bsc-rpc.publicnode.com' },
    },
  },
});
