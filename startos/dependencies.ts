import {
  depBitcoindDescription,
  depKnotsPrerdtsDescription,
} from './manifest/i18n'
import { sdk } from './sdk'
import { inRecovery, sha256dBackend } from './utils'

const bitcoind = sdk.Dependency.required('bitcoind', {
  description: depBitcoindDescription,
  metadata: {
    title: 'Bitcoin',
    icon: 'https://raw.githubusercontent.com/Start9Labs/bitcoin-core-startos/feec0b1dae42961a257948fe39b40caf8672fce1/dep-icon.svg',
  },
  // Only Knots schedules the change of proof of work, so only Knots serves the BLAKE2b headers this
  // build needs. A range names one flavor, so Start9's Core and #knotsprerdts ranges never admit it.
  versionRange: '>=#knots:29.4.1:4',
  kind: 'running',
  healthChecks: ['bitcoind', 'sync-progress'],
})

// A node that followed the SHA256d chain past the split closes its channels
// and moves its coins there before it comes over, so for the length of that
// recovery it needs the Bitcoin service that still follows SHA256d as well.
// A dependency is identified by package id, and knots-prerdts is the same
// package under another id. Never enabled on any other node.
const knotsPrerdts = sdk.Dependency.optional(sha256dBackend, {
  description: depKnotsPrerdtsDescription,
  metadata: {
    title: 'Bitcoin (SHA256d)',
    icon: 'https://raw.githubusercontent.com/Start9Labs/bitcoin-core-startos/feec0b1dae42961a257948fe39b40caf8672fce1/dep-icon.svg',
  },
  versionRange: '>=#knotsprerdts:29.3:29',
  kind: 'running',
  healthChecks: ['bitcoind', 'sync-progress'],
  enabled: ({ effects }) => inRecovery(effects),
})

export const dependencies = sdk.Dependencies.of()
  .addDependency(bitcoind)
  .addDependency(knotsPrerdts)
