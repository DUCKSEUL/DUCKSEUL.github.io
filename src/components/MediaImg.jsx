import { useEffect, useRef, useState } from 'react'
import { displaySrc } from '../lib/media.js'
import { watchAnimated } from '../lib/animatedMedia.js'

/** 목록 썸네일 등: 비공개 저장소 사진(/private-images/…)도 받아서 표시 · 화면 밖 GIF는 정지 · 받지 못한 사진은 자리 표시 */
export default function MediaImg({ src, ...rest }) {
  const [, rerender] = useState(0)
  const [failed, setFailed] = useState(null) // 불러오지 못한 주소 (예: 저장 전에 사라진 blob: 주소)
  const ref = useRef(null)
  const shown = displaySrc(src, () => rerender((n) => n + 1))
  useEffect(() => (shown && ref.current ? watchAnimated(ref.current) : undefined), [shown])
  if (!shown || failed === shown) return <span className="media-loading" {...rest} />
  return <img ref={ref} src={shown} decoding="async" onError={() => setFailed(shown)} {...rest} />
}
