import { defineConfig, mergeConfig } from 'vitest/config'
import contract from './vitest.contract.config'

// The contract suite, skipping every CLI still at the version that last passed
// it (see contract/README.md).
export default mergeConfig(contract, defineConfig({ test: { provide: { contractChangedOnly: true } } }))
