// 사진 선택 상태에서 Ctrl+C (macOS ⌘C) — 알림 없이 조용히 복사, 선택 상태 유지
// - 에디터 안 붙여넣기: 원본 사진 그대로(같은 주소 · 같은 배율). 다시 올리거나 다시 압축하지 않음
//   · 같은 탭: 내부 복사 버퍼 / 다른 탭·다른 글: HTML의 data-dk-src · data-dk-width
// - 외부 앱(카톡·워드·그림판 …): 시스템 클립보드에 실제 이미지(PNG)와 <img> HTML을 함께
//   · copy 이벤트로 HTML을 먼저 넣고(즉시 · 권한 불필요), 이어서 navigator.clipboard.write로 PNG + HTML로 교체
import { Extension } from '@tiptap/core'
import { Plugin, PluginKey, NodeSelection } from '@tiptap/pm/state'
import { PRIVATE_MEDIA_URL, b64ToBlob, isVideoSrc, mediaBlob } from '../lib/media.js'

let buffer = null // { id, attrs: { src, width, alt } }

const esc = (s = '') => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

function imgHtml(attrs, id, src) {
  const style = attrs.width ? ` style="width: ${esc(attrs.width)}"` : ''
  const w = attrs.width ? ` data-dk-width="${esc(attrs.width)}"` : ''
  return `<img src="${esc(src)}" alt="${esc(attrs.alt || '')}"${style} data-dk-copy="${id}" data-dk-src="${esc(attrs.src)}"${w}>`
}

/** 사진 원본 Blob (비공개 사진 · data URL · 사이트 파일) */
async function sourceBlob(src) {
  if (src.startsWith(`${PRIVATE_MEDIA_URL}/`)) return mediaBlob(src.slice(PRIVATE_MEDIA_URL.length + 1))
  const m = /^data:([^;,]+);base64,(.*)$/.exec(src)
  if (m) return b64ToBlob(m[2], m[1])
  const res = await fetch(new URL(src, location.href))
  if (!res.ok) throw new Error(res.status)
  return res.blob()
}

/** 시스템 클립보드는 PNG만 받으므로 그 밖의 형식(JPEG·GIF·WebP·SVG)은 PNG로 다시 그림 (GIF는 첫 프레임) */
async function toPng(blob) {
  if (blob.type === 'image/png') return blob
  const bmp = await createImageBitmap(blob)
  const c = document.createElement('canvas')
  c.width = bmp.width
  c.height = bmp.height
  c.getContext('2d').drawImage(bmp, 0, 0)
  bmp.close?.()
  return new Promise((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error('png'))), 'image/png'))
}

const pngDataUrl = (blob) =>
  new Promise((ok, fail) => {
    const r = new FileReader()
    r.onload = () => ok(String(r.result))
    r.onerror = fail
    r.readAsDataURL(blob)
  })

/** 외부 앱용 주소: 공개 사진은 사이트 절대 주소, 비공개·data URL 사진은 PNG를 그대로 담은 data URL */
async function portableSrc(src, png) {
  if (!src.startsWith(`${PRIVATE_MEDIA_URL}/`) && !src.startsWith('data:')) return new URL(src, location.href).href
  return png ? pngDataUrl(png) : new URL(src, location.href).href
}

function copyToSystem(attrs, id) {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') return
  const video = isVideoSrc(attrs.src)
  const png = video ? Promise.resolve(null) : sourceBlob(attrs.src).then(toPng).catch(() => null)
  const html = png.then(async (p) => new Blob([imgHtml(attrs, id, await portableSrc(attrs.src, p))], { type: 'text/html' }))
  // 키를 누른 순간(사용자 동작) 안에서 write를 시작해야 하므로 내용은 Promise로 넘김
  const items = { 'text/html': html }
  if (!video) items['image/png'] = png.then((p) => p || Promise.reject(new Error('no image')))
  navigator.clipboard.write([new ClipboardItem(items)]).catch(() => {
    // PNG를 못 만든 경우(지원하지 않는 형식 등): HTML만이라도 — 실패하면 copy 이벤트로 넣어 둔 HTML이 그대로 남음
    if (!video) navigator.clipboard.write([new ClipboardItem({ 'text/html': html })]).catch(() => {})
  })
}

/**
 * 붙여넣을 내용이 이 에디터에서 복사한 사진이면 그 사진의 속성(src · width · alt)을 돌려줌
 * (Write의 handlePaste가 '이미지 파일 붙여넣기 → 새로 올리기'보다 먼저 확인)
 */
export function copiedImageAttrs(clipboardData) {
  const html = clipboardData?.getData('text/html') || ''
  if (!/data-dk-(copy|src)/.test(html)) return null
  const img = new DOMParser().parseFromString(html, 'text/html').querySelector('img[data-dk-src], img[data-dk-copy]')
  if (!img) return null
  if (buffer && img.getAttribute('data-dk-copy') === buffer.id) return buffer.attrs
  const src = img.getAttribute('data-dk-src')
  if (!src) return null
  return { src, width: img.getAttribute('data-dk-width') || null, alt: img.getAttribute('alt') || '' }
}

export const ImageCopy = Extension.create({
  name: 'imageCopy',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('imageCopy'),
        props: {
          handleDOMEvents: {
            copy: (view, event) => {
              const sel = view.state.selection
              if (!(sel instanceof NodeSelection) || sel.node.type.name !== 'image' || !event.clipboardData) return false
              const attrs = { src: sel.node.attrs.src, width: sel.node.attrs.width || null, alt: sel.node.attrs.alt || '' }
              if (!attrs.src) return false
              const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
              buffer = { id, attrs }
              event.preventDefault() // 선택은 그대로 · 알림 없음
              event.clipboardData.setData('text/html', imgHtml(attrs, id, attrs.src))
              copyToSystem(attrs, id)
              return true
            },
          },
        },
      }),
    ]
  },
})
