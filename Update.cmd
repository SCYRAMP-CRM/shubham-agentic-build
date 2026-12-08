@echo off
rem Brings this build up to the newest one published: fetch the build repo's main branch and fast-forward to it, then its
rem packages again if they changed. The app runs this itself when you press Update on its Build page (through the guard).
rem By hand, stop the app first.
rem
rem 8 Dec 2026: the merge is made with -c core.fileMode=false, so a file whose only difference is its MODE never blocks an update (it did on a Linux clone), and the failure sentence quotes git's own first error line.
rem 5 Dec 2026 (Update on Shubham_Alter failed now and then with "fatal: Cannot fast-forward to multiple branches"): this was `git pull --ff-only`.
rem A pull merges whatever FETCH_HEAD says, and FETCH_HEAD is written by EVERY fetch in this folder: a second fetch that overlapped the pull's own
rem (the app's look at GitHub, which outlives the app) left two "for merge" lines in it and the pull refused. The merge here names its commit
rem (origin/main) and never reads FETCH_HEAD, and a try that fails (a ref lock held by that other fetch, a network blip) is made once more
rem after 2 seconds. What git said is printed whole, and the failure says that "another update check was running" is a possible reason.
rem
rem The same day the cause turned out to be TWO supervisors on that PC (the guard, and a Git Bash window's start.sh) that both ran their update at the same
rem moment. One update at a time in this folder: .git\sad-update.lock, a directory made with mkdir (atomic: of two scripts only one makes it; update.sh uses the very
rem same one). The second waits for the first (2 s steps, at most SAD_UPDATE_LOCK_WAIT_S seconds, 540 = 9 minutes, below the guard's 10-minute limit for this script)
rem and then finds the build already current. Its "updating from" hash is read AFTER it has the lock. A lock that nobody has written to for 15 minutes is the leftover of an
rem update that was ended (killed, the PC switched off): the update takes about 1 to 3 minutes and the guard ends this script at 10, so 15 is never a live one. No process
rem number is compared: this script and update.sh do not even see the same ones (Git Bash counts its own). The cost of a leftover that is not 15 minutes old yet: a clear
rem refusal after the wait ("try again later"); never a hang and never a half update. When no lock can be made in .git at all, the update goes ahead without one, as before.
setlocal
cd /d "%~dp0"
set LOCK=.git\sad-update.lock
if not defined SAD_UPDATE_LOCK_WAIT_S set SAD_UPDATE_LOCK_WAIT_S=540
set /a LIMIT=%SAD_UPDATE_LOCK_WAIT_S% / 2
set WAITS=0
set GONE=0
set HAVE=
:lock
mkdir %LOCK% 2>nul
if not errorlevel 1 (
  set HAVE=1
  goto locked
)
if not exist %LOCK%\NUL (
  set /a GONE+=1
  if %GONE% geq 3 goto locked
  ping -n 2 127.0.0.1 >nul
  goto lock
)
set /a WAITS+=1
if %WAITS%==1 echo [%date% %time%] another update is running in this folder; waiting for it ^(at most %SAD_UPDATE_LOCK_WAIT_S% seconds^)
set /a CHECK=WAITS %% 10
if %CHECK%==1 (
  powershell -NoProfile -NonInteractive -Command "$i = Get-Item -LiteralPath '%LOCK%' -ErrorAction SilentlyContinue; if ($i -and ((Get-Date) - $i.LastWriteTime).TotalMinutes -gt 15) { exit 1 } else { exit 0 }" >nul 2>nul
  if errorlevel 1 (
    rmdir %LOCK% 2>nul
    echo [%date% %time%] the lock was left by an update that was ended ^(over 15 minutes ago^); letting go of it
    goto lock
  )
)
if %WAITS% gtr %LIMIT% (
  echo The update did not run: another update in this folder has been running for more than %SAD_UPDATE_LOCK_WAIT_S% seconds. This build is unchanged ^(try again later^).
  exit /b 1
)
ping -n 3 127.0.0.1 >nul
goto lock
:locked
for /f %%h in ('git rev-parse HEAD') do set BEFORE=%%h
echo [%date% %time%] updating from %BEFORE%
set TRIES=0
:again
set /a TRIES+=1
git fetch --quiet origin main >.git\sad-update-last.txt 2>&1
if not errorlevel 1 git -c core.fileMode=false merge --ff-only origin/main >>.git\sad-update-last.txt 2>&1
if not errorlevel 1 goto updated
echo git said:
type .git\sad-update-last.txt
if %TRIES% lss 2 (
  echo [%date% %time%] that try failed; trying once more in 2 seconds
  ping -n 3 127.0.0.1 >nul
  goto again
)
echo The update failed: this build is unchanged. Git's reason ^(its own first error line^):
findstr /b /c:"error:" /c:"fatal:" .git\sad-update-last.txt
del .git\sad-update-last.txt 2>nul
if defined HAVE rmdir %LOCK% 2>nul
echo ^(It can also be: no network, not signed in to GitHub, another update check running, or a file in this folder changed by hand. What git said is above.^)
exit /b 1
:updated
type .git\sad-update-last.txt
del .git\sad-update-last.txt 2>nul
git diff --quiet %BEFORE% HEAD -- package-lock.json
if errorlevel 1 call npm ci --omit=dev --no-audit --no-fund
if defined HAVE rmdir %LOCK% 2>nul
for /f %%h in ('git rev-parse --short HEAD') do echo [%date% %time%] now at %%h
exit /b 0
