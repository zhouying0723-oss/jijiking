#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 022
if [[ $EUID != 0 ]]; then echo 'Run this installer with sudo.' >&2; exit 1; fi
unit=jijiking-beta.service
root=/opt/jijiking-beta-autodeploy
systemctl is-active --quiet "$unit" || { echo 'The existing Beta service is not active.' >&2; exit 1; }
[[ "$(systemctl show "$unit" -p DynamicUser --value)" == yes ]] || { echo 'Beta service does not use DynamicUser; refusing to install.' >&2; exit 1; }
test -f /opt/jijiking-beta/server.cjs
test -x /usr/bin/node
curl -fsS --max-time 5 http://127.0.0.1:3738/jijiking/beta/ >/dev/null
install -d -m 0755 "$root" "$root/releases" /etc/systemd/system/jijiking-beta.service.d
install -d -m 0700 "$root/state"
if [[ ! -L "$root/current" ]]; then ln -s /opt/jijiking-beta "$root/current"; fi
cat > "$root/deploy-beta.sh" <<'DEPLOY'
#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
umask 022
root=/opt/jijiking-beta-autodeploy
state=$root/state
repo=$state/repo.git
upstream=https://github.com/zhouying0723-oss/jijiking.git
unit=jijiking-beta.service
base=http://127.0.0.1:3738/jijiking/beta/
exec 9>"$state/lock"
flock -n 9 || exit 0
if [[ ! -f "$repo/HEAD" ]]; then git init --bare "$repo" >/dev/null; fi
git --git-dir="$repo" -c core.hooksPath=/dev/null fetch --no-tags --depth=1 "$upstream" +refs/heads/beta-release:refs/heads/beta-release
rev=$(git --git-dir="$repo" rev-parse --verify 'refs/heads/beta-release^{commit}')
[[ "$rev" =~ ^[0-9a-f]{40}$ ]]
release="$root/releases/$rev"
old=$(readlink "$root/current")
if [[ "$old" == "$release" && "$(cat "$state/deployed" 2>/dev/null || true)" == "$rev" ]]; then exit 0; fi
if [[ "$(cat "$state/rejected" 2>/dev/null || true)" == "$rev" ]]; then
  echo "Beta release $rev was rejected; leaving the prior release running."
  exit 0
fi
test -f "$old/server.cjs"
switch_to() { ln -sfn "$1" "$root/.next"; mv -Tf "$root/.next" "$root/current"; }
health() {
  local i
  for ((i=0;i<12;i++)); do
    if systemctl is-active --quiet "$unit" &&
      curl -fsS --max-time 2 "$base" >/dev/null &&
      { [[ "$1" == boot ]] || (set +o pipefail; curl -fsS --max-time 2 "${base}api/strategies" | grep -Fq '"presets":['); }; then return 0; fi
    sleep 1
  done
  return 1
}
stage=$(mktemp -d "$root/releases/.stage.XXXXXXXX")
chmod 0755 "$stage"
trap 'rm -rf -- "$stage"' EXIT
files=(index.html lobby.css server.cjs auth.cjs assets)
git --git-dir="$repo" ls-tree -r "$rev" -- "${files[@]}" > "$state/tree"
if ! awk '($1!="100644"&&$1!="100755") {bad=1} END {exit bad}' "$state/tree"; then
  echo 'Beta archive contains a symlink or unsupported entry.' >&2; exit 1
fi
git --git-dir="$repo" archive --format=tar "$rev" "${files[@]}" | tar --no-same-owner --no-same-permissions -xf - -C "$stage"
for f in index.html lobby.css server.cjs auth.cjs; do test -s "$stage/$f"; done
if [[ ! -d "$release" ]]; then mv -- "$stage" "$release"; fi
switch_to "$release"
if systemctl restart "$unit" && health workshop; then
  printf '%s\n' "$rev" > "$state/deployed"
  rm -f "$state/rejected"
  for dir in "$root"/releases/*; do
    [[ "$dir" == "$release" || "$dir" == "$old" ]] && continue
    [[ -d "$dir" && "${dir##*/}" =~ ^[0-9a-f]{40}$ ]] && rm -rf -- "$dir"
  done
  echo "Beta deployed $rev."
else
  switch_to "$old"
  # Only reject the failed candidate; leave the previous revision selected.
  printf '%s\n' "$rev" > "$state/rejected"
  if systemctl restart "$unit" && health boot; then
    echo "Beta $rev failed health check and was rolled back." >&2
  else
    echo "Beta $rev failed; previous release restored on disk, but restart failed." >&2
  fi
  exit 1
fi
DEPLOY
chmod 0755 "$root/deploy-beta.sh"
bash -n "$root/deploy-beta.sh"
cat > /etc/systemd/system/jijiking-beta.service.d/20-auto-release.conf <<'CONF'
[Service]
WorkingDirectory=/opt/jijiking-beta-autodeploy/current
ExecStart=
ExecStart=/usr/bin/node /opt/jijiking-beta-autodeploy/current/server.cjs
CONF
cat > /etc/systemd/system/jijiking-beta-deploy.service <<'UNIT'
[Unit]
Description=Deploy the Jijiking Beta release branch
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
TimeoutStartSec=180
ExecStart=/opt/jijiking-beta-autodeploy/deploy-beta.sh
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths=/opt/jijiking-beta-autodeploy
UNIT
cat > /etc/systemd/system/jijiking-beta-deploy.timer <<'TIMER'
[Unit]
Description=Check Jijiking Beta releases every 2 minutes

[Timer]
OnBootSec=45s
OnUnitInactiveSec=2min
AccuracySec=5s
Unit=jijiking-beta-deploy.service

[Install]
WantedBy=timers.target
TIMER
systemctl daemon-reload
systemctl enable --now jijiking-beta-deploy.timer
systemctl start jijiking-beta-deploy.service
test -s "$root/state/deployed"
printf 'Beta 自动发布已启用；当前版本：'
cat "$root/state/deployed"
systemctl list-timers --no-pager jijiking-beta-deploy.timer
