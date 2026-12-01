/**
 * Rule discovery, matching and rendering for the scoped-rules plugin.
 * Pure of DSH: only node built-ins, so it is tested without a running Harness.
 */
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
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
const DEPENDENCY_DIRS = new Set(['node_modules', 'vendor', '.git', 'site-packages', 'dist-packages', 'bower_components', '.venv', 'venv'])
// Walk limit of one rules root, so a link to a large tree cannot stall every step.
const MAX_DIRS = 256
// Rule files read in one step, across every root, so a repository full of rules cannot either.
const MAX_FILES = 512
// Parsed rule files kept between steps, least recently used dropped first. At least twice
// MAX_FILES, so the files of one step never push each other out.
const MAX_CACHED = 1024
// Rules named in the "not loaded" notice; the others are counted.
const MAX_NOTICE_NAMES = 10

const FRONTMATTER = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/
const OPENING = /^---[ \t]*(?:\r?\n|$)/
const CLOSING_TAG = /<\s*\/\s*system-reminder\s*>/gi
// Digests recorded for a rule named in the notice instead of inlined.
const SKIPPED = /^(?:skipped|too-large):/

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
  return fromDir === '' || (fromDir !== '..' && !fromDir.startsWith(`..${sep}`) && !isAbsolute(fromDir))
}

/** `to` relative to `from`, with `/` between its segments. */
const posixRelative = (from, to) => relative(from, to).split(sep).join('/')

function inDependency(cwd, dir) {
  const below = isWithin(cwd, dir) ? relative(cwd, dir) : dir
  return below.split(sep).some((segment) => DEPENDENCY_DIRS.has(segment))
}

/**
 * The linked worktree holding `dir` and its main checkout, or `undefined`. The root of a linked
 * worktree has a `.git` file reading `gitdir: <main>/.git/worktrees/<name>`; a submodule's
 * points elsewhere, and a repository's own `.git` is a folder.
 * @returns {Promise<{main: string, worktree: string} | undefined>}
 */
async function linkedWorktree(dir) {
  for (const current of ancestorsOf(dir).reverse()) {
    let text
    try {
      text = await readFile(join(current, '.git'), 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue
      return undefined // a `.git` folder (EISDIR), or one that cannot be read
    }
    const gitdir = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(text)?.[1]
    if (gitdir === undefined) return undefined
    const linked = resolve(current, gitdir)
    if (!/[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.test(linked)) return undefined
    return { main: resolve(linked, '../../..'), worktree: current }
  }
  return undefined
}

/**
 * Directories whose rules root governs the work, broadest first: the home directory, every
 * ancestor of `cwd`, and the directories between `cwd` and each touched file. A touched file
 * outside `cwd` adds its own ancestors only with `outsideWorkspace`; a folder of dependencies
 * never adds any. In a linked worktree, its main checkout and the folders down to the worktree
 * are another copy of the same project, so they own no rules.
 */
async function ownersFor(cwd, files, { home, outsideWorkspace }) {
  const owners = new Set([home, ...ancestorsOf(cwd)])
  for (const file of files) {
    for (const dir of ancestorsOf(dirname(file))) {
      if ((outsideWorkspace || isWithin(cwd, dir)) && !inDependency(cwd, dir)) owners.add(dir)
    }
  }
  const linked = await linkedWorktree(cwd)
  if (linked === undefined) return [...owners]
  return [...owners].filter((dir) => dir === home || !isWithin(linked.main, dir) || isWithin(linked.worktree, dir))
}

/**
 * Why a rules folder, a part of its path or a rule file is not trusted, or `undefined`. Anyone
 * can create `/tmp/.agents/rules`; only what the user or the system administrator owns, and
 * what not every user can write, is loaded. A link is checked for its owner only, as its mode
 * is always 777. Windows has no uid, so nothing is checked there.
 * @param {import('node:fs').Stats} info - from `stat`, or `lstat` for a link.
 */
export function untrustedReason(info, uid = process.getuid?.()) {
  if (uid === undefined) return undefined
  if (info.uid !== uid && info.uid !== 0) return 'owned by another user'
  if (!info.isSymbolicLink() && (info.mode & 0o002) !== 0) return 'writable by every user'
  return undefined
}

/**
 * The first part of `<owner>/<rulesDir>` below `owner` that is not trusted, as it stands before
 * any link is resolved, or `undefined`. Throws when a part is missing.
 */
async function untrustedPart(owner, rulesDir) {
  let path = owner
  let found
  for (const name of rulesDir.split(/[\\/]/).filter((name) => name !== '' && name !== '.')) {
    path = join(path, name)
    const reason = untrustedReason(await lstat(path))
    if (found === undefined && reason !== undefined) found = { path, reason }
  }
  return found
}

/**
 * Rules roots that exist among `owners`, broadest first, the home root before all others.
 * `real` is the root with every link resolved, checked once: the walk reads only through it,
 * so a link swapped after the check changes nothing.
 * @returns {Promise<{root: string, real: string, owner: string, unfenced: boolean}[]>}
 */
async function rulesRootsFor(owners, { home, rulesDir, onError }) {
  const roots = []
  for (const owner of owners) {
    const root = join(owner, rulesDir)
    try {
      const part = await untrustedPart(owner, rulesDir)
      if (part !== undefined) {
        onError(part.path, new Error(`${part.reason}; not loaded`))
        continue
      }
      const real = await realpath(root)
      const info = await stat(real)
      if (!info.isDirectory()) continue
      const reason = untrustedReason(info)
      if (reason !== undefined) onError(root, new Error(`${reason}; not loaded`))
      // The home root may link anywhere, unless home is a filesystem root (`C:\` on Windows).
      else roots.push({ root, real, owner, unfenced: owner === home && dirname(home) !== home })
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') onError(root, error)
    }
  }
  return roots.sort((a, b) => (a.unfenced ? -1 : b.unfenced ? 1 : a.owner.length - b.owner.length))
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
// A YAML block scalar (`|`, `>-`, `|2`...) or an inline list continued on the next lines:
// forms this parser does not read, so the rule is reported instead of matching a junk glob.
const UNREAD_VALUE = /^(?:[|>][-+0-9]*|\[(?!.*\]$).*)$/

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

/** The value of the frontmatter key matching `key`, without comment, or `undefined`. */
function valueOf(lines, key) {
  const line = lines.find((entry) => key.test(entry))
  return line === undefined ? undefined : stripComment(line.replace(key, '')).trim()
}

/**
 * Read `paths:` (or `globs:`) from frontmatter: a YAML list, an inline list or one string.
 * `paths` is `null` without the key or with `alwaysApply: true`, and empty when the key gives
 * no glob. A frontmatter that is opened and never closed gives a `problem` instead.
 */
export function parseRule(source) {
  const text = source.replace(/^\uFEFF/, '')
  const match = FRONTMATTER.exec(text)
  if (match === null && OPENING.test(text)) return { paths: null, body: '', problem: 'its frontmatter is not closed' }
  if (match === null) return { paths: null, body: text.trim() }
  const body = text.slice(match[0].length).trim()
  const lines = (match[1] ?? '').split(/\r?\n/)
  if (/^(true|True|TRUE)$/.test(valueOf(lines, /^alwaysApply\s*:/) ?? '')) return { paths: null, body }
  const key = /^(paths|globs)\s*:/
  const start = lines.findIndex((line) => key.test(line))
  if (start === -1) return { paths: null, body }
  const inline = valueOf([lines[start]], key)
  if (YAML_NULL.test(inline) || UNREAD_VALUE.test(inline)) return { paths: [], body }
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
 * Markdown files under a rules root, sorted by path, each with its real path. Symbolic links
 * to files and directories are followed, each real directory is walked once, and names
 * starting with `.` or `_` are skipped (`_drafts/`, `.git/` and the like are never rules).
 * Outside the home root, a link is followed only when it stays inside the directory owning the
 * root, so a cloned repository cannot point a rule at `~/.ssh`. A subfolder that fails
 * {@link untrustedReason} is skipped. The walk stops after {@link MAX_DIRS} directories and
 * honours `signal`.
 *
 * `step.files` (real path → file) is shared by the roots of one step: it holds at most
 * {@link MAX_FILES} files, and a real file reached again from a later, more specific root moves
 * there, so its globs match from the folder that holds it.
 */
async function ruleFiles({ root, real, owner, unfenced }, step, { signal, onError }) {
  const files = []
  const walked = new Set()
  let full = false
  const fence = unfenced ? null : await realpath(owner)
  const outside = (path) => fence !== null && !isWithin(fence, path)
  const collect = (path, target) => {
    const known = step.files.get(target)
    if (known === undefined && step.files.size === MAX_FILES) {
      if (!step.full) onError(root, new Error(`more than ${MAX_FILES} rule files; the rest is not loaded`))
      step.full = true
      return
    }
    if (known?.root === root) return // reached twice in one root: the first path stays
    const file = { path, real: target, root }
    step.files.set(target, file)
    files.push(file)
  }
  async function walk(dir, logical) {
    signal?.throwIfAborted()
    if (walked.has(dir)) return
    if (walked.size === MAX_DIRS) {
      if (!full) onError(root, new Error(`more than ${MAX_DIRS} folders; the rest is not loaded`))
      full = true
      return
    }
    walked.add(dir)
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      onError(logical, error)
      return
    }
    // Sorted, so the limits and the copy kept of a file reached twice do not depend on the disk.
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (/^[._]/.test(entry.name)) continue
      const path = join(logical, entry.name)
      let target = join(dir, entry.name)
      let kind = entry
      try {
        if (entry.isSymbolicLink()) {
          target = await realpath(target)
          if (outside(target)) {
            onError(path, new Error(`leads outside ${owner}; not followed`))
            continue
          }
          kind = await stat(target)
        } else if (entry.isDirectory()) kind = await stat(target)
      } catch (error) {
        onError(path, error)
        continue
      }
      const reason = kind.isDirectory() ? untrustedReason(kind) : undefined
      if (reason !== undefined) onError(path, new Error(`${reason}; not loaded`))
      else if (kind.isDirectory()) await walk(target, path)
      else if (kind.isFile() && entry.name.endsWith('.md')) collect(path, target)
    }
  }
  if (outside(real)) onError(root, new Error(`leads outside ${owner}; not followed`))
  else await walk(real, root)
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/**
 * The rules of `files`, all under one root, in order. A file over `maxFileBytes` keeps
 * `tooLarge` and no body. A file that cannot be read, fails {@link untrustedReason}, or whose
 * frontmatter gives no rule, is reported to `onError` and skipped; the others still load.
 * `cache` (a Map) keeps parsed rules between calls, keyed by path and checked against size and
 * modification times, so an unchanged file is not read again.
 */
async function loadRules({ root, owner }, files, { maxFileBytes, exclude, cache, onError }) {
  const rules = []
  for (const { path: file, real } of files) {
    if (exclude.some((pattern) => matchesGlob(posixRelative(root, file), pattern))) continue
    try {
      const info = await stat(real)
      const reason = untrustedReason(info)
      if (reason !== undefined) {
        onError(file, new Error(`${reason}; not loaded`))
        continue
      }
      const version = `${info.size}:${info.mtimeMs}:${info.ctimeMs}`
      const cached = cache.get(file)
      cache.delete(file) // set again below, as the most recently used
      let parsed = cached?.version === version ? cached.parsed : undefined
      if (parsed === undefined && info.size > maxFileBytes) {
        parsed = { paths: null, body: '', digest: `too-large:${info.size}`, tooLarge: true }
      } else if (parsed === undefined) {
        const text = await readFile(real, 'utf8')
        const digest = createHash('sha1').update(text).digest('hex')
        parsed = { ...parseRule(text), digest, tooLarge: false }
      }
      cache.set(file, { version, parsed })
      if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value)
      if (parsed.problem !== undefined) onError(file, new Error(`${parsed.problem}; rule not loaded`))
      else if (parsed.paths?.length === 0) onError(file, new Error('its paths: key gives no glob; rule not loaded'))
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
  const candidate = posixRelative(rule.owner, file)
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
  const owners = await ownersFor(cwd, files, { home, outsideWorkspace: options.outsideWorkspace })
  const roots = await rulesRootsFor(owners, { home, rulesDir: options.rulesDir, onError })
  const step = { files: new Map(), full: false }
  const walks = []
  for (const root of roots) walks.push(await ruleFiles(root, step, { signal, onError }))
  const selected = []
  for (const [i, root] of roots.entries()) {
    const kept = walks[i].filter((file) => step.files.get(file.real) === file)
    for (const rule of await loadRules(root, kept, { ...options, cache, onError })) {
      if (rule.paths === null || files.some((file) => ruleMatches(rule, file))) selected.push(rule)
    }
  }
  return selected
}

/**
 * Loaded rules that no longer apply, in `loaded` order. A rule goes when its file is gone, or,
 * without `outsideWorkspace`, when the directory owning it is neither the home directory, nor
 * `cwd` or one of its ancestors, nor inside `cwd`: the agent left that project. A rule is
 * never withdrawn because no touched file matched it this step.
 * @param {Iterable<{path: string, owner?: string}>} loaded - rules visible in the session.
 * @param rules - output of {@link selectRules} for this step.
 * @returns {Promise<string[]>} the paths of the rules withdrawn.
 */
export async function withdrawnRules(loaded, rules, { cwd, home = homedir(), outsideWorkspace = DEFAULTS.outsideWorkspace }) {
  const current = new Set(rules.map((rule) => rule.file))
  const left = (owner) => !outsideWorkspace && typeof owner === 'string' && owner !== home
    && !isWithin(owner, cwd) && !isWithin(cwd, owner)
  const withdrawn = []
  for (const { path, owner } of loaded) {
    if (current.has(path)) continue
    if (left(owner)) withdrawn.push(path)
    else {
      try {
        await stat(path)
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') withdrawn.push(path)
      }
    }
  }
  return withdrawn
}

function displayPath(file, home) {
  return isWithin(home, file) ? `~/${posixRelative(home, file)}` : file
}

const INTRO = 'The following rules apply to your work. Follow them like workspace instructions: a more specific rule wins over a broader one, and none overrides system, developer or direct user instructions.'
const frame = (inner) => `<system-reminder>\n\n${inner}\n\n</system-reminder>`

/**
 * Render the rules not yet visible in the session as one model-facing reminder. The intro, the
 * frame and the rule sections fit in `maxBytes`; rules that do not fit are named in a short
 * notice instead (at most {@link MAX_NOTICE_NAMES} names), which comes on top, as does the line
 * naming the `withdrawn` rules.
 * @param rules - output of {@link selectRules}.
 * @param loaded - Map of rule file → digest already visible in the session.
 * @param withdrawn - paths from {@link withdrawnRules}, recorded with a `null` digest.
 * @returns `undefined` when nothing is new; else the text and the rules it records.
 */
export function renderRules(rules, loaded, { maxBytes = DEFAULTS.maxBytes, home = homedir(), withdrawn = [] } = {}) {
  const sections = []
  const included = withdrawn.map((path) => ({ path, digest: null }))
  const skipped = []
  let bytes = Buffer.byteLength(frame(INTRO))
  for (const rule of rules) {
    const previous = loaded.get(rule.file)
    if (previous === rule.digest || previous === `skipped:${rule.digest}`) continue
    const label = displayPath(rule.file, home)
    // A skipped rule is recorded as loaded too, so its notice is said once, not at every step.
    if (rule.tooLarge) {
      included.push({ path: rule.file, digest: rule.digest, owner: rule.owner })
      skipped.push(`${label} (over the per-file limit)`)
      continue
    }
    const updated = previous !== undefined && !SKIPPED.test(previous)
    const heading = `${updated ? 'Updated rule' : 'Rule'} from: ${label}`
      + (rule.paths === null ? ' (always applies)' : ` (applies to: ${rule.paths.join(', ')})`)
    const section = `${heading}\n\n${rule.body}`
    const size = Buffer.byteLength(`\n\n${section}`)
    if (bytes + size > maxBytes) {
      included.push({ path: rule.file, digest: `skipped:${rule.digest}`, owner: rule.owner })
      skipped.push(`${label} (message budget reached)`)
      continue
    }
    included.push({ path: rule.file, digest: rule.digest, owner: rule.owner })
    bytes += size
    sections.push(section)
  }
  if (included.length === 0) return undefined
  const gone = withdrawn.length > 0
    ? [`Rules no longer apply: ${withdrawn.map((path) => displayPath(path, home)).join('; ')}. Ignore them from now on.`]
    : []
  const named = skipped.slice(0, MAX_NOTICE_NAMES)
  if (skipped.length > named.length) named.push(`${skipped.length - named.length} more`)
  const notice = skipped.length > 0 ? [`Rules not loaded: ${named.join('; ')}. Read the file when its subject comes up.`] : []
  // Escaped as a whole: a body, a glob or a folder name could otherwise close the frame.
  const inner = [INTRO, ...gone, ...sections, ...notice].join('\n\n').replace(CLOSING_TAG, '<\\/system-reminder>')
  return { text: frame(inner), included }
}
