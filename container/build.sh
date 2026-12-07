#!/bin/bash
# Build the NanoClaw agent container image.
#
# Reads optional build flags from ../.env:
#   INSTALL_CJK_FONTS=true    — add Chinese/Japanese/Korean fonts (~200MB)
# Callers can also override by exporting these vars directly.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

IMAGE_NAME="nanoclaw-agent"
TAG="${1:-latest}"
if [ -z "${CONTAINER_RUNTIME:-}" ]; then
    case "$(uname -s)" in
        Darwin) CONTAINER_RUNTIME=container ;;
        *) CONTAINER_RUNTIME=docker ;;
    esac
fi

if [ -z "${INSTALL_CJK_FONTS:-}" ] && [ -f "../.env" ]; then
    # grep exits non-zero on no match, which pipefail would turn into an abort.
    raw_line="$(grep -E '^INSTALL_CJK_FONTS=' ../.env | tail -n1 || true)"
    if [ -n "$raw_line" ]; then
        raw_val="${raw_line#INSTALL_CJK_FONTS=}"
        raw_val="${raw_val#"${raw_val%%[![:space:]]*}"}"
        raw_val="${raw_val%"${raw_val##*[![:space:]]}"}"
        case "$raw_val" in
            \"*\") raw_val="${raw_val#\"}"; raw_val="${raw_val%\"}" ;;
            \'*\') raw_val="${raw_val#\'}"; raw_val="${raw_val%\'}" ;;
            \"*)   raw_val="${raw_val#\"}" ;;
            *\")   raw_val="${raw_val%\"}" ;;
            \'*)   raw_val="${raw_val#\'}" ;;
            *\')   raw_val="${raw_val%\'}" ;;
        esac
        INSTALL_CJK_FONTS="$(printf '%s' "$raw_val" | tr '[:upper:]' '[:lower:]')"
    fi
fi

BUILD_ARGS=()
if [ "${INSTALL_CJK_FONTS:-false}" = "true" ]; then
    echo "CJK fonts: enabled (adds ~200MB)"
    BUILD_ARGS+=(--build-arg INSTALL_CJK_FONTS=true)
fi

# Optional APT_MIRROR and NPM_REGISTRY; unset keeps the Dockerfile defaults.
if [ -n "${APT_MIRROR:-}" ]; then
    echo "APT mirror: ${APT_MIRROR}"
    BUILD_ARGS+=(--build-arg "APT_MIRROR=${APT_MIRROR}")
fi
if [ -n "${NPM_REGISTRY:-}" ]; then
    echo "npm registry: ${NPM_REGISTRY}"
    BUILD_ARGS+=(--build-arg "NPM_REGISTRY=${NPM_REGISTRY}")
fi

echo "Building NanoClaw agent container image..."
echo "Image: ${IMAGE_NAME}:${TAG}"

# `${BUILD_ARGS[@]+"${BUILD_ARGS[@]}"}` form is the bash-3.2-safe expansion of a
# possibly-empty array under `set -u` — macOS ships bash 3.2 by default and
# treats `"${arr[@]}"` on an empty array as an unbound-variable error.
"${CONTAINER_RUNTIME}" build ${BUILD_ARGS[@]+"${BUILD_ARGS[@]}"} -t "${IMAGE_NAME}:${TAG}" .

echo ""
echo "Build complete!"
echo "Image: ${IMAGE_NAME}:${TAG}"
echo ""
echo "Test with:"
echo "  echo '{\"prompt\":\"What is 2+2?\",\"groupFolder\":\"test\",\"chatJid\":\"test@g.us\",\"isMain\":false}' | ${CONTAINER_RUNTIME} run -i ${IMAGE_NAME}:${TAG}"
