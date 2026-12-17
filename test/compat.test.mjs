import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import semver from 'semver'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

// DSH checks engines.dsh with prereleases included, and releases often.
// The range must stay open above the minimum so a new DSH release needs no plugin release.
const accepted = ['0.2.2-rc.5', '0.2.2', '0.2.3-alpha.4', '0.3.0-rc.2', '0.3.0', '0.4.1-alpha.1', '1.0.0', '2.7.3-rc.1']
const refused = ['0.2.2-rc.4', '0.2.1', '0.1.9']

function check(label, range, versions, expected) {
  for (const version of versions) {
    assert.equal(
      semver.satisfies(version, range, { includePrerelease: true }),
      expected,
      `${label} ${range} ${expected ? 'must accept' : 'must refuse'} ${version}`,
    )
  }
}

test('engines.dsh accepts every later DSH and refuses older ones', () => {
  check('engines.dsh', pkg.engines.dsh, accepted, true)
  check('engines.dsh', pkg.engines.dsh, refused, false)
})

test('the optional @deepseek-ai peers do not cap the version', () => {
  check('dsh-llm peer', pkg.peerDependencies['@deepseek-ai/dsh-llm'], accepted, true)
  check('schemastery peer', pkg.peerDependencies['@deepseek-ai/schemastery'], ['3.19.0', '3.20.1', '3.21.0', '4.0.0'], true)
})
