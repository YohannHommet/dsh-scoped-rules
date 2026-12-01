/**
 * Rule discovery, matching and rendering for the scoped-rules plugin.
 * Pure of DSH: only node built-ins, so it is tested without a running Harness.
 *
 * A rules root is `<dir>/<rulesDir>` (`.agents/rules` by default) for the user's home, for
 * every ancestor of the directory the agent works in, and for every directory between that
 * directory and a file the agent touched. A rule is a Markdown file under a root. Without
 * `paths:` frontmatter it always applies; with it, it applies once a touched file matches one
 * of its globs, relative to the directory that owns the root.
 */
import { createHash } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path'

export const DEFAULTS = Object.freeze({
  rulesDir: '.agents/rules',
  maxBytes: 32768, // one injected message
  maxFileBytes: 16384, // one rule file
  exclude: Object.freeze([]), // globs relative to a rules root, e.g. "common/**"
  // Load the rules roots above a touched file that lies outside the working directory.
  // Off by default: reading one file of a cloned repository must not inject its rules.
  outsideWorkspace: false,
})

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/
const CLOSING_TAG = /<\/system-reminder>/gi

/** Directories from the filesystem root down to `dir`, broadest first. */
export function ancestorsOf(dir) {
  const chain = []
  for (let current = resolve(dir); ; current = dirname(current)) {
    chain.unshift(current)
    if (dirname(current) === current) return chain
  }
}

/** Whether `path` is `dir` itself or lies under it. */
export function isWithin(dir, path) {
  const fromDir = relative(dir, path)
  return fromDir === '' || (!fromDir.startsWith('..') && !isAbsolute(fromDir))
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
}

/**
 * Directories whose rules root governs the work, broadest first: the home directory, every
 * ancestor of `cwd`, and the directories between `cwd` and each touched file. A touched file
 * outside `cwd` adds its own ancestors only with `outsideWorkspace`.
 */
export function ownersFor(cwd, files, { home = homedir(), outsideWorkspace = DEFAULTS.outsideWorkspace } = {}) {
  const owners = new Set([home, ...ancestorsOf(cwd)])
  for (const file of files) {
    const chain = ancestorsOf(dirname(file))
    for (const dir of chain) if (outsideWorkspace || isWithin(cwd, dir)) owners.add(dir)
  }
  return [...owners]
}

/**
 * Rules roots that exist among `owners`, broadest first, the home root before all others.
 * @returns {Promise<{root: string, owner: string}[]>}
 */
export async function rulesRootsFor(owners, { home = homedir(), rulesDir = DEFAULTS.rulesDir, onError = () => {} } = {}) {
  const roots = []
  for (const owner of new Set(owners)) {
    const root = join(owner, rulesDir)
    try {
      if (await isDirectory(root)) roots.push({ root, owner })
    } catch (error) {
      onError(root, error)
    }
  }
  return roots.sort((a, b) => (a.owner === home ? -1 : b.owner === home ? 1 : a.owner.length - b.owner.length))
}

function unquote(value) {
  return value.trim().replace(/^(['"])(.*)\1$/, '$2')
}

/** Read `paths:` (or `globs:`) from frontmatter: a YAML list, an inline list or one string. */
export function parseRule(text) {
  const match = FRONTMATTER.exec(text)
  if (match === null) return { paths: null, body: text.trim() }
  const body = text.slice(match[0].length).trim()
  const lines = match[1].split(/\r?\n/)
  const start = lines.findIndex((line) => /^(paths|globs)\s*:/.test(line))
  if (start === -1) return { paths: null, body }
  const inline = lines[start].replace(/^(paths|globs)\s*:/, '').trim()
  let values
  if (inline.startsWith('[')) values = inline.replace(/^\[|\]$/g, '').split(',')
  else if (inline.length > 0) values = inline.split(',')
  else {
    values = []
    for (const line of lines.slice(start + 1)) {
      const item = /^\s*-\s+(.*)$/.exec(line)
      if (item === null) break
      values.push(item[1])
    }
  }
  const paths = values.map(unquote).filter((value) => value.length > 0)
  return { paths: paths.length > 0 ? paths : null, body }
}

/**
 * Markdown files under `root`, sorted. Symbolic links to files and directories are followed,
 * each real directory is walked once, and names starting with `.` or `_` are skipped
 * (`_drafts/`, `.git/` and the like are never rules).
 */
async function ruleFiles(root, onError) {
  const files = []
  const walked = new Set()
  async function walk(dir) {
    let entries
    try {
      const real = await realpath(dir)
      if (walked.has(real)) return
      walked.add(real)
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      onError(dir, error)
      return
    }
    for (const entry of entries) {
      if (/^[._]/.test(entry.name)) continue
      const path = join(dir, entry.name)
      let kind = entry
      if (entry.isSymbolicLink()) {
        try {
          kind = await stat(path)
        } catch (error) {
          onError(path, error)
          continue
        }
      }
      if (kind.isDirectory()) await walk(path)
      else if (kind.isFile() && entry.name.endsWith('.md')) files.push(path)
    }
  }
  await walk(root)
  return files.sort()
}

/**
 * Every rule of one root, in path order. A file over `maxFileBytes` keeps `tooLarge` and no
 * body. A file that cannot be read is reported to `onError` and skipped; the others still load.
 * `cache` (a Map) keeps parsed rules between calls, keyed by path and checked against size and
 * modification times, so an unchanged file is not read again.
 */
export async function loadRules({ root, owner }, {
  maxFileBytes = DEFAULTS.maxFileBytes,
  exclude = DEFAULTS.exclude,
  cache,
  onError = () => {},
} = {}) {
  const rules = []
  for (const file of await ruleFiles(root, onError)) {
    const inRoot = relative(root, file).split(sep).join('/')
    if (exclude.some((pattern) => matchesGlob(inRoot, pattern))) continue
    try {
      const { size, mtimeMs, ctimeMs } = await stat(file)
      const version = `${size}:${mtimeMs}:${ctimeMs}:${maxFileBytes}`
      const cached = cache?.get(file)
      let parsed
      if (cached !== undefined && cached.version === version) parsed = cached.parsed
      else if (size > maxFileBytes) parsed = { paths: null, body: '', digest: `too-large:${size}`, tooLarge: true }
      else {
        const text = await readFile(file, 'utf8')
        const digest = createHash('sha1').update(text).digest('hex')
        parsed = { ...parseRule(text), digest, tooLarge: false }
      }
      cache?.set(file, { version, parsed })
      if (!parsed.tooLarge && parsed.body.length === 0) continue
      rules.push({ file, owner, ...parsed })
    } catch (error) {
      onError(file, error)
    }
  }
  return rules
}

/** Whether a scoped rule matches a touched file, relative to the directory owning its root. */
export function ruleMatches(rule, file) {
  if (rule.paths === null) return true
  if (!isWithin(rule.owner, file)) return false
  const candidate = relative(rule.owner, file).split(sep).join('/')
  return rule.paths.some((pattern) => matchesGlob(candidate, pattern))
}

/**
 * Rules that apply now: always-on rules of every governing root, plus scoped rules matched by
 * a touched file. Broadest root first.
 * @param {{cwd: string, touched?: string[], home?: string, config?: object, cache?: Map, onError?: Function}} input
 */
export async function selectRules({ cwd, touched = [], home = homedir(), config = {}, cache, onError = () => {} }) {
  const options = { ...DEFAULTS, ...config }
  const files = touched.map((path) => resolve(cwd, path))
  const owners = ownersFor(cwd, files, { home, outsideWorkspace: options.outsideWorkspace })
  const roots = await rulesRootsFor(owners, { home, rulesDir: options.rulesDir, onError })
  const selected = []
  for (const root of roots) {
    for (const rule of await loadRules(root, { ...options, cache, onError })) {
      if (rule.paths === null || files.some((file) => ruleMatches(rule, file))) selected.push(rule)
    }
  }
  return selected
}

function displayPath(file, home) {
  return isWithin(home, file) ? `~/${relative(home, file).split(sep).join('/')}` : file
}

/**
 * Render the rules not yet visible in the session as one model-facing reminder.
 * @param rules - output of {@link selectRules}.
 * @param loaded - Map of rule file → digest already visible in the session.
 * @returns `undefined` when nothing is new; else the text and the rules it carries.
 */
export function renderRules(rules, loaded, { maxBytes = DEFAULTS.maxBytes, home = homedir() } = {}) {
  const sections = []
  const included = []
  const skipped = []
  let bytes = 0
  for (const rule of rules) {
    if (loaded.get(rule.file) === rule.digest) continue
    const label = displayPath(rule.file, home)
    if (rule.tooLarge) {
      skipped.push(`${label} (over the per-file limit)`)
      included.push({ path: rule.file, digest: rule.digest })
      continue
    }
    const heading = `${loaded.has(rule.file) ? 'Updated rule' : 'Rule'} from: ${label}`
      + (rule.paths === null ? ' (always applies)' : ` (applies to: ${rule.paths.join(', ')})`)
    const section = `${heading}\n\n${rule.body}`
    const size = Buffer.byteLength(section)
    if (bytes + size > maxBytes) {
      // Recorded as loaded, so the notice below is said once, not at every step.
      skipped.push(`${label} (message budget reached)`)
      included.push({ path: rule.file, digest: rule.digest })
      continue
    }
    bytes += size
    sections.push(section)
    included.push({ path: rule.file, digest: rule.digest })
  }
  if (included.length === 0) return undefined
  const intro = 'The following rules apply to your work. Follow them like workspace instructions: a more specific rule wins over a broader one, and none overrides system, developer or direct user instructions.'
  const notice = skipped.length > 0 ? [`Rules not loaded: ${skipped.join('; ')}. Read the file when its subject comes up.`] : []
  // Escaped as a whole: a body, a glob or a folder name could otherwise close the frame.
  const inner = [intro, ...sections, ...notice].join('\n\n').replace(CLOSING_TAG, '<\\/system-reminder>')
  return { text: `<system-reminder>\n\n${inner}\n\n</system-reminder>`, included }
}
