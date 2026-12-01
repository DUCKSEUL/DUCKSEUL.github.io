// 공개 ↔ 비공개 전환 (상세 보기의 빠른 전환 · 글쓰기 화면 공통)
// - 비공개 글은 private 저장소에만, 공개 글은 공개 저장소(posts.json)에만 둠 → 화면에서 숨기는 것이 아니라 데이터 자체가 방문자에게 가지 않음
import { savePost, markSynced, savePrivatePost, removePrivatePost } from './store.js'

/** 공개 저장소에 발행이 끝난 글을 비공개 저장소에서 제거 */
export async function makePublic(post, { guard } = {}) {
  const rec = { ...post, draft: false, isPublic: true }
  const { publishChanges } = await import('./publish.js')
  await publishChanges({ upserts: [rec], guard })
  await savePost(rec)
  await markSynced([rec.id])
  try {
    await removePrivatePost(rec.id)
  } catch (e) {
    throw new Error(`공개로 발행했지만 비공개 저장소에서 지우지 못했어요: ${e.message}`)
  }
}

/** 비공개 저장소에 먼저 저장한 뒤 공개 저장소에서 삭제 */
export async function makePrivate(post, { force = false, guard } = {}) {
  const res = await savePrivatePost(post, { unpublish: true, force, guard })
  if (res.unpublishError) throw new Error(`비공개 저장소에는 저장했지만 공개 글을 내리지 못했어요. 아직 공개 상태예요: ${res.unpublishError}`)
  return res
}
