// 연구 일지 저장소
// - 공개 글: public/data/posts.json (저장소에 커밋되어 모든 방문자에게 보임, 실행 시 fetch)
// - 로컬 글: 이 브라우저의 IndexedDB (관리자가 작성/수정 중이거나 GitHub 발행·배포를 기다리는 글)
// 같은 id면 로컬 글이 공개 글을 덮어씁니다.
// 로컬 기록의 syncedAt: GitHub에 커밋까지 끝났고 사이트 배포를 기다리는 중이라는 표시.
//   배포가 끝나 posts.json에 같은(또는 더 새) 버전이 보이면 로컬 기록은 자동으로 정리됩니다.
// 비공개 글: 관리자 GitHub 계정의 private 저장소(private-posts.json) — 관리자 로그인 시에만 불러옴.
//   방문자 화면에서는 공개 글(posts.json)만 계산에 넣고, 비공개 저장소 API는 호출하지 않습니다.
import { localizeMedia, pruneMediaNotIn, clearMediaCache } from './media.js'
import { lastWrittenSha } from './privateNotes.js'
import { useSyncExternalStore } from 'react'
import { get, set, del } from 'idb-keyval'
import { POSTS_URL, IMAGE_URL, IMAGE_DIR, REPO } from '../config.js'
import { onAdminChange, getAdminState, gh } from './admin.js'
import { toast } from '../components/ui.jsx'
import { isExpired, TRASH_DAYS } from './trash.js'
import { unmarkPurged } from './tombstones.js'

const KEY = 'journal-local-v1'
// 마지막으로 받은 공개 글 목록 · 비공개 저장소 내용 — 새로고침하면 이것부터 바로 보여 주고 뒤에서 최신 상태와 맞춤
const PUBLISHED_CACHE = 'journal-published-cache-v1'
const PRIVATE_CACHE = 'journal-private-cache-v1' // { repo, commit, blob, posts, savedAt } · 로그아웃하면 삭제

let published = []
let publishedIds = new Set()
let local = []
let ready = false
// 비공개 저장소 상태: off(방문자) | loading | ok | no-repo | no-file | error
let privatePosts = []
// 휴지통 이동·복원·영구 삭제 중 아직 커밋이 끝나지 않은 작업 (trashQueue.js) — 화면에는 끝난 것처럼 먼저 반영
let trashOps = []
let trashPosts = [] // 휴지통: 같은 파일(private-posts.json)에 isDeleted: true로 보관
let privateStatus = { state: 'off' }
// 저장 대기열(saveQueue.js)에 있는 글 — 커밋이 끝나기 전에도 관리자 화면에는 방금 저장한 내용을 보여 줌
let queued = []
const listeners = new Set()

/** 공개 글인지 — isPublic 필드가 없는 예전 글은 공개로 간주 (하위 호환) */
export const isPublicPost = (p) => p?.isPublic !== false

const isAdminNow = () => getAdminState().status === 'admin'

const asPrivate = (p) => ({ ...p, isPublic: false, draft: true, private: true, source: 'private', hasPublic: publishedIds.has(p.id) })
const byDeletedAt = (a, b) => (b.deletedAt || '').localeCompare(a.deletedAt || '')

function compute() {
  const map = new Map()
  const admin = isAdminNow()
  for (const p of published) {
    // posts.json에는 공개 글만 있지만, 혹시 비공개 표시된 글이 섞여도 방문자에게는 절대 보이지 않게 한 번 더 거름
    if (!admin && !isPublicPost(p)) continue
    map.set(p.id, { ...p, isPublic: isPublicPost(p), source: 'published' })
  }
  // 방문자: 공개 글만 (이 브라우저에 남은 로컬 기록·비공개 글은 절대 섞지 않음)
  if (!admin) return [...map.values()].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
  for (const p of local) {
    if (p.deleted) map.delete(p.id)
    else if (p.syncedAt) map.set(p.id, { ...p, source: 'syncing' })
    else map.set(p.id, { ...p, source: publishedIds.has(p.id) ? 'modified' : 'local' })
  }
  // 비공개 저장소의 글이 우선 (공개본이 배포에서 빠지기 전까지도 비공개로 보이도록)
  for (const p of privatePosts) map.set(p.id, asPrivate(p))
  for (const op of trashOps) if (op.final === 'live') map.set(op.id, asPrivate(op.rec))
  for (const p of queued) map.set(p.id, { ...p, hasPublic: publishedIds.has(p.id) })
  for (const op of trashOps) if (op.final !== 'live') map.delete(op.id)
  return [...map.values()].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
}

/** 휴지통 목록: 저장소 상태 + 진행 중인 작업 */
function computeTrash() {
  if (!isAdminNow()) return []
  const touched = new Set(trashOps.map((op) => op.id))
  const added = trashOps.filter((op) => op.final === 'trash').map((op) => ({ ...op.rec, isDeleted: true, deletedAt: op.deletedAt }))
  return [...trashPosts.filter((p) => !touched.has(p.id)), ...added].sort(byDeletedAt)
}

let snapshot = { posts: compute(), ready, privateStatus, trash: [] }

function emit() {
  snapshot = { posts: compute(), ready, privateStatus, trash: computeTrash() }
  listeners.forEach((l) => l())
}

export function setTrashOps(list) {
  trashOps = list
  emit()
}

export function setQueuedPosts(list) {
  queued = list
  emit()
}

/** 이 글의 휴지통 복원이 (진행 중이면) 끝날 때까지 기다림 */
export async function restoreIdle(id, guard) {
  for (;;) {
    guard?.() // 기다리는 동안 다시 지운 글이면 멈춤 (휴지통 작업과 서로 기다리지 않도록)
    if (!trashOps.some((op) => op.id === id && op.final === 'live')) return
    await new Promise((r) => setTimeout(r, 150))
  }
}

/** 저장소(공개·로컬·비공개)에 있는 이 글의 가장 최근 수정 시각 */
export function savedUpdatedAt(id) {
  return [...published, ...local, ...privatePosts].reduce((t, p) => (p.id === id && (p.updatedAt || '') > t ? p.updatedAt : t), '')
}

/** 비공개 글 목록을 (캐시가 아니라 저장소와 맞춘 상태로) 불러올 때까지 기다림 (최대 10초) — 공개/비공개 판단 전에 사용 */
export async function privateReady() {
  for (let i = 0; i < 100 && (privateStatus.state === 'loading' || privateStatus.state === 'off' || privateStatus.syncing); i++) await new Promise((r) => setTimeout(r, 100))
}

// ── 비공개 저장소 연동 (관리자 전용) ─────────────
const privateApi = () => import('./privateNotes.js')
let privateLoadSeq = 0

let privateAll = [] // 파일 내용 그대로 (캐시 보관용)
const repoKeyOf = (repo) => `${repo.owner}/${repo.name}`

async function readPrivateCache(repo) {
  try {
    const c = await get(PRIVATE_CACHE)
    return c && c.repo === repoKeyOf(repo) && Array.isArray(c.posts) ? c : null
  } catch {
    return null
  }
}
function writePrivateCache(repo, { commit = null, blob = null } = {}) {
  set(PRIVATE_CACHE, { repo: repoKeyOf(repo), commit, blob, posts: privateAll, savedAt: Date.now() }).catch(() => {})
}
const sameJSON = (a, b) => a.length === b.length && JSON.stringify(a) === JSON.stringify(b)

/** 비공개 저장소 파일 내용 → 글과 휴지통으로 나눠 담기 */
function setPrivate(all) {
  privateAll = all
  privatePosts = all.filter((p) => p.isDeleted !== true)
  trashPosts = all.filter((p) => p.isDeleted === true)
}

/** 비공개 저장소에 커밋하고 화면 상태를 커밋된 내용으로 맞춤 */
export async function commitPrivate(changes, message, guard) {
  const { writePrivate, privateRepo } = await privateApi()
  const repo = privateRepo(getAdminState().user?.login)
  // 본문의 사진·영상은 비공개 저장소의 파일로 올리고 주소만 남김 (글 파일이 수 MB씩 커지지 않도록)
  if (changes.upserts?.length) {
    changes = { ...changes, upserts: await Promise.all(changes.upserts.map(async (p) => ({ ...p, html: await localizeMedia(p.html, repo) }))) }
  }
  const write = () => writePrivate(repo, changes, message, guard)
  // 글 저장·휴지통·다른 탭이 같은 파일을 동시에 커밋하지 않도록 한 줄로 세움 (다른 탭이 계속 붙잡고 있으면 3분 뒤 포기)
  let all
  if (navigator.locks) {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), 180000)
    all = await navigator.locks
      .request('journal-private-write', { signal: ac.signal }, () => {
        clearTimeout(t)
        return write()
      })
      .catch((e) => {
        if (e?.name !== 'AbortError') throw e
        throw Object.assign(new Error('다른 탭에서 저장이 끝나지 않고 있어요. 다른 탭을 닫고 다시 시도해 주세요.'), { code: 'locked' })
      })
      .finally(() => clearTimeout(t))
  } else all = await write()
  if (!isAdminNow()) return
  privateLoadSeq++ // 커밋 전에 읽기 시작한 목록이 뒤늦게 도착해 옛 상태로 덮어쓰지 않도록
  setPrivate(all)
  privateStatus = { state: 'ok', repo, count: privatePosts.length, loadedAt: Date.now() }
  writePrivateCache(repo, { blob: lastWrittenSha(repo) }) // 다음 새로고침: 트리의 sha만 비교하고 파일은 받지 않음
}

export async function refreshPrivate() {
  const { status, user } = getAdminState()
  if (status !== 'admin') return
  const seq = ++privateLoadSeq
  const { syncPrivate, privateRepo, assertPrivateRepo } = await privateApi()
  const repo = privateRepo(user?.login)
  const stale = () => seq !== privateLoadSeq || !isAdminNow()
  // 1) 이 브라우저 캐시를 먼저 화면에 (저장소 응답을 기다리지 않음). 캐시가 없을 때만 '불러오는 중'
  const shown = privateStatus.state !== 'off' && privateStatus.state !== 'loading' && privateStatus.repo && repoKeyOf(privateStatus.repo) === repoKeyOf(repo)
  const cached = await readPrivateCache(repo)
  if (stale()) return
  if (!shown && cached) setPrivate(cached.posts)
  privateStatus = shown || cached ? { ...privateStatus, state: shown ? privateStatus.state : 'ok', repo, count: privatePosts.length, cached: !shown, syncing: true } : { state: 'loading', repo }
  emit()
  // 2) 뒤에서 저장소와 맞춤 — private 여부 확인은 동시에
  const check = assertPrivateRepo(repo).then(
    () => null,
    (e) => e,
  )
  try {
    const res = await syncPrivate(repo, cached)
    if (stale()) return
    if (!res.unchanged) {
      const changed = !sameJSON(res.posts, privateAll)
      if (changed || !cached) setPrivate(res.posts) // 바뀐 내용이 있을 때만 화면 갱신
    } else if (!cached) setPrivate(privateAll)
    privateStatus = { state: res.state, repo, count: privatePosts.length, loadedAt: Date.now() }
    if (res.state === 'ok') writePrivateCache(repo, { commit: res.commit, blob: res.sha })
    if (res.files) pruneMediaNotIn(res.files)
    if (res.state !== 'no-repo') {
      const err = await check
      if (stale()) return
      if (err) privateStatus = { ...privateStatus, state: 'error', error: err.message }
    }
  } catch (e) {
    if (stale()) return
    // 캐시를 보여 주던 중이면 내용은 그대로 두고 오류만 표시
    if (!cached && !shown) setPrivate([])
    privateStatus = { state: 'error', repo, count: privatePosts.length, error: e.message }
  }
  emit()
  if (privateStatus.state === 'ok') purgeExpired()
}

let lastAdmin = isAdminNow()
onAdminChange(() => {
  const now = isAdminNow()
  if (now === lastAdmin) return
  lastAdmin = now
  if (now) refreshPrivate()
  else {
    // 로그아웃: 메모리의 비공개 글을 즉시 비우고, 이 브라우저의 비공개 캐시(글·사진)도 삭제
    privateLoadSeq++
    setPrivate([])
    privateStatus = { state: 'off' }
    del(PRIVATE_CACHE).catch(() => {})
    clearMediaCache()
  }
  emit()
})
// 이미 확인된 토큰으로 관리자 화면이 바로 켜진 경우(admin.js) — 상태 변화 알림이 없으므로 여기서 시작
if (lastAdmin) refreshPrivate()

function dropLocal(id) {
  local = local.filter((p) => p.id !== id || p.deleted)
}

const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4', webm: 'video/webm' }
const toBase64 = (blob) =>
  new Promise((ok, fail) => {
    const r = new FileReader()
    r.onload = () => ok(String(r.result).split(',')[1])
    r.onerror = () => fail(r.error)
    r.readAsDataURL(blob)
  })

/** 공개 저장소에서 사진을 직접 읽음 — 아직 배포 전이거나, 공개 해제 때 지워진 사진이면 Git 기록에서 되살림 */
async function readRepoImage(name) {
  const R = `/repos/${REPO.owner}/${REPO.name}`
  const path = `${IMAGE_DIR}/${name}`
  const read = async (ref) => {
    const meta = await gh(`${R}/contents/${path}?ref=${ref}`)
    return (await gh(`${R}/git/blobs/${meta.sha}`)).content.split('\n').join('')
  }
  try {
    return await read(REPO.branch)
  } catch (e) {
    if (e.status !== 404) throw e
    const [last] = await gh(`${R}/commits?path=${encodeURIComponent(path)}&sha=${REPO.branch}&per_page=1`) // 이 파일을 지운 커밋
    const parent = last?.parents?.[0]?.sha
    if (!parent) throw e
    return read(parent)
  }
}

/**
 * 본문의 사이트 사진(/journal/images/…)을 data URL로 바꿔 글 안에 담음.
 * 공개를 해제하면 공개 저장소의 사진 파일도 함께 삭제되므로, 먼저 담아 두지 않으면 비공개 글의 사진이 깨짐.
 * 하나라도 못 읽으면 예외 → 전환을 멈춰 사진을 잃지 않게 함.
 */
export async function inlineSiteImages(html = '', strict = false) {
  const prefix = `src="${IMAGE_URL}/`
  const names = new Set(html.split(prefix).slice(1).map((s) => s.slice(0, s.indexOf('"'))))
  const load = async (name) => {
    const mime = MIME[name.split('.').pop().toLowerCase()]
    if (!mime) return null
    try {
      const res = await fetch(`${IMAGE_URL}/${name}`)
      // 없는 파일에 index.html을 돌려주는 경우를 사진으로 오인하지 않도록 형식 확인
      if (res.ok && /^(image|video)\//.test(res.headers.get('content-type') || '')) return { mime, b64: await toBase64(await res.blob()) }
    } catch {
      /* 아래에서 저장소를 직접 읽음 */
    }
    try {
      return { mime, b64: await readRepoImage(name) }
    } catch (e) {
      // 공개본을 내리는 중이면 사진을 잃지 않게 중단 · 이미 비공개인 글은 저장 자체는 계속
      if (strict) throw new Error(`사진 ${name}을 읽지 못해 작업을 멈췄어요 (${e.message}).`)
      console.warn('[journal] 사진을 찾지 못해 주소를 그대로 둡니다:', name, e)
      return null
    }
  }
  const loaded = await Promise.all([...names].map(async (name) => [name, await load(name)]))
  for (const [name, img] of loaded) {
    if (img) html = html.split(`${prefix}${name}"`).join(`src="data:${img.mime};base64,${img.b64}"`)
  }
  return html
}

/**
 * 비공개 저장소에 저장. unpublish면 공개 저장소에서도 삭제(공개 → 비공개 전환).
 * @returns {{ unpublished: boolean }}
 */
export async function savePrivatePost(post, { unpublish = false, force = false, guard } = {}) {
  if (!isAdminNow()) throw new Error('관리자 로그인이 필요해요.')
  const rec = clean({ ...post, isPublic: false, draft: true, html: await inlineSiteImages(post.html, unpublish && (force || isPubliclyListed(post.id))) })
  const wasRemote = unpublish && (force || isPubliclyListed(rec.id)) // 로컬 기록을 지우기 전에 판단
  await commitPrivate({ upserts: [rec] }, `private: 「${rec.title}」 저장`, guard)
  dropLocal(rec.id)
  let unpublished = false
  let unpublishError = null
  if (wasRemote) {
    try {
      const { publishChanges } = await import('./publish.js')
      await publishChanges({ deletes: [rec.id], message: `journal: 「${rec.title}」 비공개로 전환` })
      local = local.filter((p) => p.id !== rec.id)
      local.push({ id: rec.id, deleted: true, remote: true, updatedAt: new Date().toISOString(), syncedAt: Date.now() })
      unpublished = true
    } catch (e) {
      unpublishError = e.message
    }
  }
  emit()
  await persist().catch(() => {})
  return { unpublished, unpublishError }
}

/** 비공개 저장소에서 글 제거 (공개로 전환한 뒤의 비공개본 · 휴지통 영구 삭제) */
export async function removePrivatePost(id) {
  const rec = [...privatePosts, ...trashPosts].find((p) => p.id === id)
  if (!rec) return
  await commitPrivate({ removes: [id] }, `private: 「${rec.title || id}」 ${rec.isDeleted ? '영구 삭제' : '제거'}`)
  emit()
}

// ── 휴지통 (관리자 전용) ─────────────────────────
// 삭제한 글도 공개 저장소가 아닌 비공개 저장소에 두므로 방문자에게는 어떤 정보도 가지 않음

export const getPrivateRecord = (id) => privatePosts.find((p) => p.id === id)
export const getTrashRecord = (id) => trashPosts.find((p) => p.id === id)

/** 공개본을 내린 글: 이 브라우저의 기록을 '삭제됨 · 배포 대기'로 바꿈 */
export async function applyUnpublished(ids) {
  if (!ids.length) return
  local = local.filter((p) => !ids.includes(p.id))
  for (const id of ids) local.push({ id, deleted: true, remote: true, updatedAt: new Date().toISOString(), syncedAt: Date.now() })
  emit()
  await persist().catch(() => {})
}

/** 휴지통으로 옮긴 글의 이 브라우저 기록 정리 (삭제 표시는 남김) */
export async function dropLocalPosts(ids) {
  if (!local.some((p) => ids.includes(p.id) && !p.deleted)) return
  ids.forEach(dropLocal)
  emit()
  await persist().catch(() => {})
}

/** 보관 기간이 지난 글 영구 삭제 — 관리자가 비공개 글을 불러올 때와 휴지통을 열 때 실행 */
let purging = false
export async function purgeExpired() {
  const ids = trashPosts.filter((p) => isExpired(p)).map((p) => p.id)
  if (purging || !ids.length || !isAdminNow()) return
  purging = true
  try {
    // 커밋 직전의 최신 파일에서 다시 판정 → 그 사이 다른 기기에서 복원한 글은 지우지 않음
    await commitPrivate({ removeIf: (p) => isExpired(p) }, `private: 보관 기간(${TRASH_DAYS}일)이 만료된 글 ${ids.length}건 영구 삭제`)
    emit()
    const left = new Set([...privatePosts, ...trashPosts].map((p) => p.id))
    const n = ids.filter((id) => !left.has(id)).length
    if (n) toast(`보관 기간(${TRASH_DAYS}일)이 만료된 연구 일지 ${n}건이 영구 삭제되었습니다.`)
  } catch (e) {
    console.warn('[trash] 만료된 글을 지우지 못했어요. 다음에 불러올 때 다시 시도합니다:', e)
  } finally {
    purging = false
  }
}

/** 이 브라우저(IndexedDB)에만 있는 예전 방식의 '나만 보기' 글 */
export function getLocalDrafts() {
  return local.filter((p) => p.draft && !p.deleted && !p.syncedAt && !privatePosts.some((x) => x.id === p.id))
}

/** 로컬 '나만 보기' 글을 비공개 저장소로 옮김 (공개본은 건드리지 않음) */
export async function migrateLocalDrafts() {
  const list = getLocalDrafts()
  if (!list.length) return 0
  await commitPrivate({ upserts: await Promise.all(list.map(async (p) => clean({ ...p, isPublic: false, draft: true, html: await inlineSiteImages(p.html) }))) }, `private: 이 브라우저의 나만 보기 글 ${list.length}개 이전`)
  for (const p of list) dropLocal(p.id)
  emit()
  await persist().catch(() => {})
  return list.length
}

/** 배포가 끝나 공개 글에 반영된 로컬 기록 정리 */
function prune() {
  const byId = new Map(published.map((p) => [p.id, p]))
  const before = local.length
  local = local.filter((p) => {
    if (!p.syncedAt) return true
    const pub = byId.get(p.id)
    // 방금 발행했다가 바로 지운 글: 앞선 발행의 배포가 뒤늦게 끝나 잠깐 다시 보이지 않도록 30분 동안은 삭제 표시를 남김
    if (p.deleted) return !!pub || Date.now() - p.syncedAt < 30 * 60 * 1000
    return !(pub && (pub.updatedAt || '') >= (p.updatedAt || ''))
  })
  return local.length !== before
}

async function loadLocal() {
  try {
    return (await get(KEY)) || []
  } catch {
    try {
      return JSON.parse(localStorage.getItem(KEY) || '[]')
    } catch {
      return []
    }
  }
}

async function loadPublished() {
  try {
    const res = await fetch(POSTS_URL, { cache: 'no-cache' })
    if (!res.ok) throw new Error(res.status)
    const list = await res.json()
    return Array.isArray(list) ? list : []
  } catch (e) {
    console.warn('[journal] posts.json을 불러오지 못했어요:', e)
    return null
  }
}

async function load() {
  // 지난번 공개 글 목록으로 먼저 그리고(posts.json을 기다리지 않음), 받아 오면 맞춤
  const [loc, cachedPub] = await Promise.all([loadLocal(), get(PUBLISHED_CACHE).catch(() => null)])
  local = loc // (이후 저장으로 바뀐 local을 아래에서 다시 덮어쓰지 않도록 여기서 한 번만)
  if (Array.isArray(cachedPub) && !ready) {
    published = cachedPub
    publishedIds = new Set(cachedPub.map((p) => p.id))
    ready = true
    emit()
  }
  const pub = await loadPublished()
  if (pub) set(PUBLISHED_CACHE, pub).catch(() => {})
  else if (Array.isArray(cachedPub)) return // 오프라인: 캐시 그대로
  published = pub || []
  publishedIds = new Set(published.map((p) => p.id))
  ready = true
  if (prune()) persist().catch(() => {})
  emit()
}
load()

async function persist() {
  try {
    await set(KEY, local)
  } catch {
    try {
      localStorage.setItem(KEY, JSON.stringify(local))
    } catch (e) {
      console.warn('[journal] 저장 실패:', e)
      throw e
    }
  }
}

export function usePosts() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => snapshot,
  )
}

const clean = (p) => {
  const { source, syncedAt, private: _private, hasPublic, saveState, ...rest } = p // eslint-disable-line no-unused-vars
  return rest
}

export const cleanPost = clean

export async function savePost(post) {
  const rec = clean(post)
  const i = local.findIndex((p) => p.id === rec.id)
  if (i >= 0) local[i] = rec
  else local.push(rec)
  emit()
  await persist()
}

/** 저장소에 올라가 있는(또는 커밋 후 배포 대기 중인) 글인지 */
export function isOnRemote(id) {
  const rec = local.find((p) => p.id === id)
  return publishedIds.has(id) || !!(rec && rec.syncedAt && !rec.deleted)
}

/** 저장소에 있는 글이면 삭제 표시를 남기고(발행 필요) true, 로컬에만 있던 글이면 바로 지우고 false */
export async function deletePost(id) {
  const remote = isOnRemote(id)
  local = local.filter((p) => p.id !== id)
  if (remote) local.push({ id, deleted: true, remote: true, updatedAt: new Date().toISOString() })
  emit()
  await persist()
  return remote
}

/** GitHub에 아직 발행하지 않은 로컬 변경사항 */
export function getPendingChanges() {
  const pending = local.filter((p) => !p.syncedAt)
  return {
    upserts: pending.filter((p) => !p.deleted && !p.draft && isPublicPost(p)),
    deletes: pending.filter((p) => p.deleted && (p.remote || publishedIds.has(p.id))).map((p) => p.id),
  }
}

/** 커밋이 끝난 글들을 "배포 대기"로 표시 (배포 후 자동 정리) */
export async function markSynced(ids) {
  const set_ = new Set(ids)
  const now = Date.now()
  local = local.map((p) => (set_.has(p.id) && !p.syncedAt ? { ...p, syncedAt: now } : p))
  emit()
  await persist()
}

export async function importPosts(list) {
  let n = 0
  for (const raw of list) {
    if (!raw || typeof raw.html !== 'string') continue
    const rec = clean({
      id: raw.id || newId(),
      title: raw.title || '제목 없음',
      category: raw.category || '연구 노트',
      tags: Array.isArray(raw.tags) ? raw.tags : [],
      createdAt: raw.createdAt || new Date().toISOString(),
      updatedAt: raw.updatedAt || raw.createdAt || new Date().toISOString(),
      draft: !!raw.draft || raw.isPublic === false,
      isPublic: !raw.draft && raw.isPublic !== false,
      html: raw.html,
    })
    unmarkPurged(rec.id) // 영구 삭제한 글을 백업에서 다시 불러온 경우
    const i = local.findIndex((p) => p.id === rec.id)
    if (i >= 0) local[i] = rec
    else local.push(rec)
    n++
  }
  emit()
  await persist()
  return n
}

export function newId() {
  return 'p-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
}

export function postText(html) {
  return html
    .replace(/<(span|div)[^>]*data-type="math-(inline|block)"[^>]*>[\s\S]*?<\/\1>/g, ' [수식] ')
    .replace(/<pre[\s\S]*?<\/pre>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

export function postThumb(html) {
  return html.match(/<img[^>]+src="([^"]+)"/)?.[1] || null
}

export function formatDateTime(iso, withTime = true) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  const date = `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`
  return withTime ? `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}` : date
}

/** 지금 공개 저장소에 (삭제 예약 없이) 올라가 있는 글인지 — 공개/비공개 전환 판단용 */
export function isPubliclyListed(id) {
  if (local.some((p) => p.id === id && p.deleted)) return false
  return isOnRemote(id)
}

const NOTE_CAT = '연구 노트'
const byTitleDesc = (a, b) => (b.title || '').localeCompare(a.title || '', undefined, { numeric: true, sensitivity: 'base' })

/** 연구 일지 목록 정렬 (연구 일지 탭 · 홈 '최근 연구 일지' 공통)
 *  - 「연구 노트」 글은 제목 앞 날짜 코드(261127 > 261125 > 261123 …) 기준 내림차순
 *  - 다른 카테고리 글은 작성일 순서(최신순) 그대로 두고, 연구 노트가 차지하던 자리끼리만 다시 채움 */
export function sortForList(list, catOf = (p) => p.category || NOTE_CAT) {
  const notes = list.filter((p) => catOf(p) === NOTE_CAT).sort(byTitleDesc)
  let i = 0
  return list.map((p) => (catOf(p) === NOTE_CAT ? notes[i++] : p))
}
