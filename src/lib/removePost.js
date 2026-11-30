// 글 삭제 공통 흐름: 비공개 저장소의 휴지통에 먼저 담고, 공개 저장소에 있던 글이면 공개본을 내리는 커밋까지 올림
import { toast } from '../components/ui.jsx'
import { deletePost, markSynced, isOnRemote, moveToTrash } from './store.js'
import { settleSave } from './saveQueue.js'
import { TRASH_DAYS } from './trash.js'

/** 확인 문구: 어디로 옮겨지고 공개본은 어떻게 되는지 */
export function deleteMessage(post) {
  const keep = `휴지통으로 옮겨 ${TRASH_DAYS}일 동안 보관한 뒤 자동으로 영구 삭제해요. 그 전에는 언제든 복원할 수 있어요.`
  return isOnRemote(post.id) ? `${keep} 공개된 글은 1~2분 뒤 방문자 화면에서 사라져요.` : keep
}

export async function removePost(post) {
  const { id, title } = post
  await settleSave(id) // 뒤에서 저장 중이면 끝나길 기다림 (삭제한 글이 다시 올라오지 않도록)
  toast('휴지통으로 옮기는 중…')
  try {
    await moveToTrash(post) // 휴지통 보관이 끝나기 전에는 원본을 지우지 않음
  } catch (e) {
    toast(`휴지통으로 옮기지 못해 삭제하지 않았어요: ${e.message}`, 'error')
    return
  }
  const remote = await deletePost(id)
  if (!remote) {
    toast(`휴지통으로 옮겼어요. ${TRASH_DAYS}일 뒤 영구 삭제돼요.`)
    return
  }
  try {
    const { publishChanges } = await import('./publish.js')
    await publishChanges({ deletes: [id], message: `journal: 「${title}」 삭제` })
    await markSynced([id])
    toast('휴지통으로 옮겼어요. 공개된 글은 1~2분 뒤 사이트에서 사라져요.')
  } catch (e) {
    toast(`휴지통에는 담았지만 공개된 글을 내리지 못했어요: ${e.message} — 목록 상단의 「모두 발행」으로 다시 시도할 수 있어요.`, 'error')
  }
}
