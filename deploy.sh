#!/usr/bin/env bash
# Upload this TypeScript bot to the current VPS and restart its PM2 process.
# The file list intentionally leaves .env, data/, and the saved Roblox cookie alone.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
ssh_key="$HOME/.ssh/id_ed25519_vps2"
target="root@179.236.73.177"
remote_dir="/root/Reimagined-Automations"
transport="ssh -i $ssh_key -o IdentitiesOnly=yes"

test -f "$ssh_key" || { echo "SSH key not found: $ssh_key" >&2; exit 1; }
npm run check
npm test
npm run format:check

# Keep a small source backup before replacing the VPS code.
backup_name="reimagined-source-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
ssh -i "$ssh_key" -o IdentitiesOnly=yes "$target" \
  "cd '$remote_dir' && test -f .env && mkdir -p /root/codex-backups && tar -czf '/root/codex-backups/$backup_name' src assets package.json package-lock.json tsconfig.json"

rsync -az --delete -e "$transport" src/ "$target:$remote_dir/src/"
rsync -az --delete -e "$transport" assets/ "$target:$remote_dir/assets/"
rsync -az --delete -e "$transport" tests/ "$target:$remote_dir/tests/"
rsync -az -e "$transport" README.md .env.example .gitignore .prettierrc.json package.json package-lock.json tsconfig.json tsconfig.tests.json "$target:$remote_dir/"

# Restart only after the updated code passes checks on the VPS.
ssh -i "$ssh_key" -o IdentitiesOnly=yes "$target" \
  "cd '$remote_dir' && npm ci --no-audit --no-fund && npm run check && npm test && npm run format:check && pm2 restart Reimagined-Live --update-env && pm2 save"
