// 관리자 전용 휴지통: 삭제한 글의 남은 보관 기간 · 복원 · 영구 삭제
import { useEffect, useState } from 'react'
import Modal from './Modal.jsx'
import { Icon, toast } from './ui.jsx'
import { usePosts, formatDateTime, restoreFromTrash, removePrivatePost, purgeExpired } from '../lib/store.js'
import { daysLeft, TRASH_DAYS } from '../lib/trash.js'

function LeftBadge({ post }) {
  const n = daysLeft(post)
  if (n === null) return <em className="badge">삭제일 알 수 없음</em>
  const tone = n <= 1 ? 'danger' : n <= 3 ? 'warn' : ''
  return <em className={`badge ${tone}`}>{n === 0 ? '오늘 만료' : `${n}일 후 영구 삭제`}</em>
}

export default function TrashModal({ open, onClose }) {
  const { trash, privateStatus } = usePosts()
  const [busy, setBusy] = useState(null) // 처리 중인 글 id

  // 탭을 오래 열어 둔 경우를 위해 휴지통을 열 때도 만료된 글 확인
  useEffect(() => {
    if (open) purgeExpired()
  }, [open])

  const run = async (post, fn, done) => {
    setBusy(post.id)
    try {
      await fn()
      toast(done)
    } catch (e) {
      toast(`처리하지 못했어요: ${e.message}`, 'error')
    } finally {
      setBusy(null)
    }
  }
  const restore = (p) =>
    run(
      p,
      () => restoreFromTrash(p.id),
      p.wasPublic ? `「${p.title}」을 🔒 비공개로 복원했어요. 다시 공개하려면 글에서 공개로 바꿔 주세요.` : `「${p.title}」을 복원했어요.`,
    )
  const purge = (p) => {
    if (!window.confirm(`「${p.title}」을 영구 삭제할까요? 되돌릴 수 없어요.`)) return
    run(p, () => removePrivatePost(p.id), `「${p.title}」을 영구 삭제했어요.`)
  }

  return (
    <Modal open={open} title="휴지통" onClose={onClose} width={620}>
      <p className="trash-notice">
        <Icon name="trash" size={16} />
        <span>휴지통의 연구 일지는 삭제일로부터 {TRASH_DAYS}일 동안 보관된 후 자동으로 영구 삭제됩니다.</span>
      </p>
      {trash.length ? (
        <ul className="trash-list">
          {trash.map((p) => (
            <li key={p.id}>
              <div className="trash-body">
                <strong>{p.title}</strong>
                <span className="trash-meta">
                  {p.category || '연구 노트'} · 삭제 {formatDateTime(p.deletedAt) || '—'}
                  {p.wasPublic && ' · 공개였던 글'}
                </span>
                <LeftBadge post={p} />
              </div>
              <div className="trash-actions">
                <button className="btn btn-sm btn-ghost" onClick={() => restore(p)} disabled={!!busy} aria-label={`「${p.title}」 복원`}>
                  {busy === p.id ? '처리 중…' : '복원'}
                </button>
                <button className="btn btn-sm btn-ghost danger-text" onClick={() => purge(p)} disabled={!!busy} aria-label={`「${p.title}」 영구 삭제`}>
                  영구 삭제
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="trash-empty">
          {privateStatus.state === 'loading' ? '불러오는 중…' : privateStatus.state === 'error' ? `휴지통을 불러오지 못했어요: ${privateStatus.error}` : '휴지통이 비어 있어요.'}
        </p>
      )}
    </Modal>
  )
}
