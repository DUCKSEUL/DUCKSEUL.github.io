// 휴지통 보관 기간 계산 (관리자 전용 휴지통 — 글은 비공개 저장소 private-posts.json에 isDeleted 표시로 보관)
export const TRASH_DAYS = 30
const DAY = 24 * 60 * 60 * 1000
export const TRASH_MS = TRASH_DAYS * DAY

/** 보관 기간이 지났는지 — 삭제 일시를 알 수 없는 글은 지우지 않음 */
export function isExpired(post, now = Date.now()) {
  if (post?.isDeleted !== true) return false
  const at = Date.parse(post.deletedAt)
  return Number.isFinite(at) && now - at > TRASH_MS
}

const midnight = (ms) => new Date(ms).setHours(0, 0, 0, 0)

/** 만료일까지 남은 날짜 수 (달력 기준, 오늘 만료면 0) · 삭제 일시를 알 수 없으면 null */
export function daysLeft(post, now = Date.now()) {
  const at = Date.parse(post?.deletedAt)
  if (!Number.isFinite(at)) return null
  return Math.max(0, Math.round((midnight(at + TRASH_MS) - midnight(now)) / DAY))
}
