#!/usr/bin/env bash
# ==============================================================================
# Database Orbit — Database Mart Linux VPS One-Command Setup Script
# Tested on Ubuntu 22.04 / 24.04 & Debian 12 (Database Mart Linux VPS)
# Usage (as root on your Database Mart VPS):
#   bash setup-databasemart-vps.sh
# ==============================================================================
set -euo pipefail

echo "============================================================"
echo "  Database Orbit — Preparing Database Mart VPS Node"
echo "============================================================"

# 1. Install Docker Engine if missing
if ! command -v docker >/dev/null 2>&1; then
  echo "[1/4] Installing Docker Engine..."
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg ufw
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker
else
  echo "[1/4] Docker already installed: $(docker --version)"
fi

# 2. Create backup storage directory
echo "[2/4] Creating /var/backups/database-orbit..."
mkdir -p /var/backups/database-orbit
chmod 700 /var/backups/database-orbit

# 3. Configure UFW Firewall (SSH + Database Orbit customer ports 20000-29999)
echo "[3/4] Configuring firewall rules (22/tcp + 20000:29999/tcp)..."
if command -v ufw >/dev/null 2>&1; then
  ufw allow 22/tcp >/dev/null 2>&1 || true
  ufw allow 20000:29999/tcp >/dev/null 2>&1 || true
  ufw --force enable >/dev/null 2>&1 || true
fi

# 4. Pre-pull official database engine images so customer deploys finish in ~3 seconds
echo "[4/4] Pre-pulling PostgreSQL 16, MySQL 8.0, and MongoDB 7 images..."
docker pull postgres:16-alpine
docker pull mysql:8.0
docker pull mongo:7

echo ""
echo "============================================================"
echo "  SUCCESS! Database Mart VPS Node is READY for Database Orbit"
echo "============================================================"
echo "  Public IP: $(curl -fsS https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
echo "  SSH Port : 22"
echo "  Docker   : $(docker --version)"
echo ""
echo "  Next: Open https://databaseorbit.com/admin/provider-credentials"
echo "  Enter your VPS host, username, and password/privateKey, then"
echo "  click 'Test Connection'!"
echo "============================================================"
