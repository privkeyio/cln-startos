import { stat } from 'fs/promises'
import { T } from '@start9labs/start-sdk'
import { clnConfig, lightningNetwork } from '../fileModels/config'
import { storeJson } from '../fileModels/store.json'
import { i18n } from '../i18n'
import {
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
  /** The database stops before the first BLAKE2b header, or cannot be told apart: the user decides. */
  | { kind: 'ask'; tip: number }
  /** The database followed SHA256d past the split. */
  | { kind: 'recovery'; height: number }
  /** Cannot tell yet. Nothing starts, and the check runs again. */
  | { kind: 'wait'; message: string }

const wait = (message: string): Verdict => ({ kind: 'wait', message })

/**
 * Reads which chain the database followed. Needs the Bitcoin service only
 * when the database reaches the first BLAKE2b header: then its first block
 * after the split is compared with the BLAKE2b chain's, and a service that is absent, on the wrong chain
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
    let blocks: { height: number; hash: string; prev: string | null }[]
    try {
      // No lightningd exists yet, so a journal left by a kill may be replayed.
      const rows = await tools.sqlite<{
        height: number
        hash: string
        prev: string | null
      }>(
        'SELECT height, lower(hex(hash)) AS hash, lower(hex(prev_hash)) AS prev FROM blocks ORDER BY height',
        { recover: true },
      )
      const rpcOrder = (hex: string) =>
        (hex.match(/../g) ?? []).reverse().join('')
      blocks = rows.map((r) => ({
        height: r.height,
        hash: rpcOrder(r.hash),
        prev: r.prev ? rpcOrder(r.prev) : null,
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
    // Below the first BLAKE2b header nothing tells the chains apart for good:
    // between the split and that height the stock build can follow either
    // chain's blocks, and it rewinds onto the BLAKE2b ones if the Bitcoin
    // service was switched before this update. The user decides.
    if (tip.height < heights.activation) return { kind: 'ask', tip: tip.height }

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
    // The first block at or after the split decides: from the split on, every
    // block differs between the chains. The tip does not: on a node that
    // follows BLAKE2b it may be a block that was since orphaned, and
    // lightningd reorganizes that away itself when it starts.
    const first = blocks.find((b) => b.height >= heights.split) ?? tip
    const behind = () =>
      wait(
        i18n(
          "The Bitcoin service is at block ${blocks}, behind Core Lightning's database at block ${height}.",
          { blocks: info.blocks, height: first.height },
        ),
      )
    try {
      if (first.height > info.blocks) return behind()
      const backend = await tools.bitcoinText('getblockhash', [first.height])
      if (!sameBlock(first.hash, backend)) {
        if (first !== tip) return { kind: 'recovery', height: first.height }
        // The only block after the split is the tip, so it may be an orphan
        // of the BLAKE2b chain. Its parent tells: an orphan's is on this
        // chain, a SHA256d block's is not.
        if (!first.prev || first.height - 1 < heights.split) {
          return { kind: 'ask', tip: tip.height }
        }
        const parent = await tools.bitcoinText('getblockhash', [
          first.height - 1,
        ])
        if (!sameBlock(first.prev, parent)) {
          return { kind: 'recovery', height: first.height }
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
    'Not started. This node stopped at or before the chain split, so its coins and channels still exist on the SHA256d chain too. Run "Recovery: Start" to claim them there first, or "Recovery: Skip" to go straight to BLAKE2b. Skipping cannot be undone.',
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
