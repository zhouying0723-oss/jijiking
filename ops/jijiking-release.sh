#!/usr/bin/env bash
set -euo pipefail
umask 077
readonly repo=https://api.github.com/repos/zhouying0723-oss/jijiking/contents
readonly live=/opt/jijiking state=/var/lib/jijiking-release service=jijiking.service
readonly health=http://127.0.0.1:3737/jijiking/
request() { curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 5 --max-time 20 --max-filesize 1048576 -H "Accept: application/vnd.github.raw+json" "$@"; }

mkdir -p "$state"
exec 9>"$state/lock"
flock -n 9 || exit 0

manifest=$(request "$repo/ops/production-release.tsv?ref=production-release")
pattern=$'^([a-f0-9]{40})\t([a-f0-9]{64})\t([a-f0-9]{64})$'
if [[ ! $manifest =~ $pattern ]]; then echo 'Invalid release manifest' >&2; exit 1; fi
commit=${BASH_REMATCH[1]} index_sha=${BASH_REMATCH[2]} server_sha=${BASH_REMATCH[3]}
if [[ -f $state/rejected && $(<"$state/rejected") == "$manifest" ]]; then exit 0; fi
cd "$live"
[[ $(systemctl show -p WorkingDirectory --value "$service") == "$live" ]]
[[ $(systemctl show -p User --value "$service") == jijiking ]]
systemctl is-active --quiet "$service"
for f in index.html server.cjs; do [[ -f $f && ! -L $f ]] || exit 1; done
check_files() { printf '%s  %s\n' "$index_sha" "$1" "$server_sha" "$2" | sha256sum --status -c -; }
# Installing with the current release pointer must not restart the game.
if check_files index.html server.cjs; then exit 0; fi
pid=$(systemctl show -p MainPID --value "$service")
[[ $pid =~ ^[1-9][0-9]*$ ]]
node=$(readlink -f "/proc/$pid/exe")
[[ $(basename "$node") == node ]]
stage=$(mktemp -d "$live/.manual-release.XXXXXX")
restore_needed=0
cleanup() {
  local status=$?
  if ((restore_needed)); then
    printf '%s\n' "$manifest" > "$state/rejected" || true
    if ! (mv -Tf "$stage/old-index.html" "$live/index.html" &&
      mv -Tf "$stage/old-server.cjs" "$live/server.cjs" &&
      systemctl restart "$service" && systemctl is-active --quiet "$service"); then
      echo "Rollback failed, inspect $stage and $service" >&2
      return "$status"
    fi
    echo "Release $commit rolled back" >&2
  fi
  rm -rf -- "$stage"
  return "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

for f in index.html server.cjs; do
  request "$repo/$f?ref=$commit" -o "$stage/new-$f"
  cp -a -- "$f" "$stage/old-$f"
  cp -a -- "$f" "$stage/next-$f"
  cat "$stage/new-$f" > "$stage/next-$f"
done
check_files "$stage/new-index.html" "$stage/new-server.cjs"
runuser -u jijiking -- "$node" --check < "$stage/new-server.cjs"
restore_needed=1
for f in index.html server.cjs; do mv -Tf "$stage/next-$f" "$f"; done
systemctl restart "$service"
for attempt in {1..10}; do
  if curl -fsS --max-time 2 --max-filesize 1048576 "$health" -o "$stage/health" &&
     cmp -s "$stage/health" "$stage/new-index.html" &&
     systemctl is-active --quiet "$service"; then
    restore_needed=0
    printf '%s\n' "$commit" > "$state/applied"
    echo "DEPLOY OK $commit"
    exit 0
  fi
  sleep 1
done
echo "Health check failed for $commit" >&2
exit 1
