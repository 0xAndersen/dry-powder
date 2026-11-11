#!/usr/bin/env bash
# A public https URL for the keeper's one-signature set-up relay (POST /setup on PORT; docs/sign-to-trade.md), from
# a GitHub Actions runner: a Cloudflare quick tunnel (no account, no DNS). The URL goes to SETUP_RELAY_URL_FILE,
# which the keeper reads into its /health JSON as relayUrl, so keeper-status.sh publishes it in status/keeper.json,
# where the app finds it.
#
# A testnet convenience only. GitHub's terms for Actions frown on using runners to host services, and a quick
# tunnel's URL changes with every keeper run. Production needs a real host: ops/setup-relay on a VM or as a Worker,
# named in the deployment file as setupRelayUrl.
#
#   PORT=8080 SETUP_RELAY_URL_FILE="$RUNNER_TEMP/setup-relay-url" .github/scripts/keeper-tunnel.sh &
#
# Downloads a pinned cloudflared release and checks its sha256 before running it; restarts it if it dies.
set -u
version=2026.10.0
sha256=d33ff2d14475178d2012c2c56beba87389ac5ded27649519f198a7d3134a99db # cloudflared-linux-amd64 of that release
port=${PORT:-8080}
url_file=${SETUP_RELAY_URL_FILE:?set SETUP_RELAY_URL_FILE}
dir=${RUNNER_TEMP:-/tmp}/cloudflared-$version
bin=$dir/cloudflared
log=$dir/tunnel.log

if [ "$(uname -s)-$(uname -m)" != "Linux-x86_64" ]; then
  echo "::warning::keeper-tunnel: only cloudflared-linux-amd64 is pinned; no tunnel on $(uname -s)-$(uname -m)"
  exit 0
fi
mkdir -p "$dir"
if ! echo "$sha256  $bin" | sha256sum -c --status 2> /dev/null; then
  if ! curl -fsSL --retry 3 -o "$bin.part" "https://github.com/cloudflare/cloudflared/releases/download/$version/cloudflared-linux-amd64"; then
    echo "::warning::keeper-tunnel: could not download cloudflared $version; no tunnel this run"
    exit 0
  fi
  if ! echo "$sha256  $bin.part" | sha256sum -c --status; then
    echo "::error::keeper-tunnel: cloudflared $version does not match its pinned sha256; not running it"
    rm -f "$bin.part"
    exit 0
  fi
  mv "$bin.part" "$bin"
  chmod +x "$bin"
fi

rm -f "$url_file"
# The keeper serves the relay once it has started; open the tunnel after that.
for _ in $(seq 1 90); do
  curl -fsS -o /dev/null "http://127.0.0.1:$port/setup/health" 2> /dev/null && break
  sleep 2
done

backoff=5
while true; do
  "$bin" tunnel --no-autoupdate --url "http://127.0.0.1:$port" > "$log" 2>&1 &
  pid=$!
  url=""
  for _ in $(seq 1 60); do
    # The quick tunnel's own address; api.trycloudflare.com is where cloudflared asks for one.
    url=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$log" 2> /dev/null | grep -v '^https://api\.' | head -1)
    [ -n "$url" ] && break
    kill -0 "$pid" 2> /dev/null || break
    sleep 1
  done
  if [ -n "$url" ]; then
    printf '%s\n' "$url" > "$url_file.tmp" && mv "$url_file.tmp" "$url_file"
    echo "::notice::set-up relay at $url (a quick tunnel to 127.0.0.1:$port; testnet only)"
    backoff=5
  else
    echo "::warning::keeper-tunnel: no tunnel URL: $(tail -n 3 "$log" | tr '\n' ' ' | cut -c1-300)"
  fi
  wait "$pid"
  code=$?
  rm -f "$url_file"
  echo "keeper-tunnel: cloudflared exited ($code); restarting in ${backoff}s"
  sleep "$backoff"
  if [ "$backoff" -lt 120 ]; then backoff=$((backoff * 2)); fi
done
