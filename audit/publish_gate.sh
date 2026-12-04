#!/bin/bash
# Publish gate: bash audit/publish_gate.sh [--no-push] [--allow-many] <commit>
#               bash audit/publish_gate.sh --list <commit>     (the checks it would run, read from that commit's workflow)
#               bash audit/publish_gate.sh --wait <commit>     (only the wait for GitHub's build)
# Builds the site folder from a clean copy of <commit> the way .github/workflows/pages.yml does and runs the workflow's
# checks on it, read from that commit's own workflow file so a check added there is never missed; then the checks only a
# PC can run (slicing, the app). Only if every one printed PASS does it push <commit> to main, wait for GitHub's build of
# that exact commit (success within GATE_WAIT_SECS, default 1200) and test the live site once; the exit code is 0 only if
# all of it held. --no-push stops before the push and prints what it would have pushed.
# Settings (environment): LDRAW_DIR parts library (default ../ldraw beside the project), CHROME browser for the tests
# (the tests' own default if unset), GATE_DIR clean copy and logs (default audit/out/gate, git-ignored),
# GATE_MAX_COMMITS new commits allowed without --allow-many (default 10).
set -u
NOPUSH=0; WAITONLY=0; LISTONLY=0; MANY=0
while [ $# -gt 1 ]; do case "$1" in --no-push) NOPUSH=1;; --wait) WAITONLY=1;; --list) LISTONLY=1;; --allow-many) MANY=1;; *) echo "unknown option $1"; exit 2;; esac; shift; done
[ $# -eq 1 ] || { echo "usage: bash audit/publish_gate.sh [--no-push|--wait|--list] [--allow-many] <commit>"; exit 2; }
R=$(cd "$(dirname "$0")/.." && pwd); cd "$R" || exit 2
C=$(git rev-parse --verify -q "$1^{commit}" || echo "$1"); S=${C:0:7}   # the workflow stamps with the first 7 characters of the commit
# repository and site address come from the remote, never from this file
SLUG=$(git remote get-url origin | sed -E 's#^.*github\.com[:/]##; s#\.git$##')
SITE_URL="https://$(echo "${SLUG%%/*}" | tr A-Z a-z).github.io/${SLUG#*/}/"
GATE=${GATE_DIR:-$R/audit/out/gate}; W=$GATE/work; L=$GATE/logs
WAIT_SECS=${GATE_WAIT_SECS:-1200}
PASSED=0; NOTRUN=""
trap 'echo "RESULT exit=$? checks_passed=$PASSED not_run=[${NOTRUN# }]"' EXIT   # last line of every run

# GitHub's build of exactly this commit must finish, and finish in success; anything else (failed, cancelled, or no
# end in time) is a loud failure, because the push has already happened by then.
wait_build() {
  local end=$((SECONDS + WAIT_SECS)) s=""
  while [ $SECONDS -lt $end ]; do
    s=$(gh run list -R "$SLUG" --workflow pages.yml --commit "$C" -L 1 --json status,conclusion --jq '.[0] | .status + " " + .conclusion' 2>&1)
    case "$s" in
      "completed success") echo "GitHub build of $S: success"; return 0;;
      completed*) echo "FAIL: GitHub build of $S ended: $s"; return 1;;
    esac
    sleep 15
  done
  echo "FAIL: GitHub build of $S did not finish within ${WAIT_SECS}s (last seen: ${s:-nothing})"; return 1
}
[ $WAITONLY = 1 ] && { wait_build; exit $?; }

# The checks, read from the workflow of this commit: every `node audit/...` line of every step, in order, with the env
# settings of its step. LDRAW_DIR and CHROME are the runner's own paths and are replaced by this PC's. A line or a step
# shape this reader does not understand is an error, never a skipped check.
# shortcut: reads this file's layout only (steps at 6 spaces, keys at 8, block lines at 10), not YAML; upgrade if that changes.
read_workflow() {
  local wf; wf=$(git show "$C:.github/workflows/pages.yml") || { echo "ERR cannot read the workflow of $C"; return 1; }
  local want; want=$(printf '%s\n' "$wf" | grep -c 'node audit/')
  printf '%s\n' "$wf" | awk -v want="$want" '
    function err(m) { print "ERR " m; bad = 1 }
    function flush(  i) { for (i = 1; i <= nc; i++) { if (stage == "built" && env !~ /SITE_DIR=/) err("built-site step without SITE_DIR: " cmd[i]); print stage "|" env "|" cmd[i]; total++ } nc = 0; env = "" }
    function addcmd(l) {
      sub(/^ +/, "", l); sub(/ +#.*$/, "", l)
      if (l ~ /scripts\/stamp\.mjs/) stage = "built"
      if (l !~ /node audit\//) return
      if (l !~ /^node audit\/[A-Za-z0-9_]+\.mjs( [A-Za-z0-9_:.\/-]+)*$/) { err("cannot read command: " l); return }
      cmd[++nc] = l
    }
    BEGIN { stage = "pre" }
    { sub(/\r$/, "") }
    /^ {0,6}env:/ { err("env above step level, not understood: " $0) }
    /^      - / { flush(); inenv = 0; inrun = 0 }
    /^        [A-Za-z_-]+:/ {
      inenv = ($0 ~ /^        env:/); inrun = 0
      if ($0 ~ /^        run:/) { inrun = 1; l = $0; sub(/^        run: *\|? */, "", l); if (l != "") addcmd(l) }
      next
    }
    inenv && /^          [A-Z_]+:/ {
      k = $0; sub(/^ +/, "", k); v = k; sub(/:.*/, "", k); sub(/^[A-Z_]+: */, "", v); sub(/ +#.*$/, "", v); gsub(/\047|"/, "", v)
      if (v ~ /\$\{\{/ && k != "LDRAW_DIR") err("env value not understood: " k "=" v)
      if (k != "LDRAW_DIR" && k != "CHROME") env = env k "=" v " "
      next
    }
    inrun && /^          / { addcmd($0) }
    END { flush(); if (total != want) err("found " total " of " want " node audit/ lines"); if (total == 0) err("no checks found"); exit bad }
  '
}
WF=$(read_workflow) || { echo "NOT PUBLISHED: cannot read the checks from the workflow of $S"; printf '%s\n' "$WF" | grep '^ERR'; exit 1; }
printf '%s\n' "$WF" | grep -q '^pre' && printf '%s\n' "$WF" | grep -q '^built' || { echo "NOT PUBLISHED: the workflow has no checks before or after the build"; exit 1; }
[ $LISTONLY = 1 ] && { printf '%s\n' "$WF"; exit 0; }

# No old history and no flood: refuse a commit that brings in anything from refs/backup/* or try/* branches, or more than
# GATE_MAX_COMMITS new commits unless --allow-many. Runs again right before the push, after a fresh fetch.
guard() {
  git fetch -q origin main || { echo "NOT PUBLISHED: cannot fetch origin"; return 1; }
  git merge-base --is-ancestor origin/main "$C" || { echo "NOT PUBLISHED: $S is not ahead of origin/main"; return 1; }
  local r n
  for r in $(git for-each-ref --format='%(refname)' refs/backup refs/heads/try); do
    if git merge-base --is-ancestor "$r" "$C" && ! git merge-base --is-ancestor "$r" origin/main; then
      echo "NOT PUBLISHED: the history of $S contains $r, which is not on origin/main (old history is never pushed)"; return 1
    fi
  done
  n=$(git rev-list --count origin/main.."$C")
  [ "$n" -le "${GATE_MAX_COMMITS:-10}" ] || [ $MANY = 1 ] || { echo "NOT PUBLISHED: $n new commits (more than ${GATE_MAX_COMMITS:-10}); add --allow-many if that is meant"; return 1; }
}
guard || exit 1

[ $NOPUSH = 1 ] || gh auth status >/dev/null 2>&1 || { echo "NOT PUBLISHED: gh is not signed in"; exit 1; }
git worktree remove --force "$W" 2>/dev/null; rm -rf "$W"; mkdir -p "$L" && rm -f "$L"/*.log
# LF files as on the runner, whatever this PC's git setting says
git -c core.autocrlf=false -c core.eol=lf worktree add -q --detach "$W" "$C" || { echo "NOT PUBLISHED: no worktree for $C"; exit 1; }
# npm ci in the workflow; here the installed folders are copied (shortcut: they may differ from package-lock.json)
cp -r node_modules "$W/" && cp -r audit/node_modules "$W/audit/" || { echo "NOT PUBLISHED: no node_modules"; exit 1; }
LDRAW=${LDRAW_DIR:-$R/../ldraw}
[ -f "$LDRAW/LDConfig.ldr" ] || { echo "NOT PUBLISHED: no parts library at $LDRAW (set LDRAW_DIR)"; exit 1; }
LDRAW_ALL=$(cygpath -m "$LDRAW" 2>/dev/null || echo "$LDRAW")   # the whole library: for the PC-only checks
LDRAW_RUNNER=$(cygpath -m "$W/ldraw_runner" 2>/dev/null || echo "$W/ldraw_runner")   # like runner.temp/ldraw: the three folders
cd "$W" || exit 1

# check <name> <timeout s> <command...>: runs in the clean copy, passes only if the last line it prints is PASS.
check() {
  local n=$1 t=$2 t0=$SECONDS res; shift 2
  timeout "$t" "$@" >"$L/$n.log" 2>&1 </dev/null; local rc=$?
  # the last line must start with PASS (test_dimensions prints "PASS (0 failing, ...)"), and the exit code must be 0
  res=$(tail -n1 "$L/$n.log"); [ $rc = 0 ] || res="exit $rc: $res"
  printf '%-34s %-12s %4ss\n' "$n" "$res" $((SECONDS - t0))
  [[ $res == PASS || $res == "PASS ("* ]] || { echo "NOT PUBLISHED: $n did not print PASS; see $L/$n.log"; tail -n 8 "$L/$n.log"; exit 1; }
  PASSED=$((PASSED + 1))
}
step() { local n=$1; shift; "$@" >"$L/$n.log" 2>&1 || { echo "NOT PUBLISHED: $n failed; see $L/$n.log"; tail -n 8 "$L/$n.log"; exit 1; }; echo "$n ok"; }
# run the workflow's checks of one stage: <stage> <extra env words...>
workflow_checks() {
  local stage=$1 st env cmd; shift
  while IFS='|' read -r st env cmd; do
    [ "$st" = "$stage" ] || continue
    # shellcheck disable=SC2086
    check "${stage}_$(echo "${cmd#node audit/}" | sed 's/\.mjs//; s/ /_/g')" 1800 env $env "$@" $cmd
  done <<<"$WF"
}

echo "commit $C  repo $SLUG  site $SITE_URL  library $LDRAW_ALL"
workflow_checks pre

# The site folder, command for command as the workflow builds it
build_site() {   # one && chain: set -e does not reach a function called from an || list
  mkdir -p _site &&
  # the workflow downloads the set data with the commit's scripts/build_data.py; same here when the download works
  { python scripts/build_data.py _site/data && echo "set data built from the commit's build_data.py" ||
    { rm -rf _site/data; cp -r "$R/data" _site/data && echo "NOT RUN: build_data.py failed; the data folder already on this PC was used"; }; } &&
  cp index.html *.js README.md LICENSE .nojekyll manifest.webmanifest _site/ &&
  cp -r vendor bambu icons _site/ &&
  # the workflow unpacks the official library into runner.temp/ldraw, then copies it into _site; here this PC's copy of
  # the same three parts (shortcut: not the fresh release, no download)
  mkdir -p ldraw_runner && cp -r "$LDRAW/parts" "$LDRAW/p" "$LDRAW/LDConfig.ldr" ldraw_runner/ &&
  mkdir -p _site/ldraw && cp -r ldraw_runner/parts ldraw_runner/p ldraw_runner/LDConfig.ldr _site/ldraw/ &&
  { e=$(curl -sSfI --retry 3 https://library.ldraw.org/library/updates/complete.zip | grep -i '^etag:' | tr -dc 'A-Za-z0-9-' || true); true; } &&
  node scripts/list_ldraw.mjs _site/ldraw "${e:-day-$(date +%F)}" _site/parts.js &&
  node scripts/stamp.mjs _site "$S" &&
  # GitHub's files are LF; a CR in a built page file means this copy is not what the runner builds
  ! grep -rlI $'\r' _site --include=*.html --include=*.js --include=*.json --include=*.webmanifest --exclude-dir=ldraw --exclude-dir=data | grep .
}
step build_site build_site
cat "$L/build_site.log" | grep "NOT RUN" && NOTRUN+=" build_data.py"

# The workflow's checks of the built site, with its settings (FLAKY: 5% of library requests answered 503)
workflow_checks built LDRAW_DIR="$LDRAW_RUNNER"

# Only a PC can run these: slicing (Bambu Studio), the app, and the whole-set site runs the workflow leaves to the PC
export LDRAW_DIR=$LDRAW_ALL
check project_slicing 600 node audit/test_project.mjs
check app 1800 env SITE_DIR=_site node audit/test_app.mjs
check built_site_local_full 1800 env SITE_DIR=_site node audit/test_site.mjs local
check built_site_phone_full 1800 env SITE_DIR=_site node audit/test_site.mjs local phone

cd "$R"
echo "ALL $PASSED CHECKS PASS${NOTRUN:+ (NOT RUN:$NOTRUN)}"
guard || exit 1
if [ $NOPUSH = 1 ]; then
  echo "--no-push: would push these commits:"; git log --oneline origin/main.."$C"
  echo "would run: git push origin $C:main   (then wait for GitHub's build, then test $SITE_URL)"; exit 0
fi
[ "$(git rev-list --count origin/main.."$C")" -gt 0 ] || { echo "NOT PUBLISHED: nothing new to push"; exit 1; }

git push origin "$C:main" || { echo "NOT PUBLISHED: push failed"; exit 1; }
wait_build || exit 1
sleep 25   # Pages serves the new files a moment after the deploy job ends
cd "$W" && timeout 1800 node audit/test_site.mjs "$SITE_URL" >"$L/live.log" 2>&1
live=$(tail -n1 "$L/live.log"); echo "live site test: $live"
[ "$live" = PASS ] || { echo "FAIL: the live site test did not print PASS; see $L/live.log"; exit 1; }
echo "PUBLISHED and live: $S"
