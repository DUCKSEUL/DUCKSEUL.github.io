// 화면 왼쪽 아래: 뒤에서 진행 중인 글 저장·발행 상태 (관리자 전용)
import { useAdmin } from '../lib/admin.js'
import { useTrashSync } from '../lib/trashQueue.js'
import { useSaveQueue, retrySave, discardSave } from '../lib/saveQueue.js'

export default function SaveStatus() {
  const { isAdmin } = useAdmin()
  const jobs = useSaveQueue()
  const sync = useTrashSync()
  if (!isAdmin || (!jobs.length && sync === 'idle')) return null
  return (
    <div className="save-status-host" role="status" aria-live="polite">
      {sync !== 'idle' && (
        <div className="sync-pill">
          {sync === 'saving' ? <span className="save-spin" aria-hidden /> : <span aria-hidden>✓</span>}
          {sync === 'saving' ? '저장 중...' : '저장됨'}
        </div>
      )}
      {jobs.map((j) => {
        const stuck = j.state === 'failed' || j.state === 'interrupted'
        return (
          <div key={j.id} className={`save-job is-${j.state}`}>
            {stuck ? <span aria-hidden>⚠️</span> : <span className="save-spin" aria-hidden />}
            <div className="save-job-body">
              <strong>
                {j.state === 'failed'
                  ? '저장 실패'
                  : j.state === 'interrupted'
                    ? '끝나지 않은 저장'
                    : j.state === 'waiting'
                      ? '저장 대기 중'
                      : j.isPublic
                        ? '발행 중…'
                        : '비공개 저장 중…'}
              </strong>
              <span className="save-job-title">{j.title}</span>
              <small>
                {j.state === 'failed'
                  ? j.error
                  : j.state === 'interrupted'
                    ? '저장이 끝나기 전에 창이 닫혔어요.'
                    : '다른 화면으로 이동해도 돼요. 끝날 때까지 창만 닫지 마세요.'}
              </small>
              {stuck && (
                <div className="save-job-actions">
                  <button className="link-btn" onClick={() => retrySave(j.id)}>
                    {j.state === 'failed' ? '다시 시도' : '이어서 저장'}
                  </button>
                  <button
                    className="link-btn is-muted"
                    onClick={() => window.confirm(`「${j.title}」에서 아직 저장하지 못한 내용을 버릴까요? 되돌릴 수 없어요.`) && discardSave(j.id)}
                  >
                    버리기
                  </button>
                </div>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}
