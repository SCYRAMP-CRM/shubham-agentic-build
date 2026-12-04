import { CRM_AGENT_DRIVE_LABEL, CRM_DRIVE_BRAND, CRM_DRIVE_LABEL_MAX } from '../../shared/crm-files.ts'
import { kindOfRoot } from '../build.ts'

// F-421 (5 Dec 2026): the name the CRM drive carries in the file manager. Shubham: "can you give the drive names, such as Shubham Agentic Build or Shubham Agentic Dev ... I want to know the source of the
// drive from the name itself. The drive letters can be anything", and "the agent can create however many drives he wants to test but it should be labeled agent drive".
//   a TEST, RIG or SCRATCH mount ........ "agent drive", always (never the real name);
//   the real app's drive ................ "Shubham Agentic Build" (a folder that holds a RELEASE.json: the published build) or "Shubham Agentic Dev" (none: Dev, also dev:try);
//   a third copy that names itself ...... "Shubham Agentic <SAD_INSTANCE>" (an optional environment variable; nothing else on a PC tells two builds apart, and SAD_HOME is set by some installs for the only instance).
// Build or Dev is the app's own rule (build.ts readRelease: the same one createBuild uses), not a second notion. The label is at most CRM_DRIVE_LABEL_MAX characters.

export type DriveLabelMode = 'real' | 'test'

export interface DriveLabelOptions {
  /** 'test' = a test, rig or scratch mount: always "agent drive". Left out: a test run (node's test runner sets NODE_TEST_CONTEXT) is a test, anything else is the real drive. */
  mode?: DriveLabelMode
  /** The folder the app runs from (a build has RELEASE.json there, Dev has none). Needed for a real label. */
  root?: string
  env?: NodeJS.ProcessEnv
}

const REAL_LOOKING = /^\s*(shubham agentic|crm files)/i

/** Letters, digits, space, dash, underscore and dot; one space between words; nothing else (a label is shown as it is). */
function clean(text: string): string {
  return text.replace(/[^A-Za-z0-9 ._-]/g, ' ').replace(/\s+/g, ' ').trim()
}

/** The name of the drive for this mount. A rig can set SAD_DRIVE_LABEL to say it is one (its own words, but never a real-looking name: that falls back to "agent drive"). */
export function driveLabel(o: DriveLabelOptions = {}): string {
  const env = o.env ?? process.env
  if (o.mode === 'test') return CRM_AGENT_DRIVE_LABEL
  const rig = clean(env.SAD_DRIVE_LABEL ?? '')
  if (o.mode !== 'real' && rig) return REAL_LOOKING.test(rig) ? CRM_AGENT_DRIVE_LABEL : rig.slice(0, CRM_DRIVE_LABEL_MAX)
  if (o.mode !== 'real' && env.NODE_TEST_CONTEXT) return CRM_AGENT_DRIVE_LABEL
  const kind = o.root ? kindOfRoot(o.root) : 'dev'
  const named = clean(env.SAD_INSTANCE ?? '')
  const instance = named || (kind === 'build' ? 'Build' : 'Dev')
  return `${CRM_DRIVE_BRAND} ${instance}`.slice(0, CRM_DRIVE_LABEL_MAX).trimEnd()
}
