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

const KEY = 'journal-save-queue-v1'
const LOCK = 'journal-save-queue'

// id → { id, seq, post, isPublic, state: 'waiting'|'running'|'failed'|'interrupted', error, maybePublic }
const jobs = new Map()
let snapshot = []
const listeners = new Set()
const isAdminNow = () => getAdminState().status === 'admin'

function emit() {
  snapshot = [...jobs.values()].map((j) => ({ id: j.id, title: j.post.title, isPublic: j.isPublic, state: j.state, error: j.error }))
  setQueuedPosts([...jobs.values()].map((j) => ({ ...j.post, source: 'saving', saveState: j.state })))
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
  const prev = jobs.get(post.id)
  const job = {
    id: post.id,
    seq: crypto.randomUUID(),
    post: { ...cleanPost(post), isPublic, draft: !isPublic },
    isPublic,
    state: 'waiting',
    error: null,
    // 앞선 공개 발행을 시도했던 글: 응답을 못 받았어도 실제로는 올라갔을 수 있음 → 비공개 저장 때 공개본을 반드시 내림
    maybePublic: !!prev && (prev.maybePublic || (prev.isPublic && prev.state !== 'waiting')),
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
let current = null // 진행 중인 작업의 Promise

async function drain() {
  if (draining) return
  draining = true
  try {
    await withLock(async () => {
      for (;;) {
        const job = [...jobs.values()].find((j) => j.state === 'waiting')
        if (!job) return
        current = run(job)
        await current
        current = null
      }
    })
  } finally {
    draining = false
    if ([...jobs.values()].some((j) => j.state === 'waiting')) drain()
  }
}

async function run(job) {
  job.state = 'running'
  emit()
  const latest = () => jobs.get(job.id) === job
  try {
    await privateReady()
    await restoreIdle(job.id) // 휴지통에서 복원 중인 글이면 복원이 끝난 뒤에 저장 (새 내용이 복원본에 덮이지 않도록)
    if (job.isPublic) await makePublic(job.post)
    else await makePrivate(job.post, { force: job.maybePublic })
    await forget(job)
    if (latest()) {
      jobs.delete(job.id)
      toast(
        job.isPublic
          ? `🌐 「${job.post.title}」 발행 완료! 1분쯤 뒤 방문자에게 보여요.`
          : `🔒 「${job.post.title}」 비공개 저장 완료!`,
      )
    }
  } catch (e) {
    console.warn('[queue]', e)
    if (latest()) {
      job.state = 'failed'
      job.error = e.message
    } else if (job.isPublic) {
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

/** 이 글의 저장이 (있다면) 끝날 때까지 기다림 */
export async function saveIdle(id) {
  while (['waiting', 'running'].includes(jobs.get(id)?.state)) await new Promise((r) => setTimeout(r, 150))
}

/** 글 삭제 후: 대기 중인 저장은 취소하고, 진행 중이면 끝날 때까지 기다림 */
export async function settleSave(id) {
  while (jobs.get(id)?.state === 'running') await current
  await discardSave(id)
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
      jobs.set(j.id, { ...j, state: 'interrupted', error: null })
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
