// '나에게만 보기' 비공개 글 저장소
// - 공개 저장소(DUCKSEUL.github.io)는 public이라 비공개 글을 커밋하면 누구나 볼 수 있음
// - 그래서 비공개 글은 관리자 GitHub 계정의 별도 **private** 저장소의 private-posts.json 한 파일에 저장
// - 관리자(PAT 인증 완료)일 때만 이 모듈의 API를 호출합니다. 방문자 화면에서는 요청 자체가 없음.
import { gh } from './admin.js'
import { REPO } from '../config.js'
import { withRetry, isConflict } from './retry.js'

export const DEFAULT_PRIVATE_REPO = 'duckseul-private-notes'
export const PRIVATE_FILE = 'private-posts.json'
const KEY = 'admin-private-repo'

export function getPrivateRepoName() {
  try {
    return (localStorage.getItem(KEY) || '').trim() || DEFAULT_PRIVATE_REPO
  } catch {
    return DEFAULT_PRIVATE_REPO
  }
}

export function setPrivateRepoName(name) {
  const v = String(name || '').trim()
  if (v && !/^[\w.-]{1,100}$/.test(v)) throw new Error('저장소 이름은 영문·숫자·-·_·. 만 쓸 수 있어요.')
  try {
    if (!v || v === DEFAULT_PRIVATE_REPO) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, v)
  } catch {
    /* ignore */
  }
  return v || DEFAULT_PRIVATE_REPO
}

/** 비공개 저장소 위치: 로그인한 GitHub 계정 소유 */
export function privateRepo(login) {
  return { owner: login || REPO.owner, name: getPrivateRepoName() }
}

const base = ({ owner, name }) => `/repos/${owner}/${name}`

// ── UTF-8 ↔ base64 ─────────────────────────
function toB64(text) {
  const bytes = new TextEncoder().encode(text)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}
function fromB64(b64) {
  const bin = atob(b64.replace(/\s/g, ''))
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
}

function guide(repo, status) {
  const err = new Error(
    status === 403 || status === 404
      ? `비공개 저장소 ${repo.owner}/${repo.name}에 접근할 권한이 없어요. 토큰(또는 GitHub 앱)의 저장소 접근 범위에 이 저장소를 추가하고 Contents: Read and write 권한을 주세요.`
      : `비공개 저장소를 읽지 못했어요 (${status}).`,
  )
  err.status = status
  err.code = 'no-access'
  return err
}

// GitHub는 커밋 직후 몇 초 동안 예전 파일을 돌려줄 수 있음 → 이 탭이 방금 커밋한 내용을 기억해 두고, 그보다 옛날 것을 받으면 기억한 쪽을 씀
// (예전 파일을 믿으면 방금 저장한 글이 '이미 없다'고 판단해 영구 삭제를 건너뛰거나 409가 반복됨)
const STALE_MS = 60000
let lastWrite = null // { key, sha, posts, at, older: Set<sha|null> }
const repoKey = ({ owner, name }) => `${owner}/${name}`
function remember(repo, prevSha, sha, posts) {
  const key = repoKey(repo)
  const older = new Set(lastWrite?.key === key ? lastWrite.older : [])
  if (lastWrite?.key === key) older.add(lastWrite.sha)
  older.add(prevSha)
  older.delete(sha) // 내용이 예전과 같아지면 sha도 같아짐
  lastWrite = { key, sha, posts, at: Date.now(), older }
}

/** 비공개 글 목록 읽기 (방금 커밋한 것보다 옛날 파일이면 커밋한 내용으로 바로잡음) */
export async function readPrivate(repo) {
  const cur = await fetchPrivate(repo)
  const mine = lastWrite
  if (!mine || mine.key !== repoKey(repo) || Date.now() - mine.at > STALE_MS) return cur
  return cur.state !== 'no-repo' && cur.sha !== mine.sha && mine.older.has(cur.sha) ? { posts: mine.posts, sha: mine.sha, state: 'ok' } : cur
}

/** 이 탭이 마지막으로 커밋한 private-posts.json의 sha (캐시에 함께 보관) */
export const lastWrittenSha = (repo) => (lastWrite?.key === repoKey(repo) ? lastWrite.sha : null)

/**
 * 증분 동기화: 이 브라우저 캐시(cached = { commit, blob })와 저장소를 비교해 바뀐 것만 받음
 * 1) 최신 커밋 sha 1회 (응답 40바이트) — 캐시와 같으면 끝 (파일을 받지 않음)
 * 2) 다르면 git tree 1회(recursive) — private-posts.json의 blob sha가 캐시와 같으면 끝 (사진만 추가·삭제된 커밋 등)
 * 3) 그래도 다르면 그 파일 하나만 받음
 * @returns {{ unchanged?: boolean, posts?: object[], sha: string|null, commit: string|null, state: string, files?: string[] }}
 */
export async function syncPrivate(repo, cached) {
  let commit = null
  let entry = null
  let files
  // 캐시가 없으면(이 기기 첫 방문) 비교할 것이 없으므로 파일 읽기를 동시에 시작해 왕복을 줄임
  const early = cached ? null : readPrivate(repo).catch((e) => ({ error: e }))
  try {
    commit = String(await gh(`${base(repo)}/commits/HEAD`, { accept: 'application/vnd.github.sha', as: 'text' })).trim()
    if (cached?.commit && cached.commit === commit && cached.blob) return { unchanged: true, commit, sha: cached.blob, state: 'ok' }
    const tree = await gh(`${base(repo)}/git/trees/${commit}?recursive=1`)
    files = (tree.tree || []).filter((t) => t.type === 'blob').map((t) => t.path)
    entry = (tree.tree || []).find((t) => t.path === PRIVATE_FILE)
    if (entry && cached?.blob === entry.sha) return { unchanged: true, commit, sha: entry.sha, state: 'ok', files }
  } catch (e) {
    if (e.status === 401) throw e
    // 빈 저장소(409)·저장소 없음(404) 등은 아래의 기존 읽기가 상태를 판단
  }
  const got = early && (await early)
  if (got?.error) throw got.error
  const cur = got || (await readPrivate(repo))
  // 받은 내용이 방금 본 트리와 같은 버전일 때만 커밋 sha를 기억 (GitHub 반영 지연으로 어긋나면 다음에 트리로 다시 비교)
  return { ...cur, commit: entry && cur.sha === entry.sha ? commit : null, files }
}

/**
 * @returns {{ posts: object[], sha: string|null, state: 'ok'|'no-file'|'no-repo' }}
 */
async function fetchPrivate(repo) {
  let meta
  try {
    meta = await gh(`${base(repo)}/contents/${PRIVATE_FILE}`)
  } catch (e) {
    if (e.status !== 404) throw e.status === 403 ? guide(repo, 403) : e
    // 파일이 없는지, 저장소 자체가 없는지(또는 접근 불가) 구분
    try {
      await gh(base(repo))
      return { posts: [], sha: null, state: 'no-file' }
    } catch (e2) {
      if (e2.status === 404) return { posts: [], sha: null, state: 'no-repo' }
      throw e2.status === 403 ? guide(repo, 403) : e2
    }
  }
  let text
  if (meta.content && meta.encoding === 'base64') text = fromB64(meta.content)
  else text = await gh(`${base(repo)}/contents/${PRIVATE_FILE}`, { accept: 'application/vnd.github.raw+json' }) // 1MB 초과 파일
  let posts = []
  try {
    const parsed = JSON.parse(text || '[]')
    posts = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.posts) ? parsed.posts : []
  } catch {
    throw new Error(`${PRIVATE_FILE} 형식이 올바르지 않아요.`)
  }
  return { posts, sha: meta.sha, state: 'ok' }
}

/** 비공개 저장소 생성 (auto_init으로 README 커밋까지) */
export async function createPrivateRepo(repo) {
  try {
    await gh('/user/repos', {
      method: 'POST',
      body: {
        name: repo.name,
        private: true,
        auto_init: true,
        description: 'DUCKSEUL 연구 일지 — 나에게만 보기(비공개) 글 저장소',
        has_issues: false,
        has_projects: false,
        has_wiki: false,
      },
    })
  } catch (e) {
    if (e.status === 422) return // 이미 있음
    const err = new Error(
      `비공개 저장소를 자동으로 만들 권한이 없어요 (${e.status}). GitHub에서 「${repo.name}」 이름의 Private 저장소를 직접 만든 뒤, 토큰의 저장소 접근 범위에 추가해 주세요.`,
    )
    err.status = e.status
    err.code = 'cannot-create'
    throw err
  }
  // 저장소가 막 만들어진 직후에는 contents API가 잠깐 404를 줄 수 있음
  for (let i = 0; i < 5; i++) {
    try {
      await gh(base(repo))
      return
    } catch {
      await new Promise((r) => setTimeout(r, 800))
    }
  }
}

export const PUBLIC_REPO_WARNING = '보안 경고: 대상 저장소가 공개(Public) 상태입니다. 비공개(Private) 저장소로 설정된 경우에만 저장할 수 있습니다.'

/**
 * 커밋 직전 안전장치: 대상 저장소가 실제로 private인지 GitHub API로 확인.
 * public이거나 확인할 수 없으면(없음·권한 없음) 저장을 막음 → 개인 노트가 공개 저장소에 올라가는 사고 방지
 */
export async function assertPrivateRepo(repo) {
  let info
  try {
    info = await gh(base(repo))
  } catch (e) {
    const err = new Error(`${PUBLIC_REPO_WARNING} (${repo.owner}/${repo.name} 저장소를 확인할 수 없어요: ${e.status || e.message})`)
    err.code = 'not-private'
    throw err
  }
  if (info?.private !== true || (info.visibility && info.visibility !== 'private')) {
    const err = new Error(PUBLIC_REPO_WARNING)
    err.code = 'not-private'
    throw err
  }
}

export const newRepoUrl = (repo) => `https://github.com/new?name=${encodeURIComponent(repo.name)}&visibility=private`

const clean = ({ source, syncedAt, private: _p, hasPublic, saveState, ...p }) => p // eslint-disable-line no-unused-vars

const sortPosts = (list) => list.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))

/**
 * 최신 파일을 읽어 변경분(upserts/removes/removeIf 조건)만 합친 뒤 커밋. 저장소·파일이 없으면 만들고 진행.
 * sha가 어긋나면(409) 최신 파일을 다시 읽어 최대 2번만 재시도. 지울 글이 이미 없으면 성공으로 봄.
 * @param {() => void} [guard] 커밋 직전에 부름 — 예외를 던지면 커밋하지 않음 (그 사이 지워진 글)
 */
export async function writePrivate(repo, { upserts = [], removes = [], removeIf }, message, guard) {
  const run = async () => {
    guard?.()
    let cur = await readPrivate(repo)
    const gone = () => !upserts.length && !removeIf && !cur.posts.some((p) => removes.includes(p.id))
    if (gone()) {
      // 이미 없어 보여도, 방금 보낸 저장이 늦게 보이는 것일 수 있어 한 번 더 확인
      await new Promise((r) => setTimeout(r, 2000))
      cur = await readPrivate(repo)
      if (gone()) return cur.posts // 지울 글이 없음(404 포함) = 이미 지워진 정상 상태
    }
    if (cur.state === 'no-repo') {
      await createPrivateRepo(repo)
      cur = await readPrivate(repo)
      if (cur.state === 'no-repo') throw guide(repo, 404)
    }
    await assertPrivateRepo(repo) // 커밋 직전: private 여부 필수 확인
    const touched = new Set([...removes, ...upserts.map((p) => p.id), ...(removeIf ? cur.posts.filter(removeIf).map((p) => p.id) : [])])
    if (!upserts.length && !cur.posts.some((p) => touched.has(p.id))) return cur.posts // 지울 글이 이미 없음 (다른 탭·기기에서 지움)
    const merged = sortPosts([...cur.posts.filter((p) => !touched.has(p.id)), ...upserts.map(clean)])
    guard?.()
    const res = await gh(`${base(repo)}/contents/${PRIVATE_FILE}`, {
      method: 'PUT',
      body: {
        message,
        content: toB64(JSON.stringify(merged, null, 2) + '\n'),
        ...(cur.sha ? { sha: cur.sha } : {}),
      },
    })
    if (res?.content?.sha) remember(repo, cur.sha, res.content.sha, merged)
    return merged
  }
  try {
    return await withRetry(run, (e) => {
      if (isConflict(e)) lastWrite = null // 다른 기기에서 커밋함: 기억한 내용 대신 새로 읽음
      return isConflict(e)
    })
  } catch (e) {
    if (e.code) throw e
    if (e.status === 403 || e.status === 404) throw guide(repo, e.status)
    throw e
  }
}
