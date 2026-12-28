#!/bin/bash
# Replays a historical fix of another repository with `mandrill do`, then judges the
# result with the test file the real fix changed (which the agents never see).
#
#   bench/replay.sh <repo-dir> <fix-commit> <name> <hidden-test-path> <writes...> -- <bug report>
#
# <repo-dir> is a local clone with dependencies installed (its node_modules is shared).
# Gates default to node --test; override with GATES as a JSON array, e.g.
#   GATES='["npx jest","npx eslint ."]' bench/replay.sh ...
# The trial worktree goes to $WORK_ROOT/<name> (default: a new temp directory).
# Nothing is pushed anywhere; the trial lives on a local branch trial-<name>.
#
# Example (commander.js 46c6f6b, see bench/REAL-WORLD.md):
#   git clone https://github.com/tj/commander.js ~/commander.js && (cd ~/commander.js && npm ci)
#   GATES='["node --test","npm run -s check:type","npx eslint .","npx prettier --check ."]' \
#     bench/replay.sh ~/commander.js 46c6f6b help-groups tests/helpGroup.test.js "lib/**" "tests/**" "typings/**" \
#     -- "Bug report: help option loses its help group when its flags conflict ..."
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
MANDRILL="node $HERE/dist/cli.js"
[ -f "$HERE/dist/cli.js" ] || { echo "Build Mandrill first: npm run build" >&2; exit 2; }

USAGE="usage: $0 <repo-dir> <fix-commit> <name> <hidden-test> <writes...> -- <bug report>"
[ "$#" -ge 6 ] || { echo "$USAGE" >&2; exit 2; }
REPO=$(cd "$1" && pwd); FIX=$2; NAME=$3; HIDDEN=$4; shift 4
WRITES=()
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do WRITES+=("-w" "$1"); shift; done
[ "${1:-}" = "--" ] || { echo "$USAGE" >&2; exit 2; }
shift
REPORT="$*"
GATES=${GATES:-'["node --test"]'}
WORK_ROOT=${WORK_ROOT:-$(mktemp -d -t mandrill-replay-XXXX)}
WT=$WORK_ROOT/$NAME

echo "=== $NAME: replaying $(git -C "$REPO" log -1 --format='%h %s' "$FIX") in $WT"
git -C "$REPO" worktree add -q -b "trial-$NAME" "$WT" "$FIX^" || exit 2
cd "$WT"
# Copy dependencies out of the clone: a symlink to the clone would carry the fix's git history.
if [ -d "$REPO/node_modules" ]; then
  mkdir -p "$WORK_ROOT/.deps/$NAME"
  rm -rf "$WORK_ROOT/.deps/$NAME/node_modules"
  cp -a "$REPO/node_modules" "$WORK_ROOT/.deps/$NAME/node_modules"
  ln -s "$WORK_ROOT/.deps/$NAME/node_modules" node_modules
fi
$MANDRILL init >/dev/null
GATES="$GATES" node -e '
const f=".mandrill/config.json"; const c=JSON.parse(require("fs").readFileSync(f));
c.work.gates=JSON.parse(process.env.GATES); (c.run??={}).shareDirs=["node_modules"];
require("fs").writeFileSync(f, JSON.stringify(c,null,2)+"\n");'
printf 'node_modules\n' >> .mandrill/.gitignore
git add .mandrill && git -c user.email=trial@local -c user.name=trial commit -qm "mandrill init (local trial)"

START=$(date +%s)
$MANDRILL do "${WRITES[@]}" "$REPORT"
echo "do exit=$?  ($(( $(date +%s) - START ))s)"

HID="${HIDDEN%.*}.hidden.${HIDDEN##*.}"
echo "--- judged by the real fix's tests ($HIDDEN at $FIX)"
git -C "$REPO" show "$FIX:$HIDDEN" > "$HID"
node --test "$HID" 2>&1 | grep -E "^# (tests|pass|fail)"
rm -f "$HID"
echo "--- full suite"
node --test 2>&1 | grep -E "^# (tests|pass|fail)"
echo "--- diff"
git diff --stat
