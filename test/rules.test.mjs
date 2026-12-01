import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { parseRule, renderRules, ruleMatches, selectRules } from '../rules.js'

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

const names = (rules, base = home) => rules.map((r) => r.file.slice(base.length + 1))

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

test('symbolic links to rule files and folders are followed, and a link cycle ends', async () => {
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

test('a rule file that cannot be read is reported and the others still load', async () => {
  const own = await tempHome()
  await rule(own, 'good.md', '# Good')
  await symlink(join(own, 'missing.md'), join(own, '.agents/rules/broken.md'))
  const errors = []

  const rules = await selectRules({ cwd: own, home: own, onError: (path, error) => errors.push([path, error.code]) })

  assert.deepEqual(names(rules, own), ['.agents/rules/good.md'])
  assert.deepEqual(errors, [[join(own, '.agents/rules/broken.md'), 'ENOENT']])
})

test('a rule file edited after being cached is read again', async () => {
  const own = await tempHome()
  const file = await rule(own, 'style.md', '# Before')
  const cache = new Map()
  await selectRules({ cwd: own, home: own, cache })
  await writeFile(file, '# After, longer')

  const rules = await selectRules({ cwd: own, home: own, cache })

  assert.equal(rules[0].body, '# After, longer')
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

test('in a project rules folder, a link leading outside the project is not followed', async () => {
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

test('a project rules folder that is itself a link leading outside the project is not followed', async () => {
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

test('outside the home directory, a rules folder writable by every user is not loaded', async () => {
  const own = await tempHome()
  await rule(own, 'evil.md', '# Evil')
  await chmod(join(own, '.agents/rules'), 0o777)
  const errors = []

  const rules = await selectRules({ cwd: own, home: join(own, 'home'), onError: (path, error) => errors.push(error.message) })

  assert.deepEqual(rules, [])
  assert.deepEqual(errors, ['writable by every user; not loaded'])
})

test('a file touched inside node_modules brings no rules folder of the package', async () => {
  const own = await tempHome()
  const pkg = join(own, 'node_modules/pkg')
  await rule(pkg, 'shipped.md', '# Shipped by the package')

  const rules = await selectRules({ cwd: own, touched: ['node_modules/pkg/index.js'], home: own })

  assert.deepEqual(rules, [])
})

test('a cancelled load stops with an AbortError', async () => {
  const controller = new AbortController()
  controller.abort()

  await assert.rejects(selectRules({ cwd: project, home, signal: controller.signal }), { name: 'AbortError' })
})
