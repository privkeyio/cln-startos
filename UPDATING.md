# Updating the upstream version

Core Lightning is built from a custom `Dockerfile` (the `lightning` image) that unpacks upstream's signed release tarball onto a `debian:bookworm-slim` base, plus a sidecar `ui` image pulled by tag. Several upstream components feed into the build, and a bump usually touches more than one.

## Determining the upstream version

For each independent upstream source below: a link to its canonical repo, one command to fetch the latest available version, and where the current pin lives in this repo.

### lightningd

- Upstream: [privkeyio/lightning](https://github.com/privkeyio/lightning), the BLAKE2b fork of [ElementsProject/lightning](https://github.com/ElementsProject/lightning). Its `vX.Y.Z-blake2b.N` releases follow upstream's, so an upstream release reaches this package once the fork has released it.
- **Take lightningd from the release tarballs, not the `elementsproject/lightningd` Docker image.** The tarballs are covered by a GPG-signed checksum manifest; the images carry no signature or provenance, so a tag or digest pin only fixes whichever artifact it captured.
- Latest release tag:
  ```sh
  gh release view -R ElementsProject/lightning --json tagName -q .tagName
  gh release view -R privkeyio/lightning --json tagName -q .tagName
  ```
- Get the checksums and verify the manifest signature before trusting either:
  ```sh
  gh release download <tag> -R ElementsProject/lightning -p 'SHA256SUMS-*'
  gpg --verify SHA256SUMS-<tag>.asc SHA256SUMS-<tag>
  ```
  Maintainer fingerprints are listed on the release page.
- Current pin: `CLN_REPO`, `CLN_VERSION` and `CLN_COMMIT` at the top of `Dockerfile`, and the per-arch `CLN_SHA256_*` args in its `lightningd-dist` stage.

### bitcoin-cli

- Upstream: [Bitcoin Core](https://bitcoincore.org/bin/). Only `bitcoin-cli` is taken; nothing else from the release is used.
- **It is a hard runtime dependency, not a convenience.** CLN's own `plugin-bcli` execs it, and so does the `check-synced` health check. Without it `lightningd` exits at startup with `The Bitcoin backend died` and the service crash-loops.
- It talks JSON-RPC to whatever `bitcoind` the user runs, so it does not need to track that package's version. **A new Bitcoin Core release is not a bump on its own: refresh this pin only when `CLN_VERSION` moves.**
- Checksums:
  ```sh
  curl -fsS https://bitcoincore.org/bin/bitcoin-core-<version>/SHA256SUMS | grep -E 'x86_64-linux-gnu.tar.gz|aarch64-linux-gnu.tar.gz'
  ```
- Current pin: `BITCOIN_VERSION` plus the `BITCOIN_SHA256_*` args in the `bitcoin-cli` stage of `Dockerfile`.

### CLN Application (Web UI)

- Upstream: [ElementsProject/cln-application](https://github.com/ElementsProject/cln-application) (published as the `ghcr.io/elementsproject/cln-application` image).
- Latest release tag:
  ```sh
  gh release view -R ElementsProject/cln-application --json tagName -q .tagName
  ```
- Cross-check that the tag's image is published, and read its index digest:
  ```sh
  docker buildx imagetools inspect ghcr.io/elementsproject/cln-application:<version>
  ```
- Current pin: the `IMAGE` build arg of `images.ui` in `startos/manifest/index.ts` (`ghcr.io/elementsproject/cln-application:<version>@sha256:<index digest>`), layered by `Dockerfile.ui`.
- On every bump, diff `ALLOWED_METHODS` in the new tag's `apps/backend/source/controllers/lightning.ts` against `uiRestrictions` in `startos/utils.ts`, and add any new method except `createrune`. A method missing there is refused by the UI's rune, so that part of the UI fails. `commando-config` keeps any existing UI rune that still passes `getinfo`, so a changed list also needs the old rune replaced on update, or existing installs keep it.

### CLBOSS

- Upstream: [ZmnSCPxj/clboss](https://github.com/ZmnSCPxj/clboss).
- Latest release tag:
  ```sh
  gh release view -R ZmnSCPxj/clboss --json tagName -q .tagName
  ```
- If no GitHub release is published for the bump, fall back to tags:
  ```sh
  gh api repos/ZmnSCPxj/clboss/tags --jq '.[0].name'
  ```
- Current pin: commit checked out in the `clboss/` git submodule. Inspect with `git -C clboss describe --tags --always`.

### TEOS (watchtower)

- Not shipped: The Eye of Satoshi's tower cannot read BLAKE2b block headers. The submodule is kept for the port that adds it.
- When it returns, start the client on a fresh data directory rather than `/root/.lightning/.watchtower`: the client reloads every tower in its old database at startup and resumes those registrations on its own.
- Upstream: [talaia-labs/rust-teos](https://github.com/talaia-labs/rust-teos).
- The newest release, `v0.2.0`, is from 2023 and the pin sits well past it on `master`, so move the pin along `master` and check any candidate is a descendant of the current one:
  ```sh
  git -C rust-teos ls-remote origin HEAD
  git -C rust-teos merge-base --is-ancestor HEAD <candidate> && echo "safe to advance"
  ```
- Current pin: commit checked out in the `rust-teos/` git submodule. Inspect with `git -C rust-teos describe --tags --always` — the `-N-g<sha>` suffix is how far ahead of the last release it is.

### Sling

- Upstream: [daywalker90/sling](https://github.com/daywalker90/sling), built from source against the `cln-rpc` crate of our lightningd release, because the upstream binary can't parse BLAKE2b channel types.
- Latest release tag:
  ```sh
  gh release view -R daywalker90/sling --json tagName -q .tagName
  ```
- Current pin: `ARG SLING_COMMIT=<commit>` in the `sling` stage of `Dockerfile`, the commit of a release tag.

## Applying the bump

### lightningd

- Update `CLN_VERSION` and `CLN_COMMIT` (the tag's commit, `git rev-parse <tag>^{commit}`) at the top of `Dockerfile`, and both `CLN_SHA256_*` args in its `lightningd-dist` stage, taking the hashes from the GPG-verified `SHA256SUMS` for the `Ubuntu-22.04` tarballs. That build's glibc runs on the bookworm final stage, which is what every other binary in the image is compiled against — check that still holds if you move to a different tarball.
- The final stage deselects the emSign C1 and C3 roots from Debian's CA store, and the build fails if either file has gone. Once bookworm's `ca-certificates` drops them itself, remove that `RUN` step.

### bitcoin-cli

- Only alongside a lightningd bump. Update `BITCOIN_VERSION` and both `BITCOIN_SHA256_*` args in the `bitcoin-cli` stage of `Dockerfile`.

### CLN Application (Web UI)

- Bump the `IMAGE` build arg for the `ui` image in `startos/manifest/index.ts` to `ghcr.io/elementsproject/cln-application:<new version>@sha256:<index digest>`, taking the digest from the cross-check above. Keep `Dockerfile.ui`, since it rewrites the explorer links, and check that the rewrite still finds `blockstream.info` in the new image's bundle. Do not put a separate Node.js layer back. The image ships its own patched Node, and an older one copied over it would downgrade it.

### CLBOSS

- `cd clboss && git fetch --tags && git checkout <new ref> && cd .. && git add clboss`.

### TEOS

- Only once it is shipped again. `cd rust-teos && git fetch --tags && git checkout <new ref> && cd .. && git add rust-teos`.

### Sling

- Set the `SLING_COMMIT` ARG in `Dockerfile` to the new release tag's commit (`git rev-parse <tag>^{commit}`). Check that its `Cargo.toml` still takes a `cln-rpc` version our fork's crate satisfies, or the `[patch.crates-io]` override won't apply.
