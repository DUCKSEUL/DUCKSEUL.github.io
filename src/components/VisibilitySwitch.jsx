// 🌐 공개 게시 / 🔒 비공개 세그먼트 전환
export default function VisibilitySwitch({ isPublic, onChange, disabled, size = 'md' }) {
  const opt = (value, label, title) => (
    <button
      type="button"
      className={`vis-opt ${value ? 'is-public' : 'is-private'}`}
      aria-pressed={isPublic === value}
      disabled={disabled}
      title={title}
      onClick={() => isPublic !== value && onChange(value)}
    >
      {label}
    </button>
  )
  return (
    <div className={`vis-switch is-${size}`} role="group" aria-label="공개 설정">
      {opt(true, '🌐 공개 게시', '모든 방문자에게 공개')}
      {opt(false, '🔒 비공개', '나만 보기 — 비공개 저장소에만 저장')}
    </div>
  )
}
