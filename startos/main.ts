import { FileHelper } from '@start9labs/start-sdk'
import { createHash } from 'node:crypto'
import { parse } from 'dotenv'
import {
  access,
  constants,
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { dirname } from 'node:path'
import { literal } from './actions/payments'
import {
  clnConfig,
  lightningNetwork,
  normalizeNetwork,
} from './fileModels/config'
import { storeJson } from './fileModels/store.json'
import { vpnConfFile } from './fileModels/vpn.conf'
import { i18n } from './i18n'
import { settleRecoveryCheck } from './recovery/detect'
import { assertNotHalfFinished, finishIfRequested } from './recovery/finish'
import { createBlake2bInstance } from './recovery/instance'
import { blake2bInstance, primaryInstance } from './recovery/tools'
import { sdk } from './sdk'
import {
  adminCommandoEnv,
  adminRuneSource,
  bitcoinCookieFile,
  bitcoinDataDir,
  dropIfNotRegular,
  bitcoindRpcBridge,
  blake2bLightningDir,
  blake2bPrefix,
  blake2bRpcBridge,
  cliJson,
  clnrestPort,
  commandoEnv,
  errorMessage,
  grpcCertFiles,
  grpcPort,
  invoiceRestrictions,
  legacyCommandoEnv,
  mainMounts,
  mountsWithBitcoin,
  paymentsRestrictions,
  paymentsRuneFile,
  paymentsRuneSource,
  rootDir,
  sha256dPrefix,
  uiPort,
  uiMounts,
  uiRestrictions,
  wsPort,
} from './utils'
import {
  handshakeStaleMs,
  parseWireguardConfig,
  renderWgQuick,
  vpnDownScript,
  vpnIface,
  vpnUpScript,
} from './vpn'

// The UI can write in main/ui, so remove whatever sits at the temporary name and create it
// exclusively rather than follow a link planted there.
const writeExclusive = async (dst: string, data: string) => {
  await mkdir(dirname(dst), { recursive: true })
  const tmp = `${dst}.tmp`
  await rm(tmp, { force: true })
  await writeFile(tmp, data, { flag: 'wx' })
  await rename(tmp, dst)
}

export const main = sdk.setupMain(async ({ effects }) => {
  /**
   * ======================== Setup (optional) ========================
   *
   * In this section, we fetch any resources or run any desired preliminary commands.
   */
  console.info(i18n('Starting Core Lightning!'))

  // One network, spelled one way, before anything reads it.
  await normalizeNetwork(effects)

  // A Recovery: Finish requested while the service was up: the data is moved
  // here, before anything below reads the store or starts a daemon. A move
  // that was interrupted is completed the same way, and a node whose SHA256d
  // data is archived without the recovery being marked finished does not
  // start at all.
  await finishIfRequested(effects)
  await assertNotHalfFinished(await lightningNetwork())

  // A node that arrived from the stock package: nothing below may open its
  // database until it is known which chain it followed, and, if it stopped
  // before the split, until the user has chosen. The watch restarts main once
  // that is settled; until then only this check runs.
  await storeJson.read((s) => s.recoveryCheck ?? null).const(effects)
  const held = await settleRecoveryCheck(effects)
  if (held) {
    console.info(held)
    return sdk.Daemons.of(effects).addHealthCheck('recovery-check', {
      ready: {
        display: i18n('Recovery check'),
        fn: async () => ({
          result: 'loading',
          message: (await settleRecoveryCheck(effects)) ?? i18n('Starting'),
        }),
      },
      requires: [],
    })
  }

  // watch cln config for changes
  const conf = await clnConfig.read().const(effects)
  const network = conf?.raw?.network ?? 'bitcoin'
  const bitcoinCookie = bitcoinCookieFile(bitcoinDataDir, network)

  // bitcoind's RPC over the bridge, for the sync-progress bitcoin-cli below.
  const bitcoind = await bitcoindRpcBridge(effects)

  // get store.json but don't watch for changes
  const store = await storeJson.read().once()
  if (!store) {
    throw new Error('no store.json')
  }
  // During a recovery the node's own data is run by the SHA256d build, against
  // the Bitcoin service that still follows that chain. The fork must not open
  // this database until Recovery: Finish has put the BLAKE2b one in its place.
  const prefix = store.recovery ? sha256dPrefix : blake2bPrefix
  // A second lightningd, the fork, runs a copy of the data against the
  // BLAKE2b service once the channels are closed (recovery/instance.ts).
  const blake2bBridge = store.recovery ? await blake2bRpcBridge(effects) : null

  // One-shot from Recovery: Finish: the gossip store gathered on the SHA256d
  // chain is useless on BLAKE2b. The file is gone once this returns, so the
  // flag is cleared here; the store watch below ignores this key.
  if (store.wipeGossip) {
    await rm(sdk.volumes.main.subpath(`./${network}/gossip_store`), {
      force: true,
    })
    await storeJson.merge(effects, { wipeGossip: undefined })
  }

  const lightningdArgs: string[] = ['--database-upgrade=true']

  const vpn =
    store.clearnetVpn && parseWireguardConfig(store.clearnetVpn.config)
  if (vpn && 'error' in vpn) {
    throw new Error(`invalid clearnet VPN configuration: ${vpn.error}`)
  }
  if (vpn) {
    await mkdir(sdk.volumes.main.subpath('./vpn'), { recursive: true })
    await vpnConfFile.write(effects, renderWgQuick(vpn.config))
  } else {
    await rm(sdk.volumes.main.subpath(`./vpn/${vpnIface}.conf`), {
      force: true,
    })
  }

  await mkdir(sdk.volumes.public.subpath('./rpc'), { recursive: true })

  if (store.rescan) {
    lightningdArgs.push(`--rescan=${store.rescan}`)
  }

  // During a recovery nothing may reach this node's RPC but the Recovery
  // actions, which use the socket: a send or a channel made around them could
  // be replayed on the BLAKE2b chain. cln-grpc and clnrest are given the
  // loopback address, which no interface of the service and no other service
  // reaches. The command line wins over the config file, and the options stay
  // known, which disabling the plugins would not allow: the config names them.
  if (store.recovery) {
    lightningdArgs.push('--grpc-host=127.0.0.1', '--clnrest-host=127.0.0.1')
  }

  // Unlike rescan this is a standing setting, toggled by Recovery: Offline Mode.
  if (store.offline) {
    lightningdArgs.push('--offline')
  }

  // Regtest after a recovery: entering one moved the test activation height
  // from the config file to the store, because the SHA256d build refuses the
  // option. The fork still needs it, so it goes on its command line.
  if (
    !store.recovery &&
    network === 'regtest' &&
    store.blake2bActivationHeight &&
    !(conf?.raw as Record<string, unknown> | undefined)?.[
      'dev-blake2b-activation-height'
    ]
  ) {
    lightningdArgs.push(
      '--developer',
      `--dev-blake2b-activation-height=${store.blake2bActivationHeight}`,
    )
  }

  // `rescan` and `restore` are one-shot request flags (rescan set by the
  // Rescan Blockchain action, restore by the post-restore hook in backups.ts).
  // They are deliberately NOT cleared here: a session where lightningd never
  // comes up must not consume them, or the user's request silently vanishes
  // (a rescan requested during a crash loop used to be lost this way). The
  // consume-flags oneshot at the end of the chain clears both once lightningd
  // answers RPC — which happens early in a rescan, so a mid-scan crash still
  // resumes from where it got to rather than re-running the whole scan. The
  // store watch below ignores flag *clears*, so that write doesn't bounce
  // main.

  /**
   * ======================== Daemons ========================
   *
   * In this section, we create one or more daemons that define the service runtime.
   *
   * Each daemon defines its own health check, which can optionally be exposed to the user.
   */

  const lightningSub = sdk.SubContainer.of(
    effects,
    { imageId: 'lightning' },
    mountsWithBitcoin(store.recovery),
    'lightning-sub',
  )

  const lightningGetinfo = async () => {
    for (let attempt = 1; ; attempt++) {
      const res = await lightningSub.exec([
        `${prefix}/bin/lightning-cli`,
        `--lightning-dir=${rootDir}`,
        'getinfo',
      ])
      if (
        (res.exitCode === 0 && res.stdout.length > 0) ||
        res.timedOutAfter !== null ||
        attempt === 3
      )
        return res
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    }
  }

  // Restart only when bitcoind writes a replacement cookie — an absent cookie
  // means bitcoind is down, and stopping lightningd then hangs its shutdown.
  await FileHelper.string(`${await lightningSub.rootfs}${bitcoinCookie}`)
    .read(
      (cookie) => cookie,
      (prev, next) => next === null || prev === next,
    )
    .const(effects)

  let vpnHealthConfig = store.clearnetVpn?.config ?? null
  let vpnNoHandshakeSince = Date.now()
  const vpnConfigHash = createHash('sha256')
    .update(vpnHealthConfig ?? '')
    .digest('hex')

  const baseDaemons = sdk.Daemons.of(effects)
    .addOneshot('vpn', {
      subcontainer: lightningSub,
      exec: {
        command: ['sh', '-c', vpn ? vpnUpScript : vpnDownScript],
        env: { STARTOS_VPN_CONFIG_HASH: vpnConfigHash },
      },
      requires: [],
    })
    .addDaemon('lightningd', {
      subcontainer: lightningSub,
      exec: {
        command: [
          `${prefix}/bin/lightningd`,
          `--lightning-dir=${rootDir}`,
          `--conf=${rootDir}/config`,
          ...lightningdArgs,
        ],
      },
      ready: {
        display: i18n('RPC Interface'),
        fn: async () => {
          const res = await lightningGetinfo()
          if (res.exitCode === 0) {
            return {
              message: i18n('The RPC interface is ready'),
              result: 'success',
            }
          }
          return {
            message: i18n('The RPC interface is not ready'),
            result: 'starting',
          }
        },
      },
      requires: ['vpn'],
    })
    .addOneshot('commando-config', {
      subcontainer: lightningSub,
      exec: {
        fn: async (subcontainer) => {
          const run = (args: string[]) =>
            subcontainer.exec([
              'lightning-cli',
              `--lightning-dir=${rootDir}`,
              ...args,
            ])

          // During a recovery no rune is made, and every rune this node ever
          // issued is revoked: commando accepts a rune from any peer, so one
          // held by an app could still send from the SHA256d wallet. The copy
          // the BLAKE2b instance is made from carries the blacklist, and the
          // first start after Recovery: Finish issues the UI's runes anew
          // (below). The last id is read from the database: showrunes can
          // crash lightningd on a rune with an empty restriction.
          if (store.recovery) {
            const last = await subcontainer.exec([
              'sqlite3',
              '-readonly',
              '-cmd',
              '.timeout 10000',
              `${rootDir}/${network}/lightningd.sqlite3`,
              'SELECT max(id) FROM runes',
            ])
            if (last.exitCode !== 0) {
              throw new Error(`reading the runes failed: ${errorMessage(last)}`)
            }
            const id = String(last.stdout).trim()
            if (/^\d+$/.test(id)) {
              const res = await run(['blacklistrune', '0', id])
              if (res.exitCode !== 0) {
                throw new Error(`blacklistrune failed: ${errorMessage(res)}`)
              }
              console.log(`Recovery: runes 0 to ${id} are revoked`)
            }
            return null
          }

          // A rune that is malformed, not ours, not permitted or blacklisted is answered with
          // -32602 or 1501-1503. Any other failure throws instead of reading as "not allowed", so
          // a rune that must be revoked never survives a check that did not run.
          const allows = async (rune: string, method: string) => {
            const res = await run([
              '-k',
              'checkrune',
              `rune=${rune}`,
              `method=${method}`,
            ])
            const out = cliJson<{ valid?: boolean; code?: number }>(res.stdout)
            if (res.exitCode === 0 && out?.valid === true) return true
            if ([-32602, 1501, 1502, 1503].includes(out?.code as number))
              return false
            throw new Error(`checkrune failed: ${errorMessage(res)}`)
          }
          const createrune = async (restrictions?: string[][]) => {
            const res = await run([
              'createrune',
              ...(restrictions ? ['null', JSON.stringify(restrictions)] : []),
            ])
            const rune = cliJson<{ rune?: string }>(res.stdout)?.rune
            if (res.exitCode !== 0 || !rune) {
              throw new Error(`createrune failed: ${errorMessage(res)}`)
            }
            return rune
          }
          const blacklist = async (rune: string) => {
            const shown = await run(['-k', 'showrunes', `rune=${rune}`])
            const id = cliJson<{ runes?: { unique_id: string }[] }>(
              shown.stdout,
            )?.runes?.[0]?.unique_id
            if (id === undefined) {
              throw new Error(`showrunes failed: ${errorMessage(shown)}`)
            }
            const res = await run([
              '-k',
              'blacklistrune',
              `start=${id}`,
              `end=${id}`,
            ])
            if (res.exitCode !== 0) {
              throw new Error(`blacklistrune failed: ${errorMessage(res)}`)
            }
          }

          const getinfoRes = await run(['getinfo'])
          if (getinfoRes.exitCode !== 0) {
            throw new Error(`getinfo failed: ${errorMessage(getinfoRes)}`)
          }
          const { id: pubkey } = JSON.parse(getinfoRes.stdout as string)

          // Earlier versions gave the UI a rune restricted by a comment alone, which allows every
          // method but createrune, kept it in the volume root and exported it in the CLNrest address
          // and to public/admin. Revoke it before the file goes.
          const legacyRune = parse(
            await readFile(legacyCommandoEnv, 'utf-8').catch(() => ''),
          ).LIGHTNING_RUNE
          if (legacyRune && (await allows(legacyRune, 'getinfo'))) {
            console.log('Commando config: revoking the earlier UI rune')
            await blacklist(legacyRune)
          }
          await rm(legacyCommandoEnv, { force: true })

          // The UI's runes. One that allows blacklistrune is the unrestricted kind: revoke it.
          await dropIfNotRegular(commandoEnv)
          const ui = parse(await readFile(commandoEnv, 'utf-8').catch(() => ''))
          const sameNode = ui.LIGHTNING_PUBKEY === pubkey
          let uiRune = sameNode ? ui.LIGHTNING_RUNE : undefined
          let invoiceRune = sameNode ? ui.INVOICE_RUNE : undefined
          if (uiRune && (await allows(uiRune, 'blacklistrune'))) {
            console.log('Commando config: revoking an unrestricted UI rune')
            await blacklist(uiRune)
            uiRune = undefined
          }
          if (!uiRune || !(await allows(uiRune, 'getinfo'))) {
            console.log('Commando config: generating the UI rune')
            uiRune = await createrune(uiRestrictions)
          }
          if (
            !invoiceRune ||
            !(await allows(invoiceRune, 'invoice')) ||
            !(await allows(invoiceRune, 'listinvoices')) ||
            (await allows(invoiceRune, 'getinfo'))
          ) {
            console.log('Commando config: generating the invoice rune')
            invoiceRune = await createrune(invoiceRestrictions)
          }
          if (
            !sameNode ||
            uiRune !== ui.LIGHTNING_RUNE ||
            invoiceRune !== ui.INVOICE_RUNE
          ) {
            await writeExclusive(
              commandoEnv,
              `LIGHTNING_PUBKEY="${pubkey}"\nLIGHTNING_RUNE="${uiRune}"\nINVOICE_RUNE="${invoiceRune}"\n`,
            )
          }

          // The unrestricted rune for public/admin and Show CLNrest Connection.
          const admin = parse(
            await readFile(adminRuneSource, 'utf-8').catch(() => ''),
          )
          if (
            admin.LIGHTNING_PUBKEY !== pubkey ||
            !admin.LIGHTNING_RUNE ||
            !(await allows(admin.LIGHTNING_RUNE, 'createrune'))
          ) {
            console.log('Commando config: generating the admin rune')
            await writeExclusive(
              adminRuneSource,
              `LIGHTNING_PUBKEY="${pubkey}"\nLIGHTNING_RUNE="${await createrune()}"\n`,
            )
          }
          return null
        },
      },
      requires: ['lightningd'],
    })
    .addOneshot('export-credentials', {
      subcontainer: lightningSub,
      exec: {
        fn: async (subcontainer, abort) => {
          const exportFile = async (
            dst: string,
            write: (tmp: string) => Promise<void>,
          ) => {
            await mkdir(dirname(dst), { recursive: true })
            // Dependents may write here, so remove whatever sits at the temporary name and create
            // it exclusively rather than follow a link planted there.
            const tmp = `${dst}.tmp`
            await rm(tmp, { force: true })
            await write(tmp)
            await rename(tmp, dst)
          }

          // During a recovery this node is on the SHA256d chain with its
          // channels being closed: nothing is handed to dependent services,
          // and what an earlier start handed out is taken back.
          if (store.recovery) {
            for (const path of [
              adminCommandoEnv,
              paymentsRuneFile,
              ...grpcCertFiles.map((file) =>
                sdk.volumes.public.subpath(`./grpc/${file}`),
              ),
            ]) {
              await rm(path, { force: true })
            }
            return null
          }

          await exportFile(adminCommandoEnv, (tmp) =>
            copyFile(adminRuneSource, tmp, constants.COPYFILE_EXCL),
          )

          const cli = ['lightning-cli', `--lightning-dir=${rootDir}`]
          const existing = (
            await readFile(paymentsRuneSource, 'utf-8').catch(() => '')
          ).trim()
          let valid = false
          if (existing) {
            const check = await subcontainer.exec([
              ...cli,
              '-k',
              'checkrune',
              `rune=${existing}`,
              'method=listfunds',
            ])
            valid = !!cliJson<{ valid?: boolean }>(check.stdout)?.valid
          }
          if (!valid) {
            const res = await subcontainer.exec([
              ...cli,
              'createrune',
              'null',
              JSON.stringify(paymentsRestrictions),
            ])
            if (res.exitCode !== 0) {
              throw new Error(`createrune failed: ${errorMessage(res)}`)
            }
            const { rune } = JSON.parse(res.stdout as string)
            await writeFile(paymentsRuneSource, rune)
          }
          await exportFile(paymentsRuneFile, (tmp) =>
            copyFile(paymentsRuneSource, tmp, constants.COPYFILE_EXCL),
          )

          // cln-grpc creates these on its first start, not necessarily before lightningd answers RPC.
          for (const file of grpcCertFiles) {
            while (
              !(await access(
                sdk.volumes.main.subpath(`./${network}/${file}`),
              ).then(
                () => true,
                () => false,
              ))
            ) {
              if (abort.aborted) return null
              await sleep(2_000, undefined, { signal: abort }).catch(() => {})
            }
          }
          for (const file of grpcCertFiles) {
            await exportFile(
              sdk.volumes.public.subpath(`./grpc/${file}`),
              (tmp) =>
                copyFile(
                  sdk.volumes.main.subpath(`./${network}/${file}`),
                  tmp,
                  constants.COPYFILE_EXCL,
                ),
            )
          }
          return null
        },
      },
      requires: ['lightningd', 'commando-config'],
    })
    // Not in a recovery: the web UI can send and open channels, and none of
    // that goes through the replay check of the Recovery actions.
    .addDaemon('cln-application', () =>
      store.recovery
        ? null
        : {
            subcontainer: sdk.SubContainer.of(
              effects,
              {
                imageId: 'ui',
              },
              uiMounts,
              'cln-application-sub',
            ),
            exec: {
              command: ['node', '/app/apps/backend/dist/server.js'],
              env: {
                BITCOIN_NETWORK: network,
                APP_PROTOCOL: 'https',
                APP_HOST: '0.0.0.0',
                APP_PORT: String(uiPort),
                APP_CONFIG_FILE: `${rootDir}/data/app/config.json`,
                APP_LOG_FILE: `${rootDir}/data/app/application-cln.log`,
                LIGHTNING_VARS_FILE: `${rootDir}/ui/.commando-env`,
                // Talk to lightningd over CLNrest, not commando. Commando rides the
                // Lightning peer protocol, and this build advertises a required
                // feature bit, so it refuses any peer that does not also adopt the
                // fork. The UI is not such a peer and would be disconnected.
                APP_CONNECT: 'REST',
                LIGHTNING_WS_PORT: String(wsPort),
                LIGHTNING_REST_PORT: String(clnrestPort),
                // clnrest runs plaintext (clnrest-protocol=http); the app defaults
                // this to https and would otherwise look for TLS certs.
                LIGHTNING_REST_PROTOCOL: 'http',
                LIGHTNING_GRPC_PORT: String(grpcPort),
              },
            },
            ready: {
              display: i18n('Web Interface'),
              fn: () =>
                sdk.healthCheck.checkPortListening(effects, uiPort, {
                  successMessage: i18n('The Web Interface is ready'),
                  errorMessage: i18n('The Web Interface is not ready'),
                }),
            },
            requires: ['lightningd', 'commando-config'],
          },
    )
    .addHealthCheck('check-synced', {
      ready: {
        display: i18n('Synced'),
        fn: async () => {
          const getinfoRes = await lightningGetinfo()

          // Check the exit code before parsing: when lightningd's RPC is not
          // answering, lightning-cli exits non-zero with empty stdout, and
          // JSON.parse('') would fail the check with the unhelpful
          // "Unexpected end of JSON input" instead of the real error.
          if (getinfoRes.exitCode !== 0) {
            return {
              result: 'failure',
              message: `Error calling 'lightning-cli getinfo': ${String(getinfoRes.stderr)}`,
            }
          }

          let getinfo: {
            warning_lightningd_sync?: string
            warning_bitcoind_sync?: string
            blockheight: number
          }
          try {
            getinfo = JSON.parse(getinfoRes.stdout as string)
          } catch {
            return {
              result: 'failure',
              message: `'lightning-cli getinfo' returned unparseable output: ${String(getinfoRes.stdout)}`,
            }
          }
          const {
            warning_lightningd_sync,
            warning_bitcoind_sync,
            blockheight,
          } = getinfo

          if (warning_bitcoind_sync) {
            return {
              message: i18n('Bitcoind is not up-to-date with network.'),
              result: 'loading',
            }
          } else if (warning_lightningd_sync) {
            if (!bitcoind) {
              return {
                message:
                  'Lightningd is still loading latest blocks, but bitcoind is not yet reachable over the bridge',
                result: 'loading',
              }
            }
            const bitcoinGetblockcount = await lightningSub.exec([
              'bitcoin-cli',
              `--rpcconnect=${bitcoind.host}`,
              `--rpcport=${bitcoind.port}`,
              `--rpccookiefile=${bitcoinCookie}`,
              'getblockcount',
            ])
            if (bitcoinGetblockcount.exitCode !== 0) {
              return {
                message: i18n(
                  'Lightningd is still loading latest blocks from bitcoind, but bitcoin-cli failed to getblockcount from bitcoind',
                ),
                result: 'failure',
              }
            }
            return {
              message: `Catching up to blocks from bitcoind. This may take several hours. Progress: ${blockheight} of ${String(bitcoinGetblockcount.stdout)}`,
              result: 'loading',
            }
          }

          return {
            result: 'success',
            message: i18n(
              'Synced to chain and ready to perform on-chain operations',
            ),
          }
        },
      },
      requires: ['lightningd'],
    })

  // Restart on store changes that reconfigure the daemon chain (custom
  // external hosts, the clearnet VPN) or on a NEW rescan/restore request
  // — setting a flag is what restarts a running service so main can consume
  // it. A rescan/restore transition back to undefined is the consume-flags
  // oneshot clearing an already-consumed request, treated as equal so the
  // clear doesn't restart the service. When main starts consuming another
  // store field, add it to this comparison.
  await storeJson
    .read(
      (s) => s,
      (prev, next) =>
        JSON.stringify(prev?.customExternalHosts) ===
          JSON.stringify(next?.customExternalHosts) &&
        JSON.stringify(prev?.clearnetVpn) ===
          JSON.stringify(next?.clearnetVpn) &&
        prev?.offline === next?.offline &&
        prev?.recovery === next?.recovery &&
        prev?.blake2b === next?.blake2b &&
        (next?.blake2bRescan === undefined ||
          prev?.blake2bRescan === next?.blake2bRescan) &&
        (next?.rescan === undefined || prev?.rescan === next?.rescan) &&
        (next?.restore === undefined || prev?.restore === next?.restore),
    )
    .const(effects)

  // The BLAKE2b instance of a recovery, once Close All has asked for it: the
  // copy is made here rather than in the action, which StartOS stops after
  // 120 s, and the daemon waits for it. Both run whenever the flag is set, so
  // a copy that an earlier start did not finish is completed first.
  const blake2bOn = store.recovery && store.blake2b
  const blake2bCli = [
    `${blake2bPrefix}/bin/lightning-cli`,
    `--lightning-dir=${blake2bLightningDir}`,
  ]
  const blake2bGetinfo = () =>
    lightningSub.exec([...blake2bCli, 'getinfo'], { timeout: 20_000 })

  // The restore oneshots are added conditionally via thunks so they stay in a
  // single chain with everything else.
  return baseDaemons
    .addOneshot('blake2b-copy', () =>
      blake2bOn
        ? {
            subcontainer: lightningSub,
            exec: {
              fn: async (subcontainer) => {
                const primary = await primaryInstance(effects)
                const secondary = await blake2bInstance(effects)
                if (!secondary) return null
                const made = await createBlake2bInstance(
                  subcontainer,
                  primary,
                  secondary,
                  {
                    network: secondary.network,
                    bridge: blake2bBridge,
                    cookieDir: secondary.cookieDir,
                    activationHeight: store.blake2bActivationHeight,
                  },
                )
                console.log(
                  made.copied
                    ? `BLAKE2b instance: database copied to ${made.database}`
                    : `BLAKE2b instance: database already at ${made.database}`,
                )
                return null
              },
            },
            requires: [],
          }
        : null,
    )
    .addDaemon('lightningd-blake2b', () =>
      blake2bOn
        ? {
            subcontainer: lightningSub,
            exec: {
              command: [
                `${blake2bPrefix}/bin/lightningd`,
                `--lightning-dir=${blake2bLightningDir}`,
                `--conf=${blake2bLightningDir}/config`,
                '--database-upgrade=true',
                ...(store.blake2bRescan
                  ? [`--rescan=${store.blake2bRescan}`]
                  : []),
              ],
            },
            ready: {
              display: i18n('BLAKE2b Instance'),
              fn: async () => {
                const res = await blake2bGetinfo()
                return res.exitCode === 0
                  ? {
                      result: 'success',
                      message: i18n('The BLAKE2b instance answers RPC'),
                    }
                  : {
                      result: 'loading',
                      message: i18n('The BLAKE2b instance is starting'),
                    }
              },
            },
            requires: ['blake2b-copy'],
          }
        : null,
    )
    .addHealthCheck('blake2b-synced', () =>
      blake2bOn
        ? {
            ready: {
              display: i18n('BLAKE2b Chain'),
              fn: async () => {
                const res = await blake2bGetinfo()
                if (res.exitCode !== 0) {
                  return {
                    result: 'loading',
                    message: i18n('The BLAKE2b instance is not answering yet'),
                  }
                }
                let height = 0
                let warning = false
                let backendBehind = false
                try {
                  const info = JSON.parse(res.stdout as string)
                  height = info.blockheight
                  warning = !!info.warning_lightningd_sync
                  backendBehind = !!info.warning_bitcoind_sync
                } catch {
                  return {
                    result: 'failure',
                    message: `'lightning-cli getinfo' returned unparseable output: ${String(res.stdout)}`,
                  }
                }
                if (backendBehind) {
                  return {
                    result: 'loading',
                    message: i18n(
                      'The BLAKE2b service (bitcoind) is not up to date with its network; the BLAKE2b instance is at height ${height} and waits for it.',
                      { height: String(height) },
                    ),
                  }
                }
                if (!warning) {
                  return {
                    result: 'success',
                    message: i18n(
                      'The BLAKE2b instance is at the tip of the BLAKE2b chain, height ${height}',
                      { height: String(height) },
                    ),
                  }
                }
                const tip = blake2bBridge
                  ? await lightningSub.exec([
                      'bitcoin-cli',
                      `--rpcconnect=${blake2bBridge.host}`,
                      `--rpcport=${blake2bBridge.port}`,
                      `--rpccookiefile=${bitcoinCookieFile((await blake2bInstance(effects))?.cookieDir ?? '', network)}`,
                      'getblockcount',
                    ])
                  : null
                return {
                  result: 'loading',
                  message: i18n(
                    'The BLAKE2b instance is reading the BLAKE2b chain: block ${height} of ${tip}. This takes a while after the first start.',
                    {
                      height: String(height),
                      tip:
                        tip?.exitCode === 0 ? String(tip.stdout).trim() : '?',
                    },
                  ),
                }
              },
            },
            requires: ['lightningd-blake2b'],
          }
        : null,
    )
    .addOneshot('blake2b-consume-rescan', () =>
      blake2bOn && store.blake2bRescan
        ? {
            subcontainer: lightningSub,
            exec: {
              fn: async () => {
                // The instance is up: its rescan can no longer be lost to a
                // failed start. The store watch ignores this clear.
                await storeJson.merge(effects, { blake2bRescan: undefined })
                return null
              },
            },
            requires: ['lightningd-blake2b'],
          }
        : null,
    )
    .addOneshot('emergency-recover', () =>
      store.restore
        ? {
            subcontainer: lightningSub,
            exec: {
              fn: async () => {
                await sdk.setHealth(effects, {
                  id: 'restored',
                  name: i18n('Backup Restoration Detected'),
                  message: i18n(
                    'It is not recommended to continue using a Core Lightning node after emergency recovery. All channels will be force-closed and funds swept to the on-chain wallet. Please wait for all channels to resolve, then sweep remaining funds to another wallet. Afterwards, Core Lightning should be uninstalled and re-installed fresh if you would like to continue using it.',
                  ),
                  result: 'failure',
                })
                return {
                  command: [
                    'lightning-cli',
                    `--lightning-dir=${rootDir}`,
                    'emergencyrecover',
                  ],
                }
              },
            },
            requires: ['lightningd'],
          }
        : null,
    )
    .addOneshot('address-pregen', () =>
      store.restore
        ? {
            subcontainer: lightningSub,
            exec: {
              // A restored database restarts the wallet's address counter at
              // zero, and CLN only recognizes addresses up to 50 past the
              // highest known-used index (keyscan_gap, hardcoded upstream).
              // The node's previous life burned indexes far faster than
              // on-chain hits advance that window — the web UIs issue a fresh
              // address per Receive view, observed in the field at ~140/day
              // (index 4,838 within five weeks of node birth) — so without
              // this a post-restore rescan silently misses wallet outputs
              // beyond the first >50-index gap. newaddr persists
              // bip32_max_index, so pre-registering 10,000 addresses widens
              // the window for every later rescan. (1,000 was field-tested
              // and proven too shallow.)
              command: [
                'sh',
                '-c',
                `i=0; while [ $i -lt 10000 ]; do lightning-cli --lightning-dir=${rootDir} newaddr all > /dev/null || exit 1; i=$((i+1)); done`,
              ],
            },
            requires: ['lightningd'],
          }
        : null,
    )
    .addOneshot('consume-flags', () =>
      store.rescan || store.restore
        ? {
            subcontainer: lightningSub,
            exec: {
              fn: async () => {
                // lightningd is up (and the restore oneshots above are done),
                // so the request can no longer be lost to a failed start. The
                // store watch in main ignores these clears, so this write
                // doesn't restart the service.
                await storeJson.merge(effects, {
                  rescan: undefined,
                  restore: undefined,
                })
                return null
              },
            },
            requires: store.restore
              ? ['lightningd', 'emergency-recover', 'address-pregen']
              : ['lightningd'],
          }
        : null,
    )
    .addHealthCheck('vpn-tunnel', () =>
      vpn
        ? {
            ready: {
              display: i18n('Clearnet VPN'),
              trigger: sdk.trigger.statusTrigger(30_000, {
                starting: 5_000,
                failure: 30_000,
              }),
              fn: async () => {
                const currentConfig =
                  (await storeJson
                    .read((s) => s.clearnetVpn?.config ?? null)
                    .once()) ?? null
                if (currentConfig !== vpnHealthConfig) {
                  vpnHealthConfig = currentConfig
                  vpnNoHandshakeSince = Date.now()
                }
                const noHandshake = () => {
                  const ageMs = Date.now() - vpnNoHandshakeSince
                  return ageMs > handshakeStaleMs
                    ? {
                        result: 'failure' as const,
                        message: i18n(
                          'No WireGuard handshake for ${minutes} minutes. Clearnet traffic is held until the tunnel returns, not sent over your ISP connection.',
                          { minutes: String(Math.floor(ageMs / 60_000)) },
                        ),
                      }
                    : {
                        result: 'starting' as const,
                        message: i18n(
                          'Waiting for the first WireGuard handshake.',
                        ),
                      }
                }
                let res
                try {
                  res = await lightningSub.exec(
                    ['wg', 'show', vpnIface, 'latest-handshakes'],
                    { timeout: 10_000 },
                  )
                } catch {
                  return noHandshake()
                }
                if (res.exitCode !== 0) return noHandshake()
                const epoch = Number(
                  String(res.stdout).trim().split(/\s+/)[1] ?? 0,
                )
                if (!epoch) return noHandshake()
                const ageMs = Date.now() - epoch * 1000
                if (ageMs > handshakeStaleMs) {
                  return {
                    result: 'failure',
                    message: i18n(
                      'No WireGuard handshake for ${minutes} minutes. Clearnet traffic is held until the tunnel returns, not sent over your ISP connection.',
                      { minutes: String(Math.floor(ageMs / 60_000)) },
                    ),
                  }
                }
                return {
                  result: 'success',
                  message: i18n('Tunnel up; last handshake ${seconds}s ago.', {
                    seconds: String(Math.floor(ageMs / 1000)),
                  }),
                }
              },
            },
            requires: ['vpn'],
          }
        : null,
    )
    .addHealthCheck('custom-external-host', () =>
      conf?.['tor-only'] === true && store.customExternalHosts.length
        ? {
            ready: {
              display: i18n('Custom External Host'),
              // The result only changes when main restarts, so check once.
              gracePeriod: 0,
              trigger: async function* () {
                yield
              },
              fn: async () => ({
                result: 'failure' as const,
                message: i18n(
                  'Your custom external host is not being announced, because Core Lightning cannot resolve a hostname while Tor Only is enabled. In General Settings, either turn off Tor Only or clear the custom external host.',
                ),
              }),
            },
            requires: [],
          }
        : null,
    )
})
