#!/bin/bash
# Brings this build up to the newest one published, on Linux (F-116): what Update.cmd is on Windows. Fetch the build repo's main branch
# and fast-forward to it, then its packages again if they changed. The app runs this itself when you press Update on its Build page
# (through start.sh). By hand, stop the app first: systemctl --user stop shubham-agentic
#
# 5 Dec 2026 (Update on Shubham_Alter failed now and then with "fatal: Cannot fast-forward to multiple branches"): this was `git pull --ff-only`.
# A pull merges whatever FETCH_HEAD says, and FETCH_HEAD is written by EVERY fetch in this folder: a second fetch that overlapped the pull's own
# (the app's look at GitHub, which outlives the app) left two "for merge" lines in it and the pull refused. The merge here names its commit
# (origin/main) and never reads FETCH_HEAD, and a try that fails (a ref lock held by that other fetch, a network blip) is made once more
# after 2 seconds. What git said is printed whole, and the failure says that "another update check was running" is a possible reason.
#
# The same day the cause turned out to be TWO supervisors on that PC (the guard, and a Git Bash window's start.sh) that both ran their update at the same moment.
# One update at a time in this folder: .git/sad-update.lock, a directory made with mkdir (atomic: of two scripts only one makes it; Update.cmd uses the very same one).
# The second waits for the first (2 s steps, at most SAD_UPDATE_LOCK_WAIT_S seconds, 540 = 9 minutes) and then finds the build already current. Its "updating from" hash is
# read AFTER it has the lock. A lock that nobody has written to for 15 minutes is the leftover of an update that was ended (killed, the PC switched off): the update takes
# about 1 to 3 minutes, so 15 is never a live one. No process number is compared: this script and Update.cmd do not even see the same ones (Git Bash counts its own).
# The cost of a leftover that is not 15 minutes old yet: a clear refusal after the wait ("try again later"); never a hang and never a half update.
# When no lock can be made in .git at all, the update goes ahead without one, as before.
cd "$(dirname "$0")" || exit 1
export PATH="$HOME/.local/node/bin:$HOME/.local/bin:$PATH"
lock=.git/sad-update.lock
wait_s=${SAD_UPDATE_LOCK_WAIT_S:-540}
have=
waits=0
gone=0
while :; do
  if mkdir "$lock" 2>/dev/null; then
    have=1
    break
  fi
  if [ ! -d "$lock" ]; then
    gone=$((gone + 1))
    [ "$gone" -ge 3 ] && break
    sleep 1
    continue
  fi
  waits=$((waits + 1))
  [ "$waits" -eq 1 ] && echo "[$(date '+%F %T')] another update is running in this folder; waiting for it (at most $wait_s seconds)"
  if [ $((waits % 10)) -eq 1 ] && [ -n "$(find "$lock" -maxdepth 0 -mmin +15 2>/dev/null)" ]; then
    rmdir "$lock" 2>/dev/null
    echo "[$(date '+%F %T')] the lock was left by an update that was ended (over 15 minutes ago); letting go of it"
    continue
  fi
  if [ $((waits * 2)) -gt "$wait_s" ]; then
    echo "The update did not run: another update in this folder has been running for more than $wait_s seconds. This build is unchanged (try again later)."
    exit 1
  fi
  sleep 2
done
# Let go of the lock on every way out, a kill by SIGTERM, SIGINT or SIGHUP included (bash runs this trap then too; only SIGKILL leaves the lock, and it is let go of after 15 minutes).
trap 'if [ -n "$have" ]; then rmdir "$lock" 2>/dev/null; fi' EXIT
before=$(git rev-parse HEAD)
echo "[$(date '+%F %T')] updating from $before"
out=.git/sad-update-last.txt
tries=0
while :; do
  tries=$((tries + 1))
  if git fetch --quiet origin main >"$out" 2>&1 && git merge --ff-only origin/main >>"$out" 2>&1; then break; fi
  echo "git said:"
  cat "$out"
  if [ "$tries" -lt 2 ]; then
    echo "[$(date '+%F %T')] that try failed; trying once more in 2 seconds"
    sleep 2
    continue
  fi
  rm -f "$out"
  echo "The update failed: this build is unchanged (online? signed in to GitHub (gh auth login)? or another update check was running: try again)."
  exit 1
done
cat "$out"
rm -f "$out"
git diff --quiet "$before" HEAD -- package-lock.json || npm ci --omit=dev --no-audit --no-fund
echo "[$(date '+%F %T')] now at $(git rev-parse --short HEAD)"
exit 0
