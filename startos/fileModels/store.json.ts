import { FileHelper, z } from '@start9labs/start-sdk'
import { sdk } from '../sdk'

const shape = z.looseObject({
  rescan: z.number().optional().catch(undefined),
  // The keys from here to `finish` belong to the Recovery actions, which move
  // a node that followed the SHA256d chain past the split over to BLAKE2b.
  // All of them default to off, and nothing reads them on any other node.
  //
  // A recovery is in progress: the primary instance runs the SHA256d build on
  // the node's database, both Bitcoin services are required, and the Recovery
  // actions are offered. Cleared by Recovery: Finish.
  recovery: z.boolean().catch(false),
  // Set by the update from the stock package, whose database the fork has not
  // opened yet. `pending`: main has still to look at which chain the database
  // followed. `ask`: it stopped at or before the split, and the node stays stopped
  // until the user starts a recovery or skips it. Absent on every other node.
  recoveryCheck: z.enum(['pending', 'ask']).optional().catch(undefined),
  // Regtest only: the height at which the test chain activates BLAKE2b. The
  // SHA256d build refuses `dev-blake2b-activation-height` in the config file,
  // so during a recovery on regtest the height is kept here instead.
  blake2bActivationHeight: z.number().optional().catch(undefined),
  // Persisted --offline for the primary instance during a recovery: no peer
  // connections until it is turned off again.
  offline: z.boolean().catch(false),
  // The BLAKE2b instance exists: a copy of the database taken once every
  // channel close was broadcast, run offline by the fork under
  // recovery/blake2b/. Set by Recovery: Close All Channels; main creates the
  // copy. Cleared by Finish, which moves that data into place.
  blake2b: z.boolean().catch(false),
  // One-shot --rescan for the BLAKE2b instance's first start, from below the
  // split. Cleared only once that instance answers RPC, like `rescan`.
  blake2bRescan: z.number().optional().catch(undefined),
  // What Recovery: Status last read, per chain, already worded: the Split and
  // Withdraw dialogs show it, since their text only changes with the store.
  feeEstimates: z
    .looseObject({
      at: z.string(),
      sha256d: z.string().nullable(),
      blake2b: z.string().nullable(),
    })
    .optional()
    .catch(undefined),
  // When Recovery: Finish completed. Status and Diagnostics stay available on
  // such a node; everything else about the recovery is over.
  recoveryFinishedAt: z.string().optional().catch(undefined),
  // One-shot from Recovery: Finish: main deletes the gossip store gathered on
  // the SHA256d chain at its next start.
  wipeGossip: z.boolean().optional().catch(undefined),
  // Recovery: Finish was asked for. Written before the first file is moved, so
  // a move that was interrupted is completed at the next start, before any
  // lightningd exists; cleared once the move is done.
  finish: z
    .looseObject({
      force: z.boolean(),
      keepCopies: z.boolean(),
      at: z.string(),
    })
    .optional()
    .catch(undefined),
  restore: z.boolean().optional().catch(undefined),
  customExternalHosts: z.array(z.string()).catch([]),
  uiPasswordSet: z.boolean().optional().catch(undefined),
  // Verbatim: the companion's task compares it byte for byte.
  clearnetVpn: z
    .looseObject({
      config: z.string(),
      announce: z.string().nullable().catch(null),
    })
    .nullable()
    .catch(null),
})

export const storeJson = FileHelper.json(
  { base: sdk.volumes.main, subpath: '/store.json' },
  shape,
)
