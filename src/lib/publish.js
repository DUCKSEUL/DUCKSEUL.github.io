// 브라우저에서 GitHub REST API(Git Data API)로 글 데이터와 사진을 저장소에 바로 커밋합니다.
// 한 번 발행할 때 posts.json + 새 사진 + 쓰지 않게 된 사진 삭제를 "커밋 1개"로 묶어 main에 push하고,
// main에 push가 일어나면 GitHub Actions(.github/workflows/deploy.yml)가 사이트를 다시 빌드·배포합니다.
import { mediaAsBase64, resolveObjectUrls } from './media.js'
import { gh } from './admin.js'
import { withRetry as retry, isConflict } from './retry.js'
import { REPO, POSTS_PATH, IMAGE_DIR, IMAGE_URL } from '../config.js'

const R = `/repos/${REPO.owner}/${REPO.name}`
// SVG는 파일로 올리지 않음(사이트 도메인의 .svg는 직접 열면 스크립트가 실행될 수 있음) → 발행 전에 PNG로 변환
const EXT = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm' }
const DATA_SVG = /src="(data:image\/svg\+xml[^"]*)"/g
const DATA_IMG = /src="data:((?:image|video)\/[a-z0-9.+-]+);base64,([^"]+)"/g
const PRIVATE_REF = /src="\/private-images\/([\w.-]+)"/g
const SITE_IMG = new RegExp(`src="(${IMAGE_URL.replace(/\//g, '\\/')}\\/[^"]+)"`, 'g')

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** 본문의 data URL 사진을 파일로 분리하고 src를 사이트 경로로 바꿉니다. */
async function extractImages(html, images) {
  html = await resolveObjectUrls(html) // 0) 이 탭에서만 보이는 blob: 주소 → 비공개 파일 주소 (아래 2)에서 공개 파일로)
  // 1) SVG data URL → 안전한 PNG (변환 실패 시 사진 제거)
  for (const [, src] of [...html.matchAll(DATA_SVG)]) {
    const { svgSrcToPng } = await import('./image.js')
    let png = ''
    try {
      png = await svgSrcToPng(src.replace(/&amp;/g, '&'))
    } catch (e) {
      console.warn('[publish] SVG 변환 실패, 제거합니다:', e)
    }
    html = html.split(src).join(png)
  }
  // 2) 비공개 저장소의 사진·영상 → 같은 이름으로 공개 저장소에 (발행할 때만 공개됨)
  const refs = [...new Set([...html.matchAll(PRIVATE_REF)].map((m) => m[1]))]
  if (refs.length) {
    for (const name of refs) {
      images.set(name, await mediaAsBase64(name))
      html = html.split(`src="/private-images/${name}"`).join(`src="${IMAGE_URL}/${name}"`)
    }
  }
  // 3) 본문에 직접 들어 있는 data URL
  const found = [...html.matchAll(DATA_IMG)]
  for (const [, type, b64] of found) {
    const ext = EXT[type.toLowerCase()]
    if (!ext) continue
    const name = `${(await sha256(b64)).slice(0, 16)}.${ext}`
    images.set(name, b64)
    html = html.split(`data:${type};base64,${b64}`).join(`${IMAGE_URL}/${name}`)
  }
  return html
}

const imageNames = (html = '') => [...html.matchAll(SITE_IMG)].map((m) => m[1].slice(IMAGE_URL.length + 1))

const clean = ({ source, syncedAt, private: _private, hasPublic, saveState, ...p }) => p // eslint-disable-line no-unused-vars

async function listDir(path, ref) {
  try {
    const items = await gh(`${R}/contents/${path}?ref=${ref}`)
    return new Set(Array.isArray(items) ? items.map((i) => i.name) : [])
  } catch (e) {
    if (e.status === 404) return new Set()
    throw e
  }
}

async function readPosts(ref) {
  try {
    const text = await gh(`${R}/contents/${POSTS_PATH}?ref=${ref}`, { accept: 'application/vnd.github.raw+json' })
    const list = JSON.parse(text)
    return Array.isArray(list) ? list : []
  } catch (e) {
    if (e.status === 404) return []
    throw e
  }
}

/** main 최신 커밋 위에 tree 항목들을 얹어 커밋 1개를 만들고 main을 fast-forward */
async function commit(build, message, guard) {
  const ref = await gh(`${R}/git/ref/heads/${REPO.branch}`)
  const head = ref.object.sha
  const headCommit = await gh(`${R}/git/commits/${head}`)
  const { tree, result } = await build(head)
  const newTree = await gh(`${R}/git/trees`, { method: 'POST', body: { base_tree: headCommit.tree.sha, tree } })
  const c = await gh(`${R}/git/commits`, { method: 'POST', body: { message, tree: newTree.sha, parents: [head] } })
  guard?.() // main에 올리기 직전: 그 사이 지워진 글이면 멈춤
  await gh(`${R}/git/refs/heads/${REPO.branch}`, { method: 'PATCH', body: { sha: c.sha, force: false } })
  return { commitUrl: c.html_url, sha: c.sha, ...result }
}

// 그 사이 다른 커밋이 올라와 fast-forward가 안 되면 최신 상태를 다시 읽어 재시도 (최대 2번)
const withRetry = (fn) => retry(fn, isConflict)

/** JSON 파일 하나를 저장소에 커밋 (내 소개·연구 실적·공개 일정·논문 레이더 등) */
export function publishJSON(path, data, message) {
  return publishFiles([{ path, data }], message)
}

/** 여러 JSON 파일을 커밋 1개로 저장 (예: radar.json + papers.json 스냅샷) */
export function publishFiles(files, message) {
  const tree = files.map(({ path, data }) => ({ path, mode: '100644', type: 'blob', content: JSON.stringify(data, null, 2) + '\n' }))
  return withRetry(() => commit(async () => ({ tree, result: {} }), message))
}

/** 지금 공개 저장소에 있는 글 id (커밋이 실제로 반영됐는지 확인용) */
export async function publishedIdsNow() {
  return new Set((await readPosts(REPO.branch)).map((p) => p.id))
}

async function attempt({ upserts, deletes, message, guard }) {
  guard?.()
  return commit(async (head) => {
    // 2. 저장소의 현재 posts.json에 변경분만 합침 (다른 기기에서 발행한 글을 덮어쓰지 않도록)
    const [remote, existingImages] = await Promise.all([readPosts(head), listDir(IMAGE_DIR, head)])
    const images = new Map()
    const processed = []
    for (const p of upserts) processed.push({ ...clean(p), html: await extractImages(p.html, images) })

    const touched = new Set([...deletes, ...processed.map((p) => p.id)])
    const merged = [...remote.filter((p) => !touched.has(p.id)), ...processed].sort((a, b) =>
      (b.createdAt || '').localeCompare(a.createdAt || ''),
    )

    // 3. 더 이상 어떤 글에서도 쓰지 않는 사진은 삭제
    const before = new Set(remote.filter((p) => touched.has(p.id)).flatMap((p) => imageNames(p.html)))
    const inUse = new Set(merged.flatMap((p) => imageNames(p.html)))
    const unused = [...before].filter((n) => !inUse.has(n) && existingImages.has(n))

    // 4. 트리 구성: 새 사진(blob) + posts.json + 삭제
    const tree = []
    const queue = [...images].filter(([name]) => !existingImages.has(name))
    const worker = async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const [name, b64] = item
        const blob = await gh(`${R}/git/blobs`, { method: 'POST', body: { content: b64, encoding: 'base64' } })
        tree.push({ path: `${IMAGE_DIR}/${name}`, mode: '100644', type: 'blob', sha: blob.sha })
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker)) // 최대 4장씩 동시에 (GitHub 요청 제한을 넘지 않게)
    tree.push({ path: POSTS_PATH, mode: '100644', type: 'blob', content: JSON.stringify(merged, null, 2) + '\n' })
    for (const name of unused) tree.push({ path: `${IMAGE_DIR}/${name}`, mode: '100644', type: 'blob', sha: null })

    return { tree, result: { posts: merged, uploaded: images.size, removed: unused.length } }
  }, message, guard)
}

/**
 * @param {{ upserts?: object[], deletes?: string[], message?: string, guard?: () => void }} changes
 */
export async function publishChanges({ upserts = [], deletes = [], message, guard } = {}) {
  // 마지막 안전장치: 비공개 글은 공개 저장소(누구나 읽을 수 있음)에 절대 커밋하지 않음
  if (upserts.some((p) => p.isPublic === false)) throw new Error('비공개 글은 공개 저장소에 발행할 수 없어요.')
  if (!upserts.length && !deletes.length) throw new Error('발행할 변경사항이 없어요.')
  const msg =
    message ||
    (upserts.length + deletes.length > 1
      ? `journal: ${upserts.length}개 발행, ${deletes.length}개 삭제`
      : upserts.length
        ? `journal: 「${upserts[0].title}」 발행`
        : `journal: ${deletes[0]} 삭제`)
  return withRetry(() => attempt({ upserts, deletes, message: msg, guard }))
}
