#!/usr/bin/env bash
# Keeps exactly one keeper running on Arc Testnet across GitHub Actions runs, around the clock.
#
# GitHub's schedule is a hint, not a timer: a cron set for every 5 hours fired every 6 to 14 hours, and the keeper
# sat idle for hours in between (no prices, no fills, no liquidations). So each keeper run starts its own successor
# shortly before it ends, the successor takes over once it is ready, and a frequent scheduled run only starts a
# keeper when none is running.
#
#   keeper-takeover.sh watch     exit 10 if a keeper (or a deployment that will start one) is already running
#   keeper-takeover.sh takeover  exit 10 if a newer keeper run exists; otherwise cancel older keeper runs and wait
#                                until they have stopped, so two keepers never send with the same key for long
#   keeper-takeover.sh handoff   start the next keeper run, which takes over from this one (retries on failure)
#
# Needs GH_TOKEN with actions: write; GITHUB_REPOSITORY and GITHUB_RUN_ID are set by Actions.
set -uo pipefail
repo=${GITHUB_REPOSITORY:?}
me=${GITHUB_RUN_ID:?}
keeper_path=".github/workflows/keeper.yml"
deploy_path=".github/workflows/deploy-forge.yml"

# Prints "<run id> keeper" for every other queued or running keeper (a keeper run, or a deploy run past its deploy
# job) and "<run id> deploying" for a deploy run whose deploy job is still going. Fails if GitHub cannot be read.
others() {
  local runs="" status page jobs
  for status in queued in_progress; do
    page=$(gh api "repos/$repo/actions/runs?status=$status&per_page=100" \
      --jq ".workflow_runs[] | select(.id != $me) | select(.path == \"$keeper_path\" or .path == \"$deploy_path\") | \"\(.id) \(.path)\"") || return 1
    runs+="$page"$'\n'
  done
  while read -r id path; do
    [ -n "${id:-}" ] || continue
    if [ "$path" = "$deploy_path" ]; then
      jobs=$(gh api "repos/$repo/actions/runs/$id/jobs" --jq '[.jobs[] | select(.name == "deploy" and .status != "completed")] | length') || return 1
      if [ "$jobs" != "0" ]; then echo "$id deploying"; else echo "$id keeper"; fi
    else
      echo "$id keeper"
    fi
  done <<< "$runs"
}

case "${1:-}" in
  watch)
    if ! list=$(others); then
      echo "::warning::could not list workflow runs; not starting a second keeper"
      exit 10
    fi
    if [ -n "$list" ]; then
      echo "::notice::a keeper is already running: $(echo "$list" | tr '\n' ' ')"
      exit 10
    fi
    echo "::notice::no keeper is running; starting one"
    ;;
  takeover)
    list=$(others) || { echo "::warning::could not list workflow runs; starting anyway"; list=""; }
    newer=$(echo "$list" | awk -v me="$me" '$1 + 0 > me + 0 && $2 == "keeper" { print $1 }')
    if [ -n "$newer" ]; then
      echo "::notice::a newer keeper run takes over: $newer"
      exit 10
    fi
    older=$(echo "$list" | awk -v me="$me" '$1 + 0 < me + 0 && $2 == "keeper" { print $1 }')
    for id in $older; do
      gh api -X POST "repos/$repo/actions/runs/$id/cancel" > /dev/null && echo "::notice::taking over from run $id"
    done
    # Wait for them to stop. The old keeper is gone once its Run step has ended (a cancelled job's process gets a few
    # seconds to exit); the rest of its job is clean-up that never touches the chain, so this run starts then rather
    # than when the whole run completes. Checked every second: each second here is a second no keeper sees orders.
    for _ in $(seq 1 120); do
      left=""
      for id in $older; do
        [ "$(gh api "repos/$repo/actions/runs/$id" --jq .status 2> /dev/null)" = "completed" ] && continue
        step=$(gh api "repos/$repo/actions/runs/$id/jobs" --jq '[.jobs[].steps[]? | select(.name == "Run") | .status] | first // "none"' 2> /dev/null)
        [ "$step" = "completed" ] || left+=" $id"
      done
      [ -z "$left" ] && break
      sleep 1
    done
    [ -z "${left:-}" ] || echo "::warning::still stopping:$left"
    ;;
  handoff)
    for _ in 1 2 3 4 5; do
      if gh workflow run keeper.yml --repo "$repo" --ref main -f handoff=true; then
        echo "::notice::started the next keeper run; it takes over once it is ready"
        exit 0
      fi
      sleep 30
    done
    echo "::error::could not start the next keeper run; the scheduled watch will start one"
    exit 1
    ;;
  *)
    echo "usage: $0 watch|takeover|handoff" >&2
    exit 2
    ;;
esac
