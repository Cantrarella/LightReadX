/**
 * 将 `dist/` 打包成前端热更新补丁 `web-ota.zip` + `ota-manifest.json` + `SHA256SUMS`。
 * 用法：node scripts/pack-web-ota.mjs --version 2.12.0-ota.1 --notes "修复说明"
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { zipSync } from 'fflate'

const args = process.argv.slice(2)
const arg = name => {
  const idx = args.indexOf(`--${name}`)
  return idx >= 0 ? (args[idx + 1] ?? '') : ''
}

const root = process.cwd()
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const baseNativeVersion = pkg.version
const otaVersion = arg('version') || `${baseNativeVersion}-ota.${Date.now().toString(36)}`
const notes = arg('notes') || ''
const distDir = path.join(root, 'dist')
const outDir = path.join(root, 'ota-out')

if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  throw new Error('dist/index.html 不存在，请先运行 npm run build')
}

const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8')
const jsMatch = indexHtml.match(/<script[^>]+type="module"[^>]+src="\/?([^"]+)"/)
if (!jsMatch) throw new Error('无法从 dist/index.html 解析入口 JS')
const entryJs = jsMatch[1].replace(/^\/+/, '')
const entryCss = [...indexHtml.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="\/?([^"]+)"/g)]
  .map(m => m[1].replace(/^\/+/, ''))

const manifest = {
  otaVersion,
  minNativeVersion: baseNativeVersion,
  baseNativeVersion,
  entryJs,
  entryCss,
  notes,
}

const entries = {}
function walk(dir, relBase = '') {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name)
    const rel = relBase ? `${relBase}/${name}` : name
    const stat = fs.statSync(full)
    if (stat.isDirectory()) walk(full, rel)
    else entries[rel] = new Uint8Array(fs.readFileSync(full))
  }
}
walk(distDir)
entries['ota-manifest.json'] = new TextEncoder().encode(JSON.stringify(manifest, null, 2))

fs.mkdirSync(outDir, { recursive: true })
const zipBytes = zipSync(entries, { level: 6 })
const zipPath = path.join(outDir, 'web-ota.zip')
const manifestPath = path.join(outDir, 'ota-manifest.json')
fs.writeFileSync(zipPath, zipBytes)
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))

const sha256 = createHash('sha256').update(zipBytes).digest('hex')
fs.writeFileSync(path.join(outDir, 'SHA256SUMS'), `${sha256}  web-ota.zip\n`)

console.log(`Packed web-ota.zip (${(zipBytes.length / 1024 / 1024).toFixed(2)} MB)`)
console.log(`otaVersion=${otaVersion} entryJs=${entryJs} sha256=${sha256}`)
