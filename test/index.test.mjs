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
  await mkdir(join(project, '.agents/rules'), { recursive: true })
  await writeFile(join(project, '.agents/rules/go.md'), '---\npaths: "**/*.go"\n---\n# Go\n\ngofmt.')
})

after(() => rm(home, { recursive: true, force: true }))

/** A Cordis context with only what the plugin uses, and an agent whose session holds `events`. */
function harness({ ensure = async () => project, events = [] } = {}) {
  const handlers = {}
  const warnings = []
  const ctx = {
    on: (name, handler) => { handlers[name] = handler },
    workingDirectory: { ensure },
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
  const step = ({ step = 2, decision = { kind: 'enter', messages: [prompt] }, signal = new AbortController().signal } = {}) =>
    handlers['agent/pre-step']({ agent, messages: decision.messages ?? [], step, signal }, async () => decision)
  const touch = (file_path, result = {}) =>
    handlers['tools/result']({ name: 'read', arguments: { file_path }, agent, signal: new AbortController().signal }, result)
  return { agent, prompt, step, touch, warnings }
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
  const first = await harness().step()
  const logged = injected(first)[0]
  const { step } = harness({ events: [{ type: 'user/message', data: logged }] })

  const decision = await step()

  assert.deepEqual(injected(decision), [])
})

test('a file read by the agent brings its scoped rule at the next step, once', async () => {
  const { step, touch } = harness()
  await step()
  touch('src/main.go')

  const decision = await step()
  const later = await step()

  assert.deepEqual(ruleNames(decision), ['.agents/rules/always.md', 'app/.agents/rules/go.md'])
  assert.deepEqual(ruleNames(later), ['.agents/rules/always.md'])
})

test('a failed tool call touches nothing', async () => {
  const { step, touch } = harness()
  touch('src/main.go', { isError: true })

  const decision = await step()

  assert.deepEqual(ruleNames(decision), ['.agents/rules/always.md'])
})

test('a rejected step and an empty first step pass through and keep the touches', async () => {
  const { step, touch } = harness()
  touch('src/main.go')
  const rejected = { kind: 'reject' }
  const empty = { kind: 'enter', messages: [] }

  const afterReject = await step({ decision: rejected })
  const afterEmpty = await step({ step: 1, decision: empty })
  const next = await step()

  assert.equal(afterReject, rejected)
  assert.equal(afterEmpty, empty)
  assert.ok(ruleNames(next).includes('app/.agents/rules/go.md'))
})

test('when the working directory fails, the step runs without rules and the touches wait for the next one', async () => {
  let fail = true
  const { step, touch, warnings } = harness({
    ensure: async () => {
      if (fail) throw new Error('worktree gone')
      return project
    },
  })
  touch('src/main.go')

  const degraded = await step()
  fail = false
  const recovered = await step()

  assert.deepEqual(injected(degraded), [])
  assert.equal(warnings.length, 1)
  assert.ok(ruleNames(recovered).includes('app/.agents/rules/go.md'))
})

test('a cancelled step throws and keeps the touches', async () => {
  const controller = new AbortController()
  controller.abort()
  const { step, touch } = harness({
    ensure: async (_agent, signal) => {
      signal.throwIfAborted()
      return project
    },
  })
  touch('src/main.go')

  await assert.rejects(step({ signal: controller.signal }), { name: 'AbortError' })
  const decision = await step()

  assert.ok(ruleNames(decision).includes('app/.agents/rules/go.md'))
})

test('a broken rule file is reported once across steps, and the other rules still load', async () => {
  const broken = join(home, '.agents/rules/broken.md')
  await symlink(join(home, 'nowhere.md'), broken)
  const { step, warnings } = harness()

  const first = await step()
  await step()

  assert.deepEqual(ruleNames(first), ['.agents/rules/always.md'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0][1], /broken\.md$/)
  await rm(broken)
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
  await step()
  duringLoad = () => {}

  const decision = await step()

  assert.ok(ruleNames(decision).includes('app/.agents/rules/go.md'))
})
