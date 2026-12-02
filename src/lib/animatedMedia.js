// 화면에 보이는 GIF·영상만 움직이게 함
// - GIF: 화면 밖(위아래 200px 여유)으로 나가면 같은 크기의 정지 캔버스(첫 프레임)로 바꾸고 <img>는 숨김
//   → 브라우저가 프레임을 계속 디코딩·래스터하지 않음. 다시 들어오면 원래 <img>로 되돌려 재생
// - MP4·WebM: 화면 밖이면 pause(), 들어오면 play()
// - 둘 다 GPU 레이어(is-anim 클래스: will-change/translateZ)로 분리해 스크롤 합성 비용을 줄임
import { blobOfObjectUrl } from './media.js'

const MARGIN = '200px 0px'
const watched = new Map() // 관찰 대상(img·video·canvas) → 상태
const firstFrames = new Map() // src → Promise<ImageBitmap|null>
let io = null

const GIF_RE = /^data:image\/gif|\.gif([?#]|$)/i
export function isGif(el) {
  if (el.tagName !== 'IMG') return false
  return el.dataset.kind === 'gif' || GIF_RE.test(el.getAttribute('data-private-src') || '') || GIF_RE.test(el.getAttribute('src') || '')
}

/** ImageDecoder(크롬·엣지)로 첫 프레임을 한 번만 디코딩해 재사용 */
function firstFrame(src) {
  if (!src || typeof ImageDecoder === 'undefined') return Promise.resolve(null)
  if (!firstFrames.has(src)) {
    firstFrames.set(
      src,
      (async () => {
        // 비공개 사진(blob:)은 보관해 둔 원본, 사이트 파일은 fetch · data URL 등은 건너뜀(지금 프레임 그대로)
        const blob = src.startsWith('blob:') ? await blobOfObjectUrl(src) : src.startsWith(location.origin) ? await (await fetch(src)).blob() : null
        if (!blob) return null
        const dec = new ImageDecoder({ data: blob.stream(), type: 'image/gif' })
        const { image } = await dec.decode({ frameIndex: 0 })
        const bmp = await createImageBitmap(image)
        image.close()
        dec.close()
        return bmp
      })().catch(() => null),
    )
  }
  return firstFrames.get(src)
}

function pauseGif(img, state) {
  const w = img.offsetWidth
  const h = img.offsetHeight
  if (!img.complete || !img.naturalWidth || !w || !h) return false
  const canvas = document.createElement('canvas')
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  canvas.width = Math.round(w * dpr)
  canvas.height = Math.round(h * dpr)
  canvas.className = 'anim-still'
  const cs = getComputedStyle(img)
  Object.assign(canvas.style, { width: `${w}px`, height: `${h}px`, display: cs.display === 'block' ? 'block' : 'inline-block', verticalAlign: cs.verticalAlign, margin: cs.margin, borderRadius: cs.borderRadius })
  canvas.setAttribute('aria-hidden', 'true')
  const ctx = canvas.getContext('2d')
  try {
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height) // 지금 프레임으로 먼저 채우고
  } catch {
    /* 그리기 실패 시 빈 캔버스(어차피 화면 밖) */
  }
  const src = img.currentSrc || img.src
  firstFrame(src).then((bmp) => bmp && canvas.isConnected && ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height)) // 첫 프레임으로 교체
  img.before(canvas)
  img.style.display = 'none'
  img.setAttribute('data-anim-paused', '')
  state.canvas = canvas
  watched.set(canvas, state)
  io.unobserve(img) // display:none은 관찰되지 않으므로 캔버스를 대신 관찰
  io.observe(canvas)
  return true
}

function resumeGif(state) {
  const { el, canvas } = state
  if (!canvas) return
  io.unobserve(canvas)
  watched.delete(canvas)
  canvas.remove()
  state.canvas = null
  el.style.display = ''
  el.removeAttribute('data-anim-paused')
  io.observe(el)
}

function onChange(entries) {
  for (const e of entries) {
    const state = watched.get(e.target)
    if (!state) continue
    const { el } = state
    if (el.tagName === 'VIDEO') {
      if (e.isIntersecting) {
        el.muted = true
        el.play?.().catch(() => {})
      } else el.pause?.()
      continue
    }
    if (e.isIntersecting) resumeGif(state)
    else if (!state.canvas && isGif(el)) pauseGif(el, state)
  }
}

/** 사진·영상 하나를 관찰. 해제 함수를 돌려줌 */
export function watchAnimated(el) {
  if (!el || typeof IntersectionObserver === 'undefined') return () => {}
  io ||= new IntersectionObserver(onChange, { rootMargin: MARGIN })
  if (el.tagName === 'IMG') el.decoding = 'async'
  const mark = () => {
    const anim = el.tagName === 'VIDEO' || isGif(el)
    el.classList.toggle('is-anim', anim || el.naturalWidth >= 1600) // 움직이는 것·고해상도만 GPU 레이어로
  }
  mark()
  el.addEventListener('load', mark)
  const state = { el, canvas: null }
  watched.set(el, state)
  io.observe(el)
  return () => {
    el.removeEventListener('load', mark)
    if (state.canvas) resumeGif(state)
    io.unobserve(el)
    watched.delete(el)
  }
}

/** 영역 안의 모든 사진·영상 관찰 */
export function watchAnimatedIn(root) {
  if (!root) return () => {}
  const offs = [...root.querySelectorAll('img, video')].map(watchAnimated)
  return () => offs.forEach((f) => f())
}

/** 복사·내보내기 전에 복제본에서 정지 캔버스를 걷어내고 원래 사진을 보이게 함 */
export function unpauseClone(root) {
  root.querySelectorAll('canvas.anim-still').forEach((c) => c.remove())
  root.querySelectorAll('[data-anim-paused]').forEach((el) => {
    el.style.display = ''
    el.removeAttribute('data-anim-paused')
  })
}
