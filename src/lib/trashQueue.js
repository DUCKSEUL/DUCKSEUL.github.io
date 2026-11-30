// 휴지통 이동 · 복원 · 영구 삭제 대기열 — 화면은 즉시 바꾸고(낙관적 UI) GitHub 커밋은 뒤에서 한 번에 하나씩 진행
// - 화면: 저장소에서 읽은 실제 상태 위에 '바라는 최종 상태'(작업)를 덧씌워 보여 줌 → 실패하면 작업만 걷어내면 이전 상태로 돌아감
// - 병합: 커밋이 진행되는 동안 쌓인 작업은 모아서 다음 커밋 1개로 처리, 같은 글의 작업은 마지막 것만 남김
// - 공개본이 있던 글: 비공개 저장소에 담은 것을 확인한 뒤에만 공개 저장소에서 내림
import { useSyncExternalStore } from 'react'
import { toast } from '../components/ui.jsx'
import { onAdminChange, getAdminState } from './admin.js'
import { settleSave, saveIdle } from './saveQueue.js'
import {
  applyUnpublished,
  cleanPost,
  commitPrivate,
  dropLocalPosts,
  getPrivateRecord,
  getTrashRecord,
  inlineSiteImages,
  isOnRemote,
  isPubliclyListed,
  isPublicPost,
  privateReady,
  setTrashOps,
} from './store.js'

// id → { id, final: 'trash'|'live'|'gone', rec, fromPost }  (rec: 휴지통 표시가 없는 글 내용 · fromPost: 아직 휴지통에 담기지 않은 글에서 시작)
const ops = new Map()
let waiting = new Set() // 아직 커밋을 시작하지 않은 작업
let status = 'idle' // idle | saving | saved
let savedTimer = null
let running = false
const listeners = new Set()
const isAdminNow = () => getAdminState().status === 'admin'
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function setStatus(s) {
  clearTimeout(savedTimer)
  status = s
  if (s === 'saved') savedTimer = setTimeout(() => setStatus('idle'), 2000)
  listeners.forEach((l) => l())
}
export function useTrashSync() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => status,
  )
}

const show = () => setTrashOps([...ops.values()])

function enqueue(list) {
  if (!isAdminNow()) return
  for (const op of list) {
    const prev = ops.get(op.id)
    if (prev) waiting.delete(prev)
    // 앞선 작업이 아직 끝나지 않았으면 '공개본 내리기 · 사진 담기'를 이어받음
    ops.set(op.id, { ...op, fromPost: op.fromPost || !!prev?.fromPost })
    waiting.add(ops.get(op.id))
  }
  show()
  setStatus('saving')
  drain()
}

/** 글 → 휴지통 */
export function trashPost(post) {
  const rec = { ...cleanPost(post), wasPublic: isPublicPost(post) && !post.draft, isPublic: false, draft: true }
  enqueue([{ id: post.id, final: 'trash', rec, deletedAt: new Date().toISOString(), fromPost: true }])
}

const strip = ({ isDeleted, deletedAt, ...rec }) => rec // eslint-disable-line no-unused-vars

/** 휴지통 → 비공개 글로 복원 (공개였던 글도 실수로 공개되지 않게 비공개로) */
export function restorePost(post) {
  enqueue([{ id: post.id, final: 'live', rec: strip(post) }])
}

/** 휴지통에서 영구 삭제 (여러 개면 휴지통 비우기) */
export function purgePosts(posts) {
  enqueue(posts.map((p) => ({ id: p.id, final: 'gone', rec: strip(p) })))
}

const toRecord = (op, html) => {
  const { wasPublic, ...rec } = { ...op.rec, html }
  return op.final === 'trash' ? { ...rec, wasPublic, isDeleted: true, deletedAt: op.deletedAt } : rec
}

/** 일시적인 실패(네트워크 · 5xx · 충돌 · 요청 제한)만 최대 3번까지 다시 시도 */
async function withRetry(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (e) {
      const temporary = !e.code && (!e.status || e.status >= 500 || [409, 422, 429].includes(e.status))
      if (!temporary || i >= 2) throw e
      await wait(1500 * (i + 1))
    }
  }
}

function privateMessage(batch) {
  const names = { trash: '휴지통으로 이동', live: '휴지통에서 복원', gone: '영구 삭제' }
  if (batch.length === 1) return `private: 「${batch[0].rec.title}」 ${names[batch[0].final]}`
  return `private: ${Object.entries(names)
    .map(([k, label]) => [label, batch.filter((op) => op.final === k).length])
    .filter(([, n]) => n)
    .map(([label, n]) => `${label} ${n}건`)
    .join(', ')}`
}

/** 공개본 내리기 → 실제로 내려간 id 목록 (커밋 응답을 못 받았으면 저장소를 다시 읽어 확인) */
async function unpublish(list) {
  const ids = list.map((op) => op.id)
  const { publishChanges, publishedIdsNow } = await import('./publish.js')
  try {
    await withRetry(() =>
      publishChanges({ deletes: ids, message: ids.length === 1 ? `journal: 「${list[0].rec.title}」 삭제` : `journal: ${ids.length}개 삭제` }),
    )
    return { done: ids, still: [] }
  } catch (error) {
    const now = await withRetry(publishedIdsNow).catch(() => null)
    // 확인할 수 없으면 글을 잃지 않도록 휴지통 사본은 그대로 둠
    return { done: now ? ids.filter((id) => !now.has(id)) : [], still: now ? ids.filter((id) => now.has(id)) : [], error }
  }
}

async function runBatch(batch) {
  await privateReady()
  const failed = new Map() // op → 이유
  const ready = []
  const html = new Map()
  await Promise.all(
    batch.map(async (op) => {
      try {
        if (op.final !== 'live') await saveIdle(op.id) // 뒤에서 저장 중이면 끝난 뒤에 (지운 글이 다시 올라오지 않도록)
        op.unpublish = op.fromPost && isPubliclyListed(op.id)
        // 공개본을 내리면 사진 파일도 지워지므로 글 안에 담아 둠
        html.set(op, op.fromPost && op.final !== 'gone' ? await inlineSiteImages(op.rec.html, isOnRemote(op.id)) : op.rec.html)
        ready.push(op)
      } catch (e) {
        failed.set(op, e)
      }
    }),
  )
  const before = new Map(ready.map((op) => [op.id, getPrivateRecord(op.id) || getTrashRecord(op.id)]))
  let committed = []
  if (ready.length) {
    try {
      const upserts = ready.filter((op) => op.final !== 'gone').map((op) => toRecord(op, html.get(op)))
      const removes = ready.filter((op) => op.final === 'gone').map((op) => op.id)
      await withRetry(() => commitPrivate({ upserts, removes }, privateMessage(ready)))
      committed = ready
    } catch (e) {
      ready.forEach((op) => failed.set(op, e))
    }
  }
  const pub = committed.filter((op) => op.unpublish)
  if (pub.length) {
    const { done, still, error } = await unpublish(pub)
    await applyUnpublished(done)
    if (error) {
      pub.filter((op) => !done.includes(op.id)).forEach((op) => failed.set(op, error))
      // 공개본이 그대로인 것이 확인된 글은 휴지통 사본도 되돌림
      const back = still.filter((id) => ops.get(id) && batch.includes(ops.get(id)))
      if (back.length) {
        const upserts = back.map((id) => before.get(id)).filter(Boolean)
        const removes = back.filter((id) => !before.get(id))
        await withRetry(() => commitPrivate({ upserts, removes }, `private: 휴지통 이동 ${back.length}건 되돌리기`)).catch((e) => console.warn('[trash] 되돌리기 실패:', e))
      }
    }
  }
  const ok = committed.filter((op) => !failed.has(op))
  for (const op of ok) {
    if (op.fromPost && op.final !== 'live') await settleSave(op.id) // 실패·중단된 채 남아 있던 저장 정리
    const next = ops.get(op.id)
    if (next !== op && next) {
      // 그 사이 새 작업이 생김: 사진 담기·공개본 내리기는 이미 끝났으므로 다시 하지 않음
      next.fromPost = false
      next.rec = { ...next.rec, html: html.get(op) }
    }
  }
  await dropLocalPosts(ok.filter((op) => op.fromPost).map((op) => op.id))
  for (const op of batch) if (ops.get(op.id) === op) ops.delete(op.id)
  show()
  return failed
}

async function drain() {
  if (running) return
  running = true
  let failures = 0
  while (waiting.size && isAdminNow()) {
    const batch = [...waiting]
    waiting = new Set()
    let failed
    try {
      failed = await runBatch(batch)
    } catch (e) {
      failed = new Map(batch.map((op) => [op, e]))
      for (const op of batch) if (ops.get(op.id) === op) ops.delete(op.id)
      show()
    }
    if (failed.size) {
      failures += failed.size
      const [op, e] = [...failed][0]
      console.warn('[trash]', op.rec.title, e)
      toast(`저장에 실패했습니다. 다시 시도해 주세요. (${failed.size === 1 ? `「${op.rec.title}」: ` : `${failed.size}건: `}${e.message})`, 'error')
    }
  }
  running = false
  setStatus(failures || !isAdminNow() ? 'idle' : 'saved')
}

window.addEventListener('beforeunload', (e) => {
  if (!ops.size && !running) return
  e.preventDefault()
  e.returnValue = ''
})

onAdminChange(() => {
  if (isAdminNow() || !ops.size) return
  ops.clear()
  waiting.clear()
  show()
})
