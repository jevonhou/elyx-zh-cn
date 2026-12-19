#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="Elyx 汉化助手"
OUT_DIR="${REPO_ROOT}/dist-app"

RELEASE_MODE=0
BUNDLE_NODE=0
CUSTOM_NODE_BIN="${ELYX_ZH_BUNDLE_NODE_BIN:-}"
CUSTOM_NODE_LICENSE="${ELYX_ZH_BUNDLE_NODE_LICENSE:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --release)
      RELEASE_MODE=1
      shift
      ;;
    --bundle-node)
      BUNDLE_NODE=1
      RELEASE_MODE=1
      shift
      ;;
    --out-dir)
      [[ $# -ge 2 ]] || { echo "Error: --out-dir requires a path" >&2; exit 2; }
      OUT_DIR="$2"
      shift 2
      ;;
    --node-bin)
      [[ $# -ge 2 ]] || { echo "Error: --node-bin requires a path" >&2; exit 2; }
      CUSTOM_NODE_BIN="$2"
      shift 2
      ;;
    --node-license)
      [[ $# -ge 2 ]] || { echo "Error: --node-license requires a path" >&2; exit 2; }
      CUSTOM_NODE_LICENSE="$2"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Usage: bash scripts/build-macos-gui-app.sh [--release] [--bundle-node] [--out-dir <dir>] [--node-bin <path>] [--node-license <path>]" >&2
      exit 2
      ;;
  esac
done

APP_BUNDLE="${OUT_DIR}/${APP_NAME}.app"
CONTENTS="${APP_BUNDLE}/Contents"
MACOS_DIR="${CONTENTS}/MacOS"
RES_DIR="${CONTENTS}/Resources"

NODE_BIN="$(node -e 'console.log(require("node:fs").realpathSync(process.execPath))')"
if [[ -z "${NODE_BIN}" ]]; then
  echo "Error: node not found in PATH" >&2
  exit 1
fi

NODE_MAJOR="$("${NODE_BIN}" -e 'console.log(process.versions.node.split(".")[0])')"
if [[ -z "${NODE_MAJOR}" || "${NODE_MAJOR}" -lt 24 ]]; then
  echo "Error: Node.js 24+ is required for building (found $("${NODE_BIN}" -v))" >&2
  exit 1
fi

APP_VERSION="$("${NODE_BIN}" -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version)' "${REPO_ROOT}/package.json")"
if ! command -v swiftc >/dev/null 2>&1; then
  echo "Error: swiftc not found (install Xcode Command Line Tools)" >&2
  exit 1
fi

if [[ ! -f "${REPO_ROOT}/LICENSE" ]]; then
  echo "Error: missing project LICENSE file at ${REPO_ROOT}/LICENSE" >&2
  exit 1
fi

echo "1/5 编译 TypeScript 后端..."
(cd "${REPO_ROOT}" && rm -rf dist && npm run build >/dev/null)

echo "2/5 编译原生 macOS 26+ (Apple Silicon arm64) SwiftUI Liquid Glass 桌面壳..."
rm -rf "${APP_BUNDLE}"
mkdir -p "${MACOS_DIR}" "${RES_DIR}/app/dist" "${RES_DIR}/Licenses"

swiftc -O \
  -target arm64-apple-macosx26.0 \
  -parse-as-library \
  -framework AppKit \
  -framework SwiftUI \
  -framework UniformTypeIdentifiers \
  -o "${MACOS_DIR}/ElyxZhHelper" \
  "${REPO_ROOT}/macos/Sources/BackendModels.swift" \
  "${REPO_ROOT}/macos/Sources/NodeRuntimeResolver.swift" \
  "${REPO_ROOT}/macos/Sources/UpdateChecker.swift" \
  "${REPO_ROOT}/macos/Sources/BackendClient.swift" \
  "${REPO_ROOT}/macos/Sources/HelperStore.swift" \
  "${REPO_ROOT}/macos/Sources/HelperPresentation.swift" \
  "${REPO_ROOT}/macos/Sources/LiquidGlassViews.swift" \
  "${REPO_ROOT}/macos/Sources/SettingsGlassView.swift" \
  "${REPO_ROOT}/macos/Sources/ElyxZhHelperApp.swift"

echo "3/5 生成专属 macOS App Icon (AppIcon.icns)..."
ICON_MASTER="${REPO_ROOT}/macos/Resources/AppIcon-1024.png"
ICON_HERO="${REPO_ROOT}/macos/Resources/AppIcon-Hero.png"
if [[ ! -f "${ICON_MASTER}" ]]; then
  echo "Error: missing icon master ${ICON_MASTER}" >&2
  exit 1
fi
ICON_TMP="$(mktemp -d)"
trap 'rm -rf "${ICON_TMP}"' EXIT
ICONSET_DIR="${ICON_TMP}/AppIcon.iconset"
mkdir -p "${ICONSET_DIR}"
for sz in 16 32 128 256 512; do
  sips -z "${sz}" "${sz}" "${ICON_MASTER}" --out "${ICONSET_DIR}/icon_${sz}x${sz}.png" >/dev/null
  sz2=$((sz * 2))
  sips -z "${sz2}" "${sz2}" "${ICON_MASTER}" --out "${ICONSET_DIR}/icon_${sz}x${sz}@2x.png" >/dev/null
done
iconutil -c icns "${ICONSET_DIR}" -o "${RES_DIR}/AppIcon.icns"
if [[ -f "${ICON_HERO}" ]]; then
  cp "${ICON_HERO}" "${RES_DIR}/AppIcon-Hero.png"
fi

if [[ "${BUNDLE_NODE}" -eq 1 ]]; then
  echo "4/5 封装本地化引擎、词典、开源许可与内置 arm64 Node.js 运行时..."
else
  echo "4/5 封装本地化引擎、词典、开源许可与运行时依赖（需本机 Node.js 24+）..."
fi
cp "${REPO_ROOT}/LICENSE" "${RES_DIR}/Licenses/elyx-zh-cn-LICENSE.txt"
cp "${REPO_ROOT}/package.json" "${RES_DIR}/app/"
cp -R "${REPO_ROOT}/dist/src" "${RES_DIR}/app/dist/src"
cp -R "${REPO_ROOT}/locales" "${RES_DIR}/app/locales"
cp -R "${REPO_ROOT}/profiles" "${RES_DIR}/app/profiles"
cp -R "${REPO_ROOT}/glossary" "${RES_DIR}/app/glossary"
cp -R "${REPO_ROOT}/schemas" "${RES_DIR}/app/schemas"
# Copy runtime node_modules excluding top-level TypeScript devDependencies (anchored with leading /)
mkdir -p "${RES_DIR}/app/node_modules"
rsync -a \
  --exclude '/typescript' \
  --exclude '/@types' \
  --exclude '/undici-types' \
  --exclude '/.bin/tsc' \
  --exclude '/.bin/tsserver' \
  "${REPO_ROOT}/node_modules/" "${RES_DIR}/app/node_modules/"

if [[ "${BUNDLE_NODE}" -eq 1 ]]; then
  BUNDLE_SRC_NODE="${CUSTOM_NODE_BIN:-${NODE_BIN}}"
  BUNDLE_SRC_NODE="$("${NODE_BIN}" -e 'console.log(require("node:fs").realpathSync(process.argv[1]))' "${BUNDLE_SRC_NODE}")"

  BUNDLE_NODE_VER="$("${BUNDLE_SRC_NODE}" -v)"
  BUNDLE_NODE_MAJOR="$("${BUNDLE_SRC_NODE}" -e 'console.log(process.versions.node.split(".")[0])')"
  if [[ -z "${BUNDLE_NODE_MAJOR}" || "${BUNDLE_NODE_MAJOR}" -lt 24 ]]; then
    echo "Error: --bundle-node requires Node.js 24+ (found ${BUNDLE_NODE_VER} at ${BUNDLE_SRC_NODE})" >&2
    exit 1
  fi

  if ! lipo -archs "${BUNDLE_SRC_NODE}" 2>/dev/null | grep -qw "arm64"; then
    echo "Error: --bundle-node requires an Apple Silicon (arm64) Node.js binary: ${BUNDLE_SRC_NODE}" >&2
    exit 1
  fi

  # Run otool -L explicitly first so otool failures abort the build instead of being masked by || true
  OTOOL_OUT="$(otool -L "${BUNDLE_SRC_NODE}")"
  if [[ -z "${OTOOL_OUT}" ]]; then
    echo "Error: otool -L returned empty output for ${BUNDLE_SRC_NODE}" >&2
    exit 1
  fi
  # Reject dynamically linked binaries (e.g. Homebrew node linking @rpath/libnode or /opt/homebrew/opt/*)
  NON_SYSTEM_LIBS="$(printf '%s\n' "${OTOOL_OUT}" | tail -n +2 | awk '{print $1}' | grep -Ev '^(/usr/lib/|/System/Library/Frameworks/)' || true)"
  if [[ -n "${NON_SYSTEM_LIBS}" ]]; then
    echo "Error: refusing to bundle non-standalone Node.js binary (${BUNDLE_SRC_NODE}) with non-system dylib dependencies:" >&2
    echo "${NON_SYSTEM_LIBS}" >&2
    echo "Please pass an official standalone Darwin arm64 Node.js 24+ binary via --node-bin or ELYX_ZH_BUNDLE_NODE_BIN." >&2
    exit 1
  fi

  REAL_PROJECT_LICENSE="$("${NODE_BIN}" -e 'console.log(require("node:fs").realpathSync(process.argv[1]))' "${REPO_ROOT}/LICENSE")"
  NODE_LICENSE_SRC="${CUSTOM_NODE_LICENSE}"
  if [[ -z "${NODE_LICENSE_SRC}" ]]; then
    NODE_BIN_DIR="$(dirname "${BUNDLE_SRC_NODE}")"
    for cand in \
      "${NODE_BIN_DIR}/../LICENSE" \
      "${NODE_BIN_DIR}/../share/doc/node/LICENSE" \
      "${NODE_BIN_DIR}/../../LICENSE"; do
      if [[ -f "${cand}" ]]; then
        CAND_REAL="$("${NODE_BIN}" -e 'console.log(require("node:fs").realpathSync(process.argv[1]))' "${cand}")"
        if [[ "${CAND_REAL}" != "${REAL_PROJECT_LICENSE}" ]] && grep -Eqi 'Node\.js|Joyent|OpenJS Foundation' "${cand}"; then
          NODE_LICENSE_SRC="${cand}"
          break
        fi
      fi
    done
  fi
  if [[ -z "${NODE_LICENSE_SRC}" || ! -f "${NODE_LICENSE_SRC}" ]]; then
    echo "Error: --bundle-node requires a valid matching Node.js LICENSE file (pass --node-license or ELYX_ZH_BUNDLE_NODE_LICENSE)" >&2
    exit 1
  fi
  REAL_NODE_LICENSE="$("${NODE_BIN}" -e 'console.log(require("node:fs").realpathSync(process.argv[1]))' "${NODE_LICENSE_SRC}")"
  if [[ "${REAL_NODE_LICENSE}" == "${REAL_PROJECT_LICENSE}" ]] || ! grep -Eqi 'Node\.js|Joyent|OpenJS Foundation' "${NODE_LICENSE_SRC}"; then
    echo "Error: invalid Node.js LICENSE file (${NODE_LICENSE_SRC}); must be the official Node.js LICENSE, not the project LICENSE" >&2
    exit 1
  fi

  mkdir -p "${RES_DIR}/runtime"
  cp "${BUNDLE_SRC_NODE}" "${RES_DIR}/runtime/node"
  chmod +x "${RES_DIR}/runtime/node"
  cp "${NODE_LICENSE_SRC}" "${RES_DIR}/Licenses/node-LICENSE.txt"
fi

NODE_PLIST_ENTRY=""
if [[ "${RELEASE_MODE}" -eq 0 ]]; then
  NODE_PLIST_ENTRY="  <key>ElyxZhNodePath</key>
  <string>${NODE_BIN}</string>"
fi

cat > "${CONTENTS}/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>ElyxZhHelper</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>community.elyx-zh-cn.helper</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>26.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
${NODE_PLIST_ENTRY}
</dict>
</plist>
EOF

echo "5/5 完成本地 ad-hoc 签名并校验完整性..."
chmod +x "${MACOS_DIR}/ElyxZhHelper"
if [[ "${BUNDLE_NODE}" -eq 1 ]]; then
  codesign --force --sign - "${RES_DIR}/runtime/node" >/dev/null 2>&1
fi
codesign --force --sign - "${APP_BUNDLE}" >/dev/null 2>&1
codesign --verify --deep --strict "${APP_BUNDLE}" >/dev/null 2>&1

if [[ "${BUNDLE_NODE}" -eq 1 ]]; then
  (cd /tmp && "${RES_DIR}/runtime/node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)')
  echo "已生成 macOS 26+ (Apple Silicon) 独立版原生桌面助手（内置 Node.js ${BUNDLE_NODE_VER}）：${APP_BUNDLE}"
elif [[ "${RELEASE_MODE}" -eq 1 ]]; then
  echo "已生成 macOS 26+ (Apple Silicon) 发布版原生桌面助手（无本机路径，需本机 Node.js 24+）：${APP_BUNDLE}"
else
  echo "已生成 macOS 26+ (Apple Silicon) 原生桌面助手（依赖本机 Node.js 24+）：${APP_BUNDLE}"
fi
