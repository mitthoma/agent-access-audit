#!/usr/bin/env bash
# Builds a list of public projects whose workflows mention a coding agent,
# using GitHub's code search. Run it signed in to the gh command as yourself:
#
#   bash study/find-projects.sh > study/found.csv
#
# Then run the audit over it:  PROJECTS=study/found.csv node study/run.ts
#
# What it keeps: at least 500 stars, pushed to in the last 90 days, not a fork,
# not archived. Change MIN_STARS and DAYS below to move the line.
#
# What to know before quoting numbers from it:
#   - Code search returns at most 1,000 results for a query, in an order GitHub
#     does not document. So this is "what search returned", not a random sample.
#   - It only finds the agents named in NEEDLES.
#   - It is slow on purpose. Code search allows about ten requests a minute.
#
# Not run yet by anyone. Written from GitHub's API documentation.

set -euo pipefail

MIN_STARS=${MIN_STARS:-500}
DAYS=${DAYS:-90}
NEEDLES=(
  'anthropics/claude-code-action'
  'google-github-actions/run-gemini-cli'
  'openai/codex-action'
  'gh-aw-metadata'
  '"goose run"'
  '"opencode github run"'
)

cutoff=$(date -u -d "-${DAYS} days" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-"${DAYS}"d +%Y-%m-%dT%H:%M:%SZ)
names=$(mktemp)
trap 'rm -f "$names"' EXIT

for needle in "${NEEDLES[@]}"; do
  for page in 1 2 3 4 5 6 7 8 9 10; do
    out=$(gh api -X GET search/code -f q="${needle} path:.github/workflows" -f per_page=100 -f page="$page" --jq '.items[].repository.full_name' 2>/dev/null || true)
    [ -z "$out" ] && break
    printf '%s\n' "$out" >> "$names"
    echo "searched: ${needle}, page ${page}" >&2
    sleep 7
  done
done

echo 'group,repo,commit'
sort -u "$names" | while read -r repo; do
  # One line per project: stars, last push, fork, archived.
  facts=$(gh api "repos/${repo}" --jq '[.stargazers_count, .pushed_at, .fork, .archived] | @tsv' 2>/dev/null || true)
  [ -z "$facts" ] && continue
  IFS=$'\t' read -r stars pushed fork archived <<< "$facts"
  if [ "$stars" -ge "$MIN_STARS" ] && [ "$fork" = false ] && [ "$archived" = false ] && [[ "$pushed" > "$cutoff" ]]; then
    echo "found,${repo},"
  fi
done
