# syntax=docker/dockerfile:1.7
# NanoClaw Agent Container
# Runs Claude Agent SDK in isolated Linux VM with browser automation.
#
# Runtime split:
#   - agent-runner (our TypeScript code): Bun, mounted RO at /app/src by host
#   - globally-installed Node CLIs (claude-code, agent-browser, vercel): pnpm + Node
#
# Source is never baked in — /app/src is provided by a shared read-only
# bind mount at runtime (see src/core/container/container-runner.ts). Source-only changes
# never require an image rebuild.

# Pinned exact patch (not just `24-slim`) to prevent silent base churn —
# floating tags re-resolve on every pull and any base change must be
# propagated to every derived `nanoclaw-agent:<group_id>` image by hand
# (see the 2026-05-08 pnpm 9→10 image-rebuild debt incident). Pinning
# the patch means the rebuild trigger is an explicit bump here, not
# whichever Debian update landed last night.
FROM node:24.22.3-slim

# ---- Build-time arguments ----------------------------------------------------
# CJK fonts add ~200MB. Opt in only if you render Chinese/Japanese/Korean text.
ARG INSTALL_CJK_FONTS=false

# Pin CLI versions for reproducibility. Bump deliberately — unpinned installs
# mean every rebuild silently picks up the latest and can break in lockstep
# across all users.
# Rules for every bump:
# - claude-code and the agent-runner claude-agent-sdk ship in lockstep; keep
#   their patch levels matched.
# - Respect the 3-day minimum release age (pnpm-workspace.yaml
#   minimumReleaseAge=4320). pnpm enforces it for lockfile installs, but
#   nothing enforces it here: an ARG is a string, so check each publish date
#   by hand and hold back anything younger.
# - The Codex backend gates old CLIs server-side (`400 requires a newer version
#   of Codex`, or a model rejected for ChatGPT accounts), so codex may need an
#   out-of-policy bump when no aged-in release passes the gate.
# - Changing any ARG here requires a base rebuild AND per-group derived-image
#   rebuilds; the base rebuild does NOT propagate to nanoclaw-agent:<group_id>
#   (CLAUDE.md derived-image invariant).
#
ARG CLAUDE_CODE_VERSION=2.1.331
ARG CODEX_VERSION=0.172.0
ARG AGENT_BROWSER_VERSION=0.44.0
ARG VERCEL_VERSION=66.6.0
# Agently Mail CLI (@tencent-qqmail/agently-cli) — Tencent's agent-native QQ-mail
# CLI. Thin npm launcher + per-platform Go binary (optionalDependencies pull the
# right …-linux-arm64 build here). The Host runs it in a one-shot sidecar of this
# image with the credential directory mounted; agent containers never get that
# directory, so the copy they carry cannot reach the mailbox.
ARG AGENTLY_CLI_VERSION=1.0.18
ARG BUN_VERSION=1.4.5

# npm/pnpm registry for the global CLI installs below. Default is the public
# registry so upstream and other forks are unaffected; pass
# `--build-arg NPM_REGISTRY=https://registry.npmmirror.com` to route the large
# codex/claude-code fetches through a mirror on constrained networks. The
# agent-runner `bun install`, corepack's pnpm downloads and the pnpm installs
# honor it.
ARG NPM_REGISTRY=https://registry.npmjs.org
# Debian mirror for the apt layer, same idea: empty keeps deb.debian.org. From
# the developer Mac the official mirror runs at tens of KB/s and a rebuild
# never gets past this step; `APT_MIRROR=http://mirrors.tuna.tsinghua.edu.cn`
# fixes that. Plain http because the slim base has no CA bundle yet.
ARG APT_MIRROR=

# ---- System dependencies -----------------------------------------------------
# tini: correct PID 1 / signal forwarding so outbound.db writes finalize on
# SIGTERM instead of being orphaned by the shell entrypoint.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    if [ -n "$APT_MIRROR" ]; then \
        sed -i "s|http://deb.debian.org|$APT_MIRROR|g" /etc/apt/sources.list.d/debian.sources; \
    fi && \
    apt-get update && apt-get install -y --no-install-recommends \
        chromium \
        fonts-liberation \
        fonts-noto-color-emoji \
        libgbm1 \
        libnss3 \
        libatk-bridge2.0-0 \
        libgtk-3-0 \
        libx11-xcb1 \
        libxcomposite1 \
        libxdamage1 \
        libxrandr2 \
        libasound2 \
        libpangocairo-1.0-0 \
        libcups2 \
        libdrm2 \
        libxshmfence1 \
        ca-certificates \
        curl \
        git \
        sqlite3 \
        tini \
        bubblewrap \
        unzip \
        python3 \
    && if [ "$INSTALL_CJK_FONTS" = "true" ]; then \
        apt-get install -y --no-install-recommends fonts-noto-cjk; \
       fi \
    && rm -rf /var/lib/apt/lists/*

# Chromium path for agent-browser / Playwright consumers
ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium
# Belt-and-braces: prevent Playwright's postinstall from downloading its own
# ~300MB Chromium. We've already installed the system one above.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# ---- Bun runtime -------------------------------------------------------------
# Install via the official script (handles multi-arch detection), then move
# the binary to /usr/local/bin so the non-root `node` user can execute it.
RUN curl -fsSL https://bun.sh/install | bash -s "bun-v${BUN_VERSION}" && \
    install -m 0755 /root/.bun/bin/bun /usr/local/bin/bun && \
    rm -rf /root/.bun

# ---- agent-runner deps -------------------------------------------------------
# Deps are cached independently of CLI versions. Source is NOT baked in —
# it's provided by the shared RO mount at runtime.
WORKDIR /app
ENV PINEJAY_AGENT_CONTAINER=1

COPY agent-runner/package.json agent-runner/bun.lock ./

RUN --mount=type=cache,target=/root/.bun/install/cache \
    BUN_CONFIG_REGISTRY="$NPM_REGISTRY" bun install --frozen-lockfile

# ---- pnpm + global Node CLIs -------------------------------------------------
# Most stable first, most frequently bumped last. Bumping claude-code
# (the most common change) only invalidates one layer.
#
# Supply-chain policy: pnpm 10+ blocks postinstall scripts by default.
#   - agent-browser has a postinstall build step.
#   - @anthropic-ai/claude-code's postinstall (install.cjs) copies the
#     platform-native binary (linux-arm64 in our image, 237 MB) over the
#     placeholder bin/claude.exe stub. Without it the stub stays in place
#     and any `claude` invocation prints "native binary not installed" and
#     exits 1 — past incident: 2026-05-08 read-epub smoke surfaced this
#     after f99506e fixed the orthogonal /pnpm/bin/claude path issue.
#
# We pass --allow-build=<pkg> per install (pnpm 10.4+ syntax). The pnpm 9
# `only-built-dependencies[]=...` .npmrc syntax is silently ignored by
# pnpm 10+ so it's NOT used here.
ENV PNPM_HOME="/pnpm"
# Why both: pnpm <= 9 placed its global bin directly at $PNPM_HOME; pnpm 10+
# (which corepack now pulls by default) relocated the global bin to
# $PNPM_HOME/bin and started rejecting global installs when /pnpm/bin is not
# on PATH ("The configured global bin directory ... is not in PATH"). Listing
# both keeps `vercel`, `agent-browser`, `claude-code` invocable regardless of
# which pnpm version corepack ends up activating.
ENV PATH="$PNPM_HOME/bin:$PNPM_HOME:$PATH"
# Pin pnpm to match the host (package.json packageManager). pnpm 11 stopped
# honoring `only-built-dependencies[]=` in .npmrc for global installs, which
# silently skips claude-code's native-binary postinstall and agent-browser's
# bin chmod — the agent then crashes at runtime with "native binary not
# installed". Keep this in lockstep with package.json's `packageManager`.
ARG PNPM_VERSION=12.23.0
# Registry variables, all from NPM_REGISTRY (default: public registry).
# corepack reads COREPACK_NPM_REGISTRY both when preparing pnpm and when pnpm
# 12 downloads its platform binary on its first run. pnpm 11+ reads its own
# settings from pnpm_config_* and ignores npm_config_registry, so package
# installs need pnpm_config_registry; npm_config_registry stays for npm-based
# tools. All must be set before the first pnpm call, or that first-run
# download goes to the public registry and, on a constrained network, times
# out before a single package is installed.
ENV COREPACK_NPM_REGISTRY=${NPM_REGISTRY} \
    pnpm_config_registry=${NPM_REGISTRY} \
    npm_config_registry=${NPM_REGISTRY}
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate

RUN --mount=type=cache,target=/root/.cache/pnpm \
    pnpm install -g "vercel@${VERCEL_VERSION}"

# Agently Mail CLI. No --allow-build needed: the package is a JS launcher whose
# real binary arrives prebuilt via the platform optionalDependency (no
# postinstall). Disable the background update-notifier image-wide — it would
# otherwise try to phone home on every invocation inside the sandbox.
ENV AGENTLY_CLI_NO_UPDATE_NOTIFIER=1
RUN --mount=type=cache,target=/root/.cache/pnpm \
    pnpm install -g "@tencent-qqmail/agently-cli@${AGENTLY_CLI_VERSION}"

RUN --mount=type=cache,target=/root/.cache/pnpm \
    pnpm install -g --allow-build=agent-browser "agent-browser@${AGENT_BROWSER_VERSION}"

RUN --mount=type=cache,target=/root/.cache/pnpm \
    pnpm install -g "@openai/codex@${CODEX_VERSION}"

RUN --mount=type=cache,target=/root/.cache/pnpm \
    pnpm install -g --allow-build=@anthropic-ai/claude-code "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"

# ---- ncl CLI wrapper ---------------------------------------------------------
# The actual script lives in the bind-mounted source at /app/src/shared/cli/ncl.ts
# (not baked into the image), so the wrapper is the only thing the image
# needs to carry. The RO mount provides the .ts source at runtime.
# Why `exec bun`: signals forward cleanly to bun as the direct child of tini.
RUN printf '#!/bin/sh\nexec bun /app/src/shared/cli/ncl.ts "$@"\n' > /usr/local/bin/ncl && \
    chmod +x /usr/local/bin/ncl

# ---- Entrypoint --------------------------------------------------------------
COPY entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh

# ---- Workspace + permissions -------------------------------------------------
RUN mkdir -p /workspace/group /workspace/extra && \
    chown -R node:node /workspace && \
    chmod 777 /home/node

USER node
WORKDIR /workspace/group

# tini is PID 1, reaps zombies, forwards signals cleanly. entrypoint.sh does
# `exec bun ...` so bun runs as tini's direct child.
ENTRYPOINT ["/usr/bin/tini", "--", "/app/entrypoint.sh"]
