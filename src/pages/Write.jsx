import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom'
import { EditorContent, useEditor } from '@tiptap/react'
import { NodeSelection } from '@tiptap/pm/state'
import { buildExtensions, upgradeLegacyFigures } from '../editor/extensions.js'
import Toolbar from '../editor/Toolbar.jsx'
import MathRibbon from '../editor/MathRibbon.jsx'
import { useMathRibbon } from '../editor/mathRibbonStore.js'
import { applyFormat, describeFormat, readFormat } from '../editor/formatPainter.js'
import TableToolbar from '../editor/TableToolbar.jsx'
import DividerPopover from '../editor/DividerPopover.jsx'
import Modal from '../components/Modal.jsx'
import { Icon, toast, useDocumentTitle } from '../components/ui.jsx'
import VisibilitySwitch from '../components/VisibilitySwitch.jsx'
import { enqueueSave } from '../lib/saveQueue.js'
import { isPurged } from '../lib/tombstones.js'
import { usePosts, newId, isPubliclyListed, isPublicPost } from '../lib/store.js'
import { useAdmin } from '../lib/admin.js'
import { copiedImageAttrs } from '../editor/imageCopy.js'
import AdminOnly from '../components/AdminOnly.jsx'
import { saveDraft, loadDraft, clearDraft, relativeTime } from '../lib/drafts.js'
import { fileToDataUrl, imageFiles, isSvgSrc, svgSrcToPng, VIDEO_TYPES } from '../lib/image.js'
import { stashMedia, isObjectUrl, adoptObjectUrl, privateSrcOfObjectUrl } from '../lib/media.js'
import NotFound from './NotFound.jsx'
import { JOURNAL_CATS } from '../lib/labels.js'

const AUTOSAVE_MS = 2000

/** 붙여넣기 등으로 들어온 SVG 사진을 안전한 PNG로 교체 (스크립트가 든 SVG가 그대로 발행되지 않도록) */
const svgBusy = new Set()
function sanitizeSvgImages(editor) {
  const found = []
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'image' && isSvgSrc(node.attrs.src || '') && !svgBusy.has(node.attrs.src)) found.push(node.attrs.src)
  })
  for (const src of new Set(found)) {
    svgBusy.add(src)
    svgSrcToPng(src)
      .catch((e) => {
        console.warn('[editor] SVG 변환 실패:', e)
        toast('SVG 사진은 안전을 위해 PNG로 바꿔 넣어요. 이 SVG는 변환하지 못해 제외했어요.', 'error')
        return null
      })
      .then((png) => {
        svgBusy.delete(src)
        if (editor.isDestroyed) return
        const { tr } = editor.state
        let changed = false
        editor.state.doc.descendants((node, pos) => {
          if (node.type.name !== 'image' || node.attrs.src !== src) return
          if (png) tr.setNodeMarkup(tr.mapping.map(pos), undefined, { ...node.attrs, src: png })
          else tr.delete(tr.mapping.map(pos), tr.mapping.map(pos + node.nodeSize))
          changed = true
        })
        if (changed) editor.view.dispatch(tr)
      })
  }
}

/**
 * 붙여넣기 등으로 들어온 blob: 주소 사진(이 탭에서만 보이는 임시 주소)을 즉시 파일 주소로 교체
 * — 그대로 저장하면 편집기에서는 보이지만 저장 후 상세 보기·다른 기기에서는 사진이 사라짐
 */
const blobBusy = new Set()
function adoptBlobImages(editor) {
  const found = []
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'image' && isObjectUrl(node.attrs.src || '') && !blobBusy.has(node.attrs.src)) found.push(node.attrs.src)
  })
  for (const src of new Set(found)) {
    blobBusy.add(src)
    adoptObjectUrl(src).then((next) => {
      blobBusy.delete(src)
      if (editor.isDestroyed) return
      if (!next) {
        toast('붙여넣은 사진 중 하나를 저장할 수 있는 파일로 바꾸지 못했어요. 사진 파일을 직접 다시 넣어 주세요.', 'error')
        return
      }
      const { tr } = editor.state
      let changed = false
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name !== 'image' || node.attrs.src !== src) return
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, src: next })
        changed = true
      })
      if (changed) editor.view.dispatch(tr.setMeta('addToHistory', false))
    })
  }
}

/** 붙여넣는 HTML 안의 blob: 주소 중 이 탭이 아는 비공개 사진은 붙여넣는 순간 원래 주소로 */
const unblobPastedHtml = (html) =>
  html.includes('blob:') ? html.replace(/(<(?:img|video)\b[^>]*?\ssrc=")(blob:[^"]+)"/gi, (m, pre, u) => {
    const known = privateSrcOfObjectUrl(u.replace(/&amp;/g, '&'))
    return known ? `${pre}${known}"` : m
  }) : html

export default function Write() {
  const { id } = useParams()
  const { posts, ready, privateStatus } = usePosts()
  const { status, isAdmin } = useAdmin()
  if (status === 'checking' || (id && !ready)) return <div className="page" />
  if (!isAdmin) return <AdminOnly />
  const existing = id ? posts.find((p) => p.id === id) : null
  if (id && !existing) return privateStatus.state === 'loading' || privateStatus.state === 'off' ? <div className="page" /> : <NotFound />
  return <EditorPage key={id || 'new'} initial={existing} categories={[...new Set(posts.map((p) => p.category).filter(Boolean))]} />
}

function SaveBadge({ savedAt, saving }) {
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [])
  return (
    <span className={`save-badge ${savedAt ? 'is-saved' : ''}`} aria-live="polite">
      <span className={`dot ${saving ? 'is-saving' : ''}`} />
      {savedAt ? `${relativeTime(savedAt)} 자동 백업됨` : '작성 중'}
    </span>
  )
}

function countChars(editor) {
  if (!editor) return { all: 0, noSpace: 0, minutes: 0 }
  const text = editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n', (node) =>
    node.type.name.startsWith('math') ? node.attrs.latex : '',
  )
  const all = text.replace(/\n/g, '').length
  const noSpace = text.replace(/\s/g, '').length
  return { all, noSpace, minutes: noSpace ? Math.max(1, Math.ceil(noSpace / 500)) : 0 }
}

function EditorPage({ initial, categories }) {
  useDocumentTitle(initial ? `수정: ${initial.title} · 연구 일지` : '새 일지 쓰기 · 연구 일지')
  const navigate = useNavigate()
  const draftKey = initial ? `journal-draft:${initial.id}` : 'journal-draft:new'
  const [postId] = useState(() => initial?.id || newId())
  const createdAt = useRef(initial?.createdAt || new Date().toISOString())
  const [title, setTitle] = useState(initial?.title || '')
  const [category, setCategory] = useState(initial?.category || '연구 노트')
  const [tags, setTags] = useState((initial?.tags || []).join(', '))
  const [savedAt, setSavedAt] = useState(null)
  const [saving, setSaving] = useState(false)
  const [recovery, setRecovery] = useState(null)
  const [linkState, setLinkState] = useState(null)
  const submitting = useRef(false)
  const wasPrivate = !!initial && (initial.source === 'private' || (initial.source === 'saving' && !isPublicPost(initial)))
  const onPublic = !!initial && isPubliclyListed(initial.id)
  // 공개 설정 (새 글 기본값: 비공개, 기존 글은 저장된 상태 유지) — 저장 버튼을 눌러야 실제로 반영됨
  const [isPublic, setIsPublic] = useState(!!initial && !(wasPrivate || !isPublicPost(initial) || (initial.draft && !onPublic)))
  const saveRef = useRef(null)
  const fileRef = useRef(null)
  const editorRef = useRef(null)
  const copiedFormat = useRef(null) // Alt+C로 복사한 서식
  const [fmtToast, setFmtToast] = useState(null)
  const fmtTimer = useRef(null)
  const autosave = useRef(null) // 자동 임시저장 타이머 · 쓰는 중인 임시저장
  const draftWrite = useRef(null)
  const dirty = useRef(false)
  const recoveryRef = useRef(null)
  // 저장/발행하지 않은 변경이 있는지: 본문 변경 여부 + 마지막 저장 시점의 제목·카테고리·태그와 비교
  const docChanged = useRef(false)
  const baseRef = useRef({ title: initial?.title || '', category: initial?.category || '연구 노트', tags: (initial?.tags || []).join(', '), isPublic })
  recoveryRef.current = recovery

  const extensions = useMemo(() => buildExtensions(), [])

  const insertImages = useCallback(async (files, pos) => {
    const ed = editorRef.current
    if (!ed) return
    for (const f of files) {
      try {
        if (f.size > 50 * 1024 * 1024) {
          toast(`「${f.name}」은 50MB가 넘어 넣지 않았어요. 해상도를 줄이거나 MP4로 바꿔 주세요.`, 'error')
          continue
        }
        // 원본 형식 그대로 둘 수 있는 파일은 바로, 그 밖의 형식(SVG·BMP 등)은 PNG로 바꾼 뒤
        // 비공개 저장소의 파일로 보관하고 본문에는 주소만 넣음 (본문에 data URL을 넣으면 글이 수 MB가 되어 편집·스크롤이 끊김)
        const direct = /^image\/(png|jpeg|gif|webp)$/i.test(f.type) || VIDEO_TYPES.test(f.type)
        const data = direct ? null : await fileToDataUrl(f)
        const src = (await stashMedia(direct ? f : data).catch((e) => console.warn('[editor] 사진 보관 실패:', e))) || data || (await fileToDataUrl(f))
        const at = pos ?? ed.state.selection.from
        ed.chain().focus().insertContentAt(at, { type: 'image', attrs: { src, alt: '' } }).run()
      } catch (e) {
        console.warn(e)
        toast('사진을 불러오지 못했어요.', 'error')
      }
    }
  }, [])

  const mathRibbon = useMathRibbon() // 수식 상자가 열려 있으면 그 상자의 조작 API

  const editor = useEditor({
    extensions,
    content: upgradeLegacyFigures(initial?.html || ''),
    shouldRerenderOnTransaction: true,
    editorProps: {
      attributes: { class: 'prose editor-content', spellcheck: 'false' },
      transformPastedHTML: unblobPastedHtml,
      handlePaste: (view, event) => {
        // 이 에디터에서 Ctrl+C로 복사한 사진: 원본 주소·배율 그대로 (PNG로 다시 올리지 않음)
        const copied = copiedImageAttrs(event.clipboardData)
        if (copied) {
          event.preventDefault()
          view.dispatch(view.state.tr.replaceSelectionWith(view.state.schema.nodes.image.create(copied)).scrollIntoView())
          return true
        }
        const files = imageFiles(event.clipboardData)
        if (!files.length) return false
        const html = event.clipboardData.getData('text/html')
        if (html && /<img/i.test(html) && !/^\s*<(meta[^>]*>\s*)?<img/i.test(html)) return false
        event.preventDefault()
        insertImages(files)
        return true
      },
      handleDrop: (view, event, _slice, moved) => {
        if (moved) return false
        const files = imageFiles(event.dataTransfer)
        if (!files.length) return false
        event.preventDefault()
        const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos
        insertImages(files, pos)
        return true
      },
    },
    onUpdate: ({ editor: ed }) => {
      dirty.current = true
      docChanged.current = true
      sanitizeSvgImages(ed)
      adoptBlobImages(ed)
    },
    onCreate: ({ editor: ed }) => {
      sanitizeSvgImages(ed)
      adoptBlobImages(ed)
    },
  })
  editorRef.current = editor

  // ── 임시저장 복구 안내 ─────────────────
  useEffect(() => {
    let alive = true
    loadDraft(draftKey).then((d) => {
      if (!alive || !d) return
      const same = d.html === (initial?.html || '') && d.title === (initial?.title || '')
      if (!same && (d.title || d.html?.replace(/<[^>]+>/g, '').trim() || /<img|data-latex/.test(d.html || ''))) setRecovery(d)
    })
    return () => {
      alive = false
    }
  }, [draftKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const restore = () => {
    const d = recovery
    editorRef.current?.commands.setContent(upgradeLegacyFigures(d.html || ''))
    setTitle(d.title || '')
    setCategory(d.category || '연구 노트')
    setTags(d.tags || '')
    if (typeof d.isPublic === 'boolean') setIsPublic(d.isPublic)
    setRecovery(null)
    setSavedAt(d.savedAt)
    toast('임시저장된 글을 복구했어요.')
  }
  const discard = async () => {
    await clearDraft(draftKey)
    setRecovery(null)
  }

  // ── 2초 간격 자동 임시저장 ─────────────
  const latest = useRef({})
  latest.current = { title, category, tags, isPublic }
  const isUnsaved = () => {
    const b = baseRef.current
    const l = latest.current
    return docChanged.current || l.title !== b.title || l.category !== b.category || l.tags !== b.tags || l.isPublic !== b.isPublic
  }
  const markSaved = () => {
    docChanged.current = false
    baseRef.current = { ...latest.current }
  }

  // 다른 메뉴로 이동하려 할 때 확인 팝업
  const blocker = useBlocker(({ currentLocation, nextLocation }) => currentLocation.pathname !== nextLocation.pathname && isUnsaved())
  // 새로고침·탭 닫기: 브라우저 기본 확인창
  useEffect(() => {
    const onBeforeUnload = (e) => {
      if (!isUnsaved()) return
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    dirty.current = true
  }, [title, category, tags, isPublic])
  useEffect(() => {
    dirty.current = false // 처음 불러온 상태는 저장하지 않음
    const t = setInterval(async () => {
      const ed = editorRef.current
      if (!ed || submitting.current || isPurged(postId) || !dirty.current || recoveryRef.current) return
      dirty.current = false
      setSaving(true)
      try {
        const ts = Date.now()
        draftWrite.current = saveDraft(draftKey, { ...latest.current, html: ed.getHTML(), savedAt: ts })
        await draftWrite.current
        setSavedAt(ts)
      } catch {
        toast('임시저장에 실패했어요. 백업을 권장해요.', 'error')
      } finally {
        setSaving(false)
      }
    }, AUTOSAVE_MS)
    autosave.current = t
    return () => clearInterval(t)
  }, [draftKey]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => clearTimeout(fmtTimer.current), [])

  // ── 단축키 ─────────────────────────────
  useEffect(() => {
    const inEditor = (e) => !!e.target?.closest?.('.ProseMirror') && !e.target.closest('.math-box') // 수식 상자 입력 중엔 에디터 단축키 제외
    const onKey = (e) => {
      const ed = editorRef.current
      if (!ed) return
      const mod = e.ctrlKey || e.metaKey
      // Ctrl+E / L / R : 정렬 (브라우저 기본 동작 차단)
      // Ctrl+S : 비공개면 비공개 저장, 공개면 임시저장 (제목·태그 입력 중에도 동작, 브라우저 '페이지 저장' 차단)
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        e.stopPropagation()
        saveRef.current?.()
        return
      }
      if (mod && !e.altKey && !e.shiftKey && inEditor(e)) {
        const k = e.key.toLowerCase()
        if (k === 'e' || k === 'l' || k === 'r') {
          e.preventDefault()
          e.stopPropagation()
          if (k === 'e') ed.chain().focus().setTextAlign(ed.isActive({ textAlign: 'center' }) ? 'left' : 'center').run()
          if (k === 'l') ed.chain().focus().setTextAlign('left').run()
          if (k === 'r') ed.chain().focus().setTextAlign('right').run()
          return
        }
        if (k === 'k') {
          e.preventDefault()
          e.stopPropagation()
          openLink()
          return
        }
      }
      if (!e.altKey || mod) return
      // Alt+C (macOS ⌥C — 입력 문자 'ç'와 무관하게 물리 키로 판별): 서식 복사 / 덮어쓰기
      if (e.code === 'KeyC' && !e.shiftKey && inEditor(e)) {
        e.preventDefault()
        e.stopPropagation()
        formatPainter(ed)
        return
      }
      if (e.code === 'Digit3') {
        e.preventDefault()
        e.stopPropagation()
        openMath()
      } else if (e.code === 'Digit1' || e.code === 'Digit2') {
        const sel = ed.state.selection
        if (sel instanceof NodeSelection && sel.node.type.name === 'image') {
          e.preventDefault()
          e.stopPropagation()
          // 좌우 여백(0.5%씩) 포함 ½ = 50%, ⅓ = 33.3% → 한 줄에 2장 / 3장
          ed.chain().updateAttributes('image', { width: e.code === 'Digit1' ? '49%' : '32.3%' }).run()
        }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  function showFmtToast(text, ok = true) {
    clearTimeout(fmtTimer.current)
    setFmtToast({ text, ok, id: Date.now() })
    fmtTimer.current = setTimeout(() => setFmtToast(null), 1800)
  }

  // 한글(HWP) 방식 서식 복사: 커서만 → 복사, 드래그 선택 → 복사해 둔 서식을 덮어쓰기 (복사본이 없으면 선택 시작 줄의 서식을 복사)
  function formatPainter(ed) {
    const f = copiedFormat.current
    if (ed.state.selection.empty || !f) {
      copiedFormat.current = readFormat(ed)
      showFmtToast(`서식 복사됨: ${describeFormat(copiedFormat.current)}`)
    } else if (applyFormat(ed, f)) showFmtToast(`서식 적용됨: ${describeFormat(f)}`)
    else showFmtToast('글자가 있는 줄에만 적용할 수 있어요', false)
  }

  // MS Word 방식: 커서 위치에 빈 수식 상자를 넣고 바로 선택 → 노드 뷰가 입력 상자로 열림
  function openMath() {
    const ed = editorRef.current
    if (!ed) return
    const sel = ed.state.selection
    if (sel instanceof NodeSelection && sel.node.type.name.startsWith('math')) {
      window.dispatchEvent(new Event('math-toggle-display')) // 편집 중 Alt+3 → 인라인/블록 전환
      return
    }
    ed.storage.mathNav.enterSide = 'end'
    ed.chain()
      .focus()
      .insertContent({ type: 'mathInline', attrs: { latex: '' } })
      .command(({ tr }) => {
        const pos = tr.selection.from - 1
        const node = tr.doc.nodeAt(pos)
        if (node?.type.name === 'mathInline') tr.setSelection(NodeSelection.create(tr.doc, pos))
        return true
      })
      .run()
  }

  function openLink() {
    const ed = editorRef.current
    const { from, to } = ed.state.selection
    setLinkState({
      href: ed.getAttributes('link').href || '',
      text: ed.state.doc.textBetween(from, to, ' '),
      hasSelection: from !== to,
    })
  }
  const submitLink = (e) => {
    e.preventDefault()
    const ed = editorRef.current
    let href = linkState.href.trim()
    if (!href) {
      ed.chain().focus().extendMarkRange('link').unsetLink().run()
    } else {
      if (!/^(https?:|mailto:|\/|#)/i.test(href)) href = 'https://' + href
      if (linkState.hasSelection || ed.isActive('link')) {
        ed.chain().focus().extendMarkRange('link').setLink({ href }).run()
      } else {
        const text = linkState.text.trim() || href
        ed.chain()
          .focus()
          .insertContent({ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] })
          .insertContent(' ')
          .run()
      }
    }
    setLinkState(null)
  }

  const buildPost = (draft) => ({
    id: postId,
    title: title.trim() || '제목 없음',
    category: category.trim() || '연구 노트',
    tags: tags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean),
    createdAt: createdAt.current,
    updatedAt: new Date().toISOString(),
    draft,
    isPublic: !draft,
    html: editor.getHTML(),
  })

  // 저장·발행: 대기열에 맡기고 바로 글 화면으로 (GitHub 커밋은 뒤에서 진행 — saveQueue.js)
  // - 비공개: private 저장소에 저장, 공개돼 있던 글이면 공개 저장소에서도 삭제 / 공개: 공개 저장소에 발행
  const submit = async (toPublic, after) => {
    if (!editorRef.current || submitting.current) return
    submitting.current = true
    try {
      const stored = await enqueueSave(buildPost(!toPublic), toPublic)
      dirty.current = false
      markSaved()
      clearInterval(autosave.current) // 저장을 맡긴 뒤 화면을 벗어나기 전에 자동 임시저장이 다시 남지 않도록
      await draftWrite.current?.catch(() => {})
      if (stored) await clearDraft(draftKey)
      else await saveDraft(draftKey, { ...latest.current, html: editorRef.current.getHTML(), savedAt: Date.now() }).catch(() => {})
      if (typeof after === 'function') after()
      else navigate(`/journal/${postId}`)
    } finally {
      submitting.current = false
    }
  }
  const savePrivate = (after) => submit(false, after)
  const publishLabel = wasPrivate || !onPublic ? '공개 게시' : '수정 발행'
  // 공개 글을 수정하던 중 Ctrl+S: 공개 상태는 그대로 두고 즉시 임시저장만
  const backupNow = async () => {
    const ed = editorRef.current
    if (!ed) return
    const ts = Date.now()
    await saveDraft(draftKey, { ...latest.current, html: ed.getHTML(), savedAt: ts })
    dirty.current = false
    setSavedAt(ts)
    toast(`임시저장했어요. 공개 글에는 「${publishLabel}」을 눌러야 반영돼요.`)
  }
  saveRef.current = () => (isPublic ? backupNow() : savePrivate())

  const publish = () => {
    if (!title.trim()) {
      toast('제목을 입력해 주세요.', 'error')
      document.getElementById('post-title')?.focus()
      return
    }
    submit(true)
  }

  const counts = countChars(editor)

  // 문서 용지 바깥(회색 여백 · 용지 좌우 패딩) 클릭·드래그는 imageDrag.js의 페이지 단위 처리기가 담당

  return (
    <div className="write">
      <div className="write-bar">
        <div className="container write-bar-inner">
          <Link to={initial ? `/journal/${initial.id}` : '/journal'} className="back-link">
            <Icon name="chevronLeft" size={18} /> <span className="hide-sm">{initial ? '글로 돌아가기' : '연구 일지'}</span>
          </Link>
          <SaveBadge savedAt={savedAt} saving={saving} />
          <VisibilitySwitch isPublic={isPublic} onChange={setIsPublic} />
          {isPublic ? (
            <button className="btn btn-md btn-primary" onClick={publish} title="모든 방문자에게 공개">
              {publishLabel}
            </button>
          ) : (
            <button
              className="btn btn-md btn-primary btn-save-private"
              onClick={() => savePrivate()}
              title={onPublic ? '공개 게시를 해제하고 비공개 저장소로 옮기기 (Ctrl+S)' : '비공개 저장소에 저장 (Ctrl+S)'}
            >
              <Icon name="lock" size={16} strokeWidth={2.2} /> 비공개 저장
            </button>
          )}
        </div>
        <div className="toolbar-wrap">
          {/* 수식 입력 모드: 툴바가 PowerPoint [수식] 리본으로 바뀌고, 상자를 닫으면 원래 툴바로 */}
          {mathRibbon ? (
            <MathRibbon api={mathRibbon} />
          ) : (
            <Toolbar
              editor={editor}
              onMath={openMath}
              onLink={openLink}
              onImage={() => fileRef.current?.click()}
            />
          )}
          {fmtToast && (
            <div key={fmtToast.id} className="fmt-toast" role="status" aria-live="polite">
              {fmtToast.ok && <Icon name="check" size={14} strokeWidth={2.6} />} {fmtToast.text}
            </div>
          )}
        </div>
      </div>

      {recovery && (
        <div className="recovery" role="alert">
          <Icon name="note" size={20} />
          <p>
            <strong>임시저장된 글이 있어요.</strong>
            <span>
              {new Date(recovery.savedAt).toLocaleString('ko-KR')}에 저장된 「{recovery.title || '제목 없음'}」을 이어서 쓸까요?
            </span>
          </p>
          <button className="btn btn-sm btn-ghost" onClick={discard}>
            삭제
          </button>
          <button className="btn btn-sm btn-primary" onClick={restore}>
            복구하기
          </button>
        </div>
      )}

      <div className="write-doc">
        <div className="write-meta">
          <input
            className="meta-input"
            list="category-list"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            aria-label="카테고리"
            placeholder="카테고리"
          />
          <datalist id="category-list">
            {[...new Set([...JOURNAL_CATS, '실험 기록', '아이디어', ...categories])].map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
          <input className="meta-input grow" value={tags} onChange={(e) => setTags(e.target.value)} aria-label="태그" placeholder="태그 (쉼표로 구분)" />
        </div>
        <textarea
          id="post-title"
          className="title-input"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              editor?.commands.focus('start')
            }
          }}
          placeholder="제목"
          rows={1}
          aria-label="제목"
        />
        <hr className="title-rule" />
        <EditorContent editor={editor} />
      </div>

      <div className="write-foot" aria-live="off">
        <div className="container write-foot-inner">
          <span>
            글자 수 <strong data-testid="count-all">{counts.all.toLocaleString()}</strong>
            <em>(공백 제외 <strong data-testid="count-nospace">{counts.noSpace.toLocaleString()}</strong>)</em>
          </span>
          <span>
            예상 읽기 시간 <strong data-testid="read-time">{counts.minutes}분</strong>
          </span>
          <span className="foot-keys hide-sm">
            <kbd>Ctrl</kbd>+<kbd>S</kbd> 저장 · <kbd>Ctrl</kbd>+<kbd>Enter</kbd> 구분선 · <kbd>Ctrl</kbd>+<kbd>E</kbd>/<kbd>L</kbd>/<kbd>R</kbd> 정렬 · <kbd>Alt</kbd>+<kbd>C</kbd> 서식 복사·적용 · <kbd>Alt</kbd>+<kbd>1</kbd>/<kbd>2</kbd> 사진 크기 · <kbd>Alt</kbd>+<kbd>3</kbd> 수식
          </span>
        </div>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="image/*,video/mp4,video/webm"
        multiple
        hidden
        onChange={(e) => {
          const files = [...e.target.files]
          e.target.value = ''
          insertImages(files)
        }}
      />

      <TableToolbar editor={editor} />
      <DividerPopover editor={editor} />

      <Modal
        open={blocker.state === 'blocked'}
        title="작성 중인 글이 있어요"
        onClose={() => blocker.reset?.()}
        width={440}
        footer={
          <>
            <button
              className="btn btn-md btn-ghost danger-text"
              onClick={async () => {
                dirty.current = false
                markSaved()
                clearInterval(autosave.current)
                await draftWrite.current?.catch(() => {})
                await clearDraft(draftKey)
                blocker.proceed?.()
              }}
            >
              저장 안 하고 나가기
            </button>
            <button className="btn btn-md btn-ghost" onClick={() => blocker.reset?.()}>
              계속 쓰기
            </button>
            {!isPublic ? (
              <button className="btn btn-md btn-primary" autoFocus onClick={() => savePrivate(() => blocker.proceed?.())}>
                비공개 저장하고 나가기
              </button>
            ) : (
              <button
                className="btn btn-md btn-primary"
                autoFocus
                onClick={async () => {
                  await backupNow()
                  markSaved()
                  blocker.proceed?.()
                }}
              >
                임시저장하고 나가기
              </button>
            )}
          </>
        }
      >
        <p className="modal-text">
          저장하지 않은 내용이 있어요.{' '}
          {!isPublic ? (
            <>
              나가기 전에 <strong>🔒 비공개 저장소</strong>에 저장할까요?
            </>
          ) : (
            <>
              공개 글은 그대로 두고 <strong>임시저장</strong>해 둘까요? (다음에 이어서 쓸 수 있어요)
            </>
          )}
          <br />
          저장하지 않고 나가면 이번에 쓴 내용은 사라져요.
        </p>
      </Modal>

      <Modal
        open={!!linkState}
        title="링크 삽입"
        onClose={() => setLinkState(null)}
        width={480}
        footer={
          <>
            {editor?.isActive('link') && (
              <button
                className="btn btn-md btn-ghost danger-text"
                onClick={() => {
                  editor.chain().focus().extendMarkRange('link').unsetLink().run()
                  setLinkState(null)
                }}
              >
                링크 제거
              </button>
            )}
            <button className="btn btn-md btn-ghost" onClick={() => setLinkState(null)}>
              취소
            </button>
            <button className="btn btn-md btn-primary" type="submit" form="link-form">
              확인
            </button>
          </>
        }
      >
        {linkState && (
          <form id="link-form" className="form-stack" onSubmit={submitLink}>
            <label>
              <span>URL</span>
              <input autoFocus value={linkState.href} onChange={(e) => setLinkState({ ...linkState, href: e.target.value })} placeholder="https://" />
            </label>
            {!linkState.hasSelection && !editor?.isActive('link') && (
              <label>
                <span>표시할 텍스트</span>
                <input
                  value={linkState.text}
                  onChange={(e) => setLinkState({ ...linkState, text: e.target.value })}
                  placeholder="비워 두면 URL이 표시돼요"
                />
              </label>
            )}
          </form>
        )}
      </Modal>
    </div>
  )
}
