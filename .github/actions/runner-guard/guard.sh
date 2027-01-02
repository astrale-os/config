#!/usr/bin/env bash
# Retries the runs whose Azure machine was lost or never came: the failed run RUN_ID names, if any, then
# every run that waits for a machine. GitHub starts a schedule hours late: each event sweeps too.
set -euo pipefail

STUCK_MINUTES=10
# Spot, then on demand, then GitHub.
MAX_ATTEMPTS=3
ALERT_LOGIN=madavic

api() { gh api "repos/$REPO/$1" "${@:2}"; }

# Tells a person, in the one open issue of the repository.
alert() {
  local issue
  issue=$(api 'issues?state=open&labels=ci-runners&per_page=1' --jq '.[0].number // empty')
  if [ -n "$issue" ]; then
    api "issues/$issue/comments" -f body="@$ALERT_LOGIN $1" > /dev/null
    return
  fi
  api labels -f name=ci-runners -f color=d93f0b > /dev/null 2>&1 || true
  api issues -f title='CI : repli des machines Azure' -f 'labels[]=ci-runners' \
    -f body="@$ALERT_LOGIN la CI de ce dépôt a dû changer de machine. $1" > /dev/null
}

# The failed jobs of an attempt, one JSON object per line.
failed_jobs() {
  api "actions/runs/$1/attempts/$2/jobs?per_page=100" --jq \
    '.jobs[] | select(.conclusion == "failure") | {id, name, runner: (.runner_name // "")}'
}

# A machine stopped cleanly only annotates "The operation was canceled": its log alone tells the signal.
# curl, because gh refuses to print a log that holds colors.
lost_machine() {
  api "check-runs/$1/annotations" --jq '.[].message' |
    grep -iE 'shutdown signal|lost communication|runner has not reported|did not respond|was terminated|preempt|evict' > /dev/null ||
    curl -fsSL -H "Authorization: Bearer $GH_TOKEN" "https://api.github.com/repos/$REPO/actions/jobs/$1/logs" |
    grep -F '##[error]The runner has received a shutdown signal' > /dev/null
}

retry() {
  local run=$1 attempt=$2 reason=$3 link="https://github.com/$REPO/actions/runs/$1"
  if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
    alert "$link : $reason à la tentative $attempt, plus de repli possible, à regarder."
  elif ! api "actions/runs/$run/rerun-failed-jobs" -X POST > /dev/null; then
    echo "GitHub refused to retry $run ($reason)"
  else
    echo "Retried $run after attempt $attempt: $reason"
    # From spot to on demand is normal. Leaving Azure is not.
    if [ $((attempt + 1)) -ge "$MAX_ATTEMPTS" ]; then
      alert "$link : $reason, relancé sur une machine GitHub."
    fi
  fi
}

# Retries a run when every failure is a lost machine, or a job that only sums up the others.
# GitHub retries all the failed jobs at once: a real failure would hide behind a second attempt.
recover() {
  local run=$1 attempt=$2 reason=$3 lost=$4 jobs job
  jobs=$(failed_jobs "$run" "$attempt")
  while read -r job; do
    if [ -z "$job" ]; then continue; fi
    if [[ $(jq -r .runner <<< "$job") == azure-* ]] && lost_machine "$(jq .id <<< "$job")"; then
      lost=yes
    elif ! jq --exit-status --argjson verdicts "$VERDICTS" '.name | IN($verdicts[])' <<< "$job" > /dev/null; then
      echo "Run $run has a real failure: $(jq -r .name <<< "$job")"
      return
    fi
  done <<< "$jobs"
  if [ -n "$lost" ]; then retry "$run" "$attempt" "$reason"; fi
}

# A queued job sometimes ignores the first cancellation.
cancel() {
  local action
  for action in cancel force-cancel; do
    api "actions/runs/$1/$action" -X POST > /dev/null || true
    for _ in {1..12}; do
      if [ "$(api "actions/runs/$1" --jq .status)" = completed ]; then return; fi
      sleep 5
    done
  done
}

if [ -n "${RUN_ID:-}" ]; then
  recover "$RUN_ID" "$(api "actions/runs/$RUN_ID" --jq .run_attempt)" 'machine coupée en cours de job' ''
fi

for status in queued in_progress; do
  api "actions/runs?status=$status&per_page=100" --jq '.workflow_runs[] | {id, name, event, run_attempt}'
done |
  jq -r --argjson workflows "$WORKFLOWS" \
    'select(.event != "merge_group" and (.name | IN($workflows[]))) | "\(.id) \(.run_attempt)"' |
  while read -r run attempt; do
    stuck=$(api "actions/runs/$run/attempts/$attempt/jobs?per_page=100" --jq \
      "[.jobs[] | select(.status == \"queued\" and (.labels | any(startswith(\"azure-\"))) and
        now - (.created_at | fromdateiso8601) > $STUCK_MINUTES * 60)] | length")
    if [ "$stuck" -gt 0 ]; then
      cancel "$run" < /dev/null
      recover "$run" "$attempt" "$stuck job(s) sans machine depuis plus de $STUCK_MINUTES min" yes < /dev/null
    fi
  done
