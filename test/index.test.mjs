import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { after, before, test } from 'node:test'
import { apply } from '../index.js'

let home
let project

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'scoped-rules-index-'))
  project = join(home, 'app')
  // os.homedir() reads HOME (USERPROFILE on Windows), so the plugin sees the fixture as the user's home.
  process.env.HOME = home
  process.env.USERPROFILE = home
  await mkdir(join(home, '.agents/rules'), { recursive: true })
  await writeFile(join(home, '.agents/rules/always.md'), '# Always\n\nReview first.')
  await writeFile(join(home, '.agents/rules/notes.md'), '---\npaths: "notes/**"\n---\n# Notes\n\nShort lines.')
  await mkdir(join(project, '.agents/rules'), { recursive: true })
  await writeFile(join(project, '.agents/rules/go.md'), '---\npaths: "**/*.go"\n---\n# Go\n\ngofmt.')
  await mkdir(join(home, 'other/.agents/rules'), { recursive: true })
  await writeFile(join(home, 'other/.agents/rules/other.md'), '# Other\n\nOther project.')
})

after(() => rm(home, { recursive: true, force: true }))

/**
 * A Cordis context with only what the plugin uses, and an agent whose session log records the
 * messages of every step that runs, as DSH does. `log` adds a message to the log; `drop`
 * removes the matching ones from the surface, as compaction does.
 */
function harness({ ensure = async () => project, directory = () => project, config = {} } = {}) {
  const handlers = {}
  const warnings = []
  const events = []
  const dropped = new Set()
  const ctx = {
    on: (name, handler) => { handlers[name] = handler },
    workingDirectory: { ensure, get: () => directory() },
    logger: { warn: (...args) => warnings.push(args) },
  }
  apply(ctx, config)
  const agent = {
    session: {
      surface: { get nodes() { return events.map((_, seq) => seq).filter((seq) => !dropped.has(seq)) } },
      eventAt: (seq) => events[seq],
    },
  }
  const log = (message) => events.push({ type: 'user/message', data: message })
  const drop = (match) => events.forEach((event, seq) => match(event.data) && dropped.add(seq))
  const prompt = { role: 'user', content: [{ type: 'text', text: 'hi' }] }
  const step = async ({ step = 2, decision = { kind: 'enter', messages: [prompt] }, claimed, signal = new AbortController().signal, runs = true } = {}) => {
    const result = await handlers['agent/pre-step'](
      { agent, messages: claimed ?? decision.messages ?? [], step, signal },
      async () => decision,
    )
    if (runs && result.kind === 'enter') result.messages.forEach(log)
    return result
  }
  const tool = (name, file_path, result = {}, signal = new AbortController().signal) =>
    handlers['tools/result']({ name, arguments: { file_path }, agent, signal }, result)
  const touch = (file_path, result) => tool('read', file_path, result)
  const shell = (command, { workdir, result = {} } = {}) =>
    handlers['tools/result']({ name: 'bash', arguments: { command, workdir }, agent, signal: new AbortController().signal }, result)
  return { agent, drop, log, prompt, shell, step, tool, touch, warnings }
}

const injected = (decision) => decision.messages.filter((m) => m.source?.kind === 'scoped-rules')
const ruleNames = (decision) => injected(decision).flatMap((m) => m.source.rules.map((r) => r.path.slice(home.length + 1).split(sep).join('/')))
const isRules = (message) => message.source?.kind === 'scoped-rules'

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

test('a file named in a bash command counts as touched, even when the command fails', { skip: process.platform === 'win32' }, async () => {
  const { step, shell } = harness()
  await step({ step: 1 })
  shell(`go vet ./... && cat main.go | head; cat ${join(home, 'notes/todo.md')}`, { workdir: 'src', result: { isError: true } })

  const decision = await step()

  assert.deepEqual(ruleNames(decision), ['.agents/rules/notes.md', 'app/.agents/rules/go.md'])
})

test('a bash command naming no file touches nothing', async () => {
  const { step, shell } = harness()
  await step({ step: 1 })
  shell('ls src && find . -name "*.go"')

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

test('rules of a step that does not run come again, however many steps are dropped', async () => {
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

test('a broken rule file is reported once across steps, and the other rules still load', { skip: process.platform === 'win32' }, async (t) => {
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

test('the plugin config is applied: an excluded rule is not injected', async () => {
  const { step } = harness({ config: { exclude: ['always.md'] } })

  const decision = await step({ step: 1 })

  assert.deepEqual(injected(decision), [])
})

test('with outsideWorkspace, a file touched elsewhere brings the rules of its folders', async () => {
  const { step, touch } = harness({ config: { outsideWorkspace: true } })
  await step({ step: 1 })
  touch(join(home, 'other/todo.txt'))

  const decision = await step()

  assert.deepEqual(ruleNames(decision), ['other/.agents/rules/other.md'])
})

test('after compaction drops the rules message, the always-on rules come back', async () => {
  const { drop, step } = harness()
  await step({ step: 1 })
  await step()
  drop(isRules)

  const decision = await step()

  assert.deepEqual(ruleNames(decision), ['.agents/rules/always.md'])
})

test('with several claimed messages, the rules come after the last one and before the runtime context', async () => {
  const { step } = harness()
  const first = { role: 'user', content: [{ type: 'text', text: 'one' }] }
  const second = { role: 'user', content: [{ type: 'text', text: 'two' }] }
  const context = { role: 'user', content: [{ type: 'text', text: 'context' }] }

  const decision = await step({ step: 1, decision: { kind: 'enter', messages: [first, second, context] }, claimed: [first, second] })

  assert.deepEqual(decision.messages.map((m) => (isRules(m) ? 'rules' : m.content[0].text)), ['one', 'two', 'rules', 'context'])
})

test('a deleted rule is withdrawn once', async () => {
  const dir = join(home, 'gone')
  const file = join(dir, '.agents/rules/temp.md')
  await mkdir(join(dir, '.agents/rules'), { recursive: true })
  await writeFile(file, '# Temp')
  const { step } = harness({ ensure: async () => dir, directory: () => dir })
  await step({ step: 1 })
  await unlink(file)

  const withdrawal = await step()
  const next = await step()

  assert.match(injected(withdrawal)[0].content[0].text, /Rules no longer apply: ~\/gone\/\.agents\/rules\/temp\.md\. Ignore them from now on\./)
  assert.deepEqual(injected(withdrawal)[0].source.rules, [{ path: file, digest: null }])
  assert.deepEqual(injected(next), [])
})

test('moving to another project withdraws the rules of the one left', async () => {
  let cwd = project
  const { step, touch } = harness({ ensure: async () => cwd, directory: () => cwd })
  await step({ step: 1 })
  touch('src/main.go')
  await step()
  cwd = join(home, 'other')

  const decision = await step()

  assert.match(injected(decision)[0].content[0].text, /Rules no longer apply: ~\/app\/\.agents\/rules\/go\.md\./)
})

test('a scoped rule of a folder inside the working directory stays when nothing is touched', async () => {
  const { step, touch } = harness({ ensure: async () => home, directory: () => home })
  await step({ step: 1 })
  touch('app/src/main.go')
  await step()

  const decision = await step()

  assert.deepEqual(injected(decision), [])
})

for (const rules of [{}, [null], [{ path: 1, digest: 'x' }]]) {
  test(`a scoped-rules message whose rules are ${JSON.stringify(rules)} is ignored`, async () => {
    const { log, step } = harness()
    log({ role: 'user', content: [], source: { kind: 'scoped-rules', rules } })

    const decision = await step({ step: 1 })

    assert.deepEqual(ruleNames(decision), ['.agents/rules/always.md'])
  })
}

test('when the session log cannot be read, the step runs without rules and the touches wait', async () => {
  const { agent, log, prompt, step, touch, warnings } = harness()
  log(prompt)
  const eventAt = agent.session.eventAt
  agent.session.eventAt = () => { throw new Error('log gone') }
  touch('src/main.go')

  const degraded = await step({ step: 1 })
  agent.session.eventAt = eventAt
  const recovered = await step()

  assert.deepEqual(degraded.messages, [prompt])
  assert.equal(warnings.length, 1)
  assert.ok(ruleNames(recovered).includes('app/.agents/rules/go.md'))
})

test('a step already cancelled passes through untouched', async () => {
  const { step } = harness()
  const controller = new AbortController()
  controller.abort()
  const decision = { kind: 'enter', messages: [{ role: 'user', content: [] }] }

  const passed = await step({ step: 1, decision, signal: controller.signal })

  assert.equal(passed, decision)
})

test('a tool call cancelled before its result touches nothing', async () => {
  const { step, tool } = harness()
  await step({ step: 1 })
  const controller = new AbortController()
  controller.abort()
  tool('read', 'src/main.go', {}, controller.signal)

  const decision = await step()

  assert.deepEqual(injected(decision), [])
})

test('a path is taken as given, spaces included, as DSH reads it', async () => {
  const { step, touch } = harness()
  await step({ step: 1 })
  touch(' src/main.go ')

  const decision = await step()

  assert.deepEqual(injected(decision), [])
})
