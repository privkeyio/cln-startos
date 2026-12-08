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
    //Here a recovery always runs its SHA256d instance on knots-prerdts: the dependency id is the
    //constraint, not the chain the other service happens to follow. The recovery package let
    //the user choose, and anything else was a misconfiguration its Status complained about.
    if (!followsSha256d) {
      throw new Error(
        'This node is in a recovery but its Bitcoin Backend is not Knots (pre-RDTS). This package runs the SHA256d side of a recovery only on the service with the id knots-prerdts, whatever chain another service follows. In the recovery package, set the Bitcoin Backend to Knots (pre-RDTS), check Recovery: Status, then install this package again.',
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
  version: '#blake:26.6.10:7',
  releaseNotes: {
    en_US: `Requires StartOS 0.4.1 or later. Core Lightning v26.06.10-blake2b.5.

- With Tor Only on, the node no longer announces a public IP address enabled on the Peer interface. Only its Tor address is announced. An address that was already announced can stay in other nodes' records.
- Splice commands no longer wait forever when the peer disconnects or never sends its signatures. \`splice_signed\` waits 60 seconds by default, and the new \`splice-sigs-wait\` option changes that. It now fails with error 364 instead of 350 when the broadcast fails. Error 364 means the splice may still confirm, or already has, so look for its \`txid\` before splicing again.
- A \`close\` requested during a splice negotiation no longer stalls until the peer disconnects.
- A splice over several channels no longer closes a channel whose peer dropped before its \`splice_signed\`, and \`announcement_signatures\` arriving during a splice no longer fail it or close the channel.
- A channel whose splice confirmed instead of its mutual close no longer goes back to negotiating the close when the peer reconnects. A channel that an earlier version left in \`CLOSINGD_COMPLETE\` this way is closed unilaterally when Core Lightning first starts after this update.
- Dual-funded opens and RBFs that aren't finished yet are handled correctly after a restart, when they are mined and during a \`close\`.
- Two crashes are fixed when a reorg follows a unilateral close.
- The bundled bitcoin-cli is updated to 32.2.
- The web interface moves to CLN Application 26.12.2. It closes a gap in which a password that had just been replaced could still sign in, and it ships its own patched Node.js. Its transaction links still go to an explorer that follows BLAKE2b.
- New **Decode Invoice** action. It shows an invoice's amount, destination, description, expiry and network without paying anything.
- Pay Invoice no longer shows the invoice's own description next to the amount and destination, since the payee writes it and it could pass for payment details. Decode Invoice and the payment result still show it. Text that is not a Lightning invoice, and BOLT12 offers, are refused with a message that says so.
- A request from another service to pay an invoice can now fill in only the invoice. The amount, fee limit and confirmation are always yours to set.
- A payment that is still in flight when Pay Invoice stops waiting is now reported as pending, with its payment hash, instead of as failed. Do not pay a replacement invoice. Run Pay Invoice again with the same invoice to see the final result.
- General Settings can now set how long Core Lightning keeps failed forwards, failed payments, expired invoices and network events before deleting them. If you set these ages with \`lightning-cli setconfig\`, they move from \`config.setconfig\` into the main config the next time you save General Settings, and Core Lightning restarts if it is running.
- The Clams Remote setting is renamed **Websocket (port 7272)**, and its interface is now called **Websocket**. It is Core Lightning's general websocket listener, for any remote app that uses its websocket transport. It is still off unless you turn it on, and an existing setting is kept.
- The RPC interface on port 8080, which nothing listened on, is removed.
- If you are switching from Start9's own Core Lightning package with CLBOSS enabled, CLBOSS and its xrebalance plugin are removed from the plugin list, since this package does not ship them.
- With the clearnet VPN on, gRPC clients that connect from the LAN, a .local address, a VPN or the internet now get their replies. Those replies used to leave through the tunnel and never arrive.
- Known issue: wait until a splice has locked in, with the channel back in \`CHANNELD_NORMAL\`, before closing that channel, and ask your peer to do the same. If the splice is mined first, the channel can stay in \`CLOSINGD_COMPLETE\`. Restart Core Lightning within about 14 blocks of that. Later than that, run **Rescan Blockchain** with more blocks than have passed since the splice was mined. The same rescan is needed for a channel that was already stuck this way before this update and is not closed when Core Lightning starts.
- Known issue: if the connection drops or the node restarts between \`splice_update\` and \`splice_signed\`, the channel can force-close. Sign promptly, and don't restart in between.

If you are updating from a version before \`#blake:26.6.10:6\`, this update also brings:

- A splice-out no longer leaves the channel advertising an \`htlc_maximum_msat\` above its new capacity. Peers rejected that \`channel_update\`, so payments could not be routed through your side of the channel until Core Lightning restarted. No funds were at risk.

If you are updating from a version before \`#blake:26.6.10:5\`, this update also brings these security changes:

- The CLNrest address no longer contains a rune. Earlier versions put the web UI's rune in that address, where other services installed on the same server could read it, and that rune can spend the node's funds. It is revoked during this update. Check the node for withdrawals, payments, peers or configuration changes you do not recognize.
- Wallets set up with the CLNrest address or the web UI's Connect Wallet screen stop connecting. Reconnect them with the new **Show CLNrest Connection** action, which shows each CLNrest address with a rune for full access, or with a rune from **Create Rune**. Restart any service that connects to Core Lightning with full access so it picks up its new rune.
- The web UI now holds a rune that allows only what the UI does, and it can no longer read the node's keys, its RPC socket or any rune with full access. Its Connect Wallet screen shows the UI's own rune, which is not enough for a wallet such as Zeus.
- The web UI password is now generated by the **Create UI Password** action. Earlier versions let the first visitor to the UI choose it. If the UI has no password yet, a task asks you to create one. If you did not set the current password yourself, run **Reset UI Password**. Resetting it now restarts Core Lightning, which signs every browser out.
- Sling 4.3.3. It now releases the preimage for a rebalance only after checking its timelock, payment secret and final-hop onion fields. The \`sling-depleteuptoamount\` default is corrected to 2,000,000 sat. It was effectively 1000x that, so Sling can now draw large channels down further than before unless you set it yourself. Routes are limited to a timelock of 500 blocks per hop and 1008 in total, and \`maxhops\` to 20.

If you are updating from a version before \`#blake:26.6.10:4\`, this update also brings:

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
- The web interface was updated to CLN Application 26.09, a security release from its developers, since superseded by 26.12.2 above. Its transaction links still go to an explorer that follows BLAKE2b.
- Invoice runes created from the Connect Wallet screen now work with wallets. An invoice rune created there by an earlier version is removed during this update, so create a new one from the same screen.
- New Pay Invoice and Receive Payment actions.
- Create Rune asks what the rune may do: read-only, limited to restrictions you enter, or unrestricted.
- Certificates from the compromised eMudhra certificate authority are no longer trusted.

The watchtower and CLBOSS stay removed, since neither can follow BLAKE2b yet.

## Notes for operators

- Updating from \`#blake:26.6.10:3\` or later does not change the database.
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
