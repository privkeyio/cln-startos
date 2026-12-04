import { IMPOSSIBLE, T, VersionInfo } from '@start9labs/start-sdk'
import { access, readFile, rm } from 'fs/promises'
import { removeDroppedPlugins } from '../fileModels/config'
import { storeJson } from '../fileModels/store.json'
import { audit } from '../recovery/snapshot'
import { sdk } from '../sdk'

//CLBOSS and the watchtower client are no longer shipped, so a config that loaded either
//names a binary that is not there and lightningd exits at startup. Every edge into this
//version runs this. Versions before #blake:26.6.10:0 reach this one through it, so they also
//run its invoice rune removal.
//The RPC socket now lives on the public volume, so the one an earlier version left in main is
//removed.
const removePluginsAndOldSocket = async ({
  effects,
}: {
  effects: T.Effects
}) => {
  await removeDroppedPlugins(effects)
  await rm(sdk.volumes.main.subpath('./bitcoin/lightning-rpc'), { force: true })
}

//Arriving from the recovery package (github.com/chrisguida/cln-startos, flavor `recovery`), which
//did the same recovery this package now does itself, with the same files and the same store keys.
//A recovery in progress carries on here where it was. A finished one left the volume in this
//package's layout, with the SHA256d data archived under recovery/sha256d; it is marked finished
//so that Recovery: Status stays available. StartOS keeps the recovery package installed when
//this throws.
const arriveFromRecovery = async ({ effects }: { effects: T.Effects }) => {
  const main = (path: string) => sdk.volumes.main.subpath(path)
  //bitcoinBackend is not in this package's store model: read the file as it is.
  const store: Record<string, unknown> = await readFile(
    main('./store.json'),
    'utf-8',
  ).then(
    (s) => JSON.parse(s),
    () => ({}),
  )
  const followsSha256d = store.bitcoinBackend === 'knots-prerdts'

  if (store.recovery) {
    //Here a recovery always runs its SHA256d instance on knots-prerdts. The recovery package
    //let the user choose, and anything else was a misconfiguration its Status complained about.
    if (!followsSha256d) {
      throw new Error(
        'This node is in a recovery but its Bitcoin Backend is not Knots (pre-RDTS). In the recovery package, set the Bitcoin Backend to Knots (pre-RDTS), check Recovery: Status, then install this package again.',
      )
    }
  } else {
    if (followsSha256d) {
      throw new Error(
        'This node follows the SHA256d chain (Bitcoin Backend is Knots pre-RDTS) outside a recovery. This package runs on the BLAKE2b chain.',
      )
    }
    const archived = await access(main('./recovery/sha256d')).then(
      () => true,
      () => false,
    )
    if (archived && !store.recoveryFinishedAt) {
      await storeJson.merge(effects, {
        recoveryFinishedAt: new Date().toISOString(),
      })
    }
  }
  await audit('arrive-from-recovery-package', {
    recovery: !!store.recovery,
    blake2b: !!store.blake2b,
    finish: store.finish ?? null,
  })
  await removePluginsAndOldSocket({ effects })
}

export const current = VersionInfo.of({
  version: '#blake:26.6.10:4',
  releaseNotes: {
    en_US: `Requires StartOS 0.4.1 or later. Core Lightning v26.06.10-blake2b.3, which we recommend if you splice.

- When a splice locks, the node now stops watching the channel's earlier funding output. A restart that locks a splice while the node is still catching up on blocks no longer stops the node, and the channel keeps the splice's short channel id.
- The Sling rebalancing plugin works again. It is now built against this node's own RPC library, so it reads the channel type BLAKE2b channels report.

If you are updating from a version before \`#blake:26.6.10:3\`, this update also brings:

- After a splice changes the channel reserves, the node keeps the earlier reserves for its own payments until the peer has had a chance to switch, and accepts the peer's payments under the earlier reserves on that connection. This avoids channel failures with peers that switch at a different point, including Lightning Fork.
- A splice that leaves the channel's opener below the reserve no longer stops the channel.
- Splice negotiation now checks the channel reserve, and a splice script's \`100%\` now means the funds that can leave while keeping the reserve, not the whole balance.
- renepay accounts correctly for payment parts it did not send itself, and gossip processing is limited per peer.
- Fixes memory use growing while the service runs.
- Services that depend on Core Lightning now connect through a separate volume, either with a rune limited to invoices and payments or with full control of the node through its RPC socket, gRPC or admin rune. Services that use the RPC socket need their own update to keep connecting.
- Peers can now connect to your node over its IPv6 addresses.

If you are updating from a version before \`#blake:26.6.10:0\`, this update also brings:

- The fixes from Core Lightning v26.06.10-blake2b.1, based on upstream v26.06.10, which fix security-relevant bugs: onchaind HTLC resolution, dual-funding and splice fixes, and gossip size limits.
- Channels funded before the BLAKE2b activation are treated as private in gossip.
- Transactions and PSBTs whose outputs exceed the maximum money supply are refused.
- xpay holds payments until its startup requests have answered, and renepay handles failed payment routes more carefully.
- The web interface moves to CLN Application 26.09, a security release from its developers. Its transaction links still go to an explorer that follows BLAKE2b.
- Invoice runes created from the Connect Wallet screen now work with wallets. An invoice rune created there by an earlier version is removed during this update, so create a new one from the same screen.
- New Pay Invoice and Receive Payment actions.
- Create Rune asks what the rune may do: read-only, limited to restrictions you enter, or unrestricted.
- Certificates from the compromised eMudhra certificate authority are no longer trusted.
- The bundled bitcoin-cli is updated to 32.1.

The watchtower and CLBOSS stay removed, since neither can follow BLAKE2b yet.

## Notes for operators

- Updating from \`#blake:26.6.10:3\` does not change the database.
- Updating from an earlier version upgrades the node's database once, at its first start. Earlier versions cannot use the upgraded database, so back up before updating if you may need to go back.
- If the node stops with "80-byte header", its Bitcoin service is not following BLAKE2b. Point it at one that is.
- Channels opened with \`v26.06.7-blake2b.1\` to \`.3\` do not use unified signatures. Close them and open new ones.`,
  },
  migrations: {
    up: removePluginsAndOldSocket,
    //Refuse every downgrade. Channels opened here negotiate unified signing, and a build without it
    //computes a different signature hash, so it cannot close them. lightning-downgrade refuses for
    //the same reason.
    down: IMPOSSIBLE,
    other: {
      ['>=#recovery:26.6.10:0']: {
        up: arriveFromRecovery,
      },
    },
  },
})
