// The one default BNB Smart Chain node, shared by the fork, check:live and the page.
// It must serve archive state: the fork tests read old blocks, and a non-archive node
// answers "missing trie node". BSC_RPC overrides it for the Node scripts and the fork.
export const DEFAULT_BSC_RPC = 'https://bsc-rpc.publicnode.com';
// Page fallback only (latest state, no archive needed there).
export const FALLBACK_BSC_RPC = 'https://bsc-dataseed.bnbchain.org';
export const bscRpc = (env = process.env) => env.BSC_RPC || DEFAULT_BSC_RPC;
