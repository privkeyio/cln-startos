import { copyFile } from 'fs/promises'
import { rescanBlockchain } from './actions/rescanBlockchain'
import { networks } from './fileModels/config'
import { storeJson } from './fileModels/store.json'
import { i18n } from './i18n'
import { sdk } from './sdk'

export const { createBackup, restoreInit } = sdk.setupBackups(
  async ({ effects }) => {
    // Every network's database is left out, not only the one in use: a node
    // switched between networks must never back up (and later restore) the
    // other network's stale channel state.
    const exclude = networks.flatMap((n) => [
      `${n}/lightning-rpc`,
      `${n}/lightningd.sqlite3`,
      `${n}/lightningd.sqlite3-wal`,
      `${n}/lightningd.sqlite3-shm`,
      `${n}/gossip_store`,
    ])

    return sdk.Backups.ofVolumes('main')
      .setOptions({
        exclude: [
          ...exclude,
          'data/app/application-cln.log',
          // What a recovery leaves under recovery/ (the safety copy, the
          // snapshots, the BLAKE2b instance, the archived SHA256d node):
          // channel state that must never come back from a backup. The
          // secrets and the reports beside them are kept.
          'recovery/**/*.sqlite3*',
          'recovery/**/gossip_store',
        ],
      })
      .setPostRestore(async (effects) => {
        // CLN's chanbackup plugin keeps emergency.recover describing the
        // CURRENT channel set, so once the restored node processes (and
        // forgets) the old channels, it rewrites the file without them.
        // Snapshot the restored copy first: it is the last file that can
        // rebuild recovery stubs for the pre-backup channels (lightning-cli
        // emergencyrecover / recoverchannel), and this copy is never touched.
        // Every network's copy, not only the one in use: a node restored on
        // regtest and later switched back to mainnet would otherwise have its
        // mainnet file rewritten before anything kept it.
        const stamp = new Date().toISOString().slice(0, 10)
        for (const network of networks) {
          const scb = `/media/startos/volumes/main/${network}/emergency.recover`
          await copyFile(scb, `${scb}.restored-${stamp}`).catch(() => {})
        }

        await storeJson.merge(effects, { restore: true })

        // A restored wallet database is empty: the balance reads zero until a
        // blockchain rescan re-discovers the wallet's coins, and nothing else
        // in the UI says so.
        await sdk.action.createOwnTask(effects, rescanBlockchain, 'important', {
          reason: i18n(
            'After restoring from backup, your on-chain balance reads zero until the blockchain is rescanned. Run this action with a blockheight from before your node was first created, prefixed with a hyphen (for example -800000). The rescan takes hours; the Synced health check stays red while it works — leave Core Lightning and Bitcoin running until it turns green.',
          ),
        })
      })
  },
)
