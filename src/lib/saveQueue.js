// 글 저장·발행 대기열 — 저장을 누르면 바로 다음 일을 하고, GitHub 커밋은 뒤에서 진행
// - 한 번에 하나씩 순서대로 커밋 (다른 탭과도 Web Locks로 순서를 맞춤)
// - 같은 글을 다시 저장하면: 아직 시작 전이면 새 내용으로 교체, 진행 중이면 끝난 뒤 새 내용을 이어서 저장 → 마지막 저장본이 최종본
// - 맡긴 글은 IndexedDB에도 보관 → 탭이 닫히거나 실패해도 사라지지 않고 다음 로그인 때 이어서 저장할 수 있음
import { useSyncExternalStore } from 'react'
import { get, update } from 'idb-keyval'
import { toast } from '../components/ui.jsx'
import { onAdminChange, getAdminState } from './admin.js'
import { setQueuedPosts, savedUpdatedAt, privateReady, cleanPost, restoreIdle } from './store.js'
import { makePublic, makePrivate } from './visibility.js'
import { cancelled } from './retry.js'
import { isPurged } from './tombstones.js'

const KEY = 'journal-save-queue-v1'
const LOCK = 'journal-save-queue'

// id → { id, seq, post, isPublic, state: 'waiting'|'running'|'failed'|'interrupted'|'held', error, maybePublic, tried, cancelled }
// held: 휴지통으로 옮겨져 멈춘 저장 — 글 내용은 휴지통 작업(trashQueue.js)이 최종 상태 하나로 커밋하고, 끝나면 버림
const jobs = new Map()
let snapshot = []
const listeners = new Set()
const isAdminNow = () => getAdminState().status === 'admin'

function emit() {
  const shown = [...jobs.values()].filter((j) => j.state !== 'held' && !j.cancelled)
  snapshot = shown.map((j) => ({ id: j.id, title: j.post.title, isPublic: j.isPublic, state: j.state, error: j.error }))
  setQueuedPosts(shown.map((j) => ({ ...j.post, source: 'saving', saveState: j.state })))
  listeners.forEach((l) => l())
}

export function useSaveQueue() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => snapshot,
  )
}

const keep = ({ id, seq, post, isPublic, maybePublic }) => ({ id, seq, post, isPublic, maybePublic })
const persist = (job) => update(KEY, (m) => ({ ...(m || {}), [job.id]: keep(job) }))
// 그 사이 새 저장본으로 바뀌었으면(seq가 다르면) 지우지 않음
const forget = (job) =>
  update(KEY, (m) => {
    const next = { ...(m || {}) }
    if (next[job.id]?.seq === job.seq) delete next[job.id]
    return next
  }).catch(() => {})

/**
 * 저장을 맡김. 커밋을 기다리지 않고 바로 돌아옴.
 * @returns {Promise<boolean>} 이 브라우저에 보관까지 됐는지 (false면 임시저장본을 지우지 말 것)
 */
export async function enqueueSave(post, isPublic) {
  if (isPurged(post.id)) {
    toast('영구 삭제된 글이라 저장하지 않았어요.', 'error')
    return false
  }
  const prev = jobs.get(post.id)
  const job = {
    id: post.id,
    seq: crypto.randomUUID(),
    post: { ...cleanPost(post), isPublic, draft: !isPublic },
    isPublic,
    state: 'waiting',
    error: null,
    // 앞선 공개 발행을 시도했던 글: 응답을 못 받았어도 실제로는 올라갔을 수 있음 → 비공개 저장 때 공개본을 반드시 내림
    maybePublic: !!prev && (prev.maybePublic || (prev.isPublic && !!prev.tried)),
  }
  jobs.set(job.id, job)
  emit()
  let stored = true
  try {
    await persist(job)
  } catch (e) {
    console.warn('[queue] 보관 실패:', e)
    stored = false
  }
  drain()
  return stored
}

const withLock = (fn) => (navigator.locks ? navigator.locks.request(LOCK, fn) : fn())
let draining = false

async function drain() {
  if (draining) return
  draining = true
  try {
    await withLock(async () => {
      for (;;) {
        const job = [...jobs.values()].find((j) => j.state === 'waiting')
        if (!job) return
        job.done = run(job)
        await job.done
      }
    })
  } finally {
    draining = false
    if ([...jobs.values()].some((j) => j.state === 'waiting')) setTimeout(drain, 300)
  }
}

async function run(job) {
  job.state = 'running'
  emit()
  const latest = () => jobs.get(job.id) === job
  // 커밋 직전마다 확인: 그 사이 휴지통으로 갔거나 영구 삭제된 글이면 남은 커밋을 버림
  const guard = () => {
    if (job.cancelled || isPurged(job.id)) throw cancelled()
  }
  const triedBefore = job.tried
  try {
    await privateReady()
    await restoreIdle(job.id, guard) // 휴지통에서 복원 중인 글이면 복원이 끝난 뒤에 저장 (새 내용이 복원본에 덮이지 않도록)
    job.tried = true
    if (job.isPublic) await makePublic(job.post, { guard })
    else await makePrivate(job.post, { force: job.maybePublic, guard })
    await forget(job)
    if (latest()) {
      jobs.delete(job.id)
      if (!job.cancelled)
        toast(
          job.isPublic
            ? `🌐 「${job.post.title}」 발행 완료! 1분쯤 뒤 방문자에게 보여요.`
            : `🔒 「${job.post.title}」 비공개 저장 완료!`,
        )
    }
  } catch (e) {
    if (e.code === 'cancelled') job.tried = triedBefore // 커밋 전에 멈춤
    else console.warn('[queue]', e)
    if (latest() && job.cancelled) job.state = 'held'
    else if (latest() && e.code === 'cancelled') {
      jobs.delete(job.id) // 다른 탭에서 영구 삭제한 글
      forget(job)
    } else if (latest()) {
      job.state = 'failed'
      job.error = e.message
    } else if (job.isPublic && job.tried) {
      const next = jobs.get(job.id)
      if (next) next.maybePublic = true
    }
  }
  emit()
}

/** 실패·중단된 저장 다시 시도 */
export function retrySave(id) {
  const job = jobs.get(id)
  if (!job || (job.state !== 'failed' && job.state !== 'interrupted')) return
  if (job.state === 'interrupted') {
    const saved = savedUpdatedAt(id)
    if (
      saved > (job.post.updatedAt || '') &&
      !window.confirm(`「${job.post.title}」은 이 저장본보다 나중에 저장된 버전이 있어요.\n이 저장본으로 덮어쓸까요?`)
    )
      return
  }
  if (job.isPublic) job.maybePublic = true
  job.state = 'waiting'
  job.error = null
  emit()
  drain()
}

/** 저장을 그만두고 맡긴 내용을 버림 */
export async function discardSave(id) {
  const job = jobs.get(id)
  if (!job || job.state === 'running') return
  jobs.delete(id)
  emit()
  await forget(job)
}

// ── 휴지통과의 연결 (trashQueue.js) ─────────────────────────

/** 글을 휴지통으로 옮김: 대기 중인 저장은 즉시 멈추고, 진행 중이면 다음 커밋부터 버림 */
export function holdSave(id) {
  const job = jobs.get(id)
  if (!job) return
  if (job.state === 'running') job.cancelled = true
  else job.state = 'held'
  emit()
}

/** 멈추는 중인 저장이 이미 보낸 요청의 결과를 기다림 (요청마다 제한 시간이 있어 반드시 끝남) */
export const heldInFlight = (id) => {
  const job = jobs.get(id)
  return job?.cancelled && job.state === 'running' ? job.done : null
}

/** 멈춘 저장이 공개 발행을 시도했는지 — 응답을 못 받았어도 실제로는 올라갔을 수 있음 */
export const heldMaybePublic = (id) => {
  const job = jobs.get(id)
  return job?.state === 'held' && !!(job.maybePublic || (job.isPublic && job.tried))
}

/** 휴지통 작업이 끝남: 멈춰 둔 저장을 버림 */
export async function dropHeld(id) {
  const job = jobs.get(id)
  if (job?.state !== 'held') return
  jobs.delete(id)
  emit()
  await forget(job)
}

/** 휴지통 작업이 실패함: 내용을 잃지 않도록 '저장 실패'로 되돌려 사용자가 고르게 함 (자동으로 다시 저장하지 않음) */
export function releaseHeld(id) {
  const job = jobs.get(id)
  if (job?.state !== 'held') return
  job.state = 'failed'
  job.error = '삭제하려다 실패해 저장을 멈췄어요.'
  job.cancelled = false
  emit()
}

const busy = () => [...jobs.values()].some((j) => j.state === 'waiting' || j.state === 'running')
window.addEventListener('beforeunload', (e) => {
  if (!busy()) return
  e.preventDefault()
  e.returnValue = ''
})

/** 이전에 탭이 닫혀 끝나지 않은 저장 불러오기 (다른 탭이 저장 중이면 건드리지 않음) */
async function loadInterrupted() {
  const load = async (lock) => {
    if (lock === null) return
    const saved = (await get(KEY).catch(() => null)) || {}
    if (!isAdminNow()) return
    let n = 0
    for (const j of Object.values(saved)) {
      if (jobs.has(j.id)) continue
      if (isPurged(j.id)) {
        forget(j) // 영구 삭제한 글의 남은 저장
        continue
      }
      jobs.set(j.id, { ...j, state: 'interrupted', error: null, tried: true })
      n++
    }
    if (n) emit()
  }
  if (navigator.locks) await navigator.locks.request(LOCK, { ifAvailable: true }, load)
  else await load()
}

let wasAdmin = false
function onAdmin() {
  const now = isAdminNow()
  if (now === wasAdmin) return
  wasAdmin = now
  if (now) loadInterrupted()
}
onAdminChange(onAdmin)
onAdmin()
