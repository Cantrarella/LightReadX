/**
 * 书源 EPUB 打包服务单元测试：
 * 验证生成的 .epub 符合 EPUB 3 结构、正确转义 XML 特殊字符、支持内嵌封面与多段正文。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { unzipSync, strFromU8 } from 'fflate'
import { build } from '../node_modules/esbuild/lib/main.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lightread-epub-'))
const outfile = path.join(tmp, 'epubExport.mjs')

await build({
  entryPoints: [path.join(root, 'src/services/legado/epubExport.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  plugins: [
    {
      name: 'stub-reader-net',
      setup(b) {
        b.onResolve({ filter: /^\.\/reader$|^\.\.\/net$/ }, args => ({
          path: args.path,
          namespace: 'stub',
        }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export async function getChapterCached() { return { text: "" } }\nexport async function fetchRemote() { throw new Error("stub") }\n',
          loader: 'js',
        }))
      },
    },
  ],
})

const { buildBookSourceEpub } = await import(pathToFileURL(outfile).href)

test('buildBookSourceEpub 生成包含 mimetype、OPF、NAV 与章节 XHTML 的标准 EPUB', async () => {
  const blob = buildBookSourceEpub({
    title: '测试小说 <第一卷> & "特典"',
    author: '作者A & B',
    description: '简介含 <script> 与 & 符号',
    chapters: [
      { title: '第一章 初遇 & 起点', text: '第一段内容。\n\n第二段含 <标签> 与 "引号"。' },
      { title: '第二章 续篇', text: '第三段正文。' },
    ],
  })

  assert.equal(blob.type, 'application/epub+zip')
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const files = unzipSync(bytes)

  assert.equal(strFromU8(files['mimetype']), 'application/epub+zip')
  assert.ok(files['META-INF/container.xml'])
  assert.ok(files['OEBPS/content.opf'])
  assert.ok(files['OEBPS/nav.xhtml'])
  assert.ok(files['OEBPS/style.css'])
  assert.ok(files['OEBPS/ch0001.xhtml'])
  assert.ok(files['OEBPS/ch0002.xhtml'])

  const opf = strFromU8(files['OEBPS/content.opf'])
  assert.ok(opf.includes('&lt;第一卷&gt; &amp; &quot;特典&quot;'))
  assert.ok(opf.includes('<dc:creator>作者A &amp; B</dc:creator>'))
  assert.ok(opf.includes('&lt;script&gt;'))
  assert.ok(!opf.includes('<script>'))

  const ch1 = strFromU8(files['OEBPS/ch0001.xhtml'])
  assert.ok(ch1.includes('<p>第一段内容。</p>'))
  assert.ok(ch1.includes('<p>第二段含 &lt;标签&gt; 与 &quot;引号&quot;。</p>'))
})

test('buildBookSourceEpub 支持嵌入封面图片并写入 OPF manifest', async () => {
  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
  const blob = buildBookSourceEpub({
    title: '带封面作品',
    coverBytes: fakePng,
    coverMime: 'image/png',
    chapters: [{ title: '第一章', text: '正文' }],
  })
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()))
  assert.ok(files['OEBPS/cover.png'])
  assert.deepEqual(Array.from(files['OEBPS/cover.png']), Array.from(fakePng))
  const opf = strFromU8(files['OEBPS/content.opf'])
  assert.ok(opf.includes('href="cover.png"'))
  assert.ok(opf.includes('properties="cover-image"'))
})

test.after(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})
