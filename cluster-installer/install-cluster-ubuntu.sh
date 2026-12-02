#!/usr/bin/env bash
set -euo pipefail

BOT_VERSION="v4.3.2"
BOT_REPO="https://github.com/TheNetsky/Microsoft-Rewards-Script.git"
DASHBOARD_REPO="https://github.com/nguyenngocdantruong/rewards-dashboard.git"
NODE_FALLBACK_VER="v24.23.0"

if [ "${EUID:-$(id -u)}" -eq 0 ]; then
  SUDO=""
  TARGET_USER="${SUDO_USER:-root}"
else
  SUDO="sudo"
  TARGET_USER="$(id -un)"
fi

TARGET_HOME="$(getent passwd "$TARGET_USER" | cut -d: -f6)"
INSTALL_DIR="${INSTALL_DIR:-$TARGET_HOME/rewards-cluster}"
RUNTIME_NODE_DIR="$INSTALL_DIR/runtime/node"
BOT_DIR="$INSTALL_DIR/bot"
DASHBOARD_DIR="$INSTALL_DIR/dashboard"
TMP_DIR="$INSTALL_DIR/_tmp"

echo "============================================================"
echo "  MICROSOFT REWARDS CLUSTER INSTALLER (UBUNTU / SYSTEMD)"
echo "  No Docker | Auto-skip existing | Auto-start on boot"
echo "============================================================"
echo
echo "Target user   : $TARGET_USER"
echo "Install folder: $INSTALL_DIR"
echo

# Ensure minimal host tools (curl, tar, xz, git)
NEED_PKGS=()
for cmd in curl tar xz git; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    case "$cmd" in
      xz) NEED_PKGS+=("xz-utils") ;;
      *) NEED_PKGS+=("$cmd") ;;
    esac
  fi
done
if [ "${#NEED_PKGS[@]}" -gt 0 ]; then
  echo "[0/5] Installing missing base packages: ${NEED_PKGS[*]}..."
  $SUDO apt-get update -qq
  $SUDO apt-get install -y -qq ca-certificates "${NEED_PKGS[@]}"
fi

mkdir -p "$INSTALL_DIR" "$TMP_DIR"

run_as_target() {
  if [ "${EUID:-$(id -u)}" -eq 0 ] && [ "$TARGET_USER" != "root" ]; then
    su - "$TARGET_USER" -c "$1"
  else
    bash -c "$1"
  fi
}

check_node_ge_24() {
  local bin="$1"
  [ -x "$bin" ] || return 1
  local ver major
  ver="$("$bin" -v 2>/dev/null || true)"
  major="${ver#v}"
  major="${major%%.*}"
  [[ "$major" =~ ^[0-9]+$ ]] && [ "$major" -ge 24 ]
}

# ============================================================
# [1/5] CHECK OR INSTALL NODE.JS >= 24
# ============================================================
echo "[1/5] Checking Node.js (requires v24+)..."
NODE_BIN=""

if check_node_ge_24 "$RUNTIME_NODE_DIR/bin/node"; then
  NODE_BIN="$RUNTIME_NODE_DIR/bin"
  echo "      [SKIP] Reusing local portable Node.js $("$NODE_BIN/node" -v)"
elif command -v node >/dev/null 2>&1 && check_node_ge_24 "$(command -v node)"; then
  NODE_BIN="$(dirname "$(command -v node)")"
  echo "      [SKIP] Reusing system Node.js $("$NODE_BIN/node" -v) ($NODE_BIN/node)"
else
  ARCH_RAW="$(uname -m)"
  case "$ARCH_RAW" in
    x86_64|amd64) NODE_ARCH="linux-x64" ;;
    aarch64|arm64) NODE_ARCH="linux-arm64" ;;
    *)
      echo "[ERROR] Unsupported CPU architecture: $ARCH_RAW"
      exit 1
      ;;
  esac

  echo "      Node.js v24+ not found. Downloading portable Node.js 24 ($NODE_ARCH)..."
  NODE_TAR="$(curl -fsSL "https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt" 2>/dev/null | awk -v pat="${NODE_ARCH}.tar.xz$" '$2 ~ pat {print $2; exit}' || true)"
  if [ -z "$NODE_TAR" ]; then
    NODE_TAR="node-${NODE_FALLBACK_VER}-${NODE_ARCH}.tar.xz"
  fi
  NODE_URL="https://nodejs.org/dist/latest-v24.x/${NODE_TAR}"
  echo "      Downloading $NODE_URL ..."
  curl -fL --progress-bar "$NODE_URL" -o "$TMP_DIR/node.tar.xz"
  rm -rf "$TMP_DIR/node-extract" "$RUNTIME_NODE_DIR"
  mkdir -p "$TMP_DIR/node-extract" "$INSTALL_DIR/runtime"
  tar -xJf "$TMP_DIR/node.tar.xz" -C "$TMP_DIR/node-extract"
  mv "$TMP_DIR"/node-extract/node-* "$RUNTIME_NODE_DIR"
  NODE_BIN="$RUNTIME_NODE_DIR/bin"
  echo "      [OK] Installed portable Node.js $("$NODE_BIN/node" -v) to $RUNTIME_NODE_DIR"
fi

export PATH="$NODE_BIN:$PATH"
echo

# ============================================================
# [2/5] DOWNLOAD & BUILD BOT ENGINE
# ============================================================
echo "[2/5] Setting up Bot Engine (Microsoft-Rewards-Script $BOT_VERSION)..."

if [ -f "$BOT_DIR/package.json" ]; then
  echo "      [SKIP] Bot source already exists in $BOT_DIR"
else
  echo "      Cloning Microsoft-Rewards-Script $BOT_VERSION..."
  git clone --depth 1 --branch "$BOT_VERSION" "$BOT_REPO" "$BOT_DIR"
fi

if [ -d "$BOT_DIR/node_modules/patchright" ]; then
  echo "      [SKIP] Bot dependencies already installed."
else
  echo "      Installing Bot dependencies (npm install)..."
  (cd "$BOT_DIR" && "$NODE_BIN/npm" install --no-audit --no-fund)
fi

if [ -f "$BOT_DIR/dist/index.js" ]; then
  echo "      [SKIP] Bot build dist/index.js already exists."
else
  echo "      Building Bot Engine (npm run build)..."
  (cd "$BOT_DIR" && "$NODE_BIN/npm" run build)
fi

echo "      Ensuring Chromium system dependencies (patchright install-deps chromium)..."
(cd "$BOT_DIR" && $SUDO env "PATH=$NODE_BIN:$PATH" "$NODE_BIN/npx" patchright install-deps chromium >/dev/null)

if compgen -G "$TARGET_HOME/.cache/ms-playwright/chromium-*" >/dev/null 2>&1; then
  echo "      [SKIP] Chromium already installed in $TARGET_HOME/.cache/ms-playwright"
else
  echo "      Installing Chromium browser (npx patchright install chromium)..."
  if [ "${EUID:-$(id -u)}" -eq 0 ] && [ "$TARGET_USER" != "root" ]; then
    chown -R "$TARGET_USER:$TARGET_USER" "$INSTALL_DIR"
    run_as_target "export PATH='$NODE_BIN':\$PATH; cd '$BOT_DIR' && '$NODE_BIN/npx' patchright install chromium"
  else
    (cd "$BOT_DIR" && "$NODE_BIN/npx" patchright install chromium)
  fi
fi

if [ ! -f "$BOT_DIR/config.json" ] && [ -f "$BOT_DIR/config.example.json" ]; then
  cp "$BOT_DIR/config.example.json" "$BOT_DIR/config.json"
  echo "      [OK] Created default bot/config.json"
fi
if [ ! -f "$BOT_DIR/accounts.json" ] && [ -f "$BOT_DIR/accounts.example.json" ]; then
  cp "$BOT_DIR/accounts.example.json" "$BOT_DIR/accounts.json"
  echo "      [OK] Created default bot/accounts.json"
fi
echo

# ============================================================
# [3/5] DOWNLOAD CLUSTER DASHBOARD
# ============================================================
echo "[3/5] Setting up Cluster Dashboard (rewards-dashboard)..."

if [ -f "$DASHBOARD_DIR/server.js" ]; then
  echo "      [SKIP] Cluster Dashboard already exists in $DASHBOARD_DIR"
else
  echo "      Cloning rewards-dashboard..."
  rm -rf "$TMP_DIR/repo"
  git clone --depth 1 --filter=blob:none --sparse "$DASHBOARD_REPO" "$TMP_DIR/repo"
  (cd "$TMP_DIR/repo" && git sparse-checkout set rewards-dashboard)
  mv "$TMP_DIR/repo/rewards-dashboard" "$DASHBOARD_DIR"
  echo "      [OK] Cluster Dashboard ready (zero npm dependencies)."
fi
echo

# ============================================================
# [4/5] CONFIGURE .ENV FILES
# ============================================================
echo "[4/5] Configuring environment files (.env)..."

if [ -f "$BOT_DIR/.env" ] && [ -f "$DASHBOARD_DIR/.env" ]; then
  echo "      [SKIP] Existing bot/.env and dashboard/.env found. Keeping your settings."
else
  DEFAULT_TITLE="$(hostname)"
  DEFAULT_PORT="8890"
  DEFAULT_API_PORT="3010"
  DEFAULT_TZ="Asia/Ho_Chi_Minh"

  if [ -r /dev/tty ]; then
    echo "      Press Enter to accept default values:"
    read -r -p "      Cluster display name [$DEFAULT_TITLE]: " INPUT_TITLE </dev/tty || true
    read -r -p "      Dashboard port [$DEFAULT_PORT]: " INPUT_PORT </dev/tty || true
    read -r -p "      Bot Control API port [$DEFAULT_API_PORT]: " INPUT_API_PORT </dev/tty || true
    read -r -p "      Timezone [$DEFAULT_TZ]: " INPUT_TZ </dev/tty || true
  fi

  INPUT_TITLE="${INPUT_TITLE:-$DEFAULT_TITLE}"
  INPUT_PORT="${INPUT_PORT:-$DEFAULT_PORT}"
  INPUT_API_PORT="${INPUT_API_PORT:-$DEFAULT_API_PORT}"
  INPUT_TZ="${INPUT_TZ:-$DEFAULT_TZ}"

  GEN_TOKEN="$("$NODE_BIN/node" -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"

  if [ ! -f "$BOT_DIR/.env" ]; then
    cat > "$BOT_DIR/.env" <<EOF
TZ=$INPUT_TZ
NODE_ENV=production
API_HOST=127.0.0.1
API_PORT=$INPUT_API_PORT
API_TOKEN=$GEN_TOKEN
API_ALLOW_CONFIG_WRITE=true
API_ALLOW_CONFIG_REVEAL=true
API_ALLOW_SCHEDULE_WRITE=true
EOF
    chmod 600 "$BOT_DIR/.env"
    echo "      [OK] Created $BOT_DIR/.env"
  fi

  if [ ! -f "$DASHBOARD_DIR/.env" ]; then
    cat > "$DASHBOARD_DIR/.env" <<EOF
PORT=$INPUT_PORT
TZ=$INPUT_TZ
DASHBOARD_TITLE=$INPUT_TITLE
CONTROL_API_URL=http://127.0.0.1:$INPUT_API_PORT
CONTROL_API_TOKEN=$GEN_TOKEN
DATA_DIR=./data
EOF
    chmod 600 "$DASHBOARD_DIR/.env"
    echo "      [OK] Created $DASHBOARD_DIR/.env"
  fi
fi

# Clean temporary files & fix ownership
rm -rf "$TMP_DIR"
mkdir -p "$DASHBOARD_DIR/data"
if [ "${EUID:-$(id -u)}" -eq 0 ] && [ "$TARGET_USER" != "root" ]; then
  chown -R "$TARGET_USER:$TARGET_USER" "$INSTALL_DIR"
fi
echo

# ============================================================
# [5/5] INSTALL SYSTEMD SERVICES (AUTO-START ON BOOT) & UPDATER
# ============================================================
echo "[5/5] Installing systemd services for auto-start on boot..."

$SUDO tee /etc/systemd/system/rewards-bot.service >/dev/null <<EOF
[Unit]
Description=Microsoft Rewards Bot Engine (Control API)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$TARGET_USER
WorkingDirectory=$BOT_DIR
Environment=PATH=$NODE_BIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=HOME=$TARGET_HOME
ExecStart=$NODE_BIN/node scripts/api/server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

$SUDO tee /etc/systemd/system/rewards-cluster-dashboard.service >/dev/null <<EOF
[Unit]
Description=Microsoft Rewards Cluster Dashboard
After=network-online.target rewards-bot.service
Wants=network-online.target rewards-bot.service

[Service]
Type=simple
User=$TARGET_USER
WorkingDirectory=$DASHBOARD_DIR
Environment=PATH=$NODE_BIN:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=HOME=$TARGET_HOME
ExecStart=$NODE_BIN/node --env-file-if-exists=.env server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

cat > "$INSTALL_DIR/update-cluster.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
INSTALL_DIR="$INSTALL_DIR"
DASHBOARD_DIR="\$INSTALL_DIR/dashboard"
TMP_DIR="\$INSTALL_DIR/_tmp_update"
rm -rf "\$TMP_DIR"
git clone --depth 1 --filter=blob:none --sparse "$DASHBOARD_REPO" "\$TMP_DIR"
(cd "\$TMP_DIR" && git sparse-checkout set rewards-dashboard)
rsync -a --exclude='.env' --exclude='data/' "\$TMP_DIR/rewards-dashboard/" "\$DASHBOARD_DIR/" 2>/dev/null || \\
  cp -a "\$TMP_DIR/rewards-dashboard/." "\$DASHBOARD_DIR/"
rm -rf "\$TMP_DIR"
sudo systemctl restart rewards-cluster-dashboard.service
echo "[OK] Cluster Dashboard updated and restarted."
EOF
chmod +x "$INSTALL_DIR/update-cluster.sh"
if [ "${EUID:-$(id -u)}" -eq 0 ] && [ "$TARGET_USER" != "root" ]; then
  chown "$TARGET_USER:$TARGET_USER" "$INSTALL_DIR/update-cluster.sh"
fi

$SUDO systemctl daemon-reload
$SUDO systemctl enable --now rewards-bot.service rewards-cluster-dashboard.service
sleep 2

DASH_PORT="$(grep -E '^PORT=' "$DASHBOARD_DIR/.env" 2>/dev/null | cut -d= -f2 || echo 8890)"
BOT_STATE="$(systemctl is-active rewards-bot.service || true)"
DASH_STATE="$(systemctl is-active rewards-cluster-dashboard.service || true)"

echo
echo "============================================================"
echo "  INSTALL COMPLETE!"
echo "============================================================"
echo "  Folder     : $INSTALL_DIR"
echo "  Bot Engine : $BOT_STATE (systemd: rewards-bot.service)"
echo "  Dashboard  : $DASH_STATE (systemd: rewards-cluster-dashboard.service)"
echo "  URL        : http://$(hostname -I 2>/dev/null | awk '{print $1}'):${DASH_PORT:-8890}"
echo
echo "  Useful commands:"
echo "    sudo systemctl status rewards-bot rewards-cluster-dashboard"
echo "    journalctl -u rewards-bot -f"
echo "    journalctl -u rewards-cluster-dashboard -f"
echo "    $INSTALL_DIR/update-cluster.sh"
echo "============================================================"
