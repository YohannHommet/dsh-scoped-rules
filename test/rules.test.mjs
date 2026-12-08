import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { after, before, test } from 'node:test'
import { commandPaths, parseRule, renderRules, ruleMatches, selectRules, untrustedReason, withdrawnRules } from '../rules.js'

// Owner and mode bits, and symbolic links, are POSIX: Windows runs the other tests.
const posixOnly = { skip: process.platform === 'win32' }

const temps = []

async function tempHome() {
  const dir = await mkdtemp(join(tmpdir(), 'scoped-rules-'))
  temps.push(dir)
  return dir
}

async function rule(owner, name, text) {
  const file = join(owner, '.agents/rules', name)
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, text)
  return file
}

// Shared, read-only layout: ~/.agents/rules, ~/Labs/.agents/rules and ~/Labs/app/.agents/rules.
let home
let labs
let project

before(async () => {
  home = await tempHome()
  labs = join(home, 'Labs')
  project = join(labs, 'app')
  await mkdir(join(project, 'src'), { recursive: true })
  await rule(home, 'team/workflow.md', '# Workflow\n\nAlways review.')
  await rule(home, 'team/php.md', '---\npaths:\n  - "**/*.php"\n---\n# PHP\n\nStrict types.')
  await rule(labs, 'golang/style.md', '---\npaths:\n  - "**/*.go"\n  - "**/go.mod"\n---\n# Go\n\ngofmt.')
  await rule(labs, 'labs.md', '# Labs\n\nPersonal projects.')
  await rule(project, 'app.md', '---\npaths: src/**\n---\n# App\n\nOnly under src.')
})

after(() => Promise.all(temps.map((dir) => rm(dir, { recursive: true, force: true }))))

const names = (rules, base = home) => rules.map((r) => r.file.slice(base.length + 1).split(sep).join('/'))

test('frontmatter: a YAML list of globs', () => {
  const { paths } = parseRule('---\npaths:\n  - "**/*.go"\n  - \'**/go.mod\'\n---\nbody')

  assert.deepEqual(paths, ['**/*.go', '**/go.mod'])
})

test('frontmatter: an inline list of globs', () => {
  const { paths } = parseRule('---\npaths: ["a/**", "b/*.ts"]\n---\nbody')

  assert.deepEqual(paths, ['a/**', 'b/*.ts'])
})

test('frontmatter: one glob under the globs key', () => {
  const { paths } = parseRule('---\ndescription: x\nglobs: src/**\n---\nbody')

  assert.deepEqual(paths, ['src/**'])
})

test('frontmatter: a comma inside braces stays in its glob, quoted or not, in a list or not', () => {
  const single = parseRule('---\npaths: "src/**/*.{ts,tsx}"\n---\nbody').paths
  const inline = parseRule('---\npaths: ["**/*.{ts,tsx}", lib/*.js]\n---\nbody').paths

  assert.deepEqual(single, ['src/**/*.{ts,tsx}'])
  assert.deepEqual(inline, ['**/*.{ts,tsx}', 'lib/*.js'])
})

test('frontmatter: a trailing YAML comment is not part of a glob', () => {
  const { paths } = parseRule('---\npaths:\n  - "**/*.go" # go\n  - **/go.mod   # module\n---\nbody')

  assert.deepEqual(paths, ['**/*.go', '**/go.mod'])
})

test('frontmatter: a byte order mark does not hide it', () => {
  const rule = parseRule('\uFEFF---\npaths: "**/*.go"\n---\nbody')

  assert.deepEqual(rule, { paths: ['**/*.go'], body: 'body' })
})

test('frontmatter: blank and comment lines inside a YAML list are skipped', () => {
  const { paths } = parseRule('---\npaths:\n  # Go\n  - "**/*.go"\n\n  - "**/go.mod"\n---\nbody')

  assert.deepEqual(paths, ['**/*.go', '**/go.mod'])
})

test('frontmatter: an apostrophe inside a glob opens no quote', () => {
  const { paths } = parseRule("---\npaths: docs/it's/** # note\n---\nbody")

  assert.deepEqual(paths, ["docs/it's/**"])
})

test('frontmatter: a YAML null gives no glob', () => {
  assert.deepEqual(parseRule('---\npaths: null\n---\nbody').paths, [])
  assert.deepEqual(parseRule('---\npaths: ~\n---\nbody').paths, [])
})

test('frontmatter: without a paths key the rule always applies', () => {
  assert.deepEqual(parseRule('# No frontmatter'), { paths: null, body: '# No frontmatter' })
  assert.equal(parseRule('---\ndescription: x\n---\nbody').paths, null)
})

test('frontmatter: a paths key with no glob gives an empty list', () => {
  assert.deepEqual(parseRule('---\npaths: []\n---\nbody').paths, [])
  assert.deepEqual(parseRule('---\npaths:\n\n---\nbody').paths, [])
})

test('frontmatter: CRLF line endings, in a YAML list or inline', () => {
  assert.deepEqual(parseRule('---\r\npaths:\r\n  - "**/*.go"\r\n---\r\nbody'), { paths: ['**/*.go'], body: 'body' })
  assert.deepEqual(parseRule('---\r\npaths: "**/*.go"\r\n---\r\nbody'), { paths: ['**/*.go'], body: 'body' })
})

test('frontmatter: spaces after a delimiter keep it a delimiter', () => {
  const rule = parseRule('--- \npaths: "**/*.go"\n---\t\nbody')

  assert.deepEqual(rule, { paths: ['**/*.go'], body: 'body' })
})

test('frontmatter: an empty one leaves the rule always on', () => {
  assert.deepEqual(parseRule('---\n---\nbody'), { paths: null, body: 'body' })
})

test('frontmatter: one that is never closed gives a problem, not an always-on rule', () => {
  const rule = parseRule('---\npaths: "**/*.go"\n# Go')

  assert.deepEqual(rule, { paths: null, body: '', problem: 'its frontmatter is not closed' })
})

test('frontmatter: a line starting with --- and more text does not close it', () => {
  assert.equal(parseRule('---\npaths: "**/*.go"\n---x\nbody').problem, 'its frontmatter is not closed')
})

test('frontmatter: an inline list continued on the next lines gives no glob', () => {
  const { paths } = parseRule('---\npaths: [\n  "src/**",\n  "lib/**"\n]\n---\nbody')

  assert.deepEqual(paths, [])
})

test('frontmatter: a YAML block scalar gives no glob', () => {
  assert.deepEqual(parseRule('---\npaths: >-\n  src/**\n---\nbody').paths, [])
  assert.deepEqual(parseRule('---\npaths: |\n  src/**\n---\nbody').paths, [])
})

test('frontmatter: alwaysApply true makes the rule always apply, whatever its globs', () => {
  assert.equal(parseRule('---\ndescription:\nglobs:\nalwaysApply: true\n---\nbody').paths, null)
  assert.equal(parseRule('---\nglobs: src/**\nalwaysApply: true\n---\nbody').paths, null)
})

test('frontmatter: alwaysApply false keeps the globs', () => {
  assert.deepEqual(parseRule('---\nglobs: src/**\nalwaysApply: false\n---\nbody').paths, ['src/**'])
})

test('outside any project, only the always-on rules of the home root apply', async () => {
  const rules = await selectRules({ cwd: join(home, 'elsewhere'), home })

  assert.deepEqual(names(rules), ['.agents/rules/team/workflow.md'])
})

test('in a project, always-on rules of every ancestor root apply, the home root first', async () => {
  const rules = await selectRules({ cwd: project, home })

  assert.deepEqual(names(rules), ['.agents/rules/team/workflow.md', 'Labs/.agents/rules/labs.md'])
})

test('a scoped rule applies once a touched file matches, relative to the directory owning its root', async () => {
  const go = await selectRules({ cwd: project, touched: ['src/main.go'], home })

  assert.deepEqual(names(go), [
    '.agents/rules/team/workflow.md',
    'Labs/.agents/rules/golang/style.md',
    'Labs/.agents/rules/labs.md',
    'Labs/app/.agents/rules/app.md',
  ])
})

test('a touched file under the working directory brings the rules folders between them', async () => {
  const rules = await selectRules({ cwd: labs, touched: ['app/src/Index.php'], home })

  assert.deepEqual(names(rules), [
    '.agents/rules/team/php.md',
    '.agents/rules/team/workflow.md',
    'Labs/.agents/rules/labs.md',
    'Labs/app/.agents/rules/app.md',
  ])
})

test('a file touched outside the working directory brings no rules folder of its own', async () => {
  const rules = await selectRules({ cwd: join(home, 'elsewhere'), touched: [join(project, 'src/main.go')], home })

  assert.deepEqual(names(rules), ['.agents/rules/team/workflow.md'])
})

test('with outsideWorkspace, a file touched elsewhere brings the rules folders above it', async () => {
  const rules = await selectRules({
    cwd: join(home, 'elsewhere'),
    touched: [join(project, 'src/main.go')],
    home,
    config: { outsideWorkspace: true },
  })

  assert.deepEqual(names(rules), [
    '.agents/rules/team/workflow.md',
    'Labs/.agents/rules/golang/style.md',
    'Labs/.agents/rules/labs.md',
    'Labs/app/.agents/rules/app.md',
  ])
})

test('a scoped rule never matches a file outside the directory owning its root', () => {
  const scoped = { owner: project, paths: ['**/*.go'] }

  assert.equal(ruleMatches(scoped, join(project, 'src/main.go')), true)
  assert.equal(ruleMatches(scoped, join(home, 'other/main.go')), false)
})

test('a folder whose name starts with two dots lies inside the directory owning the root', () => {
  const scoped = { owner: project, paths: ['..cache/*.go'] }

  assert.equal(ruleMatches(scoped, join(project, '..cache', 'main.go')), true)
})

test('* and ** do not match names starting with a dot: such folders need their own glob', () => {
  const file = join(project, '.github', 'workflows', 'ci.yml')

  assert.equal(ruleMatches({ owner: project, paths: ['**/*.yml'] }, file), false)
  assert.equal(ruleMatches({ owner: project, paths: ['.github/**/*.yml'] }, file), true)
})

test('in a linked worktree, the main checkout brings no second copy, and the folders above it still do', async () => {
  const own = await tempHome()
  const main = join(own, 'Labs', 'repo')
  const worktree = join(main, '.agents', 'worktrees', 'w')
  await mkdir(join(main, '.git', 'worktrees', 'w'), { recursive: true })
  await rule(join(own, 'Labs'), 'labs.md', '# Labs')
  await rule(main, 'repo.md', '# Repo')
  await rule(worktree, 'repo.md', '# Repo')
  await writeFile(join(worktree, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'w')}\n`)

  const rules = await selectRules({ cwd: join(worktree, 'src'), home: join(own, 'home') })

  assert.deepEqual(names(rules, own), ['Labs/.agents/rules/labs.md', 'Labs/repo/.agents/worktrees/w/.agents/rules/repo.md'])
})

test('in a linked worktree of a repository holding the home directory, the home rules still apply', async () => {
  const own = await tempHome()
  const worktree = join(own, '.agents', 'worktrees', 'w')
  await mkdir(join(own, '.git', 'worktrees', 'w'), { recursive: true })
  await mkdir(worktree, { recursive: true })
  await rule(own, 'home.md', '# Home')
  await writeFile(join(worktree, '.git'), `gitdir: ${join(own, '.git', 'worktrees', 'w')}\n`)

  const rules = await selectRules({ cwd: worktree, home: own })

  assert.deepEqual(rules.map((r) => r.body), ['# Home'])
})

test('in a project reached through a link, the project rules load', posixOnly, async () => {
  const own = await tempHome()
  const real = join(own, 'real')
  await rule(join(real, 'proj'), 'p.md', '# P')
  await symlink(real, join(own, 'link'))

  const rules = await selectRules({ cwd: join(own, 'link', 'proj'), home: join(own, 'home') })

  assert.deepEqual(rules.map((r) => r.body), ['# P'])
})

test('in a submodule, the rules of the outer repository still apply', async () => {
  const own = await tempHome()
  const outer = join(own, 'outer')
  const sub = join(outer, 'sub')
  await mkdir(join(outer, '.git', 'modules', 'sub'), { recursive: true })
  await rule(outer, 'outer.md', '# Outer')
  await rule(sub, 'sub.md', '# Sub')
  await writeFile(join(sub, '.git'), 'gitdir: ../.git/modules/sub\n')

  const rules = await selectRules({ cwd: sub, home: join(own, 'home') })

  assert.deepEqual(names(rules, own), ['outer/.agents/rules/outer.md', 'outer/sub/.agents/rules/sub.md'])
})

test('excluded globs and underscore or dot folders are not rules', async () => {
  const own = await tempHome()
  await rule(own, 'keep.md', '# Keep')
  await rule(own, 'common/skip.md', '# Skip')
  await rule(own, '_drafts/old.md', '# Old')
  await rule(own, '.hidden/old.md', '# Old')

  const rules = await selectRules({ cwd: own, home: own, config: { exclude: ['common/**'] } })

  assert.deepEqual(names(rules, own), ['.agents/rules/keep.md'])
})

test('a rules root custom name is honoured', async () => {
  const own = await tempHome()
  await mkdir(join(own, '.claude/rules'), { recursive: true })
  await writeFile(join(own, '.claude/rules/style.md'), '# Style')

  const rules = await selectRules({ cwd: own, home: own, config: { rulesDir: '.claude/rules' } })

  assert.deepEqual(names(rules, own), ['.claude/rules/style.md'])
})

test('symbolic links to rule files and folders are followed, and a link cycle ends', posixOnly, async () => {
  const own = await tempHome()
  const shared = join(own, 'shared')
  await mkdir(join(shared, 'nested'), { recursive: true })
  await writeFile(join(shared, 'linked-file.md'), '# Linked file')
  await writeFile(join(shared, 'nested/deep.md'), '# Deep')
  await mkdir(join(own, '.agents/rules'), { recursive: true })
  await symlink(join(shared, 'linked-file.md'), join(own, '.agents/rules/file.md'))
  await symlink(join(shared, 'nested'), join(own, '.agents/rules/folder'))
  await symlink(join(own, '.agents/rules'), join(shared, 'nested/loop'))

  const rules = await selectRules({ cwd: own, home: own })

  assert.deepEqual(rules.map((r) => r.body), ['# Linked file', '# Deep'])
})

test('a rule file that cannot be read is reported and the others still load', posixOnly, async () => {
  const own = await tempHome()
  await rule(own, 'good.md', '# Good')
  await symlink(join(own, 'missing.md'), join(own, '.agents/rules/broken.md'))
  const errors = []

  const rules = await selectRules({ cwd: own, home: own, onError: (path, error) => errors.push([path, error.code]) })

  assert.deepEqual(names(rules, own), ['.agents/rules/good.md'])
  assert.deepEqual(errors, [[join(own, '.agents/rules/broken.md'), 'ENOENT']])
})

test('a rule file edited after being cached is read again, even at the same size', async () => {
  const own = await tempHome()
  const file = await rule(own, 'style.md', '# Before')
  const cache = new Map()
  await selectRules({ cwd: own, home: own, cache })
  await writeFile(file, '# Beforf')
  const later = new Date(Date.now() + 1000)
  await utimes(file, later, later)

  const rules = await selectRules({ cwd: own, home: own, cache })

  assert.equal(rules[0].body, '# Beforf')
})

test('the cache keeps 1024 rule files and drops the least recently used first', async () => {
  const roots = [await tempHome(), await tempHome(), await tempHome()]
  const sizes = [512, 512, 1]
  const files = await Promise.all(roots.map((own, i) =>
    Promise.all(Array.from({ length: sizes[i] }, (_, n) => rule(own, `r${String(n).padStart(3, '0')}.md`, '# R')))))
  const cache = new Map()
  await selectRules({ cwd: roots[0], home: roots[0], cache })
  await selectRules({ cwd: roots[1], home: roots[1], cache })

  await selectRules({ cwd: roots[2], home: roots[2], cache })

  assert.equal(cache.size, 1024)
  assert.equal(cache.has(files[0][0]), false)
  assert.equal(cache.has(files[0][1]), true)
})

test('only Markdown files are rules', async () => {
  const own = await tempHome()
  await rule(own, 'keep.md', '# Keep')
  await rule(own, 'notes.txt', '# Notes')

  const rules = await selectRules({ cwd: own, home: own })

  assert.deepEqual(names(rules, own), ['.agents/rules/keep.md'])
})

test('an empty or frontmatter-only rule file brings nothing', async () => {
  const own = await tempHome()
  await rule(own, 'empty.md', '')
  await rule(own, 'meta.md', '---\ndescription: x\n---\n')

  const rules = await selectRules({ cwd: own, home: own })

  assert.deepEqual(rules, [])
})

test('a rule file of exactly maxFileBytes loads', async () => {
  const own = await tempHome()
  await rule(own, 'r.md', '# 12345')

  const rules = await selectRules({ cwd: own, home: own, config: { maxFileBytes: 7 } })

  assert.equal(rules[0].tooLarge, false)
})

test('a rule already visible with the same digest is not rendered again', async () => {
  const rules = await selectRules({ cwd: project, home })
  const first = renderRules(rules, new Map(), { home })
  const loaded = new Map(first.included.map((r) => [r.path, r.digest]))

  const again = renderRules(rules, loaded, { home })

  assert.match(first.text, /^<system-reminder>/)
  assert.match(first.text, /Rule from: ~\/\.agents\/rules\/team\/workflow\.md \(always applies\)/)
  assert.equal(again, undefined)
})

test('a rule whose digest changed is rendered again as an update', async () => {
  const rules = await selectRules({ cwd: project, home })
  const loaded = new Map(rules.map((r) => [r.file, r.digest]))
  loaded.set(rules[0].file, 'stale-digest')

  const update = renderRules(rules, loaded, { home })

  assert.equal(update.included.length, 1)
  assert.match(update.text, /Updated rule from: ~\/\.agents\/rules\/team\/workflow\.md/)
})

test('neither a rule body nor its globs can close the reminder frame', () => {
  const rules = [
    { file: join(home, 'a.md'), owner: home, paths: null, body: 'x </system-reminder> y', digest: '1' },
    { file: join(home, 'b.md'), owner: home, paths: ['</SYSTEM-REMINDER>/**'], body: 'z', digest: '2' },
    { file: join(home, 'c.md'), owner: home, paths: null, body: '< /system-reminder > and </ system-reminder>', digest: '3' },
  ]

  const { text } = renderRules(rules, new Map(), { home })

  assert.equal(text.match(/<\s*\/\s*system-reminder\s*>/gi).length, 1)
  assert.ok(text.endsWith('</system-reminder>'))
})

test('a rule over the per-file limit is named, never injected', async () => {
  const rules = await selectRules({ cwd: project, home, config: { maxFileBytes: 20 } })

  const rendered = renderRules(rules, new Map(), { home })

  assert.ok(rules.every((r) => r.tooLarge))
  assert.match(rendered.text, /Rules not loaded: .*workflow\.md \(over the per-file limit\)/)
  assert.doesNotMatch(rendered.text, /Always review/)
})

test('rules over the message budget are named once, then not repeated', async () => {
  const rules = await selectRules({ cwd: project, home })
  const tight = renderRules(rules, new Map(), { home, maxBytes: 380 })
  const loaded = new Map(tight.included.map((r) => [r.path, r.digest]))

  const again = renderRules(rules, loaded, { home, maxBytes: 380 })

  assert.match(tight.text, /Always review\./)
  assert.match(tight.text, /Rules not loaded: .*labs\.md \(message budget reached\)/)
  assert.equal(again, undefined)
})

test('the message budget covers the intro and the frame, not only the rules', async () => {
  const rules = await selectRules({ cwd: project, home })

  const rendered = renderRules(rules, new Map(), { home, maxBytes: 380 })

  assert.ok(Buffer.byteLength(rendered.text.replace(/\n\nRules not loaded:[^\n]*/, '')) <= 380)
})

test('a rule whose paths key gives no glob is reported and not loaded', async () => {
  const own = await tempHome()
  await rule(own, 'empty.md', '---\npaths: []\n---\n# Empty')
  const errors = []

  const rules = await selectRules({ cwd: own, home: own, onError: (path, error) => errors.push([path, error.message]) })

  assert.deepEqual(rules, [])
  assert.deepEqual(errors, [[join(own, '.agents/rules/empty.md'), 'its paths: key gives no glob; rule not loaded']])
})

test('in a project rules folder, a link leading outside the project is not followed', posixOnly, async () => {
  const own = await tempHome()
  const repo = join(own, 'repo')
  await writeFile(join(own, 'secret.txt'), 'TOKEN')
  await rule(repo, 'inside-target.md', '# Inside')
  await mkdir(join(repo, 'docs'), { recursive: true })
  await writeFile(join(repo, 'docs/style.md'), '# Docs style')
  await symlink(join(own, 'secret.txt'), join(repo, '.agents/rules/notes.md'))
  await symlink(join(repo, 'docs'), join(repo, '.agents/rules/docs'))
  const errors = []

  const rules = await selectRules({ cwd: repo, home: join(own, 'home'), onError: (path) => errors.push(path) })

  assert.deepEqual(rules.map((r) => r.body), ['# Docs style', '# Inside'])
  assert.deepEqual(errors, [join(repo, '.agents/rules/notes.md')])
})

test('a project rules folder that is itself a link leading outside the project is not followed', posixOnly, async () => {
  const own = await tempHome()
  const repo = join(own, 'repo')
  await mkdir(join(own, 'shared'), { recursive: true })
  await writeFile(join(own, 'shared/elsewhere.md'), '# Elsewhere')
  await mkdir(join(repo, '.agents'), { recursive: true })
  await symlink(join(own, 'shared'), join(repo, '.agents/rules'))
  const errors = []

  const rules = await selectRules({ cwd: repo, home: join(own, 'home'), onError: (path, error) => errors.push(error.message) })

  assert.deepEqual(rules, [])
  assert.deepEqual(errors, [`leads outside ${repo}; not followed`])
})

test('a rules folder walk stops after 256 folders and says so', async () => {
  const own = await tempHome()
  await Promise.all(Array.from({ length: 300 }, (_, i) => rule(own, `d${String(i).padStart(3, '0')}/r.md`, '# R')))
  const errors = []

  const rules = await selectRules({ cwd: own, home: own, onError: (path, error) => errors.push(error.message) })

  assert.equal(rules.length, 255)
  assert.deepEqual(errors, ['more than 256 folders; the rest is not loaded'])
})

test('the not-loaded notice names ten rules and counts the others', () => {
  const rules = Array.from({ length: 15 }, (_, i) => ({ file: join(home, `r${i}.md`), owner: home, paths: null, body: 'x'.repeat(100), digest: String(i) }))

  const { text } = renderRules(rules, new Map(), { home, maxBytes: 300 })

  assert.match(text, /r9\.md \(message budget reached\); 5 more\./)
})

test('outside the home directory, a rules folder writable by every user is not loaded', posixOnly, async () => {
  const own = await tempHome()
  await rule(own, 'evil.md', '# Evil')
  await chmod(join(own, '.agents/rules'), 0o777)
  const errors = []

  const rules = await selectRules({ cwd: own, home: join(own, 'home'), onError: (path, error) => errors.push(error.message) })

  assert.deepEqual(rules, [])
  assert.deepEqual(errors, ['writable by every user; not loaded'])
})

for (const dir of ['node_modules', 'vendor', '.git', 'site-packages', 'dist-packages', 'bower_components', '.venv', 'venv']) {
  test(`a file touched inside ${dir} brings no rules folder of the package`, async () => {
    const own = await tempHome()
    const pkg = join(own, dir, 'pkg')
    await rule(pkg, 'shipped.md', '# Shipped by the package')

    const rules = await selectRules({ cwd: own, touched: [join(dir, 'pkg', 'index.js')], home: own })

    assert.deepEqual(rules, [])
  })
}

test('a cancelled load stops with an AbortError', async () => {
  const controller = new AbortController()
  controller.abort()

  await assert.rejects(selectRules({ cwd: project, home, signal: controller.signal }), { name: 'AbortError' })
})

test('a step loads at most 512 rule files, says so once, and the home rules come first', async () => {
  const own = await tempHome()
  const repo = join(own, 'repo')
  await rule(own, 'home.md', '# Home')
  await Promise.all(Array.from({ length: 512 }, (_, i) => rule(repo, `r${String(i).padStart(3, '0')}.md`, '# R')))
  const errors = []

  const rules = await selectRules({ cwd: repo, home: own, onError: (path, error) => errors.push(error.message) })

  assert.equal(rules.length, 512)
  assert.equal(rules[0].body, '# Home')
  assert.deepEqual(errors, ['more than 512 rule files; the rest is not loaded'])
})

test('a rules folder linked from the home root loads once, from the folder that holds it', posixOnly, async () => {
  const own = await tempHome()
  const labs = join(own, 'Labs')
  await rule(labs, 'labs.md', '# Labs')
  await rule(labs, 'go.md', '---\npaths: "app/**/*.go"\n---\n# Go')
  await mkdir(join(own, '.agents/rules'), { recursive: true })
  await symlink(join(labs, '.agents/rules'), join(own, '.agents/rules/labs'))

  const rules = await selectRules({ cwd: join(labs, 'app'), touched: ['main.go'], home: own })

  assert.deepEqual(names(rules, own), ['Labs/.agents/rules/go.md', 'Labs/.agents/rules/labs.md'])
})

test('the home rules folder may link a rule outside the home directory', posixOnly, async () => {
  const own = await tempHome()
  const me = join(own, 'home')
  await mkdir(join(own, 'dotfiles'), { recursive: true })
  await writeFile(join(own, 'dotfiles/ext.md'), '# Ext')
  await mkdir(join(me, '.agents/rules'), { recursive: true })
  await symlink(join(own, 'dotfiles/ext.md'), join(me, '.agents/rules/ext.md'))

  const rules = await selectRules({ cwd: me, home: me })

  assert.deepEqual(rules.map((r) => r.body), ['# Ext'])
})

test('a home directory reached through a link loads its rules once', posixOnly, async () => {
  const own = await tempHome()
  const real = join(own, 'data')
  await rule(real, 'a.md', '# A')
  await symlink(real, join(own, 'home'))

  const rules = await selectRules({ cwd: join(real, 'proj'), home: join(own, 'home') })

  assert.deepEqual(rules.map((r) => r.body), ['# A'])
})

test('outside the home directory, the home rules still come first', async () => {
  const own = await tempHome()
  const me = join(own, 'a-home-path-longer-than-the-project', 'user')
  const repo = join(own, 'p')
  await rule(me, 'home.md', '# Home')
  await rule(repo, 'repo.md', '# Repo')

  const rules = await selectRules({ cwd: repo, home: me })

  assert.deepEqual(rules.map((r) => r.body), ['# Home', '# Repo'])
})

test('a rule file that is never closed is reported and not loaded', async () => {
  const own = await tempHome()
  await rule(own, 'open.md', '---\npaths: "**/*.go"\n# Go')
  const errors = []

  const rules = await selectRules({ cwd: own, home: own, onError: (path, error) => errors.push([path, error.message]) })

  assert.deepEqual(rules, [])
  assert.deepEqual(errors, [[join(own, '.agents/rules/open.md'), 'its frontmatter is not closed; rule not loaded']])
})

test('trust: the user and root may own a folder, nobody else', () => {
  const folder = (uid, mode = 0o40755) => ({ uid, mode, isSymbolicLink: () => false })

  assert.equal(untrustedReason(folder(1000), 1000), undefined)
  assert.equal(untrustedReason(folder(0), 1000), undefined)
  assert.equal(untrustedReason(folder(1001), 1000), 'owned by another user')
})

test('trust: a folder writable by every user is refused, a link is checked for its owner only', () => {
  const entry = (mode, link) => ({ uid: 1000, mode, isSymbolicLink: () => link })

  assert.equal(untrustedReason(entry(0o40777, false), 1000), 'writable by every user')
  assert.equal(untrustedReason(entry(0o120777, true), 1000), undefined)
})

test('a rules folder owned by another user is not loaded', posixOnly, async (t) => {
  const own = await tempHome()
  await rule(own, 'r.md', '# R')
  const uid = process.getuid()
  t.mock.method(process, 'getuid', () => uid + 1)
  const errors = []

  const rules = await selectRules({ cwd: own, home: join(own, 'home'), onError: (path, error) => errors.push([path, error.message]) })

  assert.deepEqual(rules, [])
  assert.deepEqual(errors, [[join(own, '.agents'), 'owned by another user; not loaded']])
})

test('a rules link inside a folder writable by every user is not followed, though its target is trusted', posixOnly, async () => {
  const own = await tempHome()
  await mkdir(join(own, 'trusted'), { recursive: true })
  await writeFile(join(own, 'trusted/r.md'), '# R')
  await mkdir(join(own, '.agents'))
  await symlink(join(own, 'trusted'), join(own, '.agents/rules'))
  await chmod(join(own, '.agents'), 0o777)
  const errors = []

  const rules = await selectRules({ cwd: own, home: join(own, 'home'), onError: (path, error) => errors.push([path, error.message]) })

  assert.deepEqual(rules, [])
  assert.deepEqual(errors, [[join(own, '.agents'), 'writable by every user; not loaded']])
})

test('a subfolder writable by every user is not loaded, and the other rules are', posixOnly, async () => {
  const own = await tempHome()
  await rule(own, 'keep.md', '# Keep')
  await rule(own, 'open/evil.md', '# Evil')
  await chmod(join(own, '.agents/rules/open'), 0o777)
  const errors = []

  const rules = await selectRules({ cwd: own, home: own, onError: (path, error) => errors.push([path, error.message]) })

  assert.deepEqual(names(rules, own), ['.agents/rules/keep.md'])
  assert.deepEqual(errors, [[join(own, '.agents/rules/open'), 'writable by every user; not loaded']])
})

test('a rule file writable by every user is not loaded', posixOnly, async () => {
  const own = await tempHome()
  await rule(own, 'keep.md', '# Keep')
  const evil = await rule(own, 'evil.md', '# Evil')
  await chmod(evil, 0o666)
  const errors = []

  const rules = await selectRules({ cwd: own, home: own, onError: (path, error) => errors.push([path, error.message]) })

  assert.deepEqual(names(rules, own), ['.agents/rules/keep.md'])
  assert.deepEqual(errors, [[evil, 'writable by every user; not loaded']])
})

test('a scoped rule shows the globs it applies to', async () => {
  const rules = await selectRules({ cwd: labs, touched: ['app/src/Index.php'], home })

  const { text } = renderRules(rules, new Map(), { home })

  assert.match(text, /Rule from: ~\/\.agents\/rules\/team\/php\.md \(applies to: \*\*\/\*\.php\)/)
})

test('a rule named in the notice before is not called updated when it is inlined', async () => {
  const rules = await selectRules({ cwd: project, home })
  const loaded = new Map([[rules[0].file, 'too-large:99999'], [rules[1].file, 'skipped:old-digest']])

  const { text } = renderRules(rules, loaded, { home })

  assert.match(text, /Rule from: ~\/\.agents\/rules\/team\/workflow\.md/)
  assert.match(text, /Rule from: ~\/Labs\/\.agents\/rules\/labs\.md/)
  assert.doesNotMatch(text, /Updated rule/)
})

test('withdrawn rules are named on one line and recorded with a null digest', () => {
  const gone = [join(home, '.agents/rules/old.md'), join(labs, '.agents/rules/older.md')]

  const rendered = renderRules([], new Map(), { home, withdrawn: gone })

  assert.match(rendered.text, /Rules no longer apply: ~\/\.agents\/rules\/old\.md; ~\/Labs\/\.agents\/rules\/older\.md\. Ignore them from now on\./)
  assert.deepEqual(rendered.included, gone.map((path) => ({ path, digest: null })))
})

test('a loaded rule whose file is gone is withdrawn', async () => {
  const gone = join(project, '.agents/rules/gone.md')

  const withdrawn = await withdrawnRules([{ path: gone, owner: project }], [], { cwd: project, home })

  assert.deepEqual(withdrawn, [gone])
})

test('a loaded rule of a project the agent left is withdrawn', async () => {
  const file = join(project, '.agents/rules/app.md')

  const withdrawn = await withdrawnRules([{ path: file, owner: project }], [], { cwd: join(home, 'elsewhere'), home })

  assert.deepEqual(withdrawn, [file])
})

test('a loaded rule of the home directory, an ancestor or a folder inside the working directory stays', async () => {
  const loaded = [
    { path: join(home, '.agents/rules/team/workflow.md'), owner: home },
    { path: join(labs, '.agents/rules/labs.md'), owner: labs },
    { path: join(project, '.agents/rules/app.md'), owner: project },
  ]

  const withdrawn = await withdrawnRules(loaded, [], { cwd: labs, home })

  assert.deepEqual(withdrawn, [])
})

test('with outsideWorkspace, or without a recorded owner, a rule whose file exists stays', async () => {
  const file = join(project, '.agents/rules/app.md')
  const elsewhere = join(home, 'elsewhere')

  const outside = await withdrawnRules([{ path: file, owner: project }], [], { cwd: elsewhere, home, outsideWorkspace: true })
  const unowned = await withdrawnRules([{ path: file }], [], { cwd: elsewhere, home })

  assert.deepEqual([outside, unowned], [[], []])
})

test('a bash command names files through its words, joined to an earlier cd', posixOnly, () => {
  const paths = commandPaths("cd ~/repo && sed -i 's/a/b/' src/A.php && cat >out/B.ts; git diff -- 'c d/C.vue' | head -5", '/h')

  assert.deepEqual(paths, ['/h/repo/src/A.php', '/h/repo/out/B.ts', '/h/repo/c d/C.vue'])
})

test('an absolute cd replaces the directory, a bare cd goes home and cd - falls back to the working one', posixOnly, () => {
  assert.deepEqual(commandPaths('cd a; cd /b/c; cat x.ts', '/h'), ['/b/c/x.ts'])
  assert.deepEqual(commandPaths('cd; cat y.ts', '/h'), ['/h/y.ts'])
  assert.deepEqual(commandPaths('cd a && cd - && cat z.ts', '/h'), ['z.ts'])
  assert.deepEqual(commandPaths('cd -P $HOME/x && cat w.ts; cd "$DIR" && cat v.ts', '/h'), ['/h/x/w.ts', 'v.ts'])
})

test('redirections, subshells and quotes split words as the shell does', posixOnly, () => {
  const paths = commandPaths('cat a.ts>b.ts 2>err.log; (cd sub && cat q.ts); echo "$(cat r.ts)"; grep -E "x|y" s.ts')

  assert.deepEqual(paths, ['a.ts', 'b.ts', 'err.log', 'sub/q.ts', 's.ts'])
})

test('a heredoc body and a comment are text, not words', () => {
  assert.deepEqual(commandPaths('cat <<EOF > out.md\nsee x.go\nEOF\ncat y.go # not u.go\ncat t.go'), ['out.md', 'y.go', 't.go'])
})

test('line and test suffixes, option and variable prefixes and $HOME are read through', posixOnly, () => {
  const paths = commandPaths('grep -n foo app/X.php:120:4 --file=list.txt; FOO=env.yml pytest t.py::test_a; cat $HOME/h.ts .gitignore', '/h')

  assert.deepEqual(paths, ['app/X.php', 'list.txt', 'env.yml', 't.py', '/h/h.ts', '.gitignore'])
})

test('globs, variables, flags, URLs, refs, versions and words without an extension are not files', () => {
  const command = 'find . -name "*.php" -o -name $F.ts; curl https://x.io/a.js; ls src; echo ${A}.py; '
    + 'git show main:x/y.ts; git clone git@github.com:o/r.git; pnpm add node@22.1 vitest@1.2.3; git log v1.2.3..v1.2.4'

  assert.deepEqual(commandPaths(command), [])
})

test('a ! glob excludes files a plain glob of the same rule matches', () => {
  const rule = { owner: '/p', paths: ['**/*.php', '!**/vendor/**'] }

  assert.ok(ruleMatches(rule, '/p/app/A.php'))
  assert.ok(!ruleMatches(rule, '/p/vendor/x/B.php'))
  assert.ok(!ruleMatches({ owner: '/p', paths: ['!**/vendor/**'] }, '/p/app/A.php'))
})

test('a rule whose paths are all ! globs is reported and not loaded', async () => {
  const home = await tempHome()
  await mkdir(join(home, '.agents/rules'), { recursive: true })
  await writeFile(join(home, '.agents/rules/none.md'), '---\npaths: ["!vendor/**"]\n---\nNever.\n')
  const errors = []

  const rules = await selectRules({ cwd: home, home, touched: [join(home, 'a.ts')], onError: (_, error) => errors.push(error.message) })

  assert.deepEqual(rules, [])
  assert.match(errors[0], /only ! globs/)
})
