// 비공개 글의 사진·영상 파일
// - 예전에는 비공개 글의 사진을 data:...;base64로 본문 HTML에 그대로 넣었음 → 글 하나가 10MB가 넘고,
//   편집기 자동 임시저장·목록·검색이 매번 그 문자열을 다루느라 스크롤·입력이 끊김
// - 이제는 비공개 저장소의 images/ 폴더에 파일로 올리고, 본문에는 src="/private-images/<이름>"만 남김
//   (공개 사이트에는 이 경로가 없으므로 방문자에게 사진이 새지 않음 · 관리자 화면에서만 토큰으로 받아 표시)
// - 받은 파일은 이 브라우저(IndexedDB)에 보관해 다음부터는 바로 표시. 아직 올리지 못한 파일도 여기에 남아 있다가 저장할 때 올림
import { createStore, get, set, del, keys } from 'idb-keyval'
import { gh, getAdminState } from './admin.js'
import { privateRepo, assertPrivateRepo } from './privateNotes.js'

export const PRIVATE_MEDIA_URL = '/private-images'
const DIR = 'images'
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm' }
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4', webm: 'video/webm' }
export const VIDEO_EXT = /\.(mp4|webm)([?#]|$)/i
export const isVideoSrc = (src = '') => /^data:video\//i.test(src) || VIDEO_EXT.test(src)
export const mimeOfName = (name = '') => MIME[name.split('.').pop().toLowerCase()] || 'application/octet-stream'

const DATA_RE = /src="data:((?:image|video)\/[a-z0-9.+-]+);base64,([^"]+)"/gi
const REF_RE = /src="\/private-images\/([\w.-]+)"/g
export const privateNames = (html = '') => [...new Set([...html.matchAll(REF_RE)].map((m) => m[1]))]

let store
const db = () => (store ||= createStore('journal-media', 'files'))
const urls = new Map() // 이름 → object URL (이 탭)
const names = new Map() // object URL → 이름
const objectUrl = (name, blob) => {
  if (!urls.has(name)) {
    const u = URL.createObjectURL(blob)
    urls.set(name, u)
    names.set(u, name)
  }
  return urls.get(name)
}
/** 화면에 붙인 object URL의 원본 파일 (사이트 보안 정책상 blob: 주소는 fetch할 수 없음) */
export const blobOfObjectUrl = (u) => (names.has(u) ? mediaBlob(names.get(u)) : null)
const loading = new Map() // 이름 → Promise<Blob>
const remote = new Set() // 저장소에 있는 것으로 확인한 이름

// ── 변환 ─────────────────────────
export function b64ToBlob(b64, mime) {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}
export const blobToB64 = (blob) =>
  new Promise((ok, fail) => {
    const r = new FileReader()
    r.onload = () => ok(String(r.result).split(',', 2)[1] || '')
    r.onerror = () => fail(r.error)
    r.readAsDataURL(blob)
  })
async function nameOf(blob) {
  const ext = EXT[blob.type]
  if (!ext) return null
  const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return `${[...new Uint8Array(hash)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('')}.${ext}`
}

// ── 이 브라우저 보관함 ─────────────
async function keep(name, blob, pending) {
  try {
    const old = await get(name, db())
    await set(name, { blob, pending: pending && !old?.uploaded, uploaded: !!old?.uploaded || !pending, at: Date.now() }, db())
  } catch {
    /* 보관하지 못해도 이 탭에서는 object URL로 표시 */
  }
  objectUrl(name, blob)
}
async function markUploaded(name) {
  remote.add(name)
  try {
    const rec = await get(name, db())
    if (rec) await set(name, { ...rec, pending: false, uploaded: true }, db())
  } catch {
    /* ignore */
  }
}

if (typeof indexedDB !== 'undefined') setTimeout(() => pruneMediaCache(), 15000)

/** 저장소 트리에 없는(삭제된) 사진은 이 브라우저 보관함에서도 지움 · 아직 올리지 못한 파일은 유지 */
export async function pruneMediaNotIn(files) {
  const have = new Set(files.filter((f) => f.startsWith(`${DIR}/`)).map((f) => f.slice(DIR.length + 1)))
  try {
    for (const k of await keys(db())) {
      if (have.has(k)) continue
      const rec = await get(k, db())
      if (rec && !rec.pending) await del(k, db())
    }
  } catch {
    /* ignore */
  }
}

/** 로그아웃: 비공개 사진 보관함 비우기 (아직 올리지 못한 파일은 남겨 둠 — 다시 로그인해 저장하면 올라감) */
export async function clearMediaCache() {
  for (const u of urls.values()) URL.revokeObjectURL(u)
  urls.clear()
  names.clear()
  loading.clear()
  remote.clear()
  checked = null
  await pruneMediaNotIn([])
}

/** 30일 동안 쓰지 않은(이미 올린) 파일은 이 브라우저에서 지움 — 필요하면 저장소에서 다시 받음 */
export async function pruneMediaCache(maxAge = 30 * 86400000) {
  try {
    for (const k of await keys(db())) {
      const rec = await get(k, db())
      if (rec && !rec.pending && Date.now() - (rec.at || 0) > maxAge) await del(k, db())
    }
  } catch {
    /* ignore */
  }
}

const currentRepo = () => privateRepo(getAdminState().user?.login)
const repoBase = (repo) => `/repos/${repo.owner}/${repo.name}`

/** 파일 받기: 이 탭 → 이 브라우저 보관함 → 비공개 저장소 순 */
export function mediaBlob(name) {
  if (!loading.has(name)) {
    const p = (async () => {
      try {
        const rec = await get(name, db())
        if (rec?.blob) {
          set(name, { ...rec, at: Date.now() }, db()).catch(() => {})
          return rec.blob
        }
      } catch {
        /* 저장소에서 받음 */
      }
      const repo = currentRepo()
      const blob = await gh(`${repoBase(repo)}/contents/${DIR}/${encodeURIComponent(name)}`, { accept: 'application/vnd.github.raw+json', as: 'blob' })
      const typed = blob.type === mimeOfName(name) ? blob : new Blob([blob], { type: mimeOfName(name) })
      remote.add(name)
      await keep(name, typed, false)
      return typed
    })()
    p.catch(() => loading.delete(name)) // 실패하면 다음에 다시 시도
    loading.set(name, p)
  }
  return loading.get(name)
}

/** 화면 표시용 주소 (즉시 있으면 동기 반환) */
export const cachedMediaUrl = (name) => urls.get(name) || null
export async function mediaUrl(name) {
  if (urls.has(name)) return urls.get(name)
  return objectUrl(name, await mediaBlob(name))
}

/** 붙여넣은·고른 파일(또는 data URL)을 보관하고 본문용 주소를 돌려줌. 업로드는 뒤에서 (실패하면 저장할 때 다시) */
export async function stashMedia(input) {
  const blob = typeof input === 'string' ? dataUrlToBlob(input) : input
  const name = blob && (await nameOf(blob))
  if (!name) return null
  await keep(name, blob, true)
  uploadPending([name]).catch(() => {}) // 미리 올려 두면 저장이 빨라짐
  return `${PRIVATE_MEDIA_URL}/${name}`
}
function dataUrlToBlob(src) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(src)
  return m ? b64ToBlob(m[2], m[1].toLowerCase()) : null
}

// ── blob: 주소 (이 탭에서만 살아 있는 임시 주소) ──────
// 뷰어·편집기는 비공개 사진을 blob: 주소로 표시함. 화면의 사진을 범위 복사해 붙여넣거나 다른 경로로
// 이 주소가 본문에 들어가면, 같은 탭의 편집기에서는 보이지만 저장 후(새로고침·다른 기기)에는 사라짐
// → 본문에 들어오는 즉시·저장 직전에 원래 파일 주소(/private-images/…)로 되돌리거나 파일로 보관
const BLOB_RE = /src="(blob:[^"]+)"/g
export const isObjectUrl = (src = '') => /^blob:/i.test(src)
/** 이 탭이 만든 비공개 사진의 blob: 주소 → 본문용 주소 (모르는 주소면 null) */
export const privateSrcOfObjectUrl = (u) => (names.has(u) ? `${PRIVATE_MEDIA_URL}/${names.get(u)}` : null)

/** blob: 주소의 그림을 다시 그려 PNG로 (사이트 보안 정책상 blob:은 fetch할 수 없지만 <img>로는 읽을 수 있음) */
function rasterizeObjectUrl(u) {
  return new Promise((ok, fail) => {
    const img = new Image()
    img.onload = () => {
      try {
        const c = document.createElement('canvas')
        c.width = img.naturalWidth
        c.height = img.naturalHeight
        if (!c.width || !c.height) throw new Error('빈 그림')
        c.getContext('2d').drawImage(img, 0, 0)
        c.toBlob((b) => (b ? ok(b) : fail(new Error('png'))), 'image/png')
      } catch (e) {
        fail(e)
      }
    }
    img.onerror = () => fail(new Error('이미 사라진 blob: 주소'))
    img.src = u
  })
}

const adopting = new Map() // blob: 주소 → Promise<본문용 주소|null>
/** blob: 주소를 본문용 주소로: 이 탭이 아는 비공개 사진이면 원래 주소, 아니면 그림을 PNG로 보관 · 실패하면 null */
export function adoptObjectUrl(u) {
  const known = privateSrcOfObjectUrl(u)
  if (known) return Promise.resolve(known)
  if (!adopting.has(u)) {
    const p = rasterizeObjectUrl(u)
      .then((png) => stashMedia(png))
      .catch((e) => {
        console.warn('[media] blob: 사진을 파일로 보관하지 못했어요:', e)
        return null
      })
    adopting.set(u, p)
  }
  return adopting.get(u)
}

/** 본문 HTML의 blob: 주소를 모두 본문용 주소로 (되살릴 수 없는 주소는 그대로) */
export async function resolveObjectUrls(html = '') {
  if (!html.includes('src="blob:')) return html
  for (const u of new Set([...html.matchAll(BLOB_RE)].map((m) => m[1]))) {
    const src = await adoptObjectUrl(u.replace(/&amp;/g, '&'))
    if (src) html = html.split(`src="${u}"`).join(`src="${src}"`)
  }
  return html
}

// ── 업로드 ───────────────────────
let checked = null // 비공개 저장소인지 확인한 저장소 키
async function ensurePrivate(repo) {
  const key = `${repo.owner}/${repo.name}`
  if (checked === key) return
  await assertPrivateRepo(repo) // 공개 저장소에 사진이 올라가는 사고 방지
  checked = key
}
async function upload(repo, name, blob) {
  if (remote.has(name)) return
  try {
    await gh(`${repoBase(repo)}/contents/${DIR}/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: { message: `private: 사진 ${name}`, content: await blobToB64(blob) },
    })
  } catch (e) {
    if (e.status !== 422) throw e // 422 = 같은 이름(= 같은 내용)의 파일이 이미 있음 → 성공
  }
  await markUploaded(name)
}
const uploading = new Map()
function uploadOne(repo, name, blob) {
  if (!uploading.has(name)) {
    const p = upload(repo, name, blob).finally(() => uploading.delete(name))
    uploading.set(name, p)
  }
  return uploading.get(name)
}

/** 이 브라우저에만 있는 파일을 올림 */
export async function uploadPending(names, repo) {
  repo ||= currentRepo()
  const todo = []
  for (const n of names) {
    if (remote.has(n)) continue
    const rec = await get(n, db()).catch(() => null)
    if (rec?.pending && rec.blob) todo.push([n, rec.blob])
  }
  if (!todo.length) return
  await ensurePrivate(repo)
  await Promise.all(todo.map(([n, b]) => uploadOne(repo, n, b)))
}

/**
 * 비공개 저장소에 커밋하기 전: 본문의 data URL 사진·영상을 파일로 올리고 주소로 바꿈 + 아직 올리지 못한 파일 업로드.
 * 어떤 파일이든 올리지 못하면 그 사진만 예전 방식(data URL)으로 남겨 사진을 잃지 않음.
 */
export async function localizeMedia(html = '', repo) {
  html = await resolveObjectUrls(html) // blob: 주소는 저장하면 사라지므로 먼저 파일 주소로
  const hasData = html.includes('src="data:')
  const refs = privateNames(html)
  if (!hasData && !refs.length) return html
  repo ||= currentRepo()
  let ok = true
  try {
    await ensurePrivate(repo)
  } catch (e) {
    console.warn('[media] 비공개 저장소를 확인하지 못해 사진을 본문에 그대로 둡니다:', e)
    ok = false
  }
  if (hasData && ok) {
    const found = new Map()
    for (const m of html.matchAll(DATA_RE)) found.set(m[0], [m[1].toLowerCase(), m[2]])
    for (const [whole, [mime, b64]] of found) {
      if (!EXT[mime]) continue // SVG 등은 그대로
      try {
        const blob = b64ToBlob(b64, mime)
        const name = await nameOf(blob)
        await keep(name, blob, true)
        await uploadOne(repo, name, blob)
        html = html.split(whole).join(`src="${PRIVATE_MEDIA_URL}/${name}"`)
      } catch (e) {
        console.warn('[media] 사진을 올리지 못해 본문에 그대로 둡니다:', e)
      }
    }
  }
  for (const name of refs) {
    const rec = await get(name, db()).catch(() => null)
    if (!rec?.pending) continue
    try {
      if (!ok) throw new Error('비공개 저장소 확인 실패')
      await uploadOne(repo, name, rec.blob)
    } catch (e) {
      console.warn('[media] 사진을 올리지 못해 본문에 넣어 저장합니다:', name, e)
      html = html.split(`src="${PRIVATE_MEDIA_URL}/${name}"`).join(`src="data:${rec.blob.type};base64,${await blobToB64(rec.blob)}"`)
    }
  }
  return html
}

/** 공개로 발행할 때: 비공개 주소를 data URL로 (발행 단계에서 공개 저장소의 파일로 분리됨) */
export async function mediaAsBase64(name) {
  return blobToB64(await mediaBlob(name))
}

// ── 화면 표시 ─────────────────────
/** 본문 HTML: 비공개 주소는 브라우저가 사이트에 요청하지 않도록 data-private-src로 옮기고, 이미 받은 파일은 바로 연결 */
export function viewHtml(html = '') {
  return html.replace(REF_RE, (_, name) => (urls.has(name) ? `src="${urls.get(name)}" data-private-src="${name}"` : `data-private-src="${name}"`))
}
/** 아직 연결되지 않은 사진·영상을 받아 연결 */
export function hydrateMedia(root) {
  if (!root) return
  // 받지 못한 사진(사라진 blob: 주소 · 지워진 파일 등)은 크기 0으로 숨지 않고 자리 표시로 보이게
  const broken = (el) => {
    el.setAttribute('alt', '사진을 불러오지 못했어요')
    el.classList.add('is-broken')
  }
  for (const el of root.querySelectorAll('img, video')) {
    if (el.tagName === 'IMG') el.loading = 'eager' // 본문 사진은 지연 로딩으로 멈추지 않게 바로 받음
    el.addEventListener('error', () => broken(el), { once: true })
    if (el.tagName === 'IMG' && el.complete && el.getAttribute('src') && !el.naturalWidth) broken(el)
    if (!el.getAttribute('src') && !el.hasAttribute('data-private-src') && !el.querySelector('source')) broken(el)
  }
  for (const el of root.querySelectorAll('[data-private-src]')) {
    if (el.getAttribute('src')) continue
    const name = el.getAttribute('data-private-src')
    mediaUrl(name)
      .then((u) => el.isConnected && el.setAttribute('src', u))
      .catch((e) => {
        console.warn('[media] 사진을 불러오지 못했어요:', name, e)
        el.setAttribute('alt', '사진을 불러오지 못했어요')
        el.classList.add('is-broken')
      })
  }
}
/** 편집기·목록에서: 본문 주소를 표시용 주소로 (비공개 주소가 아니면 그대로) */
export function displaySrc(src, onReady) {
  const m = /^\/private-images\/([\w.-]+)$/.exec(src || '')
  if (!m) return src || ''
  if (urls.has(m[1])) return urls.get(m[1])
  mediaUrl(m[1]).then(onReady, (e) => console.warn('[media] 사진을 불러오지 못했어요:', m[1], e))
  return ''
}
