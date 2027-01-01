# The privkeyio/lightning release lightningd comes from.  Sling builds against
# the cln-rpc crate of the same release. CLN_COMMIT is that tag's commit.
ARG CLN_REPO=privkeyio/lightning
ARG CLN_VERSION=v26.06.10-blake2b.5
ARG CLN_COMMIT=57db8afc8f1722927b730dd58997c01cfba48f72

# Shared base with common dependencies
FROM debian:bookworm-slim AS base
RUN apt-get update -qq && \
    apt-get install -qq -y --no-install-recommends \
    build-essential \
    git \
    pkg-config \
    curl && \
    rm -rf /var/lib/apt/lists/*

# sling, built from source against our fork's cln-rpc.
#
# The upstream binary uses the crates.io cln-rpc, which can't parse the
# `unified_sigs/even` channel type BLAKE2b channels report, so it fails on
# every listpeerchannels.  Our cln-rpc is the same 0.7.0 with that variant.
FROM rust:1.88.0-bookworm@sha256:af306cfa71d987911a781c37b59d7d67d934f49684058f96cf72079c3626bfe0 AS sling
ARG SLING_COMMIT=51d0b271c5b4f80a0ef1f3d693f20196b1270a89
ARG CLN_REPO
ARG CLN_VERSION
ARG CLN_COMMIT
RUN set -eu; \
    git clone --quiet https://github.com/daywalker90/sling /src/sling; \
    git -C /src/sling checkout --quiet "${SLING_COMMIT}^{commit}"; \
    test "$(git -C /src/sling rev-parse HEAD)" = "$SLING_COMMIT"; \
    git clone --quiet --depth 1 --branch "$CLN_VERSION" "https://github.com/${CLN_REPO}" /src/lightning; \
    test "$(git -C /src/lightning rev-parse HEAD)" = "$CLN_COMMIT"; \
    printf '\n[patch.crates-io]\ncln-rpc = { path = "/src/lightning/cln-rpc" }\n' >> /src/sling/Cargo.toml; \
    cd /src/sling; \
    cargo update --quiet -p cln-rpc; \
    lockdiff="$(git diff -U0 Cargo.lock)"; \
    printf '%s\n' "$lockdiff" | grep -q '^-source = "registry' \
      || { echo 'cln-rpc patch did not apply' >&2; exit 1; }; \
    if printf '%s\n' "$lockdiff" | grep -q '^+[^+]'; then \
      echo 'cln-rpc patch added Cargo.lock entries' >&2; exit 1; \
    fi; \
    cargo build --quiet --release --locked; \
    install -m 755 target/release/sling /usr/local/bin/sling

# lightningd, from the signed release tarballs.
#
# This is a fork of Core Lightning v26.06.10 that adds support for the 164-byte
# BLAKE2b block header. Without it a node cannot parse the activation block and
# dies on the first one.
#
# The hashes come from SHA256SUMS-v26.06.10-blake2b.5 (amd64) and SHA256SUMS-v26.06.10-blake2b.5-arm64, GPG-verified against A47D99B6DB0D715D40C59A2023AE8A8EA7E24E38.
FROM base AS lightningd-dist
ARG TARGETARCH
ARG CLN_REPO
ARG CLN_VERSION
ARG CLN_SHA256_AMD64=b8d97073e111ea4549d90472aa2dfc2d432fb435072b83bd482792fb8c902be2
ARG CLN_SHA256_ARM64=44e08c8666ffe4de2ba1af77b3429599c9a356995e2d52bcb4796d774d8b2537
RUN apt-get update -qq && \
    apt-get install -qq -y --no-install-recommends ca-certificates xz-utils && \
    rm -rf /var/lib/apt/lists/*
# Ubuntu 22.04 build: its glibc 2.35 runs on bookworm's 2.36, so the runtime
# stays the distro every other binary here is compiled against.
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) SHA="$CLN_SHA256_AMD64" ;; \
      arm64) SHA="$CLN_SHA256_ARM64" ;; \
      *) echo "no ${CLN_VERSION} build for TARGETARCH ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    TARBALL="clightning-${CLN_VERSION}-Ubuntu-22.04-${TARGETARCH}.tar.xz"; \
    curl -fsSLO "https://github.com/${CLN_REPO}/releases/download/${CLN_VERSION}/${TARBALL}"; \
    echo "${SHA}  ${TARBALL}" | sha256sum -c -; \
    mkdir -p /dist/usr/local; \
    tar -xf "$TARBALL" -C /dist/usr/local --strip-components=2

# Upstream Core Lightning, for the Recovery actions only, under its own prefix:
# lightningd finds its subdaemons and builtin plugins relative to its own
# binary, so each prefix is complete on its own.
#
# A node that kept following the SHA256d chain past the split has a database
# on that chain. This build runs it there while its channels are closed and
# its coins are moved, and it never opens a database the fork has upgraded.
# No other node starts it.
#
# The hashes come from SHA256SUMS-v26.06.10 and SHA256SUMS-v26.06.10-arm64,
# GPG-verified against maintainer key 4E4A142F8BD3C38A56B362ED578CAC08472545C5.
FROM base AS lightningd-sha256d
ARG TARGETARCH
ARG SHA256D_CLN_VERSION=v26.06.10
ARG SHA256D_CLN_SHA256_AMD64=e1e0a7e89b55060e2470d8568ba535a3124d6823c628def548cadeef4279c491
ARG SHA256D_CLN_SHA256_ARM64=3b45ff376a50d111fe3dfa84d46823ae2109721be4a7fa4e174b5d603117f557
RUN apt-get update -qq && \
    apt-get install -qq -y --no-install-recommends ca-certificates xz-utils && \
    rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) SHA="$SHA256D_CLN_SHA256_AMD64" ;; \
      arm64) SHA="$SHA256D_CLN_SHA256_ARM64" ;; \
      *) echo "no ${SHA256D_CLN_VERSION} build for TARGETARCH ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    TARBALL="clightning-${SHA256D_CLN_VERSION}-Ubuntu-22.04-${TARGETARCH}.tar.xz"; \
    curl -fsSLO "https://github.com/ElementsProject/lightning/releases/download/${SHA256D_CLN_VERSION}/${TARBALL}"; \
    echo "${SHA}  ${TARBALL}" | sha256sum -c -; \
    mkdir -p /dist/opt/cln-sha256d; \
    tar -xf "$TARBALL" -C /dist/opt/cln-sha256d --strip-components=2

# bitcoin-cli, which CLN's own plugin-bcli and our check-synced health check
# both exec; without it lightningd dies at startup with "The Bitcoin backend
# died". Checksums are from bitcoincore.org's SHA256SUMS.
FROM base AS bitcoin-cli
ARG TARGETARCH
ARG BITCOIN_VERSION=32.2
ARG BITCOIN_SHA256_AMD64=e0e6c28d2e692fc1ba9f8c2878bf34af58fbbef675c6b5f5eec144ff6b3a1294
ARG BITCOIN_SHA256_ARM64=970ec1079446ff20273ec4bca4c9faa13bf40ce1eff4ffb65b60e8216ac8b7f1
RUN apt-get update -qq && \
    apt-get install -qq -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) SHA="$BITCOIN_SHA256_AMD64"; ARCH=x86_64 ;; \
      arm64) SHA="$BITCOIN_SHA256_ARM64"; ARCH=aarch64 ;; \
      *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    TARBALL="bitcoin-${BITCOIN_VERSION}-${ARCH}-linux-gnu.tar.gz"; \
    curl -fsSLO "https://bitcoincore.org/bin/bitcoin-core-${BITCOIN_VERSION}/${TARBALL}"; \
    echo "${SHA}  ${TARBALL}" | sha256sum -c -; \
    tar -xf "$TARBALL" "bitcoin-${BITCOIN_VERSION}/bin/bitcoin-cli"; \
    install -m 755 "bitcoin-${BITCOIN_VERSION}/bin/bitcoin-cli" /usr/bin/bitcoin-cli

# Final stage - simplified
#
# `ca-certificates` gives the slim base a CA store, which the currency-rate
# plugin needs for its TLS requests.
#
# `libpq5` and `libsodium23` are lightningd's own runtime deps, previously
# supplied by the upstream image.
#
# `sqlite3` is for the Recovery actions: a consistent copy of lightningd's
# database (`.backup`) and read-only queries on it while lightningd is stopped.
FROM debian:bookworm-slim AS final
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
    ca-certificates libev-dev libcurl4-gnutls-dev libsqlite3-dev libunwind-dev \
    libpq5 libsodium23 wireguard-tools iptables iproute2 procps sqlite3 && \
    rm -rf /var/lib/apt/lists/*

# Mozilla's root store no longer includes emSign Root CA - C1 or emSign ECC Root
# CA - C3, which it retired at eMudhra's request, but bookworm's ca-certificates
# still ships them. emSign ECC Root CA - G3, which Mozilla removed after a key
# compromise, is already absent.
RUN set -eu; \
    for c in emSign_Root_CA_-_C1 emSign_ECC_Root_CA_-_C3; do \
      f=/usr/share/ca-certificates/mozilla/$c.crt; \
      [ -f "$f" ] || { echo "$c not found: has ca-certificates changed?" >&2; exit 1; }; \
      sed -i "s|^mozilla/$c\.crt$|!mozilla/$c.crt|" /etc/ca-certificates.conf; \
      cp "$f" /tmp/$c.crt; \
    done; \
    update-ca-certificates --fresh >/dev/null; \
    for c in emSign_Root_CA_-_C1 emSign_ECC_Root_CA_-_C3; do \
      ! tr -d '\n' < /etc/ssl/certs/ca-certificates.crt \
        | grep -qF "$(grep -v -- ----- /tmp/$c.crt | tr -d '\n')" \
        || { echo "$c is still trusted" >&2; exit 1; }; \
      rm /tmp/$c.crt; \
    done

COPY --from=bitcoin-cli /usr/bin/bitcoin-cli /usr/bin/bitcoin-cli
COPY --from=lightningd-dist /dist/usr/local /usr/local
COPY --from=lightningd-sha256d /dist/opt/cln-sha256d /opt/cln-sha256d
COPY --from=sling /usr/local/bin/sling /usr/local/libexec/c-lightning/plugins/
