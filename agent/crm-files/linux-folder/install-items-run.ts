import { access, chmod, constants, lstat, mkdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { statePaths, stateRoot } from '../../config.ts'
import { EMBLEM_ICON_NAMES, emblemFileName, emblemIconsDir } from './emblem-icons.ts'
import { clientScriptPath } from './fuse-client-script.ts'
import { NAUTILUS_SCRIPT_NAMES, planHasRefusal, planHasWork, planInstall, planRemove, renderPlan, scriptsDir, type ExistingItems, type ItemsEnv, type Plan } from './install-items.ts'
import { ucaPath } from './thunar-actions.ts'

// F-436 (Linux CRM Files folder): the PERSON-RUN command for the right-click items (the Lead's word, 6 Dec: it PRINTS the plan and writes only with --yes):
//     node agent/crm-files/linux-folder/install-items-run.ts install [--yes] [--node /path/to/node]
//     node agent/crm-files/linux-folder/install-items-run.ts remove  [--yes]
// Nothing in the app starts it. It reads the files, asks which programs exist, prints install-items.ts's plan, and only with --yes applies it: a file at a time, a copy of the person's Thunar file kept first,
// each file written whole to a side file and renamed. A refused item (a file that is not ours, a damaged, unreadable or read-only file) is said and left alone; the other items still go ahead; the exit code is 1 then.
// A path that is a LINK (dotfile managers such as stow, chezmoi, yadm) keeps being a link: the side file is made beside the file the link points to and renamed onto THAT, and the printout says so (Agent 14's I1).

export interface ItemsIo {
  /** The file's text, or null when there is no such file. */
  readText(file: string): Promise<string | null>
  exists(file: string): Promise<boolean>
  /** The permission bits of an existing file (mode & 0o777), or null when there is no such file: a file of the person's own that is rewritten keeps them. */
  modeOf(file: string): Promise<number | null>
  /** When `file` is a link: where it points (the real path), and whether that exists; null when it is not a link. */
  linkTarget(file: string): Promise<{ to: string; broken: boolean } | null>
  /** Is there an executable FILE at this path. */
  isExecutableFile(file: string): Promise<boolean>
  /** Is there an executable file with this name in one of the folders of the PATH text. */
  executableOnPath(name: string, pathVar: string | undefined): Promise<boolean>
  mkdirp(dir: string): Promise<void>
  /** Writes the file whole (a side file, then a rename, onto the file a link points to when the path is a link) with this mode, whatever the umask. */
  writeText(file: string, text: string, mode: number): Promise<void>
  unlink(file: string): Promise<void>
}

const codeOf = (e: unknown): string | undefined => (e as { code?: string }).code

/** The file calls the real ItemsIo makes (tests give stand-ins: a link can then be tested on any PC, also one that cannot make a link). */
export interface FsCalls {
  readFile(file: string, encoding: 'utf8'): Promise<string>
  access(file: string, mode?: number): Promise<void>
  stat(file: string): Promise<{ mode: number; isFile(): boolean }>
  lstat(file: string): Promise<{ isSymbolicLink(): boolean }>
  realpath(file: string): Promise<string>
  readlink(file: string): Promise<string>
  mkdir(dir: string, options: { recursive: true }): Promise<unknown>
  writeFile(file: string, text: string, options: { mode: number }): Promise<void>
  chmod(file: string, mode: number): Promise<void>
  rename(from: string, to: string): Promise<void>
  rm(file: string, options: { force: true }): Promise<void>
}

const nodeFs = { readFile, access, stat, lstat, realpath, readlink, mkdir, writeFile, chmod, rename, rm } as unknown as FsCalls

export function createItemsIo(fs: FsCalls = nodeFs): ItemsIo {
  const io: ItemsIo = {
    async readText(file) {
      try {
        return await fs.readFile(file, 'utf8')
      } catch (e) {
        if (codeOf(e) === 'ENOENT') return null
        throw e
      }
    },
    async exists(file) {
      try {
        await fs.access(file)
        return true
      } catch {
        return false
      }
    },
    async modeOf(file) {
      try {
        return (await fs.stat(file)).mode & 0o777
      } catch (e) {
        if (codeOf(e) === 'ENOENT') return null
        throw e
      }
    },
    async linkTarget(file) {
      let l
      try {
        l = await fs.lstat(file)
      } catch (e) {
        if (codeOf(e) === 'ENOENT') return null
        throw e
      }
      if (!l.isSymbolicLink()) return null
      try {
        return { to: await fs.realpath(file), broken: false }
      } catch {
        return { to: await fs.readlink(file).catch(() => '?'), broken: true }
      }
    },
    async isExecutableFile(file) {
      try {
        if (!(await fs.stat(file)).isFile()) return false
        await fs.access(file, constants.X_OK)
        return true
      } catch {
        return false
      }
    },
    async executableOnPath(name, pathVar) {
      for (const dir of (pathVar ?? '').split(':')) {
        if (!dir) continue
        if (await io.isExecutableFile(path.posix.join(dir, name))) return true
      }
      return false
    },
    async mkdirp(dir) {
      await fs.mkdir(dir, { recursive: true })
    },
    async writeText(file, text, mode) {
      // a link is followed: the file it points to is the one replaced, and the link stays (a link that points nowhere is not written through)
      const link = await io.linkTarget(file)
      if (link?.broken) throw new Error(`${file} is a link to something that does not exist (${link.to}): left alone`)
      const target = link ? link.to : file
      const side = `${target}.tmp-${process.pid}`
      try {
        await fs.writeFile(side, text, { mode })
        // the umask must not decide the bits (it would turn 664 into 644 and 755 into 700 under a strict one)
        await fs.chmod(side, mode)
        await fs.rename(side, target)
      } catch (e) {
        await fs.rm(side, { force: true }).catch(() => undefined)
        throw e
      }
    },
    async unlink(file) {
      await fs.rm(file, { force: true })
    },
  }
  return io
}

export const realItemsIo: ItemsIo = createItemsIo()

export interface ApplyResult {
  path: string
  action: string
  ok: boolean
  error?: string
}

/** Applies the plan: every item that creates, changes or removes a file. A failing item is a result, never a throw, and the others go on. */
export async function applyPlan(plan: Plan, io: ItemsIo): Promise<ApplyResult[]> {
  const results: ApplyResult[] = []
  for (const i of plan.items) {
    if (i.action !== 'create' && i.action !== 'update' && i.action !== 'remove') continue
    try {
      // the person's own text (or an older or edited script of ours) is copied first, once: an earlier copy is never overwritten
      if (i.backupPath !== undefined && i.backupText !== undefined && !(await io.exists(i.backupPath))) await io.writeText(i.backupPath, i.backupText, 0o600)
      if (i.action === 'remove') {
        await io.unlink(i.path)
      } else {
        if (i.makesFolder) await io.mkdirp(i.makesFolder)
        // a mode the plan names (a script is 755) wins; a file of the person's own (Thunar's uca.xml) that is rewritten keeps the permission bits it had (Z800 Dev's note, 6 Dec: 664 became 644)
        await io.writeText(i.path, i.content ?? '', i.mode ?? (await io.modeOf(i.path)) ?? 0o644)
      }
      results.push({ path: i.path, action: i.action, ok: true })
    } catch (e) {
      results.push({ path: i.path, action: i.action, ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  }
  return results
}

export const USAGE = [
  'CRM Files right-click items for Thunar and GNOME Files (nothing is written unless you add --yes):',
  '  install [--yes] [--node /absolute/path/to/node]   add our two items to each file manager that is installed',
  '  remove  [--yes]                                   take our items away again (only ours)',
].join('\n')

export interface RunDeps {
  env: NodeJS.ProcessEnv
  home: string
  /** The node program that runs this command (the items use it unless --node says another). */
  execPath: string
  /** The app's state folder (…/agent/agentic): the client program is crm-files-client.mjs in it. */
  stateDir: string
  io: ItemsIo
  out: (text: string) => void
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** The path of one installed VERSION of node (nvm, fnm, volta, a versions folder): it stops existing at the next node upgrade. */
export const VERSIONED_NODE = /\/\.nvm\/|\/\.fnm\/|\/\.volta\/|\/versions\//

/** The whole command. Exit codes: 0 done or nothing to do; 1 something was refused or failed; 2 a wrong command line. */
export async function runItems(argv: string[], d: RunDeps): Promise<number> {
  const [verb, ...rest] = argv
  if (verb !== 'install' && verb !== 'remove') {
    d.out(`${USAGE}\n`)
    return 2
  }
  let yes = false
  let node = d.execPath
  for (let n = 0; n < rest.length; n++) {
    if (rest[n] === '--yes') yes = true
    else if (rest[n] === '--node' && verb === 'install' && n + 1 < rest.length) node = rest[++n]
    else {
      d.out(`unknown or incomplete option: ${rest[n]}\n${USAGE}\n`)
      return 2
    }
  }
  const env: ItemsEnv = { home: d.home, xdgConfigHome: d.env.XDG_CONFIG_HOME, xdgDataHome: d.env.XDG_DATA_HOME, node, clientFile: clientScriptPath(d.stateDir) }
  const dir = scriptsDir(env)
  const ucaFile = ucaPath({ XDG_CONFIG_HOME: env.xdgConfigHome }, env.home)
  // I4: a file that cannot be read (no permission, a folder in its place) is a REFUSED item with words, never a stack trace
  const problems: Record<string, string> = {}
  const read = async (file: string): Promise<string | null> => {
    try {
      return await d.io.readText(file)
    } catch (e) {
      problems[file] = `it could not be read (${messageOf(e)}): left alone`
      return null
    }
  }
  const existing: ExistingItems = { uca: await read(ucaFile), scripts: {}, clientFile: await d.io.exists(env.clientFile), problems }
  for (const name of Object.values(NAUTILUS_SCRIPT_NAMES)) existing.scripts[name] = await read(`${dir}/${name}`)
  const iconDir = emblemIconsDir(env)
  existing.icons = {}
  for (const name of EMBLEM_ICON_NAMES) existing.icons[emblemFileName(name)] = await read(`${iconDir}/${emblemFileName(name)}`)
  const found = { thunar: await d.io.executableOnPath('thunar', d.env.PATH), nautilus: await d.io.executableOnPath('nautilus', d.env.PATH) }
  let plan: Plan
  try {
    plan = verb === 'install' ? planInstall(env, found, existing) : planRemove(env, found, existing)
  } catch (e) {
    d.out(`${messageOf(e)}\n`)
    return 2
  }
  for (const i of plan.items) {
    if (i.action === 'skip') continue
    // I1: a link is followed, the printout says so; one that points nowhere is refused
    const link = await d.io.linkTarget(i.path).catch(() => null)
    if (link) {
      i.linkTo = link.to
      if (link.broken && (i.action === 'create' || i.action === 'update')) {
        i.action = 'refuse'
        i.note = `it is a link to something that does not exist (${link.to}): left alone`
        delete i.content
        delete i.backupPath
        delete i.backupText
      }
    }
    // I6: a file its owner cannot write (mode 444) is not silently replaced
    if (i.action === 'update' || i.action === 'remove') {
      const mode = await d.io.modeOf(i.path).catch(() => null)
      if (mode !== null && (mode & 0o200) === 0) {
        i.action = 'refuse'
        i.note = `it is read-only (mode ${mode.toString(8)}): left alone; make it writable first if you want the items`
        delete i.content
        delete i.backupPath
        delete i.backupText
      }
    }
    // I2: say whether the copy is new or an earlier one stays
    if (i.backupPath !== undefined) i.backupKept = await d.io.exists(i.backupPath)
  }
  if (verb === 'install') {
    // I7: the node the items run is printed; a path that is not an executable file, or that belongs to one version of node, is warned about
    plan.notes.push(`The items run the client with this node: ${node}`)
    if (!(await d.io.isExecutableFile(node))) plan.notes.push(`WARNING: ${node} is not an executable file on this PC: the items will not run until it is (use --node /absolute/path/to/node).`)
    else if (VERSIONED_NODE.test(node)) plan.notes.push('This is the path of one installed VERSION of node: after a node upgrade the items stop working; run this command again then, or use --node with a path that does not change.')
  }
  const apply = yes && planHasWork(plan)
  const results = apply ? await applyPlan(plan, d.io) : []
  d.out(renderPlan(plan, apply ? true : planHasWork(plan) ? false : 'none'))
  for (const r of results) d.out(r.ok ? `done: ${r.action} ${r.path}\n` : `FAILED: ${r.action} ${r.path}: ${r.error}\n`)
  if (apply) {
    // what the person must do next, per kind of file that was really written or removed (the icons bench, 6 Dec: GNOME Files needs no restart for scripts; Thunar was never tried and reads its actions only when it starts)
    const done = new Set(results.filter(r => r.ok).map(r => r.path))
    const did = (what: 'thunar' | 'nautilus' | 'icons'): boolean => plan.items.some(i => i.what === what && done.has(i.path))
    const removing = plan.verb === 'remove'
    if (did('thunar')) d.out('Done: Thunar reads its actions only when it starts: quit it once (thunar -q) and open it again.\n')
    if (did('nautilus')) d.out(`Done: GNOME Files needs no restart for the scripts: they ${removing ? 'are gone' : 'show'} at the next right-click on a file${removing ? '' : ', under Scripts'}.\n`)
    if (did('icons')) d.out(removing ? 'Done: marks already drawn stay in an open folder until you press F5 or leave it and come back.\n' : 'Done: a folder that is already open shows a changed mark after F5, or after you leave it and come back.\n')
  }
  return planHasRefusal(plan) || results.some(r => !r.ok) ? 1 : 0
}

if (import.meta.main) {
  const code = await runItems(process.argv.slice(2), {
    env: process.env,
    home: os.homedir(),
    execPath: process.execPath,
    stateDir: path.join(statePaths(stateRoot(process.env)).agent, 'agentic'),
    io: realItemsIo,
    out: text => void process.stdout.write(text),
  })
  process.exit(code)
}
