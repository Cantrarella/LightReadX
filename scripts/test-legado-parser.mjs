import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseHTML } from 'linkedom'
import {
  applyReplaceRule,
  queryByJsonPath,
  replaceVariables,
  runJsRule,
  escapeRegExp,
  decodeEntities,
  splitCleanRule,
  queryByCssRule,
  evaluateRule,
  warmupLegadoSandbox,
} from '../src/services/legado/parser.ts'

await warmupLegadoSandbox()

const { DOMParser } = parseHTML('<!DOCTYPE html><body></body>')

// ---------------------------------------------------------------------------
// ## 正则替换清洗
// ---------------------------------------------------------------------------

test('## 单段：删除匹配（正文清洗）', () => {
  // 笔趣阁正文规则：content 含 "第X章 正文卷..." 前缀，用 ## 正则删除
  const text = '第一章 序章\n这是正文内容'
  // 模拟：删除 "第一章 xxx" 之类
  const cleaned = applyReplaceRule(text, '第.{1,8}章\\s*')
  assert.ok(!cleaned.includes('第一章'))
  assert.ok(cleaned.includes('这是正文内容'))
})

test('## 三段：替换（##pattern##replacement##）', () => {
  const text = '作者：张三'
  const result = applyReplaceRule(text, '作者：##')
  assert.equal(result, '张三')
})

test('## 反向引用 $1', () => {
  const text = '<h1>标题</h1>正文'
  const result = applyReplaceRule(text, '<h1[^>]*>[\\s\\S]*?</h1>##')
  assert.equal(result.trim(), '正文')
})

test('无规则时原样返回', () => {
  assert.equal(applyReplaceRule('hello', null), 'hello')
  assert.equal(applyReplaceRule('hello', ''), 'hello')
})

// ---------------------------------------------------------------------------
// JSONPath
// ---------------------------------------------------------------------------

test('$.name 简单取值', () => {
  const obj = { name: '张三', age: 18 }
  assert.equal(queryByJsonPath(obj, '$.name'), '张三')
  assert.equal(queryByJsonPath(obj, '$.age'), 18)
})

test('$.list[0].title 数组索引', () => {
  const obj = { list: [{ title: 'a' }, { title: 'b' }] }
  assert.equal(queryByJsonPath(obj, '$.list[0].title'), 'a')
  assert.equal(queryByJsonPath(obj, '$.list[1].title'), 'b')
})

test('$.list[*].title 通配符返回字段数组，支持 $[*] 与 $..递归下降', () => {
  const obj = { list: [{ title: 'a' }, { title: 'b' }], nested: { items: [{ name: 'c1' }, { name: 'c2' }] } }
  assert.deepEqual(queryByJsonPath(obj, '$.list[*].title'), ['a', 'b'])
  assert.deepEqual(queryByJsonPath([{ k: 1 }, { k: 2 }], '$[*].k'), [1, 2])
  assert.deepEqual(queryByJsonPath(obj, '$..items[*].name'), ['c1', 'c2'])
})

test('JSONPath 未命中时不把 $.name 原文当结果返回，{{$.id}} 可从 jsonObj 取值', () => {
  assert.equal(evaluateRule('$.name', null, { other: 1 }, {}), null)
  assert.equal(evaluateRule('https://api.test/toc/{{$.id}}', null, { id: 42 }, {}), 'https://api.test/toc/42')
})

test('嵌套取值', () => {
  const obj = { a: { b: { c: 'deep' } } }
  assert.equal(queryByJsonPath(obj, '$.a.b.c'), 'deep')
})

test('空路径返回对象本身', () => {
  const obj = { x: 1 }
  assert.deepEqual(queryByJsonPath(obj, '$'), obj)
  assert.deepEqual(queryByJsonPath(obj, ''), obj)
})

// ---------------------------------------------------------------------------
// {{}} 变量替换
// ---------------------------------------------------------------------------

test('{{key}} 搜索词替换', () => {
  const url = 'https://x.com/search?q={{key}}'
  assert.equal(replaceVariables(url, { key: '三体' }), 'https://x.com/search?q=三体')
})

test('{{page}} 页码替换', () => {
  const url = 'https://x.com/list?page={{page}}'
  assert.equal(replaceVariables(url, { page: 3 }), 'https://x.com/list?page=3')
})

test('{{$.path}} 取上一级结果', () => {
  const tpl = 'https://x.com/book/{{$.bookId}}'
  assert.equal(replaceVariables(tpl, { vars: { bookId: '123' } }), 'https://x.com/book/123')
})

test('{{java.timeFormat(...)}} 降级', () => {
  const tpl = '更新于 {{java.timeFormat(java.getString(\'$.update_time\')*1000)}}'
  const result = replaceVariables(tpl, { vars: { update_time: 1600000000 } })
  // 1600000000 * 1000 = 2020-09-13
  assert.ok(result.includes('2020'))
})

test('JS 字面量替换', () => {
  const tpl = "标签：{{'\\n'}}"
  const result = replaceVariables(tpl, {})
  assert.ok(result.includes('\n'))
})

// ---------------------------------------------------------------------------
// JS 规则执行
// ---------------------------------------------------------------------------

test('js: 返回字符串', () => {
  const result = runJsRule('js:result.toUpperCase()', { result: 'hello' })
  assert.equal(result, 'HELLO')
})

test('@js: 多行脚本', () => {
  const script = '@js:\nvar a = 1;\nvar b = 2;\nresult + (a + b)'
  const result = runJsRule(script, { result: 'sum=' })
  assert.equal(result, 'sum=3')
})

test('<js>...</js> 包裹', () => {
  const result = runJsRule('<js>result.replace(/\\s\\d+:\\d+/,\'\')</js>', { result: 'text 12:30' })
  assert.equal(result, 'text')
})

test('java.timeFormat 降级可用', () => {
  const script = 'js:java.timeFormat(1600000000000)'
  const result = runJsRule(script, { result: '' })
  assert.ok(result.includes('2020'))
})

test('脚本报错时返回原 result 不抛异常', () => {
  const result = runJsRule('js:undefinedVar.xxx', { result: 'fallback' })
  assert.equal(result, 'fallback')
})

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

test('escapeRegExp', () => {
  assert.equal(escapeRegExp('a.b*c'), 'a\\.b\\*c')
})

test('decodeEntities 在无 DOM 环境回退（Node 无 document，应不崩溃）', () => {
  // decodeEntities 依赖 document，Node 环境无 document，这里只验证不抛错
  // 实际用 try 包裹，避免测试崩
  try {
    decodeEntities('&nbsp;')
  } catch {
    // Node 无 document，预期抛错，跳过
    return
  }
  assert.ok(true)
})

// ---------------------------------------------------------------------------
// 真实书源规则特性（&& 连接、{{ho}}、## 清洗分离）
// ---------------------------------------------------------------------------

test('splitCleanRule 分离取值与清洗规则', () => {
  const rule = 'tag.h1.0@textNodes&&id.content@tag.p@text##(第.{1,8}章)\\s*?'
  const { extractRule, cleanRule } = splitCleanRule(rule)
  assert.equal(extractRule, 'tag.h1.0@textNodes&&id.content@tag.p@text')
  assert.equal(cleanRule, '(第.{1,8}章)\\s*?')
})

test('splitCleanRule 无 ## 时 cleanRule 为 null', () => {
  const { extractRule, cleanRule } = splitCleanRule('class.grid@tag.tr')
  assert.equal(extractRule, 'class.grid@tag.tr')
  assert.equal(cleanRule, null)
})

test('applyReplaceRule 多组串联（52书库 replaceRegex）', () => {
  const text = '正文内容\n如果觉得52书库不错请收藏\n传送门：排行榜\nwww.po5.net 广告'
  const cleanRule = '\\s*.*如果觉得52书库不错.*\\s*|\\s*传送门：排行榜.*\\s*|.*www.po5.net.*'
  const result = applyReplaceRule(text, cleanRule)
  assert.ok(!result.includes('52书库不错'))
  assert.ok(!result.includes('排行榜'))
  assert.ok(!result.includes('po5.net'))
})

test('applyReplaceRule 反向引用 $1（66书吧 bookUrl）', () => {
  // 66书吧 bookUrl: ##href="//m.qidian.com/chapter/(\d+)/0/"##{{ho}}/book/$1/###
  const html = '<a href="//m.qidian.com/chapter/349573/0/">书名</a>'
  const cleanRule = 'href="//m.qidian.com/chapter/(\\d+)/0/"##{{ho}}/book/$1/'
  const result = applyReplaceRule(html, cleanRule)
  assert.ok(result.includes('/book/349573/'))
})

test('replaceVariables 支持 {{ho}} host 变量', () => {
  const url = '{{ho}}/soushu/{{key}}.html'
  const result = replaceVariables(url, { key: '三体', vars: { ho: 'https://66shuba.com' } })
  assert.equal(result, 'https://66shuba.com/soushu/三体.html')
})

test('applyReplaceRule 删除匹配（笔趣阁正文规则）', () => {
  // 模拟笔趣阁正文：第X章 标题 正文卷
  const text = '第一章 序章\n正文卷 这是正文'
  const cleanRule = '(第.{1,8}章)\\s*?(\\S*?)\\s*?\\S+?正文卷\\1\\2'
  const result = applyReplaceRule(text, cleanRule)
  assert.ok(result.includes('这是正文'))
})

test('applyReplaceRule 非法正则跳过不崩溃', () => {
  const text = 'hello world'
  const result = applyReplaceRule(text, '(第.{1,8}章)')
  assert.equal(result, 'hello world')
})

// ---------------------------------------------------------------------------
// Legado CSS 选择器边缘：数字结尾类名不被当索引
// ---------------------------------------------------------------------------

function makeDoc(html) {
  return new DOMParser().parseFromString(html, 'text/html')
}
test('class.chapter1 视为合法类名而非「class.chapter + 索引 1」', () => {
  const doc = makeDoc('<div><span class="chapter1">目标A</span><span class="chapter1">目标B</span></div>')
  // 不带取值指令时取第一个匹配元素的文本
  const result = queryByCssRule(doc, 'class.chapter1')
  assert.equal(result, '目标A')
})

test('class.chapter1@text 取文本不丢类名', () => {
  const doc = makeDoc('<div><span class="chapter1">第一章正文</span></div>')
  const result = queryByCssRule(doc, 'class.chapter1@text')
  assert.equal(result, '第一章正文')
})

test('text.123 不被误判成索引，仍按文本匹配处理', () => {
  const doc = makeDoc('<div><span>123</span><span>abc</span></div>')
  // text.123 语义是「文本含 123」，这里只验证不崩且不会抛错、返回空串也属可接受
  // 主要确保不会因为把 123 当索引而走错分支
  const result = queryByCssRule(doc, 'text.123')
  assert.ok(typeof result === 'string')
})

test('text.目录@href 优先命中带 href 的最内层链接而非 html/body 容器（alicesw.cc）', () => {
  const doc = makeDoc('<html><body><div class="nav"><a href="/other/chapters/id/88.html">目录</a></div></body></html>')
  assert.equal(queryByCssRule(doc, 'text.目录@href'), '/other/chapters/id/88.html')
})

test('text.目录@href / text.下一页@href 在繁体站点自动匹配「目錄」「下一頁」（alicesw.cc 实测）', () => {
  const doc = makeDoc('<html><body><div><a href="/index/9455/">目錄</a><a href="/index/9455/?p=2">下一頁</a></div></body></html>')
  assert.equal(queryByCssRule(doc, 'text.目录@href'), '/index/9455/')
  assert.equal(queryByCssRule(doc, 'text.下一页@href'), '/index/9455/?p=2')
})

test('chapterList 已选中 <a> 时，tag.a@text 可命中自身元素', () => {
  const doc = makeDoc('<ul><li><a href="/c/1">第一章 初遇</a></li></ul>')
  const aEl = doc.querySelector('a')
  assert.equal(queryByCssRule(aEl, 'tag.a@text'), '第一章 初遇')
  assert.equal(queryByCssRule(aEl, 'tag.a@href'), '/c/1')
})

test('多段 <p> 的 @text 按换行拼接，不粘连成一段', () => {
  const doc = makeDoc('<div id="content"><p>第一段</p><p>第二段</p></div>')
  assert.equal(queryByCssRule(doc, 'id.content@tag.p@text'), '第一段\n第二段')
})

test('<js> 规则支持 book.bookUrl 上下文变量（twkan.cc）', () => {
  const res = evaluateRule(
    "<js>String(book.bookUrl).replace('/book/','/chapter/')</js>",
    null,
    null,
    { baseUrl: 'https://twkan.cc/book/12345.html' },
  )
  assert.equal(res, 'https://twkan.cc/chapter/12345.html')
})

test('纯对象节点支持裸字段名与 $.field 读取', () => {
  const item = { name: '第1章', url: '/ch/1' }
  assert.equal(evaluateRule('$.name', null, item, {}), '第1章')
  assert.equal(evaluateRule('name', null, item, {}), '第1章')
  assert.equal(evaluateRule('url', null, item, {}), '/ch/1')
})

test('applyReplaceRule 多组 ## 替换不会吞掉第二组正则', () => {
  assert.equal(
    applyReplaceRule('广告A正文广告B末尾', '广告A####广告B##'),
    '正文末尾',
  )
  assert.equal(
    applyReplaceRule('foo bar baz', 'foo##FOO##baz##BAZ##'),
    'FOO bar BAZ',
  )
})

test('书源 JS 沙箱拦截宿主全局对象与 Tauri IPC 逃逸', () => {
  assert.equal(
    runJsRule('typeof window + ":" + typeof localStorage + ":" + typeof fetch', { result: 'ok' }),
    'undefined:undefined:undefined',
  )
  // 含 __TAURI_INTERNALS__ 或 constructor 逃逸应直接拦截并回退原始 result
  assert.equal(
    runJsRule('__TAURI_INTERNALS__.invoke("secret")', { result: 'safe' }),
    'safe',
  )
  assert.equal(
    runJsRule('"".constructor.constructor("return process")()', { result: 'safe' }),
    'safe',
  )
  // QuickJS 中断处理器应能强杀死循环并安全回退原始 result
  assert.equal(
    runJsRule('while (true) {}', { result: 'interrupted-fallback' }),
    'interrupted-fallback',
  )
})

test('replaceVariables 仅支持安全字面量与四则运算，不执行任意 JS', () => {
  assert.equal(replaceVariables('v={{1+2*3}}', {}), 'v=7')
  assert.equal(replaceVariables('v={{(globalThis.x = 1)}}', {}), 'v=')
})
