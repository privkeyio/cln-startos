import { T } from '@start9labs/start-sdk'
import { createHash, randomBytes, scrypt } from 'node:crypto'
import { lstat, rm } from 'node:fs/promises'
import { promisify } from 'node:util'
import { manifest as bitcoinManifest } from 'bitcoin-core-startos/startos/manifest'
import {
  rpcHostId as btcRpcHostId,
  rpcPort as btcRpcPort,
} from 'bitcoin-core-startos/startos/utils'
import { storeJson } from './fileModels/store.json'
import { sdk } from './sdk'

export const uiPort = 4500
export const wsPort = 4269
export const peerPort = 9735
export const clnrestPort = 3010
export const websocketPort = 7272
export const grpcPort = 2106

export const rootDir = '/root/.lightning'
export const bitcoinDataDir = '/mnt/bitcoin'

/** Host path of the runes the CLN Application UI authenticates with. */
export const commandoEnv = '/media/startos/volumes/main/ui/.commando-env'

/** Host path of the UI's settings, which hold its password hash. */
export const uiConfigFile = '/media/startos/volumes/main/data/app/config.json'

// The UI can write in main/ui and main/data/app. Remove a link, directory or FIFO it put at one of
// its files, so the package never reads or writes another file through it.
export async function dropIfNotRegular(path: string) {
  const st = await lstat(path).catch(() => null)
  if (st && !st.isFile()) await rm(path, { recursive: true, force: true })
}

/** Where versions before #blake:26.6.10:5 kept the UI's runes, in the volume root the UI mounted. */
export const legacyCommandoEnv = '/media/startos/volumes/main/.commando-env'

/** The unrestricted rune's own copy, kept in `main` so it is never read back from `public`. */
export const adminRuneSource = '/media/startos/volumes/main/admin-commando-env'

/** Host path of the unrestricted rune dependents mount as `public/admin`. */
export const adminCommandoEnv =
  '/media/startos/volumes/public/admin/.commando-env'
/**
 * The two Core Lightning builds in the image (see the Dockerfile). The
 * primary instance runs the fork, except during a recovery, when it runs the
 * SHA256d build on the node's own data. The BLAKE2b instance of a recovery
 * always runs the fork.
 */
export const sha256dPrefix = '/opt/cln-sha256d'
export const blake2bPrefix = '/usr/local'

/** The BLAKE2b instance's lightning directory, inside the main volume. */
export const blake2bLightningDir = `${rootDir}/recovery/blake2b`

/**
 * The Bitcoin services by package id. `bitcoind` is on the BLAKE2b chain.
 * `knots-prerdts` is a build of the same package that stays on SHA256d; only
 * a recovery uses it.
 */
export const blake2bBackend = 'bitcoind' as const
export const sha256dBackend = 'knots-prerdts' as const
export type BitcoinBackend = typeof blake2bBackend | typeof sha256dBackend

/** Where the BLAKE2b service's data is mounted while the primary follows SHA256d. */
export const blake2bDataDir = '/mnt/blake2b'

export const publicMountpoint = '/mnt/public'
export const rpcFile = `${publicMountpoint}/rpc/lightning-rpc`

// The UI gets only its vars file and its own data: not hsm_secret, the RPC socket or the admin rune.
// ui/ is read-write because the UI rewrites its vars file when it saves an invoice rune.
export const uiMounts = sdk.Mounts.of()
  .mountVolume({
    volumeId: 'main',
    subpath: 'ui',
    mountpoint: `${rootDir}/ui`,
    readonly: false,
  })
  .mountVolume({
    volumeId: 'main',
    subpath: 'data/app',
    mountpoint: `${rootDir}/data/app`,
    readonly: false,
  })

export const mainMounts = sdk.Mounts.of()
  .mountVolume({
    volumeId: 'main',
    subpath: null,
    mountpoint: rootDir,
    readonly: false,
  })
  .mountVolume({
    volumeId: 'public',
    subpath: null,
    mountpoint: publicMountpoint,
    readonly: false,
  })

/** Host path of the rune dependents mount as `public/payments`. */
export const paymentsRuneFile = '/media/startos/volumes/public/payments/rune'

/** The payments rune's own copy, kept in `main` so it is never read back from `public`, which dependents may write. */
export const paymentsRuneSource = '/media/startos/volumes/main/payments-rune'

/** cln-grpc's mTLS files in the lightning dir, copied to `public/grpc` for dependents. */
export const grpcCertFiles = ['ca.pem', 'client.pem', 'client-key.pem']

// The methods cln-application 26.12.2's backend forwards (ALLOWED_METHODS in
// apps/backend/source/controllers/lightning.ts), less createrune, which lightningd allows only an
// unrestricted rune. Re-check this list on every cln-application bump.
export const uiRestrictions = [
  [
    'getinfo',
    'listfunds',
    'listpeers',
    'listpeerchannels',
    'listnodes',
    'sql',
    'listsqlschemas',
    'feerates',
    'fundchannel',
    'close',
    'withdraw',
    'newaddr',
    'pay',
    'keysend',
    'invoice',
    'offer',
    'decode',
    'fetchinvoice',
  ].map((m) => `method=${m}`),
]

// What cln-application's Connect Wallet screen shows and recognizes as its invoice rune.
export const invoiceRestrictions = [['method=invoice', 'method=listinvoices']]

// Invoicing and paying only: no withdraw, close, fundchannel or connect.
export const paymentsRestrictions = [
  [
    'method=listfunds',
    'method=invoice',
    'method=pay',
    'method=listinvoices',
    'method=listpays',
    'method=waitanyinvoice',
  ],
]

export function cliJson<T>(stdout: unknown): T | null {
  if (typeof stdout !== 'string') return null
  try {
    return JSON.parse(stdout.slice(stdout.indexOf('{'))) as T
  } catch {
    return null
  }
}

// lightning-cli reports an RPC error as a JSON object on stdout, exit code 1, sometimes after `# …` progress lines.
export const errorMessage = (res: { stdout: unknown; stderr: unknown }) => {
  const raw = String(res.stdout || res.stderr).trim()
  const parsed = cliJson<{ message?: unknown }>(raw)
  return parsed?.message ? String(parsed.message) : raw || 'unknown'
}

/** Whether a recovery is in progress. Pass `effects` to subscribe; omit it for a one-shot read. */
export const inRecovery = async (effects?: T.Effects) => {
  const recovery = storeJson.read((s) => s.recovery)
  return !!(await (effects ? recovery.const(effects) : recovery.once()))
}

/** The Bitcoin service the primary instance follows: SHA256d's during a recovery. */
export const bitcoinBackend = async (
  effects?: T.Effects,
): Promise<BitcoinBackend> =>
  (await inRecovery(effects)) ? sha256dBackend : blake2bBackend

// knots-prerdts is a build of the bitcoind package under another id: same
// volumes, same layout, same interface ids.
type KnotsPrerdtsManifest = Omit<typeof bitcoinManifest, 'id'> & {
  id: typeof sha256dBackend
}

/**
 * The main and public volumes plus the data directory of the Bitcoin service
 * the primary instance follows (for its RPC cookie). During a recovery that
 * is the SHA256d service, and the BLAKE2b service's data directory is mounted
 * beside it for the BLAKE2b instance and the actions that ask that chain.
 */
export const mountsWithBitcoin = (recovery: boolean) => {
  const mount = {
    mountpoint: bitcoinDataDir,
    subpath: null,
    readonly: true,
    volumeId: 'main',
  } as const
  return recovery
    ? mainMounts
        .mountDependency<KnotsPrerdtsManifest>({
          dependencyId: sha256dBackend,
          ...mount,
        })
        .mountDependency<typeof bitcoinManifest>({
          dependencyId: blake2bBackend,
          ...mount,
          mountpoint: blake2bDataDir,
        })
    : mainMounts.mountDependency<typeof bitcoinManifest>({
        dependencyId: blake2bBackend,
        ...mount,
      })
}

/**
 * A Bitcoin service's RPC cookie under its mounted data directory. A regtest
 * bitcoind keeps it in its own network directory, which is also where
 * lightningd's own bitcoin-cli looks for it.
 */
export const bitcoinCookieFile = (dataDir: string, network: string) =>
  network === 'regtest' ? `${dataDir}/regtest/.cookie` : `${dataDir}/.cookie`

/** Where the BLAKE2b service's RPC cookie is mounted. */
export const blake2bCookieDir = (recovery: boolean) =>
  recovery ? blake2bDataDir : bitcoinDataDir

/**
 * A Bitcoin service's RPC bridge address, resolved through
 * `sdk.host.getBridgeAddress` and split into the `{ host, port }` pair
 * lightningd's config and the sync health check consume. Without `packageId`
 * it is the service the primary instance follows. `.const()` stays
 * churn-free: the assigned RPC port persists across the service's
 * updates/restarts, so CLN restarts only if it is (re)installed on a new
 * port. `null` while the binding is absent, so callers omit the address
 * rather than writing a placeholder. Pass `watch: false` from an action,
 * which reads once.
 */
export const bitcoindRpcBridge = async (
  effects: T.Effects,
  watch = true,
  packageId?: BitcoinBackend,
) => {
  const bridge = sdk.host.getBridgeAddress(effects, {
    packageId: packageId ?? (await bitcoinBackend(watch ? effects : undefined)),
    hostId: btcRpcHostId,
    internalPort: btcRpcPort,
    ssl: false,
  })
  const addr = await (watch ? bridge.const() : bridge.once())
  if (!addr) return null
  const [host, port] = addr.split(':')
  return { host, port: Number(port) }
}

// cln-application's stored format (shared/utils.ts hashPassword): scrypt$N$salt$key, N=16384, keylen 64.
const uiPasswordHash = (salt: Buffer, key: Buffer) =>
  ['scrypt', 16384, salt.toString('hex'), key.toString('hex')].join('$')

// cln-application's login page submits the password's SHA-256 hex digest.
export async function hashUiPassword(password: string) {
  const salt = randomBytes(16)
  const digest = createHash('sha256').update(password).digest('hex')
  return uiPasswordHash(
    salt,
    (await promisify(scrypt)(digest, salt, 64)) as Buffer,
  )
}

export const lockedUiPassword = () =>
  uiPasswordHash(randomBytes(16), randomBytes(64))
/** The BLAKE2b service's RPC bridge, whatever the primary follows. */
export const blake2bRpcBridge = (effects: T.Effects, watch = true) =>
  bitcoindRpcBridge(effects, watch, blake2bBackend)
