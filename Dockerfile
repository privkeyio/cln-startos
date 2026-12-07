# The privkeyio/lightning release lightningd comes from.  Sling builds against
# the cln-rpc crate of the same release. CLN_COMMIT is that tag's commit.
ARG CLN_REPO=privkeyio/lightning
ARG CLN_VERSION=v26.06.10-blake2b.3
ARG CLN_COMMIT=39d59707b1f202e8a523f19e66bad17c429b6d26

# Shared base with common dependencies
FROM debian:bookworm-slim AS base
RUN apt-get update -qq && \
    apt-get install -qq -y --no-install-recommends \
    build-essential \
    git \
    pkg-config \
    curl && \
    rm -rf /var/lib/apt/lists/*

# clboss, the build that follows BLAKE2b (chrisguida/clboss): it reads the
# 164-byte block header and swaps through services on the BLAKE2b chain.
# CLBOSS_COMMIT is the commit the signed tag CLBOSS_VERSION points at.
FROM base AS clboss
ARG CLBOSS_REPO=chrisguida/clboss
ARG CLBOSS_VERSION=v0.17.3-blake2b.3
ARG CLBOSS_COMMIT=324023b420633aa5efdf7ae2f681b9f803dcf575
RUN apt-get update -qq && \
    apt-get install -qq -y --no-install-recommends \
    autoconf-archive \
    automake \
    ca-certificates \
    libcurl4-gnutls-dev \
    libev-dev \
    libsqlite3-dev \
    libtool \
    libunwind-dev && \
    rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    git clone --quiet --depth 1 --branch "$CLBOSS_VERSION" "https://github.com/${CLBOSS_REPO}" /src/clboss; \
    test "$(git -C /src/clboss rev-parse HEAD)" = "$CLBOSS_COMMIT"; \
    cd /src/clboss; \
    autoreconf -i; \
    ./configure; \
    ./generate_commit_hash.sh; \
    make -j"$(nproc)"; \
    make install; \
    strip /usr/local/bin/clboss

# sling, built from source against our fork's cln-rpc.
#
# The upstream binary uses the crates.io cln-rpc, which can't parse the
# `unified_sigs/even` channel type BLAKE2b channels report, so it fails on
# every listpeerchannels.  Our cln-rpc is the same 0.7.0 with that variant.
FROM rust:1.88.0-bookworm@sha256:af306cfa71d987911a781c37b59d7d67d934f49684058f96cf72079c3626bfe0 AS sling
ARG SLING_COMMIT=1f02eb9c1aa720f92ac839a4d0f425ad82eab1e4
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
# The hashes come from SHA256SUMS-v26.06.10-blake2b.3 (amd64) and SHA256SUMS-v26.06.10-blake2b.3-arm64, GPG-verified against A47D99B6DB0D715D40C59A2023AE8A8EA7E24E38.
FROM base AS lightningd-dist
ARG TARGETARCH
ARG CLN_REPO
ARG CLN_VERSION
ARG CLN_SHA256_AMD64=1e6d62997218f30e3a0a7035db04bd4a3a93a9901a1d1a870fb3e980c3ee26ac
ARG CLN_SHA256_ARM64=d86ca14a43386174c0fa96742f2f55a4ba3243a90bf45ab8b43b9a3f70292274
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

# bitcoin-cli, which CLN's own plugin-bcli and our check-synced health check
# both exec; without it lightningd dies at startup with "The Bitcoin backend
# died". Checksums are from bitcoincore.org's SHA256SUMS.
FROM base AS bitcoin-cli
ARG TARGETARCH
ARG BITCOIN_VERSION=32.1
ARG BITCOIN_SHA256_AMD64=61545c17c3120fb7412f896d248b11993af04ec8817aad3649c55b2afb044963
ARG BITCOIN_SHA256_ARM64=7ed37c7373eb6aa3e3f72842596a1afeba1b223717033cade9842b25773e1922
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
FROM debian:bookworm-slim AS final
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
    ca-certificates libev-dev libcurl4-gnutls-dev libsqlite3-dev libunwind-dev \
    libpq5 libsodium23 wireguard-tools iptables iproute2 procps && \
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
COPY --from=clboss /usr/local/bin/clboss /usr/local/libexec/c-lightning/plugins/
COPY --from=sling /usr/local/bin/sling /usr/local/libexec/c-lightning/plugins/
