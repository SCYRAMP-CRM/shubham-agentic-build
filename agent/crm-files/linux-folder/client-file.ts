import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { clientScriptFor } from './fuse-client-script.ts'

// F-436 (Linux CRM Files folder): the client program the Thunar / GNOME Files items run (fuse-client-script.ts) is a FILE in the app's own state folder, written at EVERY start of the FUSE folder (the Lead's word,
// 6 Dec: choice 3), once the control socket is listening: its text names the socket, which is fixed per mount point, so a start only rewrites it when its text differs. It does nothing by itself: without the
// right-click items nobody runs it. Written whole to a side file and renamed (a program started by a menu item at that moment never reads half a file); mode 0600; inside the app's own folder, nowhere else.

export interface ClientFileDeps {
  /** The file's text, or null when there is no such file. */
  read(file: string): Promise<string | null>
  /** Writes the file whole (made with its folder if missing). */
  write(file: string, text: string): Promise<void>
}

/** The file calls the real deps make (tests give stand-ins to make one of them fail). */
export interface ClientFileIo {
  readFile: typeof readFile
  writeFile: typeof writeFile
  mkdir: typeof mkdir
  rename: typeof rename
  rm: typeof rm
}

export function createClientFileDeps(io: ClientFileIo = { readFile, writeFile, mkdir, rename, rm }): ClientFileDeps {
  return {
    async read(file) {
      try {
        return await io.readFile(file, 'utf8')
      } catch (e) {
        if ((e as { code?: string }).code === 'ENOENT') return null
        throw e
      }
    },
    async write(file, text) {
      await io.mkdir(path.dirname(file), { recursive: true })
      const side = `${file}.tmp-${process.pid}`
      try {
        await io.writeFile(side, text, { mode: 0o600 })
        await io.rename(side, file)
      } catch (e) {
        await io.rm(side, { force: true }).catch(() => undefined)
        throw e
      }
    },
  }
}

export const realClientFileDeps: ClientFileDeps = createClientFileDeps()

/** Makes sure `file` holds the client program for this socket. 'unchanged' when it already does; the person's items never see a half-written file. */
export async function ensureClientFile(file: string, socketPath: string, deps: ClientFileDeps = realClientFileDeps): Promise<'written' | 'unchanged'> {
  const text = clientScriptFor(socketPath)
  if ((await deps.read(file)) === text) return 'unchanged'
  await deps.write(file, text)
  return 'written'
}
