<p align="center">
  <img src="icon.svg" alt="Core Lightning Logo" width="21%">
</p>

# Core Lightning on StartOS

> Everything not listed in this document should behave the same as upstream
> Core Lightning. If a feature, setting, or behavior is not mentioned here, the
> upstream documentation is accurate and fully applicable — see the
> Documentation section of `instructions.md` for links.

[Core Lightning](https://github.com/ElementsProject/lightning) is a Lightning Network node implementation. This package builds it with the Sling plugin built into the image and runs a web UI alongside it. It does not include a watchtower: The Eye of Satoshi's tower cannot read BLAKE2b block headers, so the watchtower returns once it supports BLAKE2b.

This is the `#blake` flavor of the package. It builds Core Lightning v26.06.10 with support for the 164-byte BLAKE2b block header, which the stock build cannot parse: a stock node stops at the activation block. It also signs wallet transactions and new channels with the opt-in `SIGHASH_UNIFIED` digest, so a channel funded past activation from coins received past activation is signed in a way a node that has not upgraded rejects.

See [BLAKE2b Hard Fork Support](#blake2b-hard-fork-support) for what that changes, including the peers you can connect to and the coins you should fund channels from.

- **Upstream repo:** <https://github.com/privkeyio/lightning> (fork of <https://github.com/ElementsProject/lightning>)
- **Wrapper repo:** <https://github.com/privkeyio/cln-startos> (fork of <https://github.com/Start9Labs/cln-startos>)

---

## Table of Contents

- [Image and Container Runtime](#image-and-container-runtime)
- [Volume and Data Layout](#volume-and-data-layout)
- [File Models](#file-models)
- [Dependencies](#dependencies)
- [Network Access and Interfaces](#network-access-and-interfaces)
- [Installation and First-Run Flow](#installation-and-first-run-flow)
- [Actions](#actions)
- [Tasks](#tasks)
- [Health Checks](#health-checks)
- [Backups and Restore](#backups-and-restore)
- [BLAKE2b Hard Fork Support](#blake2b-hard-fork-support)
- [Limitations and Differences](#limitations-and-differences)
- [Quick Reference for AI Consumers](#quick-reference-for-ai-consumers)

---

## Image and Container Runtime

Two images. The node's is built here: a signed release tarball is unpacked onto a slim Debian base and the Sling plugin is added. The web UI's is upstream's, pinned by digest, with one change made by `Dockerfile.ui`. Its transaction links are rewritten from blockstream.info to mempool.guide, which follows BLAKE2b. lightningd comes from the `v26.06.10-blake2b.5` release tarball of `privkeyio/lightning`, with its checksum pinned in the `lightningd-dist` stage and taken from a GPG-verified manifest. `bitcoin-cli` is pinned and checksummed the same way in the `bitcoin-cli` stage, because `plugin-bcli` and the `check-synced` health check both exec it.

| Property      | Value                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------- |
| Images        | Built from `Dockerfile` on `debian:bookworm-slim`, plus `ghcr.io/elementsproject/cln-application` + `Dockerfile.ui` |
| Architectures | x86_64, aarch64 — both images declare `emulateMissing: true`                                                        |
| Entrypoint    | `lightningd` with an explicit config path; the UI runs its own server                                               |

The node's image carries a second Core Lightning: **upstream v26.06.10 under `/opt/cln-sha256d`**, from its signed release tarballs, complete under its own prefix. Only a node in a [recovery](#recovery-from-the-sha256d-chain) runs it. `sqlite3` is installed for the Recovery actions, which copy and query the database while `lightningd` is stopped.

The final stage also installs `wireguard-tools`, `iptables` and `iproute2` for the tunnel the hidden Clearnet VPN action brings up, and the manifest sets `virtualNetworking` so the container can create its interface. One plugin is dropped into the plugin directory at build time: **sling** (rebalancing), built from the upstream commit pinned by `SLING_COMMIT` against the `cln-rpc` crate of the pinned `privkeyio/lightning` release, because the upstream binary can't parse the `unified_sigs/even` channel type BLAKE2b channels report. Nothing is fetched at runtime, so the image is self-contained.

| Subcontainer          | Purpose                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------- |
| `lightning-sub`       | `lightningd` and every oneshot, the one to `attach` to                                                        |
| `cln-application-sub` | The web UI, which talks to the node over CLNrest with its rune, and mounts only `main/ui` and `main/data/app` |

## Volume and Data Layout

Two volumes.

| Volume   | Mount Point        | Purpose                                                                                                              |
| -------- | ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `main`   | `/root/.lightning` | The lightning directory: `config`, the node's `hsm_secret` and channel database, the UI's own data, and `store.json` |
| `public` | `/mnt/public`      | What dependent services connect with, one subdirectory per tier, including the RPC socket. Not backed up             |

**Dependents mount a tier of `public`, never `main`**, which holds `hsm_secret`. The tiers:

| Tier       | Holds                                                                                                                          | Kept by                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `rpc`      | `lightning-rpc`, the node's RPC socket — full control                                                                          | `lightningd` itself: `rpc-file` is enforced to `/mnt/public/rpc/lightning-rpc`            |
| `grpc`     | `ca.pem`, `client.pem`, `client-key.pem` — full control                                                                        | `export-credentials`, copied from the cln-grpc plugin's files in `bitcoin/` on each start |
| `admin`    | `.commando-env` — an unrestricted rune and the node id, for use over CLNRest, since commando needs a peer that adopts the fork | `export-credentials`, copied from `main/admin-commando-env` on each start                 |
| `payments` | `rune` — invoicing and paying only, for use over CLNRest                                                                       | `export-credentials`                                                                      |

The payments rune is restricted to `listfunds`, `invoice`, `pay`, `listinvoices`, `listpays` and `waitanyinvoice` (`paymentsRestrictions` in `startos/utils.ts`). On each start `export-credentials` keeps the existing rune if `checkrune` still accepts it and mints a new one otherwise, so after **Revoke All Runes** dependents get a fresh rune at the next start. Every copy is written to a temporary file and renamed into place, so a dependent never reads a partial file.

Bitcoin's data directory is mounted **read-only** at `/mnt/bitcoin`, which is how `lightningd` reads its RPC cookie without a password ever being stored.

## File Models

Three models. One is the node's own configuration, one is the web UI's, and one is StartOS-side state.

| File                    | Format | Modelled                | Written by                                                          |
| ----------------------- | ------ | ----------------------- | ------------------------------------------------------------------- |
| `/config`               | INI    | Yes — `FileHelper.raw`  | Every init, the config actions, and `watchHosts` on address changes |
| `/store.json`           | JSON   | Yes — `FileHelper.json` | Every init, the rescan action, `main`, and restore                  |
| `/data/app/config.json` | JSON   | Yes — `FileHelper.json` | Every init, and the Reset UI Password action                        |

### config

**Enforced** — rewritten whenever the package writes the file: `bitcoin-datadir`, `bind-addr`, `grpc-port`, `grpc-host`, `rpc-file`, and `clnrest-protocol`. `bitcoin-rpcuser` and `bitcoin-rpcpassword` are modelled as "must be absent" and deleted if present, because authentication is by the cookie read through the mount. `network` is kept as `bitcoin` or `regtest`, whichever the file says, and reset to `bitcoin` for anything else (see [Running on regtest](#running-on-regtest-development)).

`clnrest-protocol` is the one enforced value that is an override rather than a constant: **upstream defaults CLNrest to HTTPS, and this package forces plaintext.** A Tor onion address already encrypts, and wallets reaching the node that way cannot validate a StartOS-issued certificate; LAN and clearnet callers still get TLS, terminated by StartOS at the edge. See [Network Access and Interfaces](#network-access-and-interfaces).

**Derived, and rewritten whenever the underlying address changes:** `proxy` (Tor's SOCKS address), `announce-addr` (the onion and public addresses published on the peer interface, or your custom external host in place of the IPs, and no IPs at all while the Clearnet VPN or Tor Only is on), and `bitcoin-rpcconnect` / `bitcoin-rpcport`. Editing any of these by hand does not stick.

Everything else — alias, color, fee policy, channel minimums, the Bitcoin retry timeout, the plugin selection, the experimental flags — is yours, through the config actions. The only override install makes is switching `clnrest` on.

Two interactions are worth knowing because they produce a state neither setting explains alone. A **custom external host is dropped rather than written while Tor Only is enabled**: `always-use-proxy` disables lightningd's DNS resolution, and an `announce-addr` it cannot resolve is a fatal startup error rather than a warning — so the package omits it and raises a health check saying so. And **enabling the websocket on port 7272 adds a second `ws::` bind address** rather than replacing the first.

### store.json

`customExternalHosts` is the user-managed announced address override, `clearnetVpn` the Clearnet VPN's WireGuard configuration and companion-managed public address (kept verbatim; `vpn/wg0.conf` is generated from it on every start and never hand-edited), `rescan` and `restore` are one-shot request flags, and `uiPasswordSet` records whether the web UI's password was generated or chosen by the owner (false while the locked placeholder is in place).

Those two flags are deliberately **not** cleared when `main` reads them. A session where `lightningd` never comes up must not consume a request, or it vanishes silently — which is how a rescan requested during a crash loop used to be lost. A oneshot clears them only once the node answers RPC, and `main` ignores that clearing write so it does not bounce the service.

A third group belongs to a [recovery](#recovery-from-the-sha256d-chain) and is inert on every other node: `recoveryCheck` (`pending` or `ask`, set by the update from the stock package), `recovery`, `offline`, `blake2b`, `blake2bRescan`, `feeEstimates`, `wipeGossip`, `finish`, `recoveryFinishedAt`, and on regtest `blake2bActivationHeight`. `recovery` and `blake2b` restart the service when they change; `finish` is written before the first file of a Finish is moved, so an interrupted move is completed at the next start.

### config.json

The web UI's `config.json` carries its display preferences and its password hash.

## Dependencies

One is required. A second is optional and enabled only during a [recovery](#recovery-from-the-sha256d-chain).

| Dependency | Kind      | Health checks               | Mount                     | Why                            |
| ---------- | --------- | --------------------------- | ------------------------- | ------------------------------ |
| Bitcoin    | `running` | `bitcoind`, `sync-progress` | `/mnt/bitcoin`, read-only | Chain data, and the RPC cookie |

`knots-prerdts`, the Knots build that stays on the SHA256d chain, is declared optional and switched on only while `store.json` has `recovery` set. During a recovery it is the service mounted at `/mnt/bitcoin` and followed by the node's own data, and `bitcoind` is mounted at `/mnt/blake2b` for the BLAKE2b instance.

**Only the Knots flavor satisfies it**, from `#knots:29.4.1:4` on. Knots schedules the change of proof of work, so only Knots serves the BLAKE2b headers this build needs, and a standard Bitcoin node does not satisfy the dependency.

Both health checks are required, not just "running": a node that is up but still syncing cannot serve a Lightning node correctly, and the sync state is surfaced again in this package's own [`check-synced`](#health-checks).

Bitcoin's RPC address is resolved from its own binding over the service bridge, so nothing is configured by hand and a Bitcoin update does not move it. When Bitcoin is absent the address keys are cleared rather than left stale, and `lightningd` fails to connect until it returns.

The node additionally **restarts when Bitcoin writes a replacement RPC cookie**, but not when the cookie merely disappears — an absent cookie means Bitcoin is down, and stopping `lightningd` at that moment hangs its shutdown.

## Network Access and Interfaces

Three interfaces always, and two more depending on what is enabled.

| Interface | Id          | Type | Port | Present                                                |
| --------- | ----------- | ---- | ---- | ------------------------------------------------------ |
| Web UI    | `ui`        | ui   | 4500 | always                                                 |
| Peer      | `peer`      | p2p  | 9735 | always                                                 |
| gRPC      | `grpc`      | api  | 2106 | always                                                 |
| CLNrest   | `clnrest`   | api  | 3010 | when CLNrest is enabled (it is, at install)            |
| Websocket | `websocket` | api  | 7272 | when Websocket (port 7272) is enabled (off by default) |

**gRPC is forwarded as a plain TCP port, with no StartOS TLS listener in front of it.** The plugin performs its own mutual TLS, and its certificate names only `cln` and `localhost`, so every client that verifies it sends `cln` as the TLS server name whatever address it dials. A terminating listener would present the device certificate and strip the client's; a passthrough listener routes by server name and refuses one that is not an address of the interface, which `cln` never is. The binding is a raw forward deliberately — either TLS arrangement would look correct and refuse every client.

**CLNrest carries no credential in the address.** Any installed service can read another's exported interfaces, query included, so the rune is given to the owner by the Show CLNrest Connection action instead. The interface's scheme is overridden to `clnrest+https` or `clnrest+http` so that a wallet reading the scheme knows which transport to use — a bare `clnrest://` is assumed to be TLS, which would be wrong for the Tor address.

## Installation and First-Run Flow

Install seeds the three models and switches CLNrest on — there is no wizard, and no credential is asked for. The service remains stopped until the user starts it; `lightningd` then creates `hsm_secret` on its first start.

The one piece of setup the package performs is the runes. A oneshot keeps three, each regenerated when the node's identity changes or `checkrune` no longer accepts it: the web UI's, restricted to the methods its backend forwards (`uiRestrictions`), and its invoice rune (`invoice`, `listinvoices`) in `main/ui/.commando-env`, and an unrestricted rune in `main/admin-commando-env` for `public/admin` and Show CLNrest Connection. Earlier versions kept the UI's rune, restricted by a comment alone, in `main/.commando-env` and exported it in the CLNrest address. That rune is blacklisted and the file removed, and a UI rune that still allows `blacklistrune` is blacklisted the same way before a replacement is minted. A `checkrune` failure other than "not permitted", "not ours", "blacklisted" or a malformed rune stops the oneshot, so the UI and the exports do not start. `lightningd` and CLNrest keep running, so until a later start succeeds the old rune still works over CLNrest. The UI's Connect Wallet screen shows the UI's own rune, which cannot do everything a wallet needs. At init, a node whose UI has no password gets a locked one and an important Create UI Password task.

The ordering that matters is Bitcoin's: the node starts, but `check-synced` reports Bitcoin's progress and then its own until both are caught up, which on a fresh Bitcoin node is the length of an initial block download.

## Actions

Fifteen actions. Three configure the node, three handle payments, one is hidden and exists for a companion package, and the rest are recovery and information.

### Configuration — General Settings, Plugins, Experimental Features

Three actions writing `/config`, grouped together. Each writes only the fields it presents, costs seconds plus a restart, and is safe to re-run — the forms are pre-filled from the current file.

- **General Settings** carries node identity, fee policy, channel minimums, Tor Only, the custom external host, the Websocket (port 7272) toggle, and `bitcoin-retry-timeout` — how long `plugin-bcli` retries a failing `bitcoin-cli` call before `lightningd` exits with `The Bitcoin backend died` (upstream default 60 seconds, which also raises the RPC client timeout to match). Two combinations produce a visible consequence rather than an error. Tor Only with a custom external host drops the host and raises a health check, and the websocket toggle changes the bind addresses. The websocket toggle keeps the setting key `clams-remote-websocket` and the interface id `websocket` from earlier versions, so an existing setting and any domain on that host carry over.
- **General Settings** also has an Auto-clean group. It sets, in days, the ages at which CLN's built-in `autoclean` plugin deletes failed forwards, failed payments, expired invoices and network events (`autoclean-failedforwards-age`, `-failedpays-age`, `-expiredinvoices-age`, `-networkevents-age`). An empty field leaves the key out of `config`, so upstream's default applies, which keeps everything forever except network events, kept 30 days. Succeeded forwards, succeeded payments and paid invoices are not exposed, since fee and accounting tools read that history. `lightning-cli setconfig` writes these keys to `config.setconfig`, pulled in by an `include` line it appends to `config`, and there they override `config`. So the form pre-fills from `config.setconfig`, and saving comments the keys out of it, writes them to `config` and restarts the node. The form rejects an age longer than the time since the Unix epoch, because CLN's cleanup cutoff would wrap and delete the whole category. Package updates and other actions leave the configured ages unchanged.
- **Plugins** toggles CLNrest and selects whether the built-in Sling plugin loads.
- **Experimental Features** exposes upstream's experimental flags, which are not standardized across implementations and may break between releases. Its dual-funding amounts are written to the `funder-*` options as bare numbers, which the funder plugin reads as satoshis; the lease's `channel-fee-max-base-msat` is the one amount in millisatoshis.

### Create Rune, Revoke All Runes

**Create Rune** mints an access credential for an external application, with the permissions chosen in its form:

- **Read-only** — Core Lightning's built-in `readonly` set: any `list*` or `get*` command and `summary`, except `listdatastore`.
- **Custom restrictions** — a JSON array of restrictions as `createrune` takes them, the argument an app's own `lightning-cli createrune restrictions='…'` recipe carries. The action refuses anything but a non-empty array of non-empty arrays of strings: `[]` would mint an unrestricted rune, and Core Lightning stores a rune with an empty restriction that crashes `lightningd` whenever `showrunes`, which Revoke All Runes runs, reads it back. Core Lightning validates the restrictions themselves, and its error is what the action shows.
- **Unrestricted** — full control of the node, funds included.

Available only while running; each run produces a new rune and does not affect existing ones.

**Revoke All Runes** invalidates every rune this node has issued **including the web UI's and the `public/admin` and `public/payments` runes**, which are regenerated automatically when the action restarts the node. Run it when a credential may have been exposed. It is not selective — that is the point of it — so anything you have connected must be re-authorized afterwards.

If `createrune`, `showrunes` or `blacklistrune` fails, either action shows the error output in a copyable field.

### Display BIP-39 Seed

Shows the 12 seed words backing the on-chain wallet, for disaster recovery, as a numbered grid of three rows in a masked, copyable field. Note what it is not: the seed alone cannot recover channel funds.

- **Visibility:** hidden entirely when no wallet exists yet, and shown as disabled with an explanation on a node whose wallet predates BIP-39 seeds — such a wallet cannot be given one, and moving the funds to a fresh install is the only route.
- **Repeat safety:** read-only.

### Rescan Blockchain

Re-scans the chain for wallet outputs. Run it after a restore, or when an on-chain balance is missing.

- **Input:** a depth from the tip, or an absolute block height written with a leading hyphen.
- **What it changes:** sets the `rescan` request flag, which the next start turns into a `lightningd` argument and then clears.
- **Cost:** hours. `check-synced` stays red for the duration; leave the node and Bitcoin running.
- **Repeat safety:** safe to re-run. Because the flag is only consumed once the node answers RPC, a request survives a failed start rather than being silently dropped.

### Create UI Password, Reset UI Password

Generates a 22-character password, stores its scrypt hash in the web UI's `config.json` in cln-application's own format, and shows the password once. Named Create UI Password until one has been set. Resetting a password that was set restarts Core Lightning when it is running, because the UI keeps sessions for a day under a key it draws at each start. It does not touch the node's runes or any external application's access.

### Show CLNrest Connection

Shows each enabled CLNrest address with the unrestricted rune from `main/admin-commando-env` appended, masked, copyable and as a QR code. Disabled while CLNrest is off.

### Delete Gossip Store

Deletes the network gossip database, which the node rebuilds from peers. Run it if gossip is suspected corrupt.

- **Availability:** only while stopped, since the file is open in use. Asks for confirmation before running.
- **Cost:** the node re-learns the network graph after starting, which takes time and affects routing until it does.
- **Repeat safety:** idempotent.

### Clearnet VPN — hidden

Not user-facing, and raised as a task by a companion package with its tunnel configuration and public address filled in. Its only known uses are the TunnelSats community package and running it by hand with some other WireGuard configuration, which is unsupported. It is not how a node is made reachable or routed: inbound reachability comes from addresses on the node's StartOS interfaces, and outbound traffic leaves through the gateway StartOS selects for it. It stores the companion-managed address separately from `customExternalHosts`; `watchHosts` announces both without overwriting addresses the user configured. It also turns Tor Only off, since Tor Only would suppress the announcement and proxy the clearnet peers the tunnel exists for. Costs a restart. A new configuration replaces the tunnel; an empty one turns it off and drops only the address it had advertised. Safe to repeat.

### Decode Invoice, Pay Invoice, Receive Payment

Grouped under Payments. **Decode Invoice** runs `lightning-cli -k decode string=<invoice>` on a pasted BOLT11 invoice and pays nothing: it returns the amount (or that the invoice is amountless), payee, description (its hash when the invoice commits to one instead), creation and expiry times, network (from the invoice's currency) and payment hash, and its message says whether the invoice has expired. Text that does not begin with `ln` (after an optional `lightning:` prefix, in either case) is refused before lightningd is asked, and a BOLT12 offer or invoice is refused with a message saying so, since Pay Invoice pays only BOLT11. Only while running. Read-only and safe to repeat. Pay Invoice uses the same decode, so it refuses BOLT12 the same way.

**Pay Invoice** pays a BOLT11 invoice from the node's own funds: paste the invoice, whether its amount is stated in it or entered here — an invoice that leaves the amount open requires one, one that states it refuses one — and the most it may spend in routing fees as a percentage. Every payment requires confirmation that the amount and destination were verified, and that confirmation points the user to Decode Invoice. A task may preset only the invoice: the prompt refuses to open for one whose prefill sets the amount, fee or confirmation to anything but its default (as stated in the invoice, 1 %, off). A task-prefilled invoice is decoded before the prompt opens, displays its amount and destination, and cannot be edited; execution rejects an invoice that differs from the reviewed one. It then pays with a 60-second retry window and returns the amount, fee, description, destination and preimage. Any other outcome, a timeout included, is settled by `listpays bolt11=<invoice>`: a completed payment is reported as sent; a pending one, or one whose status cannot be confirmed (the listing fails, or `pay` was cut off), returns **Payment pending** with the payment hash, since an in-flight HTLC can still settle; and only a listing with nothing complete or pending, after `pay` exited normally, returns lightningd's reason. Running it again with the same invoice is safe and reports the final result. Only while running. Not idempotent — running it twice pays twice if the invoice allows it, which a single-use BOLT11 does not. A companion service can raise it as a task with the invoice filled in, so a payment it needs is one reviewed prompt; the node never hands out a rune for it.

**Receive Payment** creates a BOLT11 invoice for this node: an optional amount (none makes an amount-less invoice the payer fills in), an optional description carried in the invoice, and an expiry in hours, default 24. Runs `lightning-cli invoice` under a generated `startos-<uuid>` label; lightningd chooses the route hints. Returns the invoice as text and QR code, plus the payment hash. Only while running. Safe to repeat — each run registers a new invoice and nothing is charged.

### Node Info

Read-only, running only: the node's identity and current state.

## Tasks

The package raises Create UI Password while the web UI has no password of the owner's, and Rescan Blockchain after a restore. A companion package can raise the hidden Clearnet VPN action as another.

| Task               | Severity    | Raised when                                                                  | Cleared when                                                         |
| ------------------ | ----------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Create UI Password | `important` | At init, when the web UI has no password or still has the locked placeholder | The action runs                                                      |
| Rescan Blockchain  | `important` | Immediately after a backup restore                                           | The action runs                                                      |
| Clearnet VPN       | `important` | Only when a companion package raises it with a tunnel for this node          | The stored configuration matches what the companion package proposes |

Create UI Password is `important` rather than `critical` because the UI is already locked; blocking start would only take a running node offline. Rescan Blockchain is raised because a restored node reports an **on-chain balance of zero** until the chain is rescanned, and nothing else in the interface explains why. `important` rather than `critical`: the node should keep running — indeed it must, for the rescan to proceed.

## Health Checks

Three checks are always present, with three more for conditional features or restore states, and three that exist only around a [recovery](#recovery-from-the-sha256d-chain): `recovery-check` ("Recovery check", the only thing running while a node from the stock package waits for its chain to be read or for the user's choice), `lightningd-blake2b` ("BLAKE2b Instance") and `blake2b-synced` ("BLAKE2b Chain").

| Check                  | Displayed                     | Method                                               | Present                                   |
| ---------------------- | ----------------------------- | ---------------------------------------------------- | ----------------------------------------- |
| `lightningd`           | "RPC Interface"               | `lightning-cli getinfo` succeeds within three tries  | always                                    |
| `cln-application`      | "Web Interface"               | The UI's port is listening                           | always                                    |
| `check-synced`         | "Synced"                      | `getinfo`'s sync warnings, and Bitcoin's block count | always                                    |
| `custom-external-host` | "Custom External Host"        | Always fails, with an explanation                    | while Tor Only and a custom host conflict |
| `vpn-tunnel`           | "Clearnet VPN"                | Age of the tunnel's last WireGuard handshake         | while a tunnel is configured              |
| `restored`             | "Backup Restoration Detected" | Always fails, with an explanation                    | after an emergency recovery               |

**`check-synced` distinguishes three states**, which is what makes it worth reading: Bitcoin not yet synced, the node catching up to Bitcoin (reported as a block count against Bitcoin's own), and synced. It fails only when `lightning-cli` itself errors on three tries in a row, so a red check here is the node, not the chain.

**`vpn-tunnel` reads the tunnel's last handshake.** `starting` until the first one, `failure` once it is more than three minutes old — WireGuard rekeys about every two minutes under traffic. A failing tunnel does not leak: the routing rules the package installs send clearnet traffic nowhere but the tunnel, and drop it if the tunnel's interface goes away, so it is never sent over the ISP connection. The `vpn` oneshot that brings the tunnel up runs before `lightningd` and blocks it if the tunnel cannot be created.

**Two checks are deliberate permanent failures**, used as a way to say something the interface has nowhere else to put. `custom-external-host` reports that an announced address is being suppressed by Tor Only, and names both settings to change. `restored` reports that an emergency recovery has happened and that the node should be drained and reinstalled rather than kept in service — a state that is not a fault in the running software but is a serious one for the operator.

## Backups and Restore

The `main` volume is copied wholesale — `sdk.Backups.ofVolumes('main')` — but the exclusions are the substance, because **the channel database is deliberately not backed up.**

- **Excluded:** `lightningd.sqlite3` and its write-ahead sidecars, the gossip store, and the application log, for every network; and under `recovery/`, every database copy and gossip store a recovery left behind. The `public` volume is not backed up at all.
- **Included:** `hsm_secret`, `config`, `store.json`, the emergency-recovery file, the UI's settings, and any watchtower data left by an earlier version, which holds its keys.

Restoring a Lightning node's channel database is dangerous — a stale copy claims a channel state the network has moved past — so this package does not restore one. What comes back is the node's identity and enough to recover funds, not a resumable node.

**What a restore therefore does, automatically:**

1. The emergency-recovery file is copied aside before anything runs. Upstream's own plugin rewrites that file to describe the _current_ channel set, so the restored copy is the last record able to reconstruct the pre-backup channels, and the copy is never touched again.
2. `emergencyrecover` runs, and a permanently-failing health check appears saying what that means: **all channels will be force-closed**, funds swept on-chain, and the node should be drained and reinstalled afterwards rather than kept.
3. Ten thousand wallet addresses are pre-generated. A restored database restarts the address counter at zero, and the node only recognises addresses within a fixed window past the highest known-used index — so without this, a rescan silently misses outputs beyond the first gap. The window this widens applies to every later rescan too.
4. The [Rescan Blockchain](#tasks) task is raised, because until it runs the on-chain balance reads zero.

## BLAKE2b Hard Fork Support

Stock Core Lightning assumes every block header is 80 bytes and hashes it with SHA256d. The BLAKE2b hard fork changes the proof of work at an activation height: from that block on, headers are 164 bytes and hashed with BLAKE2b, signalled by the top bit of the version field.

This is one chain with continuous history, not a second chain. Every block below the activation height keeps its original 80-byte SHA256d header permanently, so both forms coexist and each must be hashed with its own algorithm. Core Lightning computes block ids itself while following the chain, so a stock node cannot parse the activation block and stops there rather than following the wrong chain.

This build reads both forms. It also signs wallet transactions and new channels with the fork's opt-in `SIGHASH_UNIFIED` digest, so a channel funded after the fork, from coins that are themselves post-fork, cannot be replayed onto the old rules.

Four consequences worth knowing:

- **The node will not connect to a peer that is still on the SHA256d rules.** It advertises a required feature bit. That is deliberate: it stops you opening a channel with a peer that cannot follow the chain past activation. It also means you cannot cooperatively close a channel opened before activation with a counterparty still on the SHA256d rules.
- **The feature numbers are provisional.** They are not registered BOLT allocations and are expected to move. Channels opened under the current numbering may have to be closed and reopened once they are settled.
- **Fund channels only from coins received past activation.** A channel funded from a pre-activation UTXO has a funding transaction valid under both rule sets, which reopens the exposure unified signing exists to close.
- **Downgrading is refused.** A build without unified signing computes a different signature hash and could not close the channels this one opens, so the package declares the downgrade impossible rather than letting you strand a channel.

### Recovery from the SHA256d chain

A node that kept running the stock package after the split followed the SHA256d chain: its database, its channels and its coins are there. The Recovery actions bring it over. They exist only on such a node; on every other node they are hidden and refuse to run.

**How a node gets in.** The update edges from the stock package take a file copy of the node under `recovery/pre-recovery` and set `recoveryCheck: pending`. The copy is written to `recovery/pre-recovery.copying` and renamed when complete; if it cannot be completed the update fails, and the next try starts the copy again. Before `main` starts any daemon it reads the blocks in the database:

- The first block the database holds at or after the split is not on the BLAKE2b chain: the node followed SHA256d, and `recovery` is set. Only that block decides. A differing tip on a node that follows BLAKE2b is an orphaned block, which `lightningd` reorganizes away itself.
- The database stops before the first BLAKE2b header (961,640 on mainnet, eight blocks after the chains part): `lightningd` is not started, and two actions appear, **Recovery: Start** and **Recovery: Skip**. Skip cannot be undone, because the fork upgrades the database at its first start and upstream can never open it again.
- Otherwise the node starts as usual.

The Bitcoin service is only asked when the database reaches the split height. If it is absent, not on the BLAKE2b chain or still syncing, nothing starts and the check runs again. A fresh install, a restore and a node already on this package are never marked. A node arriving from the `#recovery` flavor ([chrisguida/cln-startos](https://github.com/chrisguida/cln-startos)) continues where it was, or is marked finished.

**What runs during a recovery.** The node's own data is run by upstream v26.06.10 from `/opt/cln-sha256d`, following `knots-prerdts`. Once every channel close is broadcast, a second `lightningd`, the fork, runs a copy of the database under `recovery/blake2b/` against `bitcoind`: offline, with no listening port and without the cln-grpc and clnrest plugins. Nothing is handed to dependent services (admin rune, payments rune, gRPC certificates) and the copies handed out earlier are removed; the RPC socket stays on the `public` volume, so stop dependent services for the length of a recovery.

**What is off during a recovery.** Only Withdraw checks a spend against the BLAKE2b chain, so every other way to send, receive or open a channel is closed until Finish. The web UI is not started. Pay Invoice, Receive Payment and Create Rune are disabled and refuse. cln-grpc and clnrest listen on the container's loopback address only, where no interface and no other service reaches them. Every rune the node has issued is revoked at each start, since commando accepts a rune from any peer; the first start after Finish issues the web UI's and the exported runes again, and runes made with Create Rune have to be made again.

**The actions, in order.** Status says which comes next.

| Action                               | What it does                                                                                               |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Recovery: Status                     | Reads both chains and changes nothing. Stays available after Finish.                                       |
| Recovery: Export Diagnostics         | One text file for support. Stays available after Finish.                                                   |
| Recovery: Snapshot                   | Timestamped copy of secrets, config, database and lists under `recovery/`.                                 |
| Recovery: Offline Mode               | Keeps the SHA256d instance from connecting to peers.                                                       |
| Recovery: Close All Channels         | Closes every channel on SHA256d, then asks for the BLAKE2b instance.                                       |
| Recovery: Replay Closes              | Rebroadcasts the close transactions on BLAKE2b, where the same channels exist.                             |
| Recovery: Repair Wallet              | Makes the BLAKE2b instance re-check its wallet's outputs.                                                  |
| Recovery: Split Coins                | Spends coins that exist on both chains, on BLAKE2b, in a transaction SHA256d cannot accept.                |
| Recovery: Withdraw to SHA256d Wallet | Sends the SHA256d coins out. Refuses a coin still unspent on BLAKE2b, or split fewer than 3 blocks ago.    |
| Recovery: Finish                     | Moves the BLAKE2b data into place, archives the SHA256d data under `recovery/sha256d`, deletes the copies. |

Finish deletes the database copies only when every check passed. With **Finish Although Not Ready** it keeps them all, as with **Keep the Database Copies**: a forced Finish cannot know that no channel is still open or still settling, and the SHA256d database is then the only thing that can claim those coins.

Finish carries the node's gRPC certificates over to the BLAKE2b data, so paired gRPC clients keep working. Every Recovery action needs `knots-prerdts` installed while the recovery runs, and says so when it is not.

Fee rates for Close All, Split and Withdraw come from the node, from a public explorer (the default), or from a number the user enters. The explorers (mempool.space and mempool.guide) are asked through the Tor proxy lightningd uses, at their onion addresses; if the proxy does not answer, a node that is not Tor Only asks them directly and a Tor Only node goes without. Split and Withdraw ask an explorer only when it is the chosen source; Status asks both sources so they can be compared. An estimate above 100 sat/vB stops the action; entering the rate as Custom overrides that.

**Every database copy under `recovery/` carries a `DO-NOT-RESTORE.txt`.** A Lightning database older than its channels' latest state can broadcast a revoked commitment. Nothing in the package restores one, and backups leave them out.

### Running on regtest (development)

The package runs on mainnet and no action offers anything else. For development and tests it also follows a regtest Bitcoin service, when the config file says so. With the service stopped, change `network=bitcoin` to `network=regtest` in `config` on the `main` volume, and add the other two lines:

```
network=regtest
dev-blake2b-activation-height=<height>
developer
```

Change the existing line instead of adding a second one. If the file does end up with two, the last one wins, for the package as for lightningd. The package rewrites such a file to a single `network=` line before lightningd starts, and removes a bare `regtest`, `testnet`, `testnet4`, `signet` or `mainnet` line, so `network=` is the only way to choose.

`dev-blake2b-activation-height` must match the Bitcoin service's test activation height, and lightningd accepts it only with `developer`. The three lines survive every action that rewrites the file. The node then keeps its wallet, database and gossip store under `regtest/` instead of `bitcoin/`, and Display Seed, Delete Gossip Store and backups follow. Set `network=bitcoin` again and remove the other two lines to return to the mainnet node, whose data is untouched.

## Limitations and Differences

1. **A restore is a recovery, not a resumption.** Channels are force-closed by design; plan to sweep the funds and reinstall.
2. **The channel database is excluded from backups**, deliberately.
3. **CLNrest is served as plaintext by the node**, with TLS added at the edge for LAN and clearnet only.
4. **gRPC cannot be reached through a StartOS TLS listener**, terminating or passthrough, because the plugin authenticates clients with their own certificates and its own certificate names only `cln` and `localhost`.
5. **A custom external host is incompatible with Tor Only** and is dropped while both are set.
6. **No watchtower or CLBOSS.** The Eye of Satoshi's tower cannot read BLAKE2b block headers, and CLBOSS buys inbound liquidity through a submarine swap service that has not adopted BLAKE2b, so neither is shipped. Settings an earlier version wrote for either are removed on update.
7. **Plugins are those built into the image.** Adding another means changing the image, not dropping a file on the volume.
8. **No riscv64 build**, and on hardware without a native image the aarch64 build runs emulated.
9. **An `hsm_secret` protected by a passphrase cannot be used.** `hsm-passphrase` (formerly `encrypted-hsm`) prompts on a terminal at startup, which the service does not have. A legacy encrypted secret must be decrypted with `lightning-hsmtool decrypt` before it is copied in.

---

## Quick Reference for AI Consumers

```yaml
package_id: c-lightning
image: ./Dockerfile # on debian:bookworm-slim; plus ghcr.io/elementsproject/cln-application (+ Dockerfile.ui)
architectures:
  - x86_64
  - aarch64
subcontainers:
  - lightning-sub # lightningd and every oneshot; the one to attach to
  - cln-application-sub # the web UI
volumes:
  main: /root/.lightning
  public: /mnt/public # rpc socket and credentials for dependents, one dir per tier; not backed up
file_models:
  - /root/.lightning/config
  - /root/.lightning/store.json
  - /root/.lightning/data/app/config.json
  - /root/.lightning/vpn/wg0.conf # generated from store.json's clearnetVpn on every start
startos_managed_env_vars:
  - BITCOIN_NETWORK # web UI
  - APP_PROTOCOL # web UI
  - APP_HOST # web UI
  - APP_PORT # web UI
  - APP_CONFIG_FILE # web UI
  - APP_LOG_FILE # web UI
  - LIGHTNING_VARS_FILE # web UI
  - LIGHTNING_WS_PORT # web UI
  - LIGHTNING_REST_PORT # web UI
  - LIGHTNING_REST_PROTOCOL # web UI
  - LIGHTNING_GRPC_PORT # web UI
dependencies:
  - bitcoind # required; mounted read-only at /mnt/bitcoin
interfaces:
  ui: { type: ui, port: 4500 }
  peer: { type: p2p, port: 9735 }
  grpc: { type: api, port: 2106 } # raw TCP forward; the plugin's own mutual TLS
  clnrest: { type: api, port: 3010 } # when enabled; no rune in the URL
  websocket: { type: api, port: 7272 } # when Websocket (port 7272) is enabled; off by default
actions:
  - config
  - plugins
  - experimental
  - createrune # only-running; read-only, custom restrictions, or unrestricted
  - revoke-runes
  - clnrest-connection # disabled while CLNrest is off
  - display-seed # hidden with no wallet; disabled on a pre-BIP-39 wallet
  - rescan-blockchain
  - reset-password # Create UI Password until one is set
  - delete-gossip-store # only-stopped
  - node-info
  - decode-invoice # only-running; read-only
  - pay-invoice # only-running; a companion service may raise it as a task
  - receive-payment # only-running
  - clearnet-vpn # hidden; raised as a task by a companion package
tasks:
  - { action: reset-password, severity: important } # raised while the UI has no owner password
  - { action: rescan-blockchain, severity: important } # raised after a restore
  - { action: clearnet-vpn, severity: important } # only when a companion package raises it
health_checks:
  - lightningd # displayed "RPC Interface"
  - cln-application # displayed "Web Interface"
  - check-synced # displayed "Synced"
  - custom-external-host # only while Tor Only conflicts with a custom host
  - vpn-tunnel # displayed "Clearnet VPN"; only while a tunnel is configured; last-handshake age
  - restored # only after an emergency recovery
```
