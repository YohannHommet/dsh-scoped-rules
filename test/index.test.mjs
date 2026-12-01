import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { apply } from '../index.js'

let home
let project

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'scoped-rules-index-'))
  project = join(home, 'app')
  // os.homedir() reads HOME, so the plugin sees the fixture as the user's home.
  process.env.HOME = home
  await mkdir(join(home, '.agents/rules'), { recursive: true })
  await writeFile(join(home, '.agents/rules/always.md'), '# Always\n\nReview first.')
  await writeFile(join(home, '.agents/rules/notes.md'), '---\npaths: "notes/**"\n---\n# Notes\n\nShort lines.')
  await mkdir(join(project, '.agents/rules'), { recursive: true })
  await writeFile(join(project, '.agents/rules/go.md'), '---\npaths: "**/*.go"\n---\n# Go\n\ngofmt.')
})

after(() => rm(home, { recursive: true, force: true }))

/**
 * A Cordis context with only what the plugin uses, and an agent whose session log records the
 * messages of every step that runs, as DSH does.
 */
function harness({ ensure = async () => project, directory = () => project } = {}) {
  const handlers = {}
  const warnings = []
  const events = []
  const ctx = {
    on: (name, handler) => { handlers[name] = handler },
    workingDirectory: { ensure, get: () => directory() },
    logger: { warn: (...args) => warnings.push(args) },
  }
  apply(ctx, {})
  const agent = {
    session: {
      surface: { nodes: events.map((_, seq) => seq) },
      eventAt: (seq) => events[seq],
    },
  }
  const prompt = { role: 'user', content: [{ type: 'text', text: 'hi' }] }
  const step = async ({ step = 2, decision = { kind: 'enter', messages: [prompt] }, claimed, signal = new AbortController().signal, runs = true } = {}) => {
    const result = await handlers['agent/pre-step'](
      { agent, messages: claimed ?? decision.messages ?? [], step, signal },
      async () => decision,
    )
    if (runs && result.kind === 'enter') {
      for (const message of result.messages) events.push({ type: 'user/message', data: message })
      agent.session.surface.nodes = events.map((_, seq) => seq)
    }
    return result
  }
  const tool = (name, file_path, result = {}) =>
    handlers['tools/result']({ name, arguments: { file_path }, agent, signal: new AbortController().signal }, result)
  const touch = (file_path, result) => tool('read', file_path, result)
  return { prompt, step, tool, touch, warnings }
}

const injected = (decision) => decision.messages.filter((m) => m.source?.kind === 'scoped-rules')
const ruleNames = (decision) => injected(decision).flatMap((m) => m.source.rules.map((r) => r.path.slice(home.length + 1)))

test('the first step gets the always-on rules right after the user prompt', async () => {
  const { prompt, step } = harness()

  const decision = await step({ step: 1 })

  assert.equal(decision.messages[0], prompt)
  assert.deepEqual(ruleNames(decision), ['.agents/rules/always.md'])
  assert.match(decision.messages[1].content[0].text, /Review first\./)
})

test('a rule already in the session log is not injected again', async () => {
  const { step } = harness()
  await step({ step: 1 })

  const decision = await step()

  assert.deepEqual(injected(decision), [])
})

test('a file read by the agent brings its scoped rule at the next step', async () => {
  const { step, touch } = harness()
  await step({ step: 1 })
  touch('src/main.go')

  const decision = await step()

  assert.deepEqual(ruleNames(decision), ['app/.agents/rules/go.md'])
})

test('a file written or edited by the agent counts as touched', async () => {
  const { step, tool } = harness()
  await step({ step: 1 })
  tool('write', 'src/new.go')
  tool('edit', join(home, 'notes/todo.md'))

  const decision = await step()

  assert.deepEqual(ruleNames(decision), ['.agents/rules/notes.md', 'app/.agents/rules/go.md'])
})

test('other tools touch nothing', async () => {
  const { step, tool } = harness()
  await step({ step: 1 })
  tool('grep', 'src/main.go')

  const decision = await step()

  assert.deepEqual(injected(decision), [])
})

test('a failed tool call touches nothing', async () => {
  const { step, touch } = harness()
  await step({ step: 1 })
  touch('src/main.go', { isError: true })

  const decision = await step()

  assert.deepEqual(injected(decision), [])
})

test('a path starting with ~/ names the home directory', async () => {
  const { step, touch } = harness()
  await step({ step: 1 })
  touch('~/notes/todo.md')

  const decision = await step()

  assert.deepEqual(ruleNames(decision), ['.agents/rules/notes.md'])
})

test('a relative path is resolved against the working directory of the tool call', async () => {
  let cwd = project
  const { step, touch } = harness({ ensure: async () => cwd, directory: () => cwd })
  await step({ step: 1 })
  touch('src/main.go')
  cwd = home

  const decision = await step()

  assert.deepEqual(ruleNames(decision), ['app/.agents/rules/go.md'])
})

test('a rejected step passes through and keeps the touches', async () => {
  const { step, touch } = harness()
  await step({ step: 1 })
  touch('src/main.go')
  const rejected = { kind: 'reject' }

  const passed = await step({ decision: rejected })
  const next = await step()

  assert.equal(passed, rejected)
  assert.deepEqual(ruleNames(next), ['app/.agents/rules/go.md'])
})

test('an empty first step passes through and keeps the touches', async () => {
  const { step, touch } = harness()
  touch('src/main.go')
  const empty = { kind: 'enter', messages: [] }

  const passed = await step({ step: 1, decision: empty })
  const next = await step()

  assert.equal(passed, empty)
  assert.ok(ruleNames(next).includes('app/.agents/rules/go.md'))
})

test('a continuation emptied by an earlier listener stays empty, so the turn ends', async () => {
  const { prompt, step, touch } = harness()
  await step({ step: 1 })
  touch('src/main.go')
  const emptied = { kind: 'enter', messages: [] }

  const passed = await step({ decision: emptied, claimed: [prompt] })

  assert.equal(passed, emptied)
})

test('a step that does not run after the rules were added gets them again at the next step', async () => {
  const { step, touch } = harness()
  await step({ step: 1 })
  touch('src/main.go')

  await step({ runs: false })
  const next = await step()

  assert.deepEqual(ruleNames(next), ['app/.agents/rules/go.md'])
})

test('rules dropped at two steps in a row still come at the next step that runs', async () => {
  const { step, touch } = harness()
  await step({ step: 1 })
  touch('src/main.go')

  await step({ runs: false })
  await step({ runs: false })
  const next = await step()

  assert.deepEqual(ruleNames(next), ['app/.agents/rules/go.md'])
})

test('once its rules are in the log, a touched file is not carried further', async () => {
  const { step, touch } = harness()
  await step({ step: 1 })
  touch('src/main.go')
  await step()

  const next = await step()

  assert.deepEqual(injected(next), [])
})

test('when the working directory fails, the step runs without rules and the touches wait for the next one', async () => {
  let fail = false
  const { step, touch, warnings } = harness({
    ensure: async () => {
      if (fail) throw new Error('worktree gone')
      return project
    },
  })
  await step({ step: 1 })
  touch('src/main.go')
  fail = true

  const degraded = await step()
  fail = false
  const recovered = await step()

  assert.deepEqual(injected(degraded), [])
  assert.equal(warnings.length, 1)
  assert.deepEqual(ruleNames(recovered), ['app/.agents/rules/go.md'])
})

test('a step cancelled while the rules load throws and keeps the touches', async () => {
  const controller = new AbortController()
  const { step, touch } = harness({
    ensure: async () => {
      controller.abort()
      return project
    },
  })
  touch('src/main.go')

  await assert.rejects(step({ signal: controller.signal }), { name: 'AbortError' })
  const decision = await step()

  assert.ok(ruleNames(decision).includes('app/.agents/rules/go.md'))
})

test('a broken rule file is reported once across steps, and the other rules still load', async (t) => {
  const broken = join(home, '.agents/rules/broken.md')
  await symlink(join(home, 'nowhere.md'), broken)
  t.after(() => rm(broken))
  const { step, warnings } = harness()

  const first = await step({ step: 1 })
  await step()

  assert.deepEqual(ruleNames(first), ['.agents/rules/always.md'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0][1], /broken\.md$/)
})

test('a file touched while the rules load is kept for the next step', async () => {
  let duringLoad = () => {}
  const { step, touch } = harness({
    ensure: async () => {
      duringLoad()
      return project
    },
  })
  duringLoad = () => touch('src/main.go')
  await step({ step: 1 })
  duringLoad = () => {}

  const decision = await step()

  assert.deepEqual(ruleNames(decision), ['app/.agents/rules/go.md'])
})
