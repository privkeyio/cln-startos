import { stat } from 'fs/promises'
import { T } from '@start9labs/start-sdk'
import { clnConfig, lightningNetwork } from '../fileModels/config'
import { storeJson } from '../fileModels/store.json'
import { i18n } from '../i18n'
import {
  databaseBlocks,
  regtestActivationHeight,
  sameBlock,
  sha256dHeaderBytes,
  splitHeights,
} from './chain'
import { preRecoveryBackup } from './instance'
import { audit, host } from './snapshot'
import { CliError, withChainsUnchecked } from './tools'

/**
 * A node that arrives from the stock package brings a database the fork has
 * not opened. Once the fork opens it, it is upgraded and the SHA256d build
 * can no longer run it, so what happens to it is settled here, before any
 * lightningd starts.
 */

/** The update edge from the stock package: safety copy first, then the mark. */
export const markRecoveryCheck = async ({
  effects,
}: {
  effects: T.Effects
}) => {
  const backup = await preRecoveryBackup(await lightningNetwork())
  await storeJson.merge(effects, { recoveryCheck: 'pending' })
  await audit('recovery-check-pending', backup)
}

export type Verdict =
  /** Nothing to recover: the fork may open the database. */
  | { kind: 'normal'; reason: string }
  /** The database stops before the split: the user decides. */
  | { kind: 'ask'; tip: number }
  /** The database followed SHA256d past the split. */
  | { kind: 'recovery'; height: number }
  /** Cannot tell yet. Nothing starts, and the check runs again. */
  | { kind: 'wait'; message: string }

const wait = (message: string): Verdict => ({ kind: 'wait', message })

/**
 * Reads which chain the database followed. Needs the Bitcoin service only
 * when the database reaches the split height: then its blocks are compared
 * with the BLAKE2b chain's, and a service that is absent, on the wrong chain
 * or still syncing gives `wait`, never a guess.
 */
export async function recoveryVerdict(effects: T.Effects): Promise<Verdict> {
  const network = await lightningNetwork()
  const heights = await splitHeights(network)
  if (!heights) {
    return wait(
      i18n(
        'The BLAKE2b test activation height is not set, so the split height is unknown.',
      ),
    )
  }
  const database = host(`${network}/lightningd.sqlite3`)
  const present = await stat(database).then(
    () => true,
    (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? false : null),
  )
  if (present === null) {
    return wait(i18n("Core Lightning's database could not be read."))
  }
  if (!present) return { kind: 'normal', reason: 'no database' }

  return withChainsUnchecked(effects, 'recovery-check', async (chains) => {
    const tools = chains.sha256d
    let blocks: Awaited<ReturnType<typeof databaseBlocks>>
    try {
      // No lightningd exists yet, so a journal left by a kill may be replayed.
      const rows = await tools.sqlite<{ height: number; hash: string }>(
        'SELECT height, lower(hex(hash)) AS hash FROM blocks ORDER BY height',
        { recover: true },
      )
      blocks = rows.map((r) => ({
        height: r.height,
        hash: (r.hash.match(/../g) ?? []).reverse().join(''),
      }))
    } catch (e) {
      return wait(
        i18n("Core Lightning's database could not be read: ${error}", {
          error: e instanceof Error ? e.message : String(e),
        }),
      )
    }
    const tip = blocks.at(-1)
    if (!tip) return { kind: 'normal', reason: 'database holds no blocks' }
    if (tip.height < heights.split) return { kind: 'ask', tip: tip.height }

    // From here the answer depends on the BLAKE2b chain's own blocks.
    let info: { blocks: number; headers: number; initialblockdownload: boolean }
    let activationHeader: string
    try {
      info = await tools.bitcoin('getblockchaininfo')
      if (info.blocks < heights.activation) {
        return wait(
          i18n(
            'The Bitcoin service is still syncing: block ${blocks} of ${headers}.',
            { blocks: info.blocks, headers: info.headers },
          ),
        )
      }
      activationHeader = await tools.bitcoinText('getblockheader', [
        await tools.bitcoinText('getblockhash', [heights.activation]),
        false,
      ])
    } catch (e) {
      return wait(
        i18n('The Bitcoin service is not answering: ${error}', {
          error: e instanceof CliError ? e.message : String(e),
        }),
      )
    }
    if (activationHeader.length / 2 === sha256dHeaderBytes) {
      return wait(
        i18n(
          'The Bitcoin service is not on the BLAKE2b chain. Core Lightning needs one that is.',
        ),
      )
    }
    // A regtest chain whose last block is a day old reports initial block
    // download for ever; there, only the header count is compared.
    const downloading = info.initialblockdownload && network !== 'regtest'
    if (downloading || info.headers - info.blocks > 1) {
      return wait(
        i18n(
          'The Bitcoin service is still syncing: block ${blocks} of ${headers}.',
          { blocks: info.blocks, headers: info.headers },
        ),
      )
    }
    // The first block at or after the split, and the tip: on either chain
    // every block after the split differs, so two are enough.
    const first = blocks.find((b) => b.height >= heights.split) ?? tip
    try {
      for (const block of [first, tip]) {
        if (block.height > info.blocks) {
          return { kind: 'recovery', height: block.height }
        }
        const backend = await tools.bitcoinText('getblockhash', [block.height])
        if (!sameBlock(block.hash, backend)) {
          return { kind: 'recovery', height: block.height }
        }
      }
    } catch (e) {
      return wait(
        i18n('The Bitcoin service is not answering: ${error}', {
          error: e instanceof CliError ? e.message : String(e),
        }),
      )
    }
    return { kind: 'normal', reason: 'database is on the BLAKE2b chain' }
  })
}

/**
 * Puts the node into recovery. On regtest the test activation height moves
 * from the config file to the store first: the SHA256d build refuses the
 * option, and the fork gets it back on its command line afterwards.
 */
export async function enterRecovery(effects: T.Effects) {
  if ((await lightningNetwork()) === 'regtest') {
    const height = await regtestActivationHeight()
    const form = await clnConfig.read().once()
    if (height) {
      await storeJson.merge(effects, { blake2bActivationHeight: height })
      await clnConfig.merge(effects, {
        raw: {
          ...(form?.raw ?? {}),
          'dev-blake2b-activation-height': undefined,
        },
      })
    }
  }
  await storeJson.merge(effects, { recovery: true, recoveryCheck: undefined })
}

export const askMessage = () =>
  i18n(
    'Not started. This node stopped before the chain split, so its coins and channels still exist on the SHA256d chain too. Run "Recovery: Start" to claim them there first, or "Recovery: Skip" to go straight to BLAKE2b. Skipping cannot be undone.',
  )

/**
 * Settles a pending check. Returns null when lightningd may start, or the
 * reason it may not.
 */
export async function settleRecoveryCheck(
  effects: T.Effects,
): Promise<string | null> {
  const check = await storeJson.read((s) => s.recoveryCheck).once()
  if (!check) return null
  if (check === 'ask') return askMessage()
  const verdict = await recoveryVerdict(effects)
  if (verdict.kind === 'wait') {
    return i18n('Not started yet. ${reason}', { reason: verdict.message })
  }
  await audit('recovery-check', verdict)
  if (verdict.kind === 'normal') {
    await storeJson.merge(effects, { recoveryCheck: undefined })
    return null
  }
  if (verdict.kind === 'recovery') {
    await enterRecovery(effects)
    return null
  }
  await storeJson.merge(effects, { recoveryCheck: 'ask' })
  return askMessage()
}
