// 휴지통 이동 · 복원 · 영구 삭제 대기열 — 화면은 즉시 바꾸고(낙관적 UI) GitHub 커밋은 뒤에서 한 번에 하나씩 진행
// - 화면: 저장소에서 읽은 실제 상태 위에 '바라는 최종 상태'(작업)를 덧씌워 보여 줌 → 실패하면 작업만 걷어내면 이전 상태로 돌아감
// - 병합: 커밋이 진행되는 동안 쌓인 작업은 모아서 다음 커밋 1개로 처리, 같은 글의 작업은 마지막 것만 남김
//   아직 시작하지 않은 저장(saveQueue.js)도 멈추고 최종 상태에 합침 → 쓰기 → 휴지통 → 영구 삭제가 이어지면 중간 커밋은 건너뜀
// - 공개본이 있던 글: 비공개 저장소에 담은 것을 확인한 뒤에만 공개 저장소에서 내림
import { useSyncExternalStore } from 'react'
import { toast } from '../components/ui.jsx'
import { onAdminChange, getAdminState } from './admin.js'
import { holdSave, heldInFlight, heldMaybePublic, dropHeld, releaseHeld } from './saveQueue.js'
import { withRetry as retry, isTemporary } from './retry.js'
import { markPurged, confirmPurged, unmarkPurged } from './tombstones.js'
import { clearDraft } from './drafts.js'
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
const isCurrent = (op) => ops.get(op.id) === op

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
    if (op.final === 'gone') markPurged(op.id)
    else unmarkPurged(op.id)
  }
  show()
  for (const op of list) holdSave(op.id)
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

// 일시적인 실패만 최대 2번 다시 시도 (409는 커밋 함수 안에서 sha를 다시 읽어 처리)
const withRetry = (fn) => retry(fn, isTemporary)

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
async function unpublish(all) {
  const { publishChanges, publishedIdsNow } = await import('./publish.js')
  let list = all
  let ids = all.map((op) => op.id)
  try {
    if (all.some((op) => op.maybe)) {
      // 발행이 됐는지 모르는 글: 실제로 올라간 것만 내림
      const now = await withRetry(publishedIdsNow)
      list = all.filter((op) => !op.maybe || now.has(op.id))
      if (!list.length) return { done: [], none: ids, still: [] }
    }
    const none = ids.filter((id) => !list.some((op) => op.id === id))
    ids = list.map((op) => op.id)
    await withRetry(() =>
      publishChanges({ deletes: ids, message: ids.length === 1 ? `journal: 「${list[0].rec.title}」 삭제` : `journal: ${ids.length}개 삭제` }),
    )
    return { done: ids, none, still: [] }
  } catch (error) {
    const now = await withRetry(publishedIdsNow).catch(() => null)
    // 확인할 수 없으면 글을 잃지 않도록 휴지통 사본은 그대로 둠
    return { done: now ? ids.filter((id) => !now.has(id)) : [], none: all.map((op) => op.id).filter((id) => !ids.includes(id)), still: now ? ids.filter((id) => now.has(id)) : [], error }
  }
}

async function runBatch(batch) {
  const failed = new Map() // op → 이유
  const ready = []
  const html = new Map()
  await Promise.all(
    batch.map(async (op) => {
      try {
        op.maybe = op.fromPost && !isPubliclyListed(op.id) && heldMaybePublic(op.id)
        op.unpublish = op.fromPost && (op.maybe || isPubliclyListed(op.id))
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
      await withRetry(async () => {
        // 커밋할 때마다 그 순간의 최신 상태로: 그 사이 새 작업이 생긴 글은 건너뜀 (다음 커밋이 최종 상태를 담음)
        const list = ready.filter(isCurrent)
        if (list.length) {
          const upserts = list.filter((op) => op.final !== 'gone').map((op) => toRecord(op, html.get(op)))
          const removes = list.filter((op) => op.final === 'gone').map((op) => op.id)
          await commitPrivate({ upserts, removes }, privateMessage(list))
        }
        committed = list
      })
    } catch (e) {
      ready.forEach((op) => failed.set(op, e))
    }
  }
  const pub = committed.filter((op) => op.unpublish)
  if (pub.length) {
    const { done, none, still, error } = await unpublish(pub)
    await applyUnpublished(done)
    if (error) {
      pub.filter((op) => !done.includes(op.id) && !none.includes(op.id)).forEach((op) => failed.set(op, error))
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
    await dropHeld(op.id) // 멈춰 둔 저장 정리 (글 내용은 방금 커밋에 담김)
    const next = ops.get(op.id)
    if (next !== op && next) {
      // 그 사이 새 작업이 생김: 사진 담기·공개본 내리기는 이미 끝났으므로 다시 하지 않음
      next.fromPost = false
      next.rec = { ...next.rec, html: html.get(op) }
    }
  }
  await dropLocalPosts(ok.filter((op) => op.fromPost).map((op) => op.id))
  await finish(batch, failed)
  return failed
}

/** 끝난 작업을 걷어냄 (실패한 글은 이전 상태로) — 그 사이 새 작업이 생긴 글은 그대로 둠 */
async function finish(batch, failed) {
  for (const op of batch) {
    if (!isCurrent(op)) continue
    ops.delete(op.id)
    if (failed.has(op)) {
      if (op.final === 'gone') unmarkPurged(op.id)
      releaseHeld(op.id)
    } else if (op.final === 'gone') {
      confirmPurged(op.id)
      await clearDraft(`journal-draft:${op.id}`) // 남은 자동 임시저장본
    }
  }
  show()
}

async function drain() {
  if (running) return
  running = true
  let failures = 0
  try {
    while (waiting.size && isAdminNow()) {
      await privateReady()
      // 저장이 이미 보낸 요청이 있으면 그 결과만 기다림 — 그동안 이어진 작업(휴지통 → 영구 삭제)은 마지막 것만 남음
      for (let p; (p = [...waiting].map((op) => heldInFlight(op.id)).find(Boolean)); ) await p
      const batch = [...waiting]
      waiting = new Set()
      let failed
      try {
        failed = await runBatch(batch)
      } catch (e) {
        failed = new Map(batch.map((op) => [op, e]))
        await finish(batch, failed)
      }
      // 실패했어도 그 사이 새 작업으로 바뀐 글은 다음 커밋이 처리하므로 알리지 않음
      const lost = [...failed].filter(([op]) => !ops.has(op.id))
      if (lost.length) {
        failures += lost.length
        const [op, e] = lost[0]
        console.warn('[trash]', op.rec.title, e)
        toast(`저장에 실패했습니다. 다시 시도해 주세요. (${lost.length === 1 ? `「${op.rec.title}」: ` : `${lost.length}건: `}${e?.message || e})`, 'error')
      }
    }
  } finally {
    // 어떤 경우에도 '저장 중...' 표시를 남기지 않음
    running = false
    setStatus(failures || !isAdminNow() ? 'idle' : 'saved')
  }
}

window.addEventListener('beforeunload', (e) => {
  if (!ops.size && !running) return
  e.preventDefault()
  e.returnValue = ''
})

onAdminChange(() => {
  if (isAdminNow() || !ops.size) return
  for (const op of ops.values()) if (op.final === 'gone') unmarkPurged(op.id)
  const ids = [...ops.keys()]
  ops.clear()
  waiting.clear()
  ids.forEach(releaseHeld)
  show()
})
