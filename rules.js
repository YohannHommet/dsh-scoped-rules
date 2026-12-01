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

// A touched file under one of these never brings the rules of the folders it lies in:
// a dependency or a git object store is code the user did not write.
const DEPENDENCY_DIRS = new Set(['node_modules', 'vendor', '.git'])
// Walk limit of one rules root, so a link to a large tree cannot stall every step.
const MAX_DIRS = 256
// Parsed rule files kept between steps, least recently used dropped first.
const MAX_CACHED = 1024
// Rules named in the "not loaded" notice; the others are counted.
const MAX_NOTICE_NAMES = 10

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/
const CLOSING_TAG = /<\s*\/\s*system-reminder\s*>/gi

/** Directories from the filesystem root down to `dir`, broadest first. */
function ancestorsOf(dir) {
  const chain = []
  for (let current = resolve(dir); ; current = dirname(current)) {
    chain.unshift(current)
    if (dirname(current) === current) return chain
  }
}

/** Whether `path` is `dir` itself or lies under it. */
function isWithin(dir, path) {
  const fromDir = relative(dir, path)
  return fromDir === '' || (!fromDir.startsWith('..') && !isAbsolute(fromDir))
}

function inDependency(cwd, dir) {
  const below = isWithin(cwd, dir) ? relative(cwd, dir) : dir
  return below.split(sep).some((segment) => DEPENDENCY_DIRS.has(segment))
}

/**
 * Directories whose rules root governs the work, broadest first: the home directory, every
 * ancestor of `cwd`, and the directories between `cwd` and each touched file. A touched file
 * outside `cwd` adds its own ancestors only with `outsideWorkspace`; a folder of dependencies
 * never adds any.
 */
function ownersFor(cwd, files, { home, outsideWorkspace }) {
  const owners = new Set([home, ...ancestorsOf(cwd)])
  for (const file of files) {
    for (const dir of ancestorsOf(dirname(file))) {
      if ((outsideWorkspace || isWithin(cwd, dir)) && !inDependency(cwd, dir)) owners.add(dir)
    }
  }
  return [...owners]
}

/**
 * Why a rules root is not trusted, or `undefined`. Anyone can create `/tmp/.agents/rules`; only
 * a root owned by the user or by the system administrator, and not writable by every user, is
 * loaded. Windows reports neither owner nor such permission bits, so nothing is checked there.
 */
function untrustedReason(info) {
  if (process.platform === 'win32') return undefined
  const uid = process.getuid()
  if (info.uid !== uid && info.uid !== 0) return 'owned by another user'
  if ((info.mode & 0o002) !== 0) return 'writable by every user'
  return undefined
}

/**
 * Rules roots that exist among `owners`, broadest first, the home root before all others.
 * @returns {Promise<{root: string, owner: string, home: boolean}[]>}
 */
async function rulesRootsFor(owners, { home, rulesDir, onError }) {
  const roots = []
  const seen = new Set() // a folder reached twice, e.g. through a linked home, loads once
  for (const owner of owners) {
    const root = join(owner, rulesDir)
    try {
      const info = await stat(root)
      if (!info.isDirectory()) continue
      const real = await realpath(root)
      if (seen.has(real)) continue
      seen.add(real)
      const reason = untrustedReason(info)
      if (reason !== undefined) onError(root, new Error(`${reason}; not loaded`))
      // The home root may link anywhere, unless home is the filesystem root.
      else roots.push({ root, owner, home: owner === home && dirname(home) !== home })
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') onError(root, error)
    }
  }
  return roots.sort((a, b) => (a.home ? -1 : b.home ? 1 : a.owner.length - b.owner.length))
}

function unquote(value) {
  return value.trim().replace(/^(['"])(.*)\1$/, '$2')
}

/**
 * `value` without a YAML comment: a `#` at the start or after a space, outside quotes. A quote
 * opens only at the start of a value (after `[`, `,` or a space), as in YAML.
 */
function stripComment(value) {
  let quote = null
  for (let i = 0; i < value.length; i++) {
    const char = value[i]
    if (quote !== null) {
      if (char === quote) quote = null
    } else if ((char === '"' || char === "'") && (i === 0 || /[\s[,]/.test(value[i - 1]))) quote = char
    else if (char === '#' && (i === 0 || /\s/.test(value[i - 1]))) return value.slice(0, i)
  }
  return value
}

// A YAML null: the key is there but names no glob.
const YAML_NULL = /^(null|Null|NULL|~)$/

/** Globs of a comma-separated list; a comma inside quotes, `{}` or `[]` belongs to its glob. */
function splitGlobs(value) {
  const parts = []
  let current = ''
  let quote = null
  let depth = 0
  for (const char of value) {
    if (quote !== null) {
      if (char === quote) quote = null
    } else if ((char === '"' || char === "'") && current.trim() === '') quote = char
    else if (char === '{' || char === '[') depth++
    else if ((char === '}' || char === ']') && depth > 0) depth--
    else if (char === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  parts.push(current)
  return parts.map(unquote).filter((part) => part.length > 0)
}

/**
 * Read `paths:` (or `globs:`) from frontmatter: a YAML list, an inline list or one string.
 * `paths` is `null` without the key, and empty when the key gives no glob.
 */
export function parseRule(source) {
  const text = source.replace(/^\uFEFF/, '')
  const match = FRONTMATTER.exec(text)
  if (match === null) return { paths: null, body: text.trim() }
  const body = text.slice(match[0].length).trim()
  const lines = match[1].split(/\r?\n/)
  const start = lines.findIndex((line) => /^(paths|globs)\s*:/.test(line))
  if (start === -1) return { paths: null, body }
  const inline = stripComment(lines[start].replace(/^(paths|globs)\s*:/, '')).trim()
  if (YAML_NULL.test(inline)) return { paths: [], body }
  if (inline.length > 0) {
    const list = /^\[(.*)\]$/.exec(inline)
    return { paths: splitGlobs(list === null ? inline : list[1]), body }
  }
  const paths = []
  for (const line of lines.slice(start + 1)) {
    if (stripComment(line).trim() === '') continue // blank or comment line inside the list
    const item = /^\s*-\s+(.*)$/.exec(line)
    if (item === null) break
    const glob = unquote(stripComment(item[1]))
    if (glob.length > 0) paths.push(glob)
  }
  return { paths, body }
}

/**
 * Markdown files under a rules root, sorted. Symbolic links to files and directories are
 * followed, each real directory is walked once, and names starting with `.` or `_` are skipped
 * (`_drafts/`, `.git/` and the like are never rules). Outside the home root, a link is followed
 * only when it stays inside the directory owning the root, so a cloned repository cannot point
 * a rule at `~/.ssh`. The walk stops after {@link MAX_DIRS} directories and honours `signal`.
 */
async function ruleFiles({ root, owner, home }, { signal, onError }) {
  const files = []
  const walked = new Set()
  let full = false
  const fence = home ? null : await realpath(owner)
  const outside = (real) => fence !== null && !isWithin(fence, real)
  async function walk(dir) {
    signal?.throwIfAborted()
    let entries
    try {
      const real = await realpath(dir)
      if (walked.has(real)) return
      if (outside(real)) {
        onError(dir, new Error(`leads outside ${owner}; not followed`))
        return
      }
      if (walked.size === MAX_DIRS) {
        if (!full) onError(root, new Error(`more than ${MAX_DIRS} folders; the rest is not loaded`))
        full = true
        return
      }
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
          if (kind.isFile() && outside(await realpath(path))) {
            onError(path, new Error(`leads outside ${owner}; not followed`))
            continue
          }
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
 * body. A file that cannot be read, or whose `paths:` key gives no glob, is reported to
 * `onError` and skipped; the others still load. `cache` (a Map) keeps parsed rules between
 * calls, keyed by path and checked against size and modification times, so an unchanged file
 * is not read again.
 */
async function loadRules(rulesRoot, { maxFileBytes, exclude, cache, signal, onError }) {
  const { root, owner } = rulesRoot
  const files = await ruleFiles(rulesRoot, { signal, onError })
  const rules = []
  for (const file of files) {
    const inRoot = relative(root, file).split(sep).join('/')
    if (exclude.some((pattern) => matchesGlob(inRoot, pattern))) continue
    try {
      const { size, mtimeMs, ctimeMs } = await stat(file)
      const version = `${size}:${mtimeMs}:${ctimeMs}`
      const cached = cache.get(file)
      cache.delete(file) // set again below, as the most recently used
      let parsed = cached?.version === version ? cached.parsed : undefined
      if (parsed === undefined && size > maxFileBytes) {
        parsed = { paths: null, body: '', digest: `too-large:${size}`, tooLarge: true }
      } else if (parsed === undefined) {
        const text = await readFile(file, 'utf8')
        const digest = createHash('sha1').update(text).digest('hex')
        parsed = { ...parseRule(text), digest, tooLarge: false }
      }
      cache.set(file, { version, parsed })
      if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value)
      if (parsed.paths?.length === 0) onError(file, new Error('its paths: key gives no glob; rule not loaded'))
      else if (parsed.tooLarge || parsed.body.length > 0) rules.push({ file, owner, ...parsed })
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
 * @param {{cwd: string, touched?: string[], home?: string, config?: object, cache?: Map,
 *   signal?: AbortSignal, onError?: (path: string, error: Error) => void}} input
 *   `touched` holds absolute paths, or paths relative to `cwd`.
 */
export async function selectRules({ cwd, touched = [], home = homedir(), config = {}, cache = new Map(), signal, onError = () => {} }) {
  const options = { ...DEFAULTS, ...config }
  const files = touched.map((path) => resolve(cwd, path))
  const owners = ownersFor(cwd, files, { home, outsideWorkspace: options.outsideWorkspace })
  const roots = await rulesRootsFor(owners, { home, rulesDir: options.rulesDir, onError })
  const selected = []
  for (const root of roots) {
    for (const rule of await loadRules(root, { ...options, cache, signal, onError })) {
      if (rule.paths === null || files.some((file) => ruleMatches(rule, file))) selected.push(rule)
    }
  }
  return selected
}

function displayPath(file, home) {
  return isWithin(home, file) ? `~/${relative(home, file).split(sep).join('/')}` : file
}

const INTRO = 'The following rules apply to your work. Follow them like workspace instructions: a more specific rule wins over a broader one, and none overrides system, developer or direct user instructions.'
const frame = (inner) => `<system-reminder>\n\n${inner}\n\n</system-reminder>`

/**
 * Render the rules not yet visible in the session as one model-facing reminder. The intro, the
 * frame and the rule sections fit in `maxBytes`; rules that do not fit are named in a short
 * notice instead (at most {@link MAX_NOTICE_NAMES} names), which comes on top.
 * @param rules - output of {@link selectRules}.
 * @param loaded - Map of rule file → digest already visible in the session.
 * @returns `undefined` when nothing is new; else the text and the rules it carries.
 */
export function renderRules(rules, loaded, { maxBytes = DEFAULTS.maxBytes, home = homedir() } = {}) {
  const sections = []
  const included = []
  const skipped = []
  let bytes = Buffer.byteLength(frame(INTRO))
  for (const rule of rules) {
    if (loaded.get(rule.file) === rule.digest) continue
    const label = displayPath(rule.file, home)
    // A skipped rule is recorded as loaded too, so its notice is said once, not at every step.
    included.push({ path: rule.file, digest: rule.digest })
    if (rule.tooLarge) {
      skipped.push(`${label} (over the per-file limit)`)
      continue
    }
    const heading = `${loaded.has(rule.file) ? 'Updated rule' : 'Rule'} from: ${label}`
      + (rule.paths === null ? ' (always applies)' : ` (applies to: ${rule.paths.join(', ')})`)
    const section = `${heading}\n\n${rule.body}`
    const size = Buffer.byteLength(`\n\n${section}`)
    if (bytes + size > maxBytes) {
      skipped.push(`${label} (message budget reached)`)
      continue
    }
    bytes += size
    sections.push(section)
  }
  if (included.length === 0) return undefined
  const named = skipped.slice(0, MAX_NOTICE_NAMES)
  if (skipped.length > named.length) named.push(`${skipped.length - named.length} more`)
  const notice = skipped.length > 0 ? [`Rules not loaded: ${named.join('; ')}. Read the file when its subject comes up.`] : []
  // Escaped as a whole: a body, a glob or a folder name could otherwise close the frame.
  const inner = [INTRO, ...sections, ...notice].join('\n\n').replace(CLOSING_TAG, '<\\/system-reminder>')
  return { text: frame(inner), included }
}
