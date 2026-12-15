// MathLive(<math-field>) 로더 · 공통 설정 — PowerPoint(Office Math)식 구조 수식 편집기
// - 수식 상자를 처음 열 때만 불러옴(지연 로딩) → 글 읽기·다른 화면에는 영향 없음
// - 저장은 표준 LaTeX(KaTeX로 렌더링) 그대로 → 기존 글·상세 보기와 100% 호환
let loading = null

/** 빈 수식 상자 안내 문구 (PowerPoint와 같은 문구) */
export const MATH_PLACEHOLDER = '여기에 수식을 입력하십시오.'

export function loadMathLive() {
  if (!loading) {
    loading = import('mathlive').then((m) => {
      const { MathfieldElement } = m
      // 글꼴: 이미 문서에 로드된 KaTeX 글꼴(katex.min.css, 같은 KaTeX_* 이름)을 그대로 사용 / 효과음 끔
      MathfieldElement.fontsDirectory = null
      MathfieldElement.soundsDirectory = null
      return m
    })
  }
  return loading
}

/** 편집기 안 글꼴을 연구 일지 수식 스타일(STIX Two Text)과 통일 — 기호·큰 연산자·괄호는 KaTeX 전용 글꼴 유지 */
export const SHADOW_CSS = `
  /* 확정 후 KaTeX(fonts.css: .mathnormal · .mathbf = STIX Two Text, 숫자·연산자 = KaTeX_Main)와 같은 글꼴 — MathLive 기본 규칙이 더 구체적이라 !important */
  .ML__mathit { font-family: 'STIX Two Text', 'Times New Roman', KaTeX_Math, serif !important; font-style: italic; }
  .ML__cmr { font-family: 'STIX Two Text', 'Times New Roman', KaTeX_Main, serif; }
  .ML__mathbf, .ML__bold { font-family: 'STIX Two Text', 'Times New Roman', KaTeX_Main, serif !important; font-weight: 700; }
  .ML__text { font-family: 'STIX Two Text', 'Times New Roman', serif; }
  /* 오른쪽 4px: 수식 맨 끝 커서(글자와 2px 띄움 + 1.5px)가 overflow: hidden인 내용 칸 가장자리에 걸려 잘리지 않게
     (점선 상자가 이 여유까지 감싸며 늘어남: styles-v4 v34) */
  .ML__content { padding: 0 4px 0 0 !important; min-height: 0; }
  /* 맨 끝 커서: 마지막 글자(첨자 '0' 등)와 2px 띄워 겹쳐 보이지 않게 (중간 커서는 글자 사이 그대로) */
  /* 오른쪽 음수 여백으로 폭 0 유지 → 커서가 끝으로 가도 상자 폭·뒤 글자 위치가 바뀌지 않음 (막대는 내용 칸 오른쪽 여유 4px 안에 그려짐) */
  .ML__base > .ML__caret:last-child::after { margin-left: 2px !important; margin-right: -3.5px !important; }
  /* 함수 표기 J(x) · f(x): 기울임 글자 뒤 이탤릭 보정 여백(KaTeX_Math 기준 0.1em)이 STIX 글자에는 과해 'J (x)'처럼 벌어짐 → 여는 괄호 앞에서만 0
     (표시는 tightenFnParens가 붙임 · 확정 후 KaTeX도 fonts.css에서 같은 규칙) */
  .dk-fn { margin-right: 0 !important; }
  .ML__menu-toggle, .ML__virtual-keyboard-toggle { display: none !important; }
  :host, .ML__container { min-height: 0 !important; padding: 0 !important; }
  /* Space 전 원문 글자('\eta')도 PPT처럼 본문과 같은 검정(다크: 밝은 색) — 기본 초록·파랑 대신 */
  .ML__raw-latex {
    color: var(--eq-ink, currentColor) !important;
    font-family: 'STIX Two Text', 'Cambria Math', 'Times New Roman', serif !important;
    font-size: 1em !important;
    letter-spacing: 0 !important;
  }
  /* 수식 칸 안 커서: PowerPoint처럼 가는(1.5px) 검은 세로 막대 · 글자 높이에 맞춤(기본 0.76em은 너무 짧음).
     색은 바깥 .ml-field의 --caret-color(--eq-caret). 위아래 음수 여백으로 줄 높이는 그대로 */
  .ML__caret::after, .ML__text-caret::after, .ML__latex-caret::after {
    --_caret-width: 1.5px !important;
    width: 1.5px !important; /* 테두리 두께는 1px로 반올림되므로 폭 + 배경색으로 그림 */
    border: 0 !important;
    border-radius: 0 !important;
    background: var(--_caret-color);
    margin-right: -1.5px !important;
  }
  .ML__caret::after, .ML__text-caret::after {
    height: max(1.25em, 18px) !important;
    vertical-align: -0.28em !important;
    margin-block: -0.15em !important;
  }
  .ML__latex-caret::after {
    display: inline-block;
    height: 1.1em;
    vertical-align: -0.2em;
  }
`

const OPENERS = new Set(['(', '[', '{', '⟨'])
/** 여는 괄호 바로 앞의 기울임 글자에 'dk-fn' 표시 (MathLive는 괄호도 숫자처럼 ML__cmr이라 CSS만으로는 구분 불가) */
export function tightenFnParens(root) {
  for (const el of root.querySelectorAll('.ML__mathit, .ML__mathbf, .ML__bold')) {
    const n = el.nextElementSibling
    // 보통 괄호 · 간격 없는 괄호 묶음(\mleft — 'J()' + Space로 연 J(⬚))
    const fn = !!n && (OPENERS.has(n.textContent) || n.classList.contains('ML__left-right'))
    if (el.classList.contains('dk-fn') !== fn) el.classList.toggle('dk-fn', fn)
  }
}

/** MathLive 출력 LaTeX → 저장용 표준 LaTeX (빈 칸 자리표시는 빈 그룹으로) */
export function cleanLatex(s = '') {
  return s
    .replace(/\\placeholder(\[[^\]]*\])?\{[^{}]*\}/g, '{}')
    // 간격 없는 괄호 묶음(J(⬚)): KaTeX에는 \mleft가 없음 → '\mathopen{}\left … \right\mathclose{}'
    // (\left…\right 묶음은 TeX 규칙상 앞 글자와 가는 공백이 생김 → 빈 여닫이 원자로 보통 괄호처럼 밀착)
    .replace(/\\mleft/g, '\\mathopen{}\\left')
    .replace(/\\mright(\\[a-zA-Z]+|\\.|.)/g, '\\right$1\\mathclose{}')
    // 굵은 기울임: MathLive '\mathbf{\mathbfit{x}}' · '\mathbfit{x}'는 KaTeX에 없음 → '\boldsymbol{x}'
    .replace(/\\mathbf\{\\mathbfit\{([^{}]*)\}\}/g, '\\boldsymbol{$1}')
    .replace(/\\mathbfit\{/g, '\\boldsymbol{')
    // 굵은 그리스 문자 + 첨자: MathLive는 '\bm{\eta_{12}}'(첨자까지 굵게)로 내보냄 → 밑수만 굵게 '\boldsymbol{\eta}_{12}'
    .replace(/\\bm\{(\\[a-zA-Z]+|[^\\{}_^])((?:[_^](?:\{[^{}]*\}|[^{}\\\s]))+)\}/g, '\\boldsymbol{$1}$2')
    .trim()
}

/** 저장된 LaTeX → MathLive (cleanLatex가 만든 '\mathopen{}\left … \right\mathclose{}'를 다시 '\mleft … \mright'로) */
export function toMathLiveLatex(s = '') {
  return s.replace(/\\mathopen\{\}\\left/g, '\\mleft').replace(/\\right(\\[a-zA-Z]+|\\.|.)\\mathclose\{\}/g, '\\mright$1')
}

// 인자를 받아야 하는 명령: Space로 조립할 때 인자가 비어 있으면 점선 칸(#?)을 열고 커서를 첫 칸에 ('\sqrt' + Space → √⬚)
const ARG_COUNT = {
  sqrt: 1, frac: 2, dfrac: 2, tfrac: 2, binom: 2, overline: 1, underline: 1, hat: 1, widehat: 1, bar: 1, vec: 1, dot: 1, ddot: 1,
  tilde: 1, widetilde: 1, overrightarrow: 1, overleftarrow: 1, overbrace: 1, underbrace: 1, boldsymbol: 1, mathrm: 1, mathbf: 1,
  mathit: 1, mathcal: 1, mathbb: 1, text: 1, operatorname: 1,
}
/** '\sqrt' · '\sqrt[3]' · '\frac'처럼 인자 없이 끝난 명령 → '\sqrt{#?}' · '\frac{#?}{#?}' ('\sqrt2' · '\sqrt{x}'는 그대로) */
export function openArgSlots(tex = '') {
  return tex.replace(/\\([a-zA-Z]+)((?:\[[^\]]*\])?)(?![A-Za-z0-9{[\\])/g, (m, name, opt) =>
    ARG_COUNT[name] ? `\\${name}${opt}${'{#?}'.repeat(ARG_COUNT[name])}` : m,
  )
}

/** 퀵 팔레트 템플릿(§ ◊ ¦ 표기) → MathLive 삽입 문법(#? 빈 칸, #0 선택 영역) */
export function toMathLiveTemplate(ins) {
  return ins
    .replace(/§[^¦§]*¦/g, '#?') // 예시 값(a, i=1 …) 자리 → 빈 칸
    .replace(/◊§/g, '#0') // 선택한 글자 감싸기(없으면 빈 칸)
    .replace(/§/g, '#?')
    .replace(/\{\}/g, '{#?}') // 남은 빈 그룹도 칸으로
    .trim()
}

/** r×c 행렬 템플릿 (모든 원소가 빈 칸) */
export const matrixTemplate = (env, r, c) =>
  `\\begin{${env}} ${Array.from({ length: r }, () => Array(c).fill('#?').join(' & ')).join(' \\\\ ')} \\end{${env}}`

/**
 * PowerPoint 선형 형식 → LaTeX (Space를 누른 순간 한 덩어리를 조립할 때)
 * - 'a/b' → \frac{a}{b}, '(a+b)/c' → \frac{a+b}{c} (괄호 묶음은 벗김), '\eta_zz' · 'x^12' → 첨자 묶음 {zz} {12}
 * - '\frac{a}{b}', '\sqrt{x}', '\mathrm{S}' 같은 LaTeX는 그대로
 */
export function linearToLatex(s = '') {
  let i = 0
  const units = [] // { tex, wrap: '{' | '(' | null, scripted } | { op: '/' } | { raw }
  const readGroup = (open, close) => {
    let d = 0
    let j = i
    for (; j < s.length; j++) {
      if (s[j] === '\\') {
        j++
        continue
      }
      if (s[j] === open) d++
      else if (s[j] === close && --d === 0) break
    }
    const g = s.slice(i, j + 1)
    i = j + 1
    return g
  }
  const readScriptArg = () => {
    if (s[i] === '{') return readGroup('{', '}')
    if (s[i] === '(') return `{${readGroup('(', ')').slice(1, -1)}}`
    const cmd = /^\\(?:[a-zA-Z]+|.)/.exec(s.slice(i))
    if (cmd) {
      i += cmd[0].length
      return `{${cmd[0]}}`
    }
    const run = /^[A-Za-z0-9.]+/.exec(s.slice(i))
    if (run) {
      i += run[0].length
      return `{${run[0]}}`
    }
    if (i < s.length) return `{${s[i++]}}`
    return '{}'
  }
  while (i < s.length) {
    const c = s[i]
    if (c === '/') {
      units.push({ op: '/' })
      i++
      continue
    }
    if (c === ' ') {
      i++
      continue
    }
    let tex
    let wrap = null
    // 빈 괄호 쌍 → PowerPoint처럼 늘어나는 큰 괄호 + 가운데 점선 칸 ('[]' + Space → [⬚])
    const pair = EMPTY_PAIRS.find(([k]) => s.startsWith(k, i))
    if (pair) {
      tex = pair[1]
      i += pair[0].length
    } else if (c === '{') {
      tex = readGroup('{', '}')
      wrap = '{'
    } else if (c === '(') {
      tex = readGroup('(', ')')
      wrap = '('
    } else if (c === '\\') {
      const m = /^\\(?:[a-zA-Z]+|.)/.exec(s.slice(i))
      tex = m[0]
      i += tex.length
      if (/^\\[a-zA-Z]+$/.test(tex)) {
        while (s[i] === '[') tex += readGroup('[', ']')
        while (s[i] === '{') tex += readGroup('{', '}')
      }
    } else if (/[A-Za-z0-9.]/.test(c)) {
      tex = /^[A-Za-z0-9.]+/.exec(s.slice(i))[0]
      i += tex.length
      if (FUNCS.has(tex)) tex = `\\${tex}` // sin · cos · log … → 함수 이름(정체)
    } else if (c === '_' || c === '^') {
      tex = ''
    } else {
      units.push({ raw: c })
      i++
      continue
    }
    let scripted = false
    while (s[i] === '_' || s[i] === '^') {
      tex += s[i++] + readScriptArg()
      scripted = true
    }
    units.push({ tex, wrap, scripted })
  }
  const strip = (u) => (!u ? '' : !u.scripted && u.wrap ? u.tex.slice(1, -1) : u.tex)
  const out = []
  for (let k = 0; k < units.length; k++) {
    const u = units[k]
    if (!u.op) {
      out.push(u)
      continue
    }
    let num = out.pop()
    if (num && num.tex === undefined) {
      out.push(num)
      num = null
    }
    const next = units[k + 1]
    const den = next && next.tex !== undefined ? units[++k] : null
    out.push({ tex: `\\frac{${strip(num)}}{${strip(den)}}` })
  }
  // 이어 붙일 때 '\alpha' 뒤에 영문자가 오면 명령이 붙지 않게 공백
  return out.reduce((acc, u) => {
    const t = u.raw ?? u.tex
    return acc + (/\\[a-zA-Z]+$/.test(acc) && /^[A-Za-z]/.test(t) ? ' ' : '') + t
  }, '')
}

const FUNCS = new Set(['sin', 'cos', 'tan', 'sec', 'csc', 'cot', 'sinh', 'cosh', 'tanh', 'log', 'ln', 'exp', 'lim', 'max', 'min', 'det', 'arg', 'deg'])
/** 빈 괄호 쌍 → 큰 괄호 + 점선 칸(#?) */
export const EMPTY_PAIRS = [
  ['()', '\\mleft(#?\\mright)'],
  ['[]', '\\mleft[#?\\mright]'],
  ['{}', '\\mleft\\{#?\\mright\\}'],
  ['\\{\\}', '\\mleft\\{#?\\mright\\}'],
  ['||', '\\mleft|#?\\mright|'],
  ['<>', '\\mleft\\langle#?\\mright\\rangle'],
]
/** 선택한 수식을 감싸는 큰 괄호 (여는 괄호 키 → 템플릿) */
export const WRAP_BRACKETS = {
  '(': '\\mleft(#0\\mright)',
  '[': '\\mleft[#0\\mright]',
  '{': '\\mleft\\{#0\\mright\\}',
  '|': '\\mleft|#0\\mright|',
  '<': '\\mleft\\langle#0\\mright\\rangle',
}
