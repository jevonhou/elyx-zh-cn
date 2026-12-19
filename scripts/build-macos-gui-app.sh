#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="Elyx 汉化助手"
OUT_DIR="${REPO_ROOT}/dist-app"
APP_BUNDLE="${OUT_DIR}/${APP_NAME}.app"
CONTENTS="${APP_BUNDLE}/Contents"
MACOS_DIR="${CONTENTS}/MacOS"
RES_DIR="${CONTENTS}/Resources"

NODE_BIN="$(node -e 'console.log(require("node:fs").realpathSync(process.execPath))')"
if [[ -z "${NODE_BIN}" ]]; then
  echo "Error: node not found in PATH" >&2
  exit 1
fi
if ! command -v swiftc >/dev/null 2>&1; then
  echo "Error: swiftc not found (install Xcode Command Line Tools)" >&2
  exit 1
fi

echo "1/5 编译 TypeScript 后端..."
(cd "${REPO_ROOT}" && npm run build >/dev/null)

echo "2/5 编译原生 macOS 26+ (Apple Silicon arm64) SwiftUI Liquid Glass 桌面壳..."
rm -rf "${APP_BUNDLE}"
mkdir -p "${MACOS_DIR}" "${RES_DIR}/app/dist"

swiftc -O \
  -target arm64-apple-macosx26.0 \
  -parse-as-library \
  -framework AppKit \
  -framework SwiftUI \
  -framework UniformTypeIdentifiers \
  -o "${MACOS_DIR}/ElyxZhHelper" \
  "${REPO_ROOT}/macos/Sources/BackendModels.swift" \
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

echo "4/5 封装本地化引擎、词典与运行时依赖（需本机 Node.js 24+）..."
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
  <string>0.1.0</string>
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
  <key>ElyxZhNodePath</key>
  <string>${NODE_BIN}</string>
</dict>
</plist>
EOF

echo "5/5 完成本地 ad-hoc 签名..."
chmod +x "${MACOS_DIR}/ElyxZhHelper"
codesign --force --sign - "${APP_BUNDLE}" >/dev/null 2>&1

echo "已生成 macOS 26+ (Apple Silicon) 原生桌面助手（依赖本机 Node.js 24+）：${APP_BUNDLE}"
