// Fails when the tarball would miss a file DSH loads or ship one it should not.
// Usage: node scripts/check-pack.mjs [tarball]; without one, packs with pnpm, as the release does.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function pack() {
  const dir = mkdtempSync(join(tmpdir(), 'scoped-rules-pack-'))
  execFileSync('pnpm', ['pack', '--pack-destination', dir], { stdio: 'ignore' })
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
  return join(dir, readdirSync(dir)[0])
}

const tarball = process.argv[2] ?? pack()
const listing = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
const packed = new Set(listing.split('\n').filter(Boolean).map((file) => file.replace(/^package\//, '')))

const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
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
