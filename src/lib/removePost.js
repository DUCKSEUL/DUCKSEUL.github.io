// 글 삭제 공통 흐름: 화면에서는 바로 휴지통으로 옮기고, GitHub 반영은 뒤에서 진행 (trashQueue.js)
import { toast } from '../components/ui.jsx'
import { isOnRemote } from './store.js'
import { trashPost } from './trashQueue.js'
import { TRASH_DAYS } from './trash.js'

/** 확인 문구: 어디로 옮겨지고 공개본은 어떻게 되는지 */
export function deleteMessage(post) {
  const keep = `휴지통으로 옮겨 ${TRASH_DAYS}일 동안 보관한 뒤 자동으로 영구 삭제해요. 그 전에는 언제든 복원할 수 있어요.`
  return isOnRemote(post.id) ? `${keep} 공개된 글은 1~2분 뒤 방문자 화면에서 사라져요.` : keep
}

export function removePost(post) {
  trashPost(post)
  toast('휴지통으로 이동되었습니다.')
}
