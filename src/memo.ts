// 사본의 제목 메모. AI 가 이 사본에서 알아 둘 것(로그인한 계정, 접속한 서버 등)을 적고, 화면과 명령에 보여 준다
// - 무엇을 적을지는 정하지 않는다. 로그인 방식은 프로젝트마다 달라 도구가 알 수 없다
// - 슬롯 폴더 밖에 이름과 제품(회사, 제품 이름)별로 둔다. 로그인 정보가 이 둘로 나뉘므로, 사본을 다시 만들거나 다른 worktree 에서 열어도
//   같은 로그인 정보에는 같은 메모가 보이고, 이름만 같은 다른 프로젝트의 메모와는 섞이지 않는다
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { RT_HOME, writeAtomic } from './files.ts'

export type Memo = { text: string, at: number, source: string }
type Key = { name: string, product?: string, source: string }

const DIR = join(RT_HOME, 'memos')
const fileOf = (name: string) => join(DIR, `${name}.json`)

// 제품별 메모
function readAll(name: string): Record<string, Memo> {
  return existsSync(fileOf(name)) ? JSON.parse(readFileSync(fileOf(name), 'utf8')) as Record<string, Memo> : {}
}

export function readMemo({ name, product }: Key): Memo | undefined {
  return product ? readAll(name)[product] : undefined
}

/** 모든 메모. 지운 사본의 것도 들어 있다. 최신순 */
export function allMemos(): (Memo & { name: string })[] {
  if (!existsSync(DIR)) return []
  return readdirSync(DIR).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5).normalize('NFC'))
    .flatMap(name => Object.values(readAll(name)).map(m => ({ name, ...m }))).sort((a, b) => b.at - a.at)
}

/**
 * [메모 쓰기]
 * - 한 사본에 하나. 새로 쓰면 바뀌고, 빈 글이면 지운다
 */
export function writeMemo({ name, product, source }: Key, text: string): void {
  if (!product) throw new Error(`아직 켠 적이 없는 사본이라 메모를 쓸 수 없음: ${name}`)
  const all = readAll(name), line = text.replace(/\s+/g, ' ').trim()
  if (line) all[product] = { text: line, at: Date.now(), source }
  else delete all[product]
  if (Object.keys(all).length === 0) { eraseMemos(name); return }
  mkdirSync(DIR, { recursive: true })
  writeAtomic(fileOf(name), JSON.stringify(all))
}

export function eraseMemos(name: string): void {
  rmSync(fileOf(name), { force: true })
}
