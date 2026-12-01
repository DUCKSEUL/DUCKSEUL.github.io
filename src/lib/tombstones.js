// 영구 삭제한 글 id — 뒤늦게 도착한 저장·자동 임시저장이 지운 글을 되살리지 않도록 함
// - 영구 삭제를 누르면 바로 기록, 커밋이 실패하면 취소, 성공하면 이 브라우저에 보관(다른 탭·새로고침에도 적용)
const KEY = 'journal-purged-v1'
const KEEP = 7 * 24 * 60 * 60 * 1000
const now = new Set()

function read() {
  try {
    const map = JSON.parse(localStorage.getItem(KEY) || '{}')
    return Object.fromEntries(Object.entries(map).filter(([, t]) => Date.now() - t < KEEP))
  } catch {
    return {}
  }
}
function write(map) {
  try {
    localStorage.setItem(KEY, JSON.stringify(map))
  } catch {
    /* 보관하지 못해도 이 탭에서는 now로 동작 */
  }
}

export const isPurged = (id) => now.has(id) || id in read()
export const markPurged = (id) => now.add(id)
export function confirmPurged(id) {
  now.add(id)
  write({ ...read(), [id]: Date.now() })
}
/** 영구 삭제 실패 · 백업 파일에서 다시 불러온 글 */
export function unmarkPurged(id) {
  now.delete(id)
  const map = read()
  if (!(id in map)) return
  delete map[id]
  write(map)
}
