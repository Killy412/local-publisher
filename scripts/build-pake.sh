#!/usr/bin/env bash
# 使用 tw93/Pake 将发布平台打包为 macOS 桌面应用。
set -euo pipefail

usage() {
  cat <<'EOF'
用法：./scripts/build-pake.sh [--app | --install]
  默认：打包生成 发布平台.dmg（当前目录）
  --app      仅生成 发布平台.app（设置 PAKE_CREATE_APP=1）
  --install  打包并直接安装到 /Applications/发布平台.app
  -h, --help 显示帮助
EOF
}

mode="dmg"
for arg in "$@"; do
  case "$arg" in
    --app) mode="app" ;;
    --install) mode="install" ;;
    -h|--help) usage; exit 0 ;;
    *) printf '未知参数：%s\n' "$arg" >&2; usage >&2; exit 1 ;;
  esac
done

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
URL="${PAKE_URL:-http://127.0.0.1:4173}"
APP_NAME="${PAKE_APP_NAME:-发布平台}"
ICON_PATH="$PROJECT_DIR/assets/icon.icns"

# 自动补齐 rustup 的 cargo 路径
if [[ -d "$HOME/.cargo/bin" && ":$PATH:" != *":$HOME/.cargo/bin:"* ]]; then
  export PATH="$HOME/.cargo/bin:$PATH"
fi

missing=()
command -v rustc >/dev/null 2>&1 || missing+=("Rust (curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh)")
command -v pake >/dev/null 2>&1 || missing+=("pake-cli (npm install -g pake-cli)")

if [[ ${#missing[@]} -gt 0 ]]; then
  printf '缺少 Pake 打包依赖：\n' >&2
  for item in "${missing[@]}"; do
    printf '  - %s\n' "$item" >&2
  done
  exit 1
fi

[[ -f "$ICON_PATH" ]] || { printf '缺少图标文件：%s\n' "$ICON_PATH" >&2; exit 1; }

mkdir -p "$PROJECT_DIR/dist"
cd "$PROJECT_DIR/dist"

args=(
  "$URL"
  --name "$APP_NAME"
  --icon "$ICON_PATH"
  --width 1280
  --height 840
  --hide-title-bar
)

if [[ "$mode" == "install" ]]; then
  args+=(--install)
elif [[ "$mode" == "app" ]]; then
  export PAKE_CREATE_APP=1
fi

printf '开始使用 Pake 打包 %s（目标地址：%s）……\n' "$APP_NAME" "$URL"
pake "${args[@]}"
printf '打包完成！输出目录：%s/dist\n' "$PROJECT_DIR"
printf '提示：请先运行 npm run service:install，确保打开桌面应用时本地后端自动在 127.0.0.1:4173 运行。\n'
