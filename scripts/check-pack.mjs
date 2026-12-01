// Fails when the npm tarball would miss a file DSH loads or ship one it should not.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
const [{ files }] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8' }))
const packed = new Set(files.map((file) => file.path))

const targets = Object.values(manifest.exports).map((target) => target.replace(/^\.\//, ''))
const expected = [
  manifest.dsh.bundle.patch.replace(/^\.\//, ''),
  ...targets.filter((target) => !target.includes('*')),
  'locale/en.json',
  'locale/fr.json',
  'locale/zh.json',
  'config.js',
  'rules.js',
  'README.md',
  'LICENSE',
]
const missing = expected.filter((file) => !packed.has(file))
const unwanted = [...packed].filter((file) => /^(test|scripts|\.github|node_modules)\//.test(file))

if (missing.length > 0 || unwanted.length > 0) {
  console.error(`Missing from the package: ${missing.join(', ') || 'none'}`)
  console.error(`Not meant for the package: ${unwanted.join(', ') || 'none'}`)
  process.exit(1)
}
console.log(`Package holds ${packed.size} files: ${[...packed].sort().join(', ')}`)
