import { T } from '@start9labs/start-sdk'
import { createHash, randomBytes, scrypt } from 'node:crypto'
import { lstat, rm } from 'node:fs/promises'
import { promisify } from 'node:util'
import {
  rpcHostId as btcRpcHostId,
  rpcPort as btcRpcPort,
} from 'bitcoin-core-startos/startos/utils'
import { sdk } from './sdk'

export const uiPort = 4500
export const wsPort = 4269
export const rpcPort = 8080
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

// The methods cln-application 26.09's backend forwards (ALLOWED_METHODS in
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

/**
 * bitcoind's RPC bridge address, resolved through `sdk.host.getBridgeAddress` and
 * split into the `{ host, port }` pair lightningd's config and the sync health
 * check consume. `.const()` stays churn-free: bitcoind's assigned
 * RPC port persists across its updates/restarts, so CLN restarts only if
 * bitcoind is (re)installed on a new port. `null` while bitcoind's binding is
 * absent, so callers omit the address rather than writing a placeholder.
 */
export const bitcoindRpcBridge = async (effects: T.Effects) => {
  const addr = await sdk.host
    .getBridgeAddress(effects, {
      packageId: 'bitcoind',
      hostId: btcRpcHostId,
      internalPort: btcRpcPort,
      ssl: false,
    })
    .const()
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
