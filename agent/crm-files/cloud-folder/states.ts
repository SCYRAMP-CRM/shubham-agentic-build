import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// F-420 phase 2: Explorer's CUSTOM status icons on a file of the cloud folder: an orange clock = it waits to go to the CRM (it goes by itself later), a red x = it did not go and will not by
// itself (the plain reason is on the /drive page, never in the icon). Proven on 4 Dec (C:/saw/explorer-icons-20261204, OPUS-RESULT-2.md C13-C20): Windows' StorageProviderItemProperties.SetAsync
// on the placeholder, then the shell's "item changed" signal (provider.ts redraw).
//
// HOW IT IS CALLED, and why: SetAsync is a WinRT call (an async one, on a StorageFile made by another async WinRT call, with an IIterable of WinRT objects). Node cannot call WinRT. The two ways
// were (a) Windows' own signed PowerShell, which has the WinRT projection built in (the way the proof did it), as ONE long-running helper fed one line per change, or (b) WinRT through koffi: COM
// vtables by hand, our own IIterable and completion-handler objects whose callbacks come on Windows' threads (more callbacks into koffi, the very thing the flood rule is about), all inside the
// agent's process, where a mistake is a native fault that ends the agent. (a) is chosen: no program of ours, no certificate, nothing native added to the agent, and a fault in it ends only the
// helper (the agent notices, the icons wait, it is started again). Its cost: about 60-90 MB while it runs, so it runs only while there is something to set and ends after IDLE_MS of nothing.
//
// The helper's rules: Windows' own powershell.exe by its full path; -NoProfile -NonInteractive, the script as -EncodedCommand (nothing of the person's on its command line: the files' paths go
// on its stdin), a small environment (none of the agent's variables: no token, no key), never a window; exactly ONE at a time, and it is only ever ended through its own process object (its
// exact PID), never by name. It ends BY ITSELF when its stdin closes (the agent ending, even hard, closes it: no helper is left behind). A call that takes longer than CALL_MS ends it and is
// failed; it is started again at the next change, at most RESTARTS_MAX times in RESTART_WINDOW_MS (then it rests for that long and the status says why).

export type IconState = 'waiting' | 'failed' | 'ignored'

/** The texts Windows shows with the icon (its tooltip / Status words). No file name or reason in them. */
export const ICON_TEXTS: Record<IconState, string> = {
  waiting: 'Waiting to go to the CRM',
  failed: 'Not sent to the CRM: see the CRM files page',
  // F-430 part B: what the ignore rules keep out (a grey disc with a white bar; never a green tick)
  ignored: 'Ignored: not sent to the CRM',
}

export const CALL_MS = 30_000
export const IDLE_MS = 120_000
export const READY_MS = 30_000
export const RESTARTS_MAX = 5
export const RESTART_WINDOW_MS = 10 * 60_000
/** Windows' custom property id the icon uses (one custom state per file). */
const PROPERTY_ID = 1

/** The icon files shipped with the app (agent/crm-files/cloud-folder/icons): a real path on this PC's disk, as Windows needs ("<file>,0"). */
export function iconFiles(): Record<IconState, string> {
  const at = (n: string) => fileURLToPath(new URL(`./icons/${n}.ico`, import.meta.url))
  return { waiting: at('waiting'), failed: at('failed'), ignored: at('ignored') }
}

/** Windows reads an icon resource as "<path>,<index>": a path with a comma in it cannot be one (then no custom icon is shown; the status still says it all). */
export const iconResource = (file: string): string | null => (file.includes(',') ? null : `${file},0`)

const NL = String.fromCharCode(10)
const BACKSLASH = String.fromCharCode(92)

/** The helper's script (Windows PowerShell 5.1): reads one JSON line per change, answers one JSON line each. */
export const HELPER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]',
  '$null = [Windows.Storage.StorageFolder, Windows.Storage, ContentType = WindowsRuntime]',
  '$null = [Windows.Storage.Provider.StorageProviderItemProperties, Windows.Storage.Provider, ContentType = WindowsRuntime]',
  '$null = [Windows.Storage.Provider.StorageProviderItemProperty, Windows.Storage.Provider, ContentType = WindowsRuntime]',
  '$ext = [System.WindowsRuntimeSystemExtensions].GetMethods()',
  "$asOp = $ext | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1",
  "$asAct = $ext | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1",
  "function Wait-Op($op, [type]$t) { $task = $asOp.MakeGenericMethod($t).Invoke($null, @($op)); if (-not $task.Wait(20000)) { throw 'Windows did not answer in time' }; $task.Result }",
  "function Wait-Act($op) { $task = $asAct.Invoke($null, @($op)); if (-not $task.Wait(20000)) { throw 'Windows did not answer in time' } }",
  "function Say($o) { [Console]::Out.WriteLine((ConvertTo-Json -Compress $o)); [Console]::Out.Flush() }",
  'Say @{ ready = $true; pid = $PID }',
  'while ($true) {',
  '  $line = [Console]::In.ReadLine()',
  '  if ($null -eq $line) { break }',
  '  $seq = 0',
  '  try {',
  '    $m = ConvertFrom-Json $line',
  '    $seq = [int]$m.seq',
  // F-430 part B: a folder (one the ignore rules keep out) is a StorageFolder: StorageFile refuses it (0x80070057, seen live 5 Dec)
  '    if ([System.IO.Directory]::Exists([string]$m.path)) { $f = Wait-Op ([Windows.Storage.StorageFolder]::GetFolderFromPathAsync([string]$m.path)) ([Windows.Storage.StorageFolder]) }',
  '    else { $f = Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync([string]$m.path)) ([Windows.Storage.StorageFile]) }',
  "    $list = New-Object 'System.Collections.Generic.List[Windows.Storage.Provider.StorageProviderItemProperty]'",
  "    if ($m.op -eq 'set') {",
  '      $p = New-Object Windows.Storage.Provider.StorageProviderItemProperty',
  '      $p.Id = [int]$m.id; $p.Value = [string]$m.text; $p.IconResource = [string]$m.icon',
  '      $list.Add($p)',
  '    }',
  '    Wait-Act ([Windows.Storage.Provider.StorageProviderItemProperties]::SetAsync($f, $list))',
  '    Say @{ seq = $seq; ok = $true }',
  '  } catch {',
  '    $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }',
  "    Say @{ seq = $seq; ok = $false; error = ('{0} (0x{1:x8})' -f $e.Message, $e.HResult) }",
  '  }',
  '}',
].join(NL)

/** JSON with every character outside printable ASCII written as a \u escape: the helper's stdin is read in the console's code page, so only ASCII crosses it. */
export function asciiJson(v: unknown): string {
  const s = JSON.stringify(v)
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    out += c >= 32 && c < 127 ? s[i] : `${BACKSLASH}u${c.toString(16).padStart(4, '0')}`
  }
  return out
}

/** The helper's environment: Windows' own variables only (never the agent's: no token, no key). */
export function helperEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const root = env.SystemRoot ?? env.windir ?? 'C:\\Windows'
  const keep = ['SystemRoot', 'windir', 'SystemDrive', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']
  const out: NodeJS.ProcessEnv = {}
  for (const k of keep) if (env[k]) out[k] = env[k]
  out.PATH = [path.win32.join(root, 'System32'), root, path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0')].join(';')
  return out
}

export const powershellPath = (env: NodeJS.ProcessEnv = process.env) => path.win32.join(env.SystemRoot ?? env.windir ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

export interface IconChange {
  /** The file's full path. */
  path: string
  /** null: the custom icon goes. */
  state: IconState | null
}

export interface StatusIcons {
  /** Sets or clears these files' custom icons, one by one; per file whether it took. Never throws. */
  apply(changes: IconChange[]): Promise<{ path: string; ok: boolean; error?: string }[]>
  status(): { available: boolean; running: boolean; pid: number | null; restarts: number; reason: string | null }
  /** Ends the helper (through its own process object) and takes nothing new. */
  close(): Promise<void>
}

export interface StatusIconsOptions {
  /** Tests: a pretend spawn. */
  spawn?: (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; windowsHide: boolean; stdio: ['pipe', 'pipe', 'pipe'] }) => ChildProcessWithoutNullStreams
  env?: NodeJS.ProcessEnv
  icons?: Record<IconState, string>
  callMs?: number
  idleMs?: number
  readyMs?: number
  now?: () => number
  log?: { info(m: string): void; warn(m: string): void }
}

export function createStatusIcons(o: StatusIconsOptions = {}): StatusIcons {
  const spawn = o.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts) as ChildProcessWithoutNullStreams)
  const env = o.env ?? process.env
  const files = o.icons ?? iconFiles()
  const callMs = o.callMs ?? CALL_MS
  const idleMs = o.idleMs ?? IDLE_MS
  const readyMs = o.readyMs ?? READY_MS
  const now = o.now ?? Date.now
  let child: ChildProcessWithoutNullStreams | null = null
  let ready: Promise<void> | null = null
  let seq = 0
  const waiting = new Map<number, { resolve(v: { ok: boolean; error?: string }): void; timer: ReturnType<typeof setTimeout> }>()
  const starts: number[] = []
  let restarts = 0
  let reason: string | null = null
  let closed = false
  let idle: ReturnType<typeof setTimeout> | null = null
  let queue: Promise<unknown> = Promise.resolve()

  const fail = (why: string) => {
    for (const w of waiting.values()) {
      clearTimeout(w.timer)
      w.resolve({ ok: false, error: why })
    }
    waiting.clear()
  }

  /** Ends THIS helper through its own process object (its exact PID), never by name. */
  const end = (c: ChildProcessWithoutNullStreams | null) => {
    if (!c) return
    try {
      c.stdin.end()
    } catch {
      // already closed
    }
    if (c.exitCode === null && c.signalCode === null) {
      const t = setTimeout(() => {
        if (c.exitCode === null && c.signalCode === null) c.kill()
      }, 5_000)
      t.unref?.()
      c.once('exit', () => clearTimeout(t))
    }
  }

  function start(): Promise<void> {
    if (ready) return ready
    const t = now()
    while (starts.length && t - starts[0] > RESTART_WINDOW_MS) starts.shift()
    if (starts.length >= RESTARTS_MAX) {
      reason = 'Windows\' status icons helper stopped too often; it rests for a while (the status on the page is still right).'
      return Promise.reject(new Error(reason))
    }
    starts.push(t)
    const c = spawn(powershellPath(env), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(HELPER_SCRIPT, 'utf16le').toString('base64')], {
      env: helperEnv(env),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    child = c
    let buf = ''
    ready = new Promise<void>((resolve, reject) => {
      const t0 = setTimeout(() => {
        reject(new Error('Windows\' status icons helper did not start in time.'))
        if (child === c) {
          child = null
          ready = null
        }
        c.kill()
      }, readyMs)
      t0.unref?.()
      c.stdout.setEncoding('utf8')
      c.stdout.on('data', (d: string) => {
        buf += d
        let at: number
        while ((at = buf.indexOf(NL)) >= 0) {
          const line = buf.slice(0, at).trim()
          buf = buf.slice(at + 1)
          if (!line) continue
          let m: { ready?: boolean; seq?: number; ok?: boolean; error?: string }
          try {
            m = JSON.parse(line) as typeof m
          } catch {
            continue
          }
          if (m.ready) {
            clearTimeout(t0)
            reason = null
            resolve()
            continue
          }
          const w = typeof m.seq === 'number' ? waiting.get(m.seq) : undefined
          if (!w) continue
          waiting.delete(m.seq!)
          clearTimeout(w.timer)
          w.resolve(m.ok ? { ok: true } : { ok: false, error: String(m.error ?? 'Windows refused it.').slice(0, 200) })
        }
      })
      // what PowerShell says on stderr is only drained (it can hold a path)
      c.stderr.on('data', () => undefined)
      c.on('error', e => {
        clearTimeout(t0)
        reason = `Windows' status icons helper could not run (${e.message}).`
        reject(e)
      })
      c.on('exit', code => {
        clearTimeout(t0)
        if (child === c) {
          child = null
          ready = null
          if (!closed && code !== 0) {
            restarts++
            o.log?.warn(`cloud folder: the status icons helper ended (code ${code}); it is started again at the next change`)
          }
        }
        fail('Windows\' status icons helper ended.')
        reject(new Error('Windows\' status icons helper ended before it was ready.'))
      })
      c.stdin.on('error', () => undefined)
    })
    ready.catch(() => undefined)
    return ready
  }

  function call(m: { op: 'set' | 'clear'; path: string; text?: string; icon?: string; id?: number }): Promise<{ ok: boolean; error?: string }> {
    const c = child
    if (!c) return Promise.resolve({ ok: false, error: 'not running' })
    const s = ++seq
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        waiting.delete(s)
        resolve({ ok: false, error: 'Windows did not answer in time.' })
        // a helper that does not answer is ended (its exact process) and started again at the next change
        if (child === c) {
          child = null
          ready = null
          restarts++
        }
        c.kill()
      }, callMs)
      timer.unref?.()
      waiting.set(s, { resolve, timer })
      try {
        c.stdin.write(`${asciiJson({ seq: s, ...m })}${NL}`)
      } catch {
        clearTimeout(timer)
        waiting.delete(s)
        resolve({ ok: false, error: 'Windows\' status icons helper is not there.' })
      }
    })
  }

  const rest = () => {
    if (idle) clearTimeout(idle)
    idle = setTimeout(() => {
      idle = null
      if (waiting.size === 0) {
        const c = child
        child = null
        ready = null
        end(c)
      }
    }, idleMs)
    idle.unref?.()
  }

  return {
    apply(changes) {
      const run = queue.then(async () => {
        const out: { path: string; ok: boolean; error?: string }[] = []
        if (closed || changes.length === 0) return changes.map(c => ({ path: c.path, ok: false, error: 'closed' }))
        try {
          await start()
        } catch (e) {
          return changes.map(c => ({ path: c.path, ok: false, error: e instanceof Error ? e.message : String(e) }))
        }
        for (const ch of changes) {
          const icon = ch.state ? iconResource(files[ch.state]) : null
          if (ch.state && !icon) {
            out.push({ path: ch.path, ok: false, error: 'The app\'s icon file has a comma in its path; Windows cannot use it.' })
            continue
          }
          if (!child) await start().catch(() => undefined)
          const r = ch.state ? await call({ op: 'set', path: ch.path, id: PROPERTY_ID, text: ICON_TEXTS[ch.state], icon: icon! }) : await call({ op: 'clear', path: ch.path })
          out.push({ path: ch.path, ...r })
        }
        rest()
        return out
      })
      queue = run.catch(() => undefined)
      return run
    },
    status: () => ({ available: reason === null, running: child !== null, pid: child?.pid ?? null, restarts, reason }),
    async close() {
      closed = true
      if (idle) clearTimeout(idle)
      idle = null
      const c = child
      child = null
      ready = null
      fail('closed')
      if (c && c.exitCode === null && c.signalCode === null) {
        const gone = new Promise<void>(r => c.once('exit', () => r()))
        end(c)
        await Promise.race([gone, new Promise(r => setTimeout(r, 6_000).unref?.())])
      }
    },
  }
}
