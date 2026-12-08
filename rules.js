/** Rule discovery, matching and rendering. Node built-ins only, so it is tested without DSH. */
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path'

export const DEFAULTS = Object.freeze({
  rulesDir: '.agents/rules',
  maxBytes: 32768,
  maxFileBytes: 16384,
  exclude: Object.freeze([]),
  // Off: reading one file of a cloned repository must not inject its rules.
  outsideWorkspace: false,
})

// Code the user did not write: a touched file below one of these brings no rules.
const DEPENDENCY_DIRS = new Set(['node_modules', 'vendor', '.git', 'site-packages', 'dist-packages', 'bower_components', '.venv', 'venv'])
// Per rules root, so a link to a large tree cannot stall every step.
const MAX_DIRS = 256
// Per step, across every root, so a repository full of rules cannot stall a step either.
const MAX_FILES = 512
// LRU size, shared by every agent; at least MAX_FILES, so the files of one step never evict each other.
const MAX_CACHED = 1024
const MAX_NOTICE_NAMES = 10

const FRONTMATTER = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/
const OPENING = /^---[ \t]*(?:\r?\n|$)/
const CLOSING_TAG = /<\s*\/\s*system-reminder\s*>/gi
// Digest of a rule named in the notice instead of inlined.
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

const posixRelative = (from, to) => relative(from, to).split(sep).join('/')
const isMissing = (error) => error.code === 'ENOENT' || error.code === 'ENOTDIR'
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

function inDependency(cwd, dir) {
  const below = isWithin(cwd, dir) ? relative(cwd, dir) : dir
  return below.split(sep).some((segment) => DEPENDENCY_DIRS.has(segment))
}

/**
 * The linked worktree holding `dir`, found by its `.git` file `gitdir: <main>/.git/worktrees/<name>`.
 * A submodule's `.git` file points elsewhere; a repository's own `.git` is a folder.
 * @returns {Promise<{main: string, worktree: string} | undefined>}
 */
async function linkedWorktree(dir) {
  for (const current of ancestorsOf(dir).reverse()) {
    let text
    try {
      text = await readFile(join(current, '.git'), 'utf8')
    } catch (error) {
      if (isMissing(error)) continue
      return undefined // a repository's own `.git` folder (EISDIR), or an unreadable one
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
 * Directories whose rules root governs the work: home, the ancestors of `cwd`, and the folders
 * between `cwd` and each touched file. In a linked worktree, the main checkout and the folders
 * down to the worktree are another copy of the project, so they own no rules.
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
 * Why a rules folder or file is not trusted, or `undefined`: anyone can create `/tmp/.agents/rules`.
 * A link is checked for its owner only, its mode being always 777. Windows has no uid: no check.
 * @param {import('node:fs').Stats} info - from `stat`, or `lstat` for a link.
 */
export function untrustedReason(info, uid = process.getuid?.()) {
  if (uid === undefined) return undefined
  if (info.uid !== uid && info.uid !== 0) return 'owned by another user'
  if (!info.isSymbolicLink() && (info.mode & 0o002) !== 0) return 'writable by every user'
  return undefined
}

/** The first untrusted part of `<rulesDir>` below `owner`, links unresolved. Throws when a part is missing. */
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
 * Existing rules roots, home first, then broadest first. The walk reads only through `real`,
 * checked once, so a link swapped after the check changes nothing.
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
      // The home root may link anywhere, unless home is a filesystem root.
      else roots.push({ root, real, owner, unfenced: owner === home && dirname(home) !== home })
    } catch (error) {
      if (!isMissing(error)) onError(root, error)
    }
  }
  return roots.sort((a, b) => b.unfenced - a.unfenced || a.owner.length - b.owner.length)
}

function unquote(value) {
  return value.trim().replace(/^(['"])(.*)\1$/, '$2')
}

/** `value` without its YAML comment. As in YAML, a quote opens only at the start of a value. */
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

const YAML_NULL = /^(null|Null|NULL|~)$/
// Block scalars and multi-line inline lists: reported, rather than read as a junk glob.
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
 * Read `paths:` (or `globs:`): a YAML list, an inline list or one string. `paths` is `null` for an
 * always-on rule and empty when the key gives no glob; an unclosed frontmatter sets `problem`.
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
    if (stripComment(line).trim() === '') continue
    const item = /^\s*-\s+(.*)$/.exec(line)
    if (item === null) break
    const glob = unquote(stripComment(item[1]))
    if (glob.length > 0) paths.push(glob)
  }
  return { paths, body }
}

/**
 * Markdown files under a rules root, sorted by path, links followed, `.` and `_` names skipped.
 * Outside the home root a link must stay inside the owner, so a cloned repository cannot point
 * a rule at `~/.ssh`. `step.files` (real path → file) spans the step's roots: a file reached again
 * from a more specific root moves there, so its globs match from the folder that holds it.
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
    for (const entry of entries.sort((a, b) => byString(a.name, b.name))) {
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
  return files.sort((a, b) => byString(a.path, b.path))
}

/**
 * The rules of `files`, all under one root. A file over `maxFileBytes` gets `tooLarge` and no body;
 * a file that fails is reported and skipped. `cache` holds parsed files, checked by size and times.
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
      cache.delete(file) // re-set below as the most recently used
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
      else if (parsed.paths?.every((pattern) => pattern.startsWith('!'))) onError(file, new Error('its paths: key gives only ! globs; rule not loaded'))
      else if (parsed.tooLarge || parsed.body.length > 0) rules.push({ file, owner, ...parsed })
    } catch (error) {
      onError(file, error)
    }
  }
  return rules
}

/**
 * Whether a scoped rule matches a touched file, relative to the directory owning its root.
 * A `!glob` entry excludes: the file must match a plain glob and no `!` glob.
 */
export function ruleMatches(rule, file) {
  if (rule.paths === null) return true
  if (!isWithin(rule.owner, file)) return false
  const candidate = posixRelative(rule.owner, file)
  const excluded = rule.paths.some((pattern) => pattern.startsWith('!') && matchesGlob(candidate, pattern.slice(1)))
  return !excluded && rule.paths.some((pattern) => !pattern.startsWith('!') && matchesGlob(candidate, pattern))
}

const HEREDOC = /<<-?\s*(['"]?)(\w+)\1([^\n]*\n)[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g
// Outside quotes, these end a command (`;&|()` and a newline) or a word (`<>`, blanks).
const COMMAND_END = new Set([';', '&', '|', '(', ')', '\n'])
const WORD_END = new Set(['<', '>', ' ', '\t'])
// A file name ends with an extension that starts with a letter (not `1.2.3`), or is a dotfile.
const FILE_LIKE = /(^|[\\/])\.\w[\w.-]*$|\.[A-Za-z][A-Za-z0-9]{0,7}$/

/**
 * The commands of a shell line, each a list of words with their quotes removed, and the `(`
 * and `)` that open and close a subshell.
 */
function shellCommands(command) {
  const commands = [[]]
  let word = ''
  let quote = ''
  let quoted = false
  let comment = false
  const endWord = () => {
    if (word !== '' || quoted) commands.at(-1).push(word)
    word = ''
    quoted = false
  }
  for (const char of command.replace(HEREDOC, '$3')) {
    if (comment) {
      if (char !== '\n') continue
      comment = false
    }
    if (quote !== '') {
      if (char === quote) quote = ''
      else word += char
    } else if (char === '"' || char === "'") {
      quote = char
      quoted = true
    } else if (char === '#' && word === '' && !quoted) {
      comment = true
    } else if (COMMAND_END.has(char)) {
      endWord()
      if (char === '(' || char === ')') commands.push(char)
      if (commands.at(-1).length > 0) commands.push([])
    } else if (WORD_END.has(char)) {
      endWord()
    } else {
      word += char
    }
  }
  endWord()
  return commands
}

/** The file a shell word names, or `undefined` when it does not look like one. */
function fileWord(raw, home) {
  const word = raw
    .replace(/^(--?[\w-]+|[A-Za-z_]\w*)=/, '')
    .replace(/^[^\s/@]*@/, '')
    .replace(/^\$(HOME\b|\{HOME\})/, home)
    .replace(/^~(?=$|\/)/, home)
    .replace(/(:\d+)+(-\d+)?$|::.*$/, '')
  if (word.startsWith('-') || /[*?[\]{}$`]/.test(word)) return undefined
  // A colon past a drive letter marks a ref, a remote or a URL; a backslash escapes outside Windows.
  if (word.slice(/^[A-Za-z]:[\\/]/.test(word) ? 2 : 0).includes(':')) return undefined
  if (sep !== '\\' && word.includes('\\')) return undefined
  return FILE_LIKE.test(word) ? word : undefined
}

/**
 * Files a shell command names: the words that look like a file (an extension or a dotfile, no
 * glob, variable, ref or URL), joined to any `cd <dir>` before them. Relative results are
 * relative to the command's working directory. Paths the command prints are not counted.
 */
export function commandPaths(command, home = homedir()) {
  const paths = new Set()
  let base = ''
  // A `cd` inside a subshell ends with it.
  const outer = []
  for (const words of shellCommands(command)) {
    if (words === '(') outer.push(base)
    else if (words === ')') base = outer.pop() ?? base
    if (typeof words === 'string') continue
    if (words[0] === 'cd') {
      const target = words.slice(1).find((word) => !/^-[LPe@]+$/.test(word))
      const dir = target === undefined ? home : target.replace(/^(~|\$HOME\b|\$\{HOME\})(?=$|\/)/, home)
      // `cd -` or a directory held in a variable is not on the line: fall back to the working directory.
      base = dir === '-' || /[$`]/.test(dir) ? '' : isAbsolute(dir) ? dir : join(base, dir)
      continue
    }
    for (const raw of words) {
      const word = fileWord(raw, home)
      if (word !== undefined) paths.add(isAbsolute(word) ? word : join(base, word))
    }
  }
  return [...paths]
}

/**
 * Always-on rules of every governing root, plus scoped rules a touched file matches; broadest first.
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
 * Paths of loaded rules that no longer apply: the file is gone, or (without `outsideWorkspace`)
 * the agent left the project owning it. A rule no touched file matched this step stays.
 * @param {Iterable<{path: string, owner?: string}>} loaded - rules visible in the session.
 * @param rules - output of {@link selectRules} for this step.
 * @returns {Promise<string[]>}
 */
export async function withdrawnRules(loaded, rules, { cwd, home = homedir(), outsideWorkspace = DEFAULTS.outsideWorkspace }) {
  const current = new Set(rules.map((rule) => rule.file))
  const left = (owner) => !outsideWorkspace && typeof owner === 'string' && owner !== home
    && !isWithin(owner, cwd) && !isWithin(cwd, owner)
  const gone = (path) => stat(path).then(() => false, isMissing)
  const withdrawn = []
  for (const { path, owner } of loaded) {
    if (!current.has(path) && (left(owner) || await gone(path))) withdrawn.push(path)
  }
  return withdrawn
}

function displayPath(file, home) {
  return isWithin(home, file) ? `~/${posixRelative(home, file)}` : file
}

const INTRO = 'The following rules apply to your work. Follow them like workspace instructions: a more specific rule wins over a broader one, and none overrides system, developer or direct user instructions.'
const frame = (inner) => `<system-reminder>\n\n${inner}\n\n</system-reminder>`

/**
 * The rules not yet visible in the session as one reminder. The intro and the rule sections fit
 * in `maxBytes`; the withdrawn line and the notice naming the rules that did not fit come on top.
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
  const withdrawnLine = withdrawn.length > 0
    ? [`Rules no longer apply: ${withdrawn.map((path) => displayPath(path, home)).join('; ')}. Ignore them from now on.`]
    : []
  const named = skipped.slice(0, MAX_NOTICE_NAMES)
  if (skipped.length > named.length) named.push(`${skipped.length - named.length} more`)
  const notice = skipped.length > 0 ? [`Rules not loaded: ${named.join('; ')}. Read the file when its subject comes up.`] : []
  // Escaped as a whole: a body, a glob or a folder name could otherwise close the frame.
  const inner = [INTRO, ...withdrawnLine, ...sections, ...notice].join('\n\n').replace(CLOSING_TAG, '<\\/system-reminder>')
  return { text: frame(inner), included }
}
