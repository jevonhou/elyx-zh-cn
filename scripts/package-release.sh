#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="Elyx 汉化助手"
RELEASE_DIR="${REPO_ROOT}/dist-release"
APP_VERSION="$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version)' "${REPO_ROOT}/package.json")"

STANDALONE=0
EXTRA_BUILD_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --standalone)
      STANDALONE=1
      shift
      ;;
    --node-bin|--node-license)
      [[ $# -ge 2 ]] || { echo "Error: $1 requires a path" >&2; exit 2; }
      EXTRA_BUILD_ARGS+=("$1" "$2")
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Usage: bash scripts/package-release.sh [--standalone] [--node-bin <path>] [--node-license <path>]" >&2
      exit 2
      ;;
  esac
done

mkdir -p "${RELEASE_DIR}"
STAGING_DIR="$(mktemp -d "${RELEASE_DIR}/.staging-XXXXXX")"
VERIFY_DIR="$(mktemp -d)"
trap 'rm -rf "${STAGING_DIR}" "${VERIFY_DIR}"' EXIT

if [[ "${STANDALONE}" -eq 1 ]]; then
  bash "${REPO_ROOT}/scripts/build-macos-gui-app.sh" --bundle-node --out-dir "${STAGING_DIR}" ${EXTRA_BUILD_ARGS[@]+"${EXTRA_BUILD_ARGS[@]}"}
  ZIP_NAME="Elyx-zh-cn-Helper-v${APP_VERSION}-macos-arm64-standalone.zip"
else
  bash "${REPO_ROOT}/scripts/build-macos-gui-app.sh" --release --out-dir "${STAGING_DIR}"
  ZIP_NAME="Elyx-zh-cn-Helper-v${APP_VERSION}-macos-arm64.zip"
fi

APP_BUNDLE="${STAGING_DIR}/${APP_NAME}.app"
ZIP_PATH="${RELEASE_DIR}/${ZIP_NAME}"
rm -f "${ZIP_PATH}"

# Pre-zip hygiene & license checks
if grep -q "ElyxZhNodePath" "${APP_BUNDLE}/Contents/Info.plist"; then
  echo "Error: release Info.plist must not contain builder-specific ElyxZhNodePath" >&2
  exit 1
fi
if [[ ! -f "${APP_BUNDLE}/Contents/Resources/Licenses/elyx-zh-cn-LICENSE.txt" ]]; then
  echo "Error: missing elyx-zh-cn-LICENSE.txt inside release bundle" >&2
  exit 1
fi
if [[ "${STANDALONE}" -eq 1 && ! -f "${APP_BUNDLE}/Contents/Resources/Licenses/node-LICENSE.txt" ]]; then
  echo "Error: missing node-LICENSE.txt inside standalone release bundle" >&2
  exit 1
fi

echo "正在封装 macOS 发布压缩包（保留代码签名与资源叉）..."
ditto -c -k --sequesterRsrc --keepParent "${APP_BUNDLE}" "${ZIP_PATH}"

echo "正在解压复验压缩包签名与运行时完整性..."
ditto -x -k "${ZIP_PATH}" "${VERIFY_DIR}"
UNZIPPED_APP="${VERIFY_DIR}/${APP_NAME}.app"
codesign --verify --deep --strict "${UNZIPPED_APP}"
if [[ "${STANDALONE}" -eq 1 ]]; then
  (cd /tmp && "${UNZIPPED_APP}/Contents/Resources/runtime/node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)')
fi

(
  cd "${RELEASE_DIR}"
  shasum -a 256 ./*.zip > SHA256SUMS.txt
)

echo "发布包已通过解压与签名复验：${ZIP_PATH}"
echo "校验清单已更新：${RELEASE_DIR}/SHA256SUMS.txt"
ls -lh "${ZIP_PATH}"
cat "${RELEASE_DIR}/SHA256SUMS.txt"
