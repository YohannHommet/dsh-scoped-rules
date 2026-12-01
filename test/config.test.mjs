import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Config } from '../config.js'

test('the defaults load .agents/rules and nothing outside the working directory', () => {
  const config = Config({})

  assert.equal(config.rulesDir, '.agents/rules')
  assert.equal(config.outsideWorkspace, false)
})

test('rulesDir accepts a folder below the directory owning it', () => {
  assert.equal(Config({ rulesDir: '.claude/rules' }).rulesDir, '.claude/rules')
})

for (const rulesDir of ['/etc', 'C:/rules', '\\rules', '..', '../rules', 'a/../../rules', '.', './', '']) {
  test(`rulesDir rejects ${JSON.stringify(rulesDir)}`, () => {
    assert.throws(() => Config({ rulesDir }))
  })
}

for (const key of ['maxBytes', 'maxFileBytes']) {
  test(`${key} rejects 0`, () => {
    assert.throws(() => Config({ [key]: 0 }))
  })
}
