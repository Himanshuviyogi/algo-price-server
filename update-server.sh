#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# update-server.sh — Push latest code to GitHub then deploy to VPS
#
# Run from your Mac inside the price-server directory:
#   chmod +x update-server.sh
#   ./update-server.sh
#
# What it does:
#   1. Commits any uncommitted changes (optional — skipped if tree is clean)
#   2. git push → GitHub (algo-price-server repo)
#   3. SSH into VPS → git pull + npm install + pm2 restart
#
# Requirements on your Mac:
#   - SSH key-based access to the VPS (or be ready to type your password)
#
# Config — edit these to match your server:
# ─────────────────────────────────────────────────────────────────────────────

VPS_USER="root"
VPS_HOST="31.172.87.141"
VPS_APP_DIR="/c/apps/algo-price-server"   # git bash / cygwin path on the Windows VPS

# ─────────────────────────────────────────────────────────────────────────────

set -e   # exit immediately on any error

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo ""
echo "╔══════════════════════════════════════════════╗"
echo "║   Algo Trading Price Server — Deploy          ║"
echo "╚══════════════════════════════════════════════╝"
echo ""

cd "$SCRIPT_DIR"

# ── Step 1: Stage & commit if there are local changes ────────────────────────
echo "▶ Step 1/3 — Checking for local changes..."
if [[ -n "$(git status --short)" ]]; then
  echo "  Uncommitted changes found — staging all and committing..."
  git add -A
  read -rp "  Commit message (or press Enter for default): " COMMIT_MSG
  COMMIT_MSG="${COMMIT_MSG:-chore: update price server}"
  git commit -m "$COMMIT_MSG"
  echo "  ✓ Committed: $COMMIT_MSG"
else
  echo "  ✓ Working tree clean — nothing to commit"
fi

# ── Step 2: Push to GitHub ────────────────────────────────────────────────────
echo ""
echo "▶ Step 2/3 — Pushing to GitHub..."
git push origin main
echo "  ✓ Pushed to github.com/Himanshuviyogi/algo-price-server"

# ── Step 3: Deploy to VPS ─────────────────────────────────────────────────────
echo ""
echo "▶ Step 3/3 — Deploying to VPS ($VPS_HOST)..."
echo "  (You may be prompted for your SSH password if key auth isn't configured)"
ssh "${VPS_USER}@${VPS_HOST}" "
  set -e
  cd '${VPS_APP_DIR}'
  echo '[VPS] Pulling latest code...'
  git pull origin main
  echo '[VPS] Installing dependencies...'
  npm install --omit=dev --silent
  echo '[VPS] Restarting server...'
  pm2 restart algo-price-server
  pm2 save
  echo '[VPS] Done.'
"

echo ""
echo "╔══════════════════════════════════════════════╗"
echo "║   ✅  Deploy complete!                        ║"
echo "╠══════════════════════════════════════════════╣"
echo "║   Health: http://${VPS_HOST}:3002/health      ║"
echo "║   Admin:  http://${VPS_HOST}:3002/admin       ║"
echo "╚══════════════════════════════════════════════╝"
echo ""
