import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { flushSync } from 'react-dom'
import DOMPurify from 'dompurify'
import { Icon, useDocumentTitle } from '../components/ui.jsx'
import Lightbox from '../components/Lightbox.jsx'
import Modal from '../components/Modal.jsx'
import BackToTop from '../components/BackToTop.jsx'
import VisibilitySwitch from '../components/VisibilitySwitch.jsx'
import { usePosts, formatDateTime, isPublicPost, isPubliclyListed } from '../lib/store.js'
import { removePost, deleteMessage } from '../lib/removePost.js'
import { useAdmin } from '../lib/admin.js'
import { enqueueSave } from '../lib/saveQueue.js'
import { renderMathIn } from '../lib/math.js'
import { viewHtml, hydrateMedia } from '../lib/media.js'
import { watchAnimatedIn } from '../lib/animatedMedia.js'
import NotFound from './NotFound.jsx'

/** PDF로 내보내기 전: 비공개 사진 연결 · 사진 디코딩 · 웹폰트(수식 포함) 로딩이 끝날 때까지 (최대 10초) */
/**
 * 본문 주소 허용 목록: DOMPurify 기본값(http·https·mailto·tel… · 상대 경로) + blob:
 * - 기본값은 blob: 주소의 src를 지워 사진이 크기 0으로 사라짐 (data:image/…는 img·video에서 원래 허용, style·width 속성도 유지)
 * - javascript: 같은 위험한 스킴은 여전히 막힘
 */
const SAFE_URI = /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|blob):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i

async function waitForMedia(root) {
  if (!root) return
  const until = Date.now() + 10000
  while (root.querySelector('[data-private-src]:not([src]):not(.is-broken)') && Date.now() < until) await new Promise((r) => setTimeout(r, 100))
  const imgs = [...root.querySelectorAll('img')]
  imgs.forEach((img) => (img.loading = 'eager'))
  const left = Math.max(0, until - Date.now())
  await Promise.race([
    Promise.all([...imgs.map((img) => (img.complete ? null : img.decode().catch(() => {}))), document.fonts?.ready]),
    new Promise((r) => setTimeout(r, left)),
  ])
}

/**
 * 그림 캡션 표시: 사진 문단 바로 다음의 짧은 글 문단(예: 'PEC box 이미징')을 캡션으로 표시
 * → 인쇄(PDF)에서 작은 가운데 정렬 캡션으로 바꾸고 그림과 다른 페이지로 갈라지지 않게 묶음
 */
function markCaptions(body) {
  const media = (el) => el?.matches?.('p') && el.querySelector('img, video') && !el.textContent.trim()
  body.querySelectorAll(':scope > p').forEach((p) => {
    const text = p.textContent.trim()
    if (!text || text.length > 120 || p.querySelector('img, video, .katex, [data-type]') || !media(p.previousElementSibling)) return
    p.classList.add('fig-caption')
    p.previousElementSibling.classList.add('has-caption')
  })
}

/** 인쇄 전용 날짜 (예: 2026. 12. 11.) */
const printDate = (iso) => formatDateTime(iso, false)

function TocList({ toc, active, onGo }) {
  return (
    <ol className="toc-list">
      {toc.map((t) => (
        <li key={t.id} className={`lv${t.level} ${active === t.id ? 'is-active' : ''}`}>
          <a
            href={`#${t.id}`}
            onClick={(e) => {
              e.preventDefault()
              onGo(t.id)
            }}
          >
            {t.text}
          </a>
        </li>
      ))}
    </ol>
  )
}

/**
 * 본문: 내용(html)이 바뀔 때만 다시 그림 — 목차 강조·목차 카드·사진 확대 같은 상태 변화로는 본문 DOM을 건드리지 않음
 * (본문에 직접 붙인 수식 렌더링·GIF 정지 캔버스가 유지되고, 큰 HTML을 다시 비교하지 않음)
 */
const PostBody = memo(function PostBody({ html, bodyRef, onClick }) {
  return <div ref={bodyRef} className="prose post-body" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />
})

/** 방문자가 비공개(또는 삭제된) 글 주소로 들어왔을 때 — 공개 데이터에는 비공개 글의 제목·본문·존재 여부가 전혀 없음 */
function PrivateNotice() {
  useDocumentTitle('비공개 연구 일지')
  return (
    <section className="page not-found">
      <div className="journal-col private-notice">
        <span className="private-notice-icon" aria-hidden>
          🔒
        </span>
        <h1 className="page-title">비공개 연구 일지입니다.</h1>
        <p className="page-sub">작성자가 비공개로 설정했거나 삭제한 글이에요.</p>
        <Link className="btn btn-lg btn-primary" to="/journal">
          <Icon name="chevronLeft" size={18} /> 연구 일지 목록으로 돌아가기
        </Link>
      </div>
    </section>
  )
}

export default function JournalPost() {
  const { id } = useParams()
  const { posts, ready, privateStatus } = usePosts()
  const navigate = useNavigate()
  const post = posts.find((p) => p.id === id)
  const bodyRef = useRef(null)
  const [lightbox, setLightbox] = useState(null)
  const [confirmDel, setConfirmDel] = useState(false)
  const { isAdmin, status } = useAdmin()
  const [toc, setToc] = useState([])
  const [active, setActive] = useState(null)
  const [tocOpen, setTocOpen] = useState(false) // 플로팅 목차 카드 펼침
  const [preparing, setPreparing] = useState(false) // PDF 변환 전 사진 불러오는 중
  const tocRef = useRef(null)
  const hoverTimer = useRef(null)
  useDocumentTitle(post ? `${post.title} · 연구 일지` : '연구 일지')

  // 인쇄·PDF 저장(버튼 · Ctrl+P 모두): 다크 모드여도 흰 바탕 라이트 테마로, 기본 파일 이름 = 글 제목
  const printTitle = post?.title
  useEffect(() => {
    if (!printTitle) return
    let saved = null
    const before = () => {
      if (saved) return // 이미 전환됨(인쇄 창이 beforeprint를 두 번 보내는 경우) — 원래 상태를 덮어쓰지 않게
      const root = document.documentElement
      saved = { theme: root.getAttribute('data-theme'), title: document.title }
      root.setAttribute('data-theme', 'light')
      document.title = printTitle.replace(/[\\/:*?"<>|]+/g, ' ').trim() || '연구 일지'
    }
    const after = () => {
      if (!saved) return
      const root = document.documentElement
      if (saved.theme == null) root.removeAttribute('data-theme')
      else root.setAttribute('data-theme', saved.theme)
      document.title = saved.title
      saved = null
    }
    window.addEventListener('beforeprint', before)
    window.addEventListener('afterprint', after)
    return () => {
      after()
      window.removeEventListener('beforeprint', before)
      window.removeEventListener('afterprint', after)
    }
  }, [printTitle])

  const postHtml = post?.html
  const html = useMemo(
    () =>
      postHtml != null
        ? viewHtml(
            DOMPurify.sanitize(postHtml, {
              ADD_ATTR: ['target', 'playsinline'],
              FORBID_TAGS: ['style', 'script'],
              ALLOWED_URI_REGEXP: SAFE_URI,
            }),
          )
        : '',
    [postHtml],
  )

  // 본문 사진 클릭 → 확대 보기 (본문을 다시 그리지 않도록 함수가 바뀌지 않게 고정)
  const onBodyClick = useCallback((e) => {
    const img = e.target.closest('img')
    if (!img || !bodyRef.current.contains(img)) return
    // 본문 안 모든 사진을 갤러리로 넘기고, 누른 사진의 순서에서 시작 (← → 로 이전·다음)
    const imgs = [...bodyRef.current.querySelectorAll('img')]
    const items = imgs.map((el) => ({
      src: el.currentSrc || el.src,
      alt: el.closest('figure')?.querySelector('figcaption')?.textContent || el.alt,
    }))
    setLightbox({ items, index: Math.max(0, imgs.indexOf(img)) })
  }, [])

  // 수식 렌더링 + 소제목(H2, H3)으로 목차 생성
  useEffect(() => {
    const body = bodyRef.current
    if (!body) return
    renderMathIn(body)
    hydrateMedia(body) // 비공개 사진·영상: 저장소에서 받아 연결
    const stopWatch = watchAnimatedIn(body) // 화면 밖 GIF·영상 정지
    const hs = [...body.querySelectorAll('h2, h3')].filter((h) => h.textContent.trim())
    hs.forEach((h, i) => (h.id = `sec-${i + 1}`))
    markCaptions(body)
    setToc(
      hs.map((h) => ({
        id: h.id,
        text: h.textContent.trim(),
        level: h.tagName === 'H2' ? 2 : 3,
      })),
    )
    return stopWatch
  }, [html])

  // 현재 읽는 섹션 강조 — 스크롤 이벤트마다 계산하지 않고 프레임당 한 번(requestAnimationFrame)만, 바뀔 때만 setState
  useEffect(() => {
    if (!toc.length) return
    const els = toc.map((t) => document.getElementById(t.id))
    let frame = 0
    let last = null
    const measure = () => {
      frame = 0
      let cur = toc[0].id
      els.forEach((el, i) => {
        if (el && el.getBoundingClientRect().top < 140) cur = toc[i].id
      })
      if (cur !== last) setActive((last = cur))
    }
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    measure()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.removeEventListener('scroll', onScroll)
      cancelAnimationFrame(frame)
    }
  }, [toc])

  // 마우스 호버: 올리면 바로 펼치고, 벗어나면 150ms 뒤 접기(알약 ↔ 카드 사이를 지나갈 때 깜빡 닫힘 방지)
  // 터치 기기는 hover가 없으므로 탭(onClick)으로만 열고 닫음
  const canHover = () => window.matchMedia('(hover: hover) and (pointer: fine)').matches
  const hoverToc = (enter) => {
    if (!canHover()) return
    clearTimeout(hoverTimer.current)
    if (enter) setTocOpen(true)
    else hoverTimer.current = setTimeout(() => setTocOpen(false), 150)
  }
  useEffect(() => () => clearTimeout(hoverTimer.current), [])

  // 펼친 카드: 바깥을 누르거나 Esc → 닫기 · 현재 항목이 카드 안에서 보이도록
  useEffect(() => {
    if (!tocOpen) return
    const off = (e) => !tocRef.current?.contains(e.target) && setTocOpen(false)
    const onKey = (e) => e.key === 'Escape' && setTocOpen(false)
    document.addEventListener('pointerdown', off)
    window.addEventListener('keydown', onKey)
    tocRef.current?.querySelector('.toc-card .is-active')?.scrollIntoView({ block: 'nearest' })
    return () => {
      document.removeEventListener('pointerdown', off)
      window.removeEventListener('keydown', onKey)
    }
  }, [tocOpen])

  if (!post) {
    if (!ready || status === 'checking') return <div className="page" />
    if (!isAdmin) return <PrivateNotice />
    // 관리자: 비공개 글을 불러오는 동안에는 '없는 글'로 단정하지 않음
    return privateStatus.state === 'loading' || privateStatus.state === 'off' ? <div className="page" /> : <NotFound />
  }

  const isPublic = isPublicPost(post)
  // 비공개 저장은 됐지만 공개 저장소에서 내리는 데 실패한 글 → 아직 방문자에게 보이므로 경고 + 다시 시도
  const stillPublic = post.source === 'private' && isPubliclyListed(post.id)
  // 원클릭 공개/비공개 전환 (이 브라우저에만 있는 수정본·발행 전 글은 편집 화면에서 처리)
  const canSwitch = isAdmin && ['private', 'published', 'syncing', 'saving'].includes(post.source)
  const switchTo = (next) => enqueueSave(post, next)

  const idx = posts.indexOf(post)
  const newer = posts[idx - 1]
  const older = posts[idx + 1]

  const activeItem = toc.find((t) => t.id === active)

  const go = (secId) => {
    // 목차 카드를 닫고 해당 섹션으로 부드럽게 스크롤 (클릭 한 번)
    flushSync(() => setTocOpen(false))
    document.getElementById(secId)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  // PDF 변환: 브라우저 인쇄(PDF로 저장) — 글자·수식(KaTeX 웹폰트)·표가 벡터로, 사진은 원본 해상도로 들어감
  // 화면 요소 숨김·A4 레이아웃은 @media print(styles-v4.css v32), 라이트 테마·파일 이름은 beforeprint 처리기(위)가 맡음
  const printPdf = async () => {
    setPreparing(true)
    try {
      await waitForMedia(bodyRef.current)
    } finally {
      setPreparing(false)
    }
    window.print()
  }

  return (
    <article className={`page journal ${toc.length ? 'has-toc' : ''}`}>
      <div className="journal-col post-col">
        {/* 인쇄(PDF) 전용 틀: @page 여백 0(브라우저 머리글·바닥글 제거) 대신 thead/tfoot 빈칸이 매 페이지 위아래 여백이 됨.
            화면에서는 display: contents로 틀이 없는 것처럼 보임 */}
        <table className="print-frame" role="presentation">
          <thead>
            <tr>
              <td>
                <div className="print-gap print-gap-top" />
              </td>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <header className="print-head" aria-hidden>
                  <div className="print-head-kicker">
                    <span>RESEARCH JOURNAL · 연구 일지</span>
                    <span>{post.category || '연구 노트'}</span>
                  </div>
                  <h1 className="print-head-title">{post.title}</h1>
                  <table className="print-meta">
                    <tbody>
                      <tr>
                        <th>기록일</th>
                        <td>{formatDateTime(post.createdAt)}</td>
                        <th>최종 수정</th>
                        <td>{formatDateTime(post.updatedAt || post.createdAt)}</td>
                      </tr>
                      <tr>
                        <th>작성자</th>
                        <td>DUCKSEUL</td>
                        <th>태그</th>
                        <td>{post.tags?.length ? post.tags.map((t) => `#${t}`).join('  ') : '—'}</td>
                      </tr>
                    </tbody>
                  </table>
                </header>
                <Link to="/journal" className="back-link">
                  <Icon name="chevronLeft" size={18} /> 연구 일지 목록
                </Link>

                <header className="post-head">
                  <Link to={`/journal?category=${encodeURIComponent(post.category || '연구 노트')}`} className="post-cat">
                    {post.category || '연구 노트'}
                  </Link>
                  {isAdmin && !isPublic && <span className="lock-badge post-lock">🔒 비공개</span>}
                  <h1>{post.title}</h1>
                  <div className="post-head-row">
                    <p className="post-date">
                      <strong>DUCKSEUL</strong>
                      <span>{formatDateTime(post.createdAt)}</span>
                      {post.updatedAt && post.updatedAt !== post.createdAt && <span>· 수정 {formatDateTime(post.updatedAt)}</span>}
                    </p>
                    <div className="post-actions">
                      {canSwitch && <VisibilitySwitch isPublic={isPublic} onChange={switchTo} size="sm" />}
                      <button
                        className="btn btn-sm btn-ghost"
                        onClick={printPdf}
                        disabled={preparing}
                        title="A4 PDF로 저장 (인쇄 창에서 'PDF로 저장' 선택)"
                      >
                        <Icon name="pdf" size={16} /> {preparing ? '준비 중…' : 'PDF 변환'}
                      </button>
                      {isAdmin && (
                        <>
                          <Link className="btn btn-sm btn-ghost" to={`/write/${post.id}`}>
                            <Icon name="pen" size={16} /> 수정
                          </Link>
                          <button className="btn btn-sm btn-ghost" onClick={() => setConfirmDel(true)} aria-label="삭제">
                            <Icon name="trash" size={16} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  {post.tags?.length > 0 && (
                    <ul className="post-tags">
                      {post.tags.map((t) => (
                        <li key={t}>#{t}</li>
                      ))}
                    </ul>
                  )}
                </header>

                {isAdmin && post.source === 'private' && (
                  <p className="private-note is-locked" role="note">
                    {stillPublic ? (
                      <>
                        <strong>⚠️ 공개본이 아직 남아 있어 방문자에게 보여요.</strong>
                        <button className="link-btn" onClick={() => switchTo(false)}>
                          공개 해제 다시 시도
                        </button>
                      </>
                    ) : (
                      <span>
                        🔒 비공개 저장소에만 저장된 글이에요. 방문자에게는 목록에도 보이지 않아요.
                        {post.hasPublic && ' (이전 공개본은 사이트 배포가 끝나면 사라져요)'}
                      </span>
                    )}
                  </p>
                )}
                {isAdmin && post.draft && !['private', 'saving'].includes(post.source) && (
                  <p className="private-note" role="note">
                    <Icon name="note" size={18} />
                    {post.source === 'modified'
                      ? '나만 보이는 수정본이에요. 방문자에게는 이전에 발행한 내용이 보여요.'
                      : '나만 보이는 글이에요. 아직 방문자에게 공개되지 않았어요.'}
                    <Link to={`/write/${post.id}`}>발행하러 가기</Link>
                  </p>
                )}

                <PostBody html={html} bodyRef={bodyRef} onClick={onBodyClick} />

                <nav className="post-nav" aria-label="다른 일지">
                  {older ? (
                    <Link to={`/journal/${older.id}`} className="post-nav-item">
                      <span>
                        <Icon name="chevronLeft" size={14} /> 이전 글 · {older.category || '연구 노트'}
                      </span>
                      <strong>{older.title}</strong>
                      <small>{formatDateTime(older.createdAt, false)}</small>
                    </Link>
                  ) : (
                    <span />
                  )}
                  {newer ? (
                    <Link to={`/journal/${newer.id}`} className="post-nav-item next">
                      <span>
                        {newer.category || '연구 노트'} · 다음 글 <Icon name="chevron" size={14} />
                      </span>
                      <strong>{newer.title}</strong>
                      <small>{formatDateTime(newer.createdAt, false)}</small>
                    </Link>
                  ) : (
                    <span />
                  )}
                </nav>
              </td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <td>
                <div className="print-gap print-gap-bottom" />
              </td>
            </tr>
          </tfoot>
        </table>
        {/* 인쇄 바닥글: position: fixed → 매 페이지 아래쪽 여백에 반복 */}
        <div className="print-foot" aria-hidden>
          <span>DUCKSEUL Research Lab Notebook · {post.title}</span>
          <span>{printDate(post.createdAt)}</span>
        </div>
      </div>

      {toc.length > 0 && (
        /* 플로팅 목차: 데스크톱 = 화면 오른쪽 중간, 마우스를 올리면 바로 펼침 / 터치·좁은 화면 = 오른쪽 아래, 탭하면 펼침 */
        <div
          ref={tocRef}
          className={`toc-float ${tocOpen ? 'is-open' : ''}`}
          onMouseEnter={() => hoverToc(true)}
          onMouseLeave={() => hoverToc(false)}
        >
          <button
            type="button"
            className="toc-pill"
            onClick={() => (canHover() ? setTocOpen(true) : setTocOpen((v) => !v))}
            aria-haspopup="true"
            aria-expanded={tocOpen}
            aria-label={`목차${activeItem ? ` — 현재: ${activeItem.text}` : ''}`}
          >
            <Icon name="menu" size={16} />
            <span className="toc-pill-label">목차</span>
            {activeItem && <span className="toc-pill-cur">{activeItem.text}</span>}
          </button>
          {tocOpen && (
            <nav className="toc-card" aria-label="목차">
              <p className="toc-card-title">
                목차 <em>{toc.length}</em>
              </p>
              <TocList toc={toc} active={active} onGo={go} />
            </nav>
          )}
        </div>
      )}
      <BackToTop />
      <Lightbox
        items={lightbox?.items}
        index={lightbox?.index ?? 0}
        onIndex={(index) => setLightbox((lb) => (lb ? { ...lb, index } : lb))}
        onClose={() => setLightbox(null)}
      />

      <Modal
        open={confirmDel}
        title="이 글을 삭제할까요?"
        onClose={() => setConfirmDel(false)}
        width={420}
        footer={
          <>
            <button className="btn btn-md btn-ghost" onClick={() => setConfirmDel(false)}>
              취소
            </button>
            <button
              className="btn btn-md btn-danger"
              onClick={() => {
                navigate('/journal')
                removePost(post)
              }}
            >
              휴지통으로 이동
            </button>
          </>
        }
      >
        <p className="modal-text">{deleteMessage(post)}</p>
      </Modal>
    </article>
  )
}
