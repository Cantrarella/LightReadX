import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { computeJmSlices, jmSliceCount, md5Hex, parseJmPhotoUrl } from '../src/services/comicPlugin/jmDescramble.ts'

test('md5Hex matches Node crypto md5 exactly', () => {
  for (const sample of ['', 'abc', '26885000001', '148224300012', '中文测试123']) {
    const expected = createHash('md5').update(sample).digest('hex')
    assert.equal(md5Hex(sample), expected, sample)
  }
})

test('parseJmPhotoUrl matches JM chapter photos and skips covers / GIFs / old chapters', () => {
  assert.deepEqual(
    parseJmPhotoUrl('https://cdn-msp.jmapiproxy1.cc/media/photos/1482243/00001.webp?v=123'),
    { chapterId: 1482243, pageStem: '00001', ext: 'webp' },
  )
  assert.equal(parseJmPhotoUrl('https://cdn-msp.jmapiproxy1.cc/media/albums/1482243_3x4.jpg'), null)
  assert.equal(parseJmPhotoUrl('https://cdn-msp.jmapiproxy1.cc/media/photos/1482243/00001.gif'), null)
  assert.equal(parseJmPhotoUrl('https://cdn-msp.jmapiproxy1.cc/media/photos/200000/00001.webp'), null)
})

test('jmSliceCount follows JM scramble thresholds (220980 / 268850 / 421926)', () => {
  assert.equal(jmSliceCount(220979, '00001'), 0)
  assert.equal(jmSliceCount(220980, '00001'), 10)
  assert.equal(jmSliceCount(268849, '00001'), 10)

  const hMid = createHash('md5').update('30000000001').digest('hex')
  assert.equal(jmSliceCount(300000, '00001'), (hMid.charCodeAt(31) % 10) * 2 + 2)

  const hNew = createHash('md5').update('148224300001').digest('hex')
  assert.equal(jmSliceCount(1482243, '00001'), (hNew.charCodeAt(31) % 8) * 2 + 2)
})

test('computeJmSlices partitions height cleanly without overlap or gaps', () => {
  for (const [height, num] of [[1200, 10], [1777, 8], [2103, 14], [1001, 2]]) {
    const slices = computeJmSlices(height, num)
    assert.equal(slices.length, num)
    assert.equal(slices.reduce((s, r) => s + r.h, 0), height)

    const dstCovered = new Uint8Array(height)
    const srcCovered = new Uint8Array(height)
    for (const r of slices) {
      assert.ok(r.sy >= 0 && r.sy + r.h <= height)
      assert.ok(r.dy >= 0 && r.dy + r.h <= height)
      for (let y = r.sy; y < r.sy + r.h; y++) srcCovered[y]++
      for (let y = r.dy; y < r.dy + r.h; y++) dstCovered[y]++
    }
    assert.ok(srcCovered.every(v => v === 1), `src partition broken for ${height}/${num}`)
    assert.ok(dstCovered.every(v => v === 1), `dst partition broken for ${height}/${num}`)
  }
})
