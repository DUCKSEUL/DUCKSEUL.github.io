// GitHub 커밋 재시도 — 어디서 부르든 한 작업당 최대 2번까지만 (안쪽에서 이미 다 쓴 오류는 바깥에서 다시 시도하지 않음)
export const MAX_RETRY = 2
const DELAY = [800, 2000] // 커밋 직후에는 GitHub가 잠깐 예전 sha를 돌려줄 수 있어 조금 기다렸다가 다시 읽음

export async function withRetry(fn, retryable) {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (e) {
      if (!e || e.final || !retryable(e)) throw e
      if (i >= MAX_RETRY) {
        e.final = true
        throw e
      }
      await new Promise((r) => setTimeout(r, DELAY[i]))
    }
  }
}

/** 그 사이 다른 커밋이 올라와 sha가 어긋남 → 최신 sha를 다시 읽으면 해결 */
export const isConflict = (e) => !e.code && (e.status === 409 || e.status === 422)
/** 네트워크 끊김 · 5xx · 요청 제한 (응답 없음(timeout)은 이미 충분히 기다렸으므로 제외) */
export const isTemporary = (e) => !e.code && (!e.status || e.status >= 500 || e.status === 429)

/** 저장 도중 글이 휴지통으로 가거나 영구 삭제되어 남은 커밋을 버림 */
export function cancelled() {
  const e = new Error('저장이 취소됐어요.')
  e.code = 'cancelled'
  return e
}
