/**
 * 禁漫天堂 (JMComic) 图片反混淆还原。
 *
 * 禁漫服务端对 episodeId >= 220980 的非 GIF 漫画正文图片（路径 /media/photos/<id>/<name>.<ext>）
 * 会按 md5(chapterId + pageStem) 计算块数 N，将整张图水平切成 N 条后倒序拼接。
 * 本模块在宿主侧按标准算法重新拼回原图，在线阅读与下载打包 CBZ 共用。
 */

export const JM_SCRAMBLE_ID = 220980

export interface JmImageInfo {
  chapterId: number
  pageStem: string
  ext: string
}

export interface JmSliceRect {
  sy: number
  dy: number
  h: number
}

/** 轻量纯 JS MD5（32 位小写十六进制），用于跨 WebView / Node 零依赖计算禁漫分块数 */
export function md5Hex(input: string): string {
  const utf8 = new TextEncoder().encode(input)
  const bitLen = utf8.length * 8
  const paddedLen = (((utf8.length + 8) >> 6) + 1) << 6
  const buf = new Uint8Array(paddedLen)
  buf.set(utf8)
  buf[utf8.length] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(paddedLen - 8, bitLen >>> 0, true)
  view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000), true)

  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ]
  const K = new Uint32Array(64)
  for (let i = 0; i < 64; i++) {
    K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0
  }

  let a0 = 0x67452301
  let b0 = 0xefcdab89
  let c0 = 0x98badcfe
  let d0 = 0x10325476

  const M = new Uint32Array(16)
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let j = 0; j < 16; j++) M[j] = view.getUint32(offset + j * 4, true)
    let A = a0
    let B = b0
    let C = c0
    let D = d0
    for (let i = 0; i < 64; i++) {
      let F: number
      let g: number
      if (i < 16) {
        F = (B & C) | (~B & D)
        g = i
      } else if (i < 32) {
        F = (D & B) | (~D & C)
        g = (5 * i + 1) & 15
      } else if (i < 48) {
        F = B ^ C ^ D
        g = (3 * i + 5) & 15
      } else {
        F = C ^ (B | ~D)
        g = (7 * i) & 15
      }
      const sum = (A + F + K[i] + M[g]) >>> 0
      const rot = S[i]
      const nextB = (B + ((sum << rot) | (sum >>> (32 - rot)))) >>> 0
      A = D
      D = C
      C = B
      B = nextB
    }
    a0 = (a0 + A) >>> 0
    b0 = (b0 + B) >>> 0
    c0 = (c0 + C) >>> 0
    d0 = (d0 + D) >>> 0
  }

  const out = new Uint8Array(16)
  const ov = new DataView(out.buffer)
  ov.setUint32(0, a0, true)
  ov.setUint32(4, b0, true)
  ov.setUint32(8, c0, true)
  ov.setUint32(12, d0, true)
  return Array.from(out, b => b.toString(16).padStart(2, '0')).join('')
}

/** 识别禁漫正文图片 URL（/media/photos/<chapterId>/<pageStem>.<ext>） */
export function parseJmPhotoUrl(url: string): JmImageInfo | null {
  const clean = String(url || '').split(/[?#]/, 1)[0]
  const m = clean.match(/\/media\/photos\/(\d+)\/([^/]+)\.([a-z0-9]+)$/i)
  if (!m) return null
  const chapterId = Number(m[1])
  const pageStem = m[2]
  const ext = m[3].toLowerCase()
  if (!Number.isFinite(chapterId) || chapterId < JM_SCRAMBLE_ID || ext === 'gif') return null
  return { chapterId, pageStem, ext }
}

/** 按禁漫官方算法计算水平切分块数（0 表示无需还原） */
export function jmSliceCount(chapterId: number, pageStem: string): number {
  if (!Number.isFinite(chapterId) || chapterId < JM_SCRAMBLE_ID) return 0
  if (chapterId < 268850) return 10
  const hash = md5Hex(`${chapterId}${pageStem}`)
  const lastCode = hash.charCodeAt(hash.length - 1)
  if (chapterId < 421926) return (lastCode % 10) * 2 + 2
  return (lastCode % 8) * 2 + 2
}

/** 计算每一条切片的源 Y、目标 Y 与高度 */
export function computeJmSlices(height: number, num: number): JmSliceRect[] {
  if (height <= 0 || num <= 1) return []
  const move = Math.floor(height / num)
  if (move <= 0) return []
  const rem = height % num
  const slices: JmSliceRect[] = []
  for (let i = 0; i < num; i++) {
    const h = i === 0 ? move + rem : move
    const sy = height - move * (i + 1) - rem
    const dy = i === 0 ? 0 : move * i + rem
    slices.push({ sy, dy, h })
  }
  return slices
}

function outputMimeForExt(ext: string): string {
  if (ext === 'png') return 'image/png'
  if (ext === 'webp') return 'image/webp'
  return 'image/jpeg'
}

/**
 * 若 URL 属于禁漫混淆正文图，则用 Canvas 重排切片并输出还原后的图片字节；
 * 非禁漫图、GIF 或无 Canvas 环境时原样返回。
 */
export async function maybeDescrambleJmImage(bytes: Uint8Array, url: string): Promise<Uint8Array> {
  if (!bytes?.length || typeof document === 'undefined') return bytes
  const info = parseJmPhotoUrl(url)
  if (!info) return bytes
  const num = jmSliceCount(info.chapterId, info.pageStem)
  if (num <= 1) return bytes

  const srcMime = outputMimeForExt(info.ext)
  const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], { type: srcMime })

  let width = 0
  let height = 0
  let drawSource: CanvasImageSource | null = null
  let cleanup: (() => void) | undefined

  try {
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(blob)
      width = bitmap.width
      height = bitmap.height
      drawSource = bitmap
      cleanup = () => bitmap.close()
    } else {
      const objUrl = URL.createObjectURL(blob)
      cleanup = () => URL.revokeObjectURL(objUrl)
      const img = new Image()
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error('decode failed'))
        img.src = objUrl
      })
      width = img.naturalWidth
      height = img.naturalHeight
      drawSource = img
    }

    const slices = computeJmSlices(height, num)
    if (!width || !height || !slices.length || !drawSource) return bytes

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return bytes

    for (const s of slices) {
      ctx.drawImage(drawSource, 0, s.sy, width, s.h, 0, s.dy, width, s.h)
    }

    const outBlob = await new Promise<Blob | null>(resolve => {
      canvas.toBlob(b => {
        if (b && b.size > 0) resolve(b)
        else canvas.toBlob(fallback => resolve(fallback), 'image/jpeg', 0.92)
      }, srcMime, 0.92)
    })
    if (!outBlob || !outBlob.size) return bytes
    return new Uint8Array(await outBlob.arrayBuffer())
  } catch {
    return bytes
  } finally {
    cleanup?.()
  }
}
