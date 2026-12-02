import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './ui.jsx'

export default function BackToTop() {
  const [show, setShow] = useState(false)
  useEffect(() => {
    // 스크롤 이벤트마다가 아니라 프레임당 한 번만 확인
    let frame = 0
    const check = () => {
      frame = 0
      setShow(window.scrollY > 400)
    }
    const on = () => {
      if (!frame) frame = requestAnimationFrame(check)
    }
    check()
    window.addEventListener('scroll', on, { passive: true })
    return () => {
      window.removeEventListener('scroll', on)
      cancelAnimationFrame(frame)
    }
  }, [])
  return createPortal(
    <button
      className={`to-top ${show ? 'is-shown' : ''}`}
      onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
      aria-label="맨 위로 이동"
      tabIndex={show ? 0 : -1}
    >
      <Icon name="chevronDown" size={22} />
    </button>,
    document.body,
  )
}
