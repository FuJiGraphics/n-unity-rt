// 최근 작업 기록: 누가(AI, 사용자) 무엇을 했는지 화면에 보여 준다
// - 슬롯 폴더의 recent.jsonl 에 시작, 끝을 한 줄씩 덧붙인다. 코드나 명령 인자는 남기지 않는다 (비밀 값이 들어 있을 수 있다)
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { writeAtomic } from './files.ts'
import { slotDir } from './slot.ts'

export type Kind = 'open' | 'play' | 'stop' | 'pause' | 'resume' | 'step' | 'mute' | 'unmute' | 'protect' | 'unprotect' | 'sync' | 'wait' | 'other'
export type Entry = { id: string, at: number, who: 'ai' | 'user', kind: Kind, text: string, pid: number, end?: number, failed?: boolean }
type Line = Entry | { id: string, end: number, failed?: boolean, text?: string }

const MAX_BYTES = 64 * 1024
const KEEP_LINES = 100

function fileOf(name: string): string {
  return join(slotDir(name), 'recent.jsonl')
}

/**
 * [작업 기록 시작]
 * - 반환값: 끝났을 때 부르는 함수. text 를 주면 문구를 바꾼다 (예: 반영한 파일 수)
 */
export function begin(name: string, who: Entry['who'], kind: Kind, text: string): (failed?: boolean, text?: string) => void {
  const file = fileOf(name)
  if (existsSync(file) && statSync(file).size > MAX_BYTES)
    writeAtomic(file, readFileSync(file, 'utf8').trimEnd().split('\n').slice(-KEEP_LINES).join('\n') + '\n')
  const entry: Entry = { id: `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, at: Date.now(), who, kind, text, pid: process.pid }
  appendFileSync(file, JSON.stringify(entry) + '\n')
  return (failed, newText) => {
    // 슬롯을 지운 뒤면 남길 곳이 없다
    if (existsSync(file)) appendFileSync(file, JSON.stringify({ id: entry.id, end: Date.now(), failed, text: newText }) + '\n')
  }
}

/**
 * [기록 읽기]
 * - 시작 줄과 끝 줄을 합친다. 오래된 것부터
 * - 다른 프로세스가 덧붙이는 중이면 마지막 줄이 잘려 있을 수 있어 그 줄은 다음에 읽는다
 */
export function readRecent(name: string): Entry[] {
  const file = fileOf(name)
  if (!existsSync(file)) return []
  const text = readFileSync(file, 'utf8')
  const entries = new Map<string, Entry>()
  for (const raw of text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean)) {
    const line = JSON.parse(raw) as Line
    if ('kind' in line) entries.set(line.id, line)
    else {
      const e = entries.get(line.id)
      if (e) Object.assign(e, { end: line.end, failed: line.failed, text: line.text ?? e.text })
    }
  }
  return [...entries.values()]
}

export type Shown = { at: number, who: Entry['who'], text: string, count: number, running: boolean, failed: boolean }

/**
 * [화면에 보일 목록]
 * - 최신순. 이어진 같은 작업은 횟수로 묶는다
 * - running: 아직 진행 중인 작업의 id
 */
export function summarize(entries: Entry[], running: Set<string>, limit: number): Shown[] {
  const out: Shown[] = []
  for (const e of [...entries].reverse()) {
    const last = out.at(-1), isRunning = running.has(e.id), failed = !!e.failed
    if (last && last.text === e.text && last.who === e.who && last.failed === failed && !isRunning) { last.count++; continue }
    if (out.length === limit) break
    out.push({ at: isRunning ? e.at : e.end ?? e.at, who: e.who, text: e.text, count: 1, running: isRunning, failed })
  }
  return out
}
