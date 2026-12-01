import { clnConfig } from '../fileModels/config'
import { storeJson } from '../fileModels/store.json'
import { heightsFor, SplitHeights } from './heights'
import { CliError, Tools } from './tools'

/**
 * Regtest only: the height at which the test chain activates BLAKE2b, from
 * the store or, failing that, from `dev-blake2b-activation-height` in the
 * config file (see README, "Running on regtest").
 */
export async function regtestActivationHeight(): Promise<number | undefined> {
  const stored = await storeJson.read((s) => s.blake2bActivationHeight).once()
  if (stored) return stored
  const raw = await clnConfig.read((c) => c.raw).once()
  const configured = Number(
    (raw as Record<string, unknown> | undefined)?.[
      'dev-blake2b-activation-height'
    ],
  )
  return Number.isInteger(configured) && configured > 0 ? configured : undefined
}

/**
 * Mainnet has fixed heights. Regtest takes the BLAKE2b test activation
 * height from the node's own settings, and has none until that is set.
 */
export async function splitHeights(
  network: string,
): Promise<SplitHeights | null> {
  return heightsFor(network, await regtestActivationHeight())
}

export const sha256dHeaderBytes = 80

export type Block = { height: number; hash: string; headerBytes: number }

/** The backend's block at a height, or null when it has none there. */
export async function backendBlock(
  tools: Tools,
  height: number,
): Promise<Block | null> {
  try {
    const hash = await tools.bitcoinText('getblockhash', [height])
    const header = await tools.bitcoinText('getblockheader', [hash, false])
    return { height, hash, headerBytes: header.length / 2 }
  } catch (e) {
    // -8: block height out of range. Anything else is a real failure.
    if (e instanceof CliError && e.code === -8) return null
    throw e
  }
}

/**
 * Blocks lightningd's database holds, read from the file so that it works
 * with lightningd stopped. lightningd keeps only a recent window of blocks.
 */
export async function databaseBlocks(tools: Tools) {
  const rows = await tools.sqlite<{ height: number; hash: string }>(
    'SELECT height, lower(hex(hash)) AS hash FROM blocks ORDER BY height',
  )
  // Stored in internal byte order; RPC shows hashes reversed.
  return rows.map((r) => ({
    height: r.height,
    hash: (r.hash.match(/../g) ?? []).reverse().join(''),
  }))
}

export type ChainComparison = {
  /** Lowest and highest block in lightningd's database. */
  databaseFirst: number | null
  databaseTip: number | null
  /** The block at the database tip: it identifies the chain the node followed. */
  databaseTipHash: string | null
  backendTip: number
  /** The backend's block at the activation height: 80 bytes is SHA256d. */
  activationBlock: Block | null
  /** Heights where the database and the backend hold different blocks. */
  mismatches: { height: number; database: string; backend: string | null }[]
  /** How many heights were compared. */
  compared: number
}

/**
 * Rows written by older Core Lightning versions hold the hash in internal
 * byte order, the reverse of what bitcoind shows: the same block either way.
 */
export const sameBlock = (database: string, backend: string) =>
  database === backend ||
  Buffer.from(database, 'hex').reverse().toString('hex') === backend

/**
 * Compares the blocks in lightningd's database with the backend's, at the
 * heights around the split and at the database tip.
 */
export async function compareChains(
  tools: Tools,
  heights: SplitHeights | null,
): Promise<ChainComparison> {
  const backendTip = await tools.bitcoin<number>('getblockcount')
  const blocks = await databaseBlocks(tools).catch(() => [])
  const byHeight = new Map(blocks.map((b) => [b.height, b.hash]))
  const databaseFirst = blocks.at(0)?.height ?? null
  const databaseTip = blocks.at(-1)?.height ?? null

  const wanted = new Set<number>()
  if (databaseFirst !== null) wanted.add(databaseFirst)
  if (databaseTip !== null) wanted.add(databaseTip)
  if (heights) {
    for (const h of [
      heights.split - 1,
      heights.split,
      heights.activation - 1,
      heights.activation,
      heights.activation + 1,
    ]) {
      wanted.add(h)
    }
  }

  const mismatches: ChainComparison['mismatches'] = []
  let compared = 0
  for (const height of [...wanted].sort((a, b) => a - b)) {
    const database = byHeight.get(height)
    if (!database) continue
    compared++
    const backend =
      height > backendTip
        ? null
        : await tools.bitcoinText('getblockhash', [height])
    if (backend === null || !sameBlock(database, backend)) {
      mismatches.push({ height, database, backend })
    }
  }

  return {
    databaseFirst,
    databaseTip,
    databaseTipHash: blocks.at(-1)?.hash ?? null,
    backendTip,
    activationBlock: heights
      ? await backendBlock(tools, heights.activation)
      : null,
    mismatches,
    compared,
  }
}
