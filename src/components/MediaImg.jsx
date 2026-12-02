import { useEffect, useRef, useState } from 'react'
import { displaySrc } from '../lib/media.js'
import { watchAnimated } from '../lib/animatedMedia.js'

/** 목록 썸네일 등: 비공개 저장소 사진(/private-images/…)도 받아서 표시 · 화면 밖 GIF는 정지 */
export default function MediaImg({ src, ...rest }) {
  const [, rerender] = useState(0)
  const ref = useRef(null)
  const shown = displaySrc(src, () => rerender((n) => n + 1))
  useEffect(() => (shown && ref.current ? watchAnimated(ref.current) : undefined), [shown])
  return shown ? <img ref={ref} src={shown} decoding="async" {...rest} /> : <span className="media-loading" {...rest} />
}
