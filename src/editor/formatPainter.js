// 서식 복사 (Alt+C / ⌥C) · 서식 붙여넣기 (Alt+V / ⌥V)
// - 복사: 커서가 있는 줄(드래그 선택이면 시작 줄)의 문단 유형(본문 · 소제목 1~3) + 정렬 + 글자 서식
//   (크기 · 굵게 · 기울임 · 밑줄 · 취소선 · 글자색 · 배경색 / 글꼴은 전역 통일 — Pretendard)
// - 붙여넣기: 커서만 있으면 그 줄 전체, 선택이 있으면 선택한 줄들에 문단 유형까지 한 번에 적용
//   원본에서 꺼져 있던 속성(굵게 아님 · 배경 없음 등)도 그대로 덮어써서 기존 서식을 해제 → 원본 100% 복제
// 적용은 기존 툴바와 같은 노드·마크라 뷰어·다크 모드·네이버 복사에서도 그대로 유지
import { closeHistory } from '@tiptap/pm/history'
import { blockTypeInfo, blockTypeOf } from './extensions.js'

const TOGGLES = ['bold', 'italic', 'underline', 'strike']
const isLine = (node) => node.type.name === 'paragraph' || node.type.name === 'heading'

/** 글자 · 수식처럼 실제 내용이 있는 줄인지 (빈 줄 · 사진만 있는 줄은 제외) */
function hasContent(node) {
  let found = false
  node.forEach((c) => {
    if (c.isText ? c.text.trim() : c.type.name.startsWith('math')) found = true
  })
  return found
}

/** 표 머리글처럼 마크 없이 CSS로 굵은 줄인지 */
function cssBold(view, $pos) {
  try {
    const { node } = view.domAtPos($pos.start())
    const el = node.nodeType === 1 ? node : node.parentElement
    const line = el.closest('p') || el // 굵은 글자(<strong>)가 아니라 줄 자체의 굵기를 봄
    return parseInt(getComputedStyle(line).fontWeight, 10) >= 600
  } catch {
    return false
  }
}

/** 읽을 위치: 커서는 그 자리(입력될 서식), 선택은 선택 안의 첫 글자 */
function source(state) {
  const { selection, doc } = state
  const { $from } = selection
  if (!selection.empty) {
    let hit = null
    doc.nodesBetween(selection.from, selection.to, (node, pos) => {
      if (hit) return false
      if (node.isText) hit = { $pos: doc.resolve(pos), marks: node.marks }
      return !hit
    })
    if (hit) return hit
  }
  return { $pos: $from, marks: state.storedMarks || $from.marks() }
}

export function readFormat(editor) {
  const { state, view } = editor
  const { $pos, marks } = source(state)
  const block = $pos.parent
  const blockType = blockTypeOf(block)
  const ts = marks.find((m) => m.type.name === 'textStyle')?.attrs || {}
  const has = (name) => marks.some((m) => m.type.name === name)
  return {
    blockType,
    textAlign: isLine(block) ? block.attrs.textAlign : null,
    // 소제목 기본 크기·굵기는 문단 유형이 정해 주므로, 여기에는 직접 지정한 값만 담음
    fontSize: ts.fontSize || null,
    bold: has('bold') || (block.type.name === 'paragraph' && cssBold(view, $pos)),
    italic: has('italic'),
    underline: has('underline'),
    strike: has('strike'),
    color: ts.color || null,
    backgroundColor: ts.backgroundColor || null,
  }
}

const STYLE_LABELS = [
  ['italic', '기울임'],
  ['underline', '밑줄'],
  ['strike', '취소선'],
  ['color', '글자색'],
  ['backgroundColor', '배경색'],
]
const ALIGN_LABELS = { center: '가운데 정렬', right: '오른쪽 정렬' }

/** 안내 문구: "소제목 2 · 15pt · 굵게" */
export function describeFormat(f) {
  const info = blockTypeInfo(f.blockType)
  return [
    info.label,
    f.fontSize || info.size,
    (f.bold || info.value !== 'p') && '굵게',
    ...STYLE_LABELS.map(([k, label]) => f[k] && label),
    ALIGN_LABELS[f.textAlign],
  ]
    .filter(Boolean)
    .join(' · ')
}

/** 서식을 나타내는 마크 (링크처럼 서식이 아닌 마크는 건드리지 않음) */
function formatMarks(schema, f) {
  const { fontSize, color, backgroundColor } = f
  const marks = TOGGLES.filter((n) => f[n]).map((n) => schema.marks[n].create())
  if (fontSize || color || backgroundColor) marks.push(schema.marks.textStyle.create({ fontSize, color, backgroundColor }))
  return marks
}

/**
 * 커서가 있는 줄 · 선택한 줄들에 문단 유형 + 정렬 + 글자 서식을 적용
 * - 한 트랜잭션이라 Ctrl+Z 한 번에 되돌려지고, 커서·선택은 그대로 유지
 * - 글자 서식: 커서만 있거나 문단 유형이 바뀌는 줄은 줄 전체, 유형이 같으면 선택한 글자만
 * @returns {boolean} 적용할 수 있는 줄이 있었는지
 */
export function applyFormat(editor, f) {
  const { state, view } = editor
  const { schema, selection, doc } = state
  const { empty } = selection

  // 대상 줄 모으기 (드래그 선택에서는 빈 줄 · 사진만 있는 줄은 건너뜀)
  const lines = new Map()
  if (empty) {
    const { $from } = selection
    if (isLine($from.parent)) lines.set($from.before(), { node: $from.parent, from: $from.start(), to: $from.end() })
  } else {
    for (const { $from, $to } of selection.ranges) {
      doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
        if (!isLine(node)) return
        const from = Math.max($from.pos, pos + 1)
        const to = Math.min($to.pos, pos + 1 + node.content.size)
        if (from < to && hasContent(node)) lines.set(pos, { node, from, to })
        return false
      })
    }
  }
  if (!lines.size) return false

  const info = blockTypeInfo(f.blockType)
  const isHeading = info.value !== 'p'
  const type = isHeading ? schema.nodes.heading : schema.nodes.paragraph
  const typeAttrs = isHeading ? { level: Number(info.value[1]) } : {}
  const managed = [...TOGGLES, 'textStyle'].map((n) => schema.marks[n])
  // 소제목으로 바꿀 수 없는 줄(목록 항목의 첫 줄): 글자 크기 · 굵기라도 같게
  const inlineOnly = isHeading ? { ...f, fontSize: f.fontSize || info.size, bold: true } : f

  const { tr } = state
  let stored = null
  // 문단 유형 변경 · 마크는 문서 길이를 바꾸지 않으므로 위치를 그대로 쓸 수 있음
  for (const [pos, { node, from, to }] of lines) {
    const same = blockTypeOf(node) === info.value
    const $pos = doc.resolve(pos)
    const allowed = same || $pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, type)
    const attrs = { ...node.attrs, textAlign: f.textAlign }
    if (allowed) tr.setNodeMarkup(pos, type, { ...attrs, ...typeAttrs })
    else tr.setNodeMarkup(pos, undefined, attrs)
    const whole = empty || !same
    const a = whole ? pos + 1 : from
    const b = whole ? pos + 1 + node.content.size : to
    const marks = formatMarks(schema, allowed ? f : inlineOnly)
    if (a < b) {
      managed.forEach((m) => tr.removeMark(a, b, m))
      marks.forEach((m) => tr.addMark(a, b, m))
    } else stored = marks
  }
  if (stored) tr.setStoredMarks(stored) // 빈 줄: 이어서 입력할 글자의 서식
  view.dispatch(closeHistory(tr))
  view.focus()
  return true
}
