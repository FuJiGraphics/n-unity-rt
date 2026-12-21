// 포트 확인
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'

/**
 * [빈 포트 하나 받기]
 * - OS 가 고른 임시 포트. Unity 에디터가 자동으로 고르는 범위(7800-7849)와 겹치지 않는다
 */
export function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer()
    s.once('error', rej)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => res(port))
    })
  })
}

export type ListenSocket = { pid: number, addr: string, port: number }

/**
 * [LISTEN 소켓 목록]
 * - pids 를 주면 그 프로세스들만, 없으면 볼 수 있는 모든 프로세스
 * - addr: 127.0.0.1, *, [::1] 처럼 lsof 가 보여 주는 주소
 */
export function listenSockets(pids?: number[]): ListenSocket[] {
  const args = ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pn']
  if (pids) args.unshift('-a', '-p', pids.join(','))
  const r = spawnSync('lsof', args, { encoding: 'utf8' })
  const out: ListenSocket[] = []
  let pid = 0
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n')) {
      const i = line.lastIndexOf(':')
      out.push({ pid, addr: line.slice(1, i), port: Number(line.slice(i + 1)) })
    }
  }
  return out
}

/**
 * [프로세스 묶음 pid]
 * - root 와 그 자손, 그리고 실행 파일이 project 안에 있거나 -projectPath 가 project 인 프로세스
 * - 부모(에디터)가 먼저 끝나 고아가 된 자식(패키지가 띄운 relay, 임포트 워커)도 잡는다
 * - 명령줄 아무 데나 경로가 들어간 셸(사용자, AI 의 명령)은 잡지 않는다
 */
export function processGroup(root: number | undefined, project: string): number[] {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
  const children = new Map<number, number[]>()
  const group = new Set<number>()
  for (const line of r.stdout.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
    if (!m) continue
    const [pid, ppid] = [Number(m[1]), Number(m[2])]
    children.set(ppid, [...children.get(ppid) ?? [], pid])
    const cmd = m[3]
    if (cmd.startsWith(`${project}/`) || cmd.includes(`-projectPath ${project} `) || cmd.endsWith(`-projectPath ${project}`)) group.add(pid)
  }
  const queue = root ? [root, ...group] : [...group]
  for (let i = 0; i < queue.length; i++) {
    group.add(queue[i])
    queue.push(...(children.get(queue[i]) ?? []).filter(c => !group.has(c)))
  }
  return [...group]
}

// pid 는 재사용되므로 시작 시각까지 같아야 같은 프로세스로 본다
export type ProcessId = { pid: number, started: string }

function processInfo(pid: number): { ppid: number, started: string, exe: string } | undefined {
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'ppid=,lstart=,comm='], { encoding: 'utf8' })
  // lstart 는 "Mon Dec 21 10:19:48 2026" 처럼 공백 4개를 포함한 고정 형식
  const m = r.stdout.match(/^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/m)
  return m ? { ppid: Number(m[1]), started: m[2], exe: m[3].trim() } : undefined
}

export function isSameProcess(p: ProcessId): boolean {
  return processInfo(p.pid)?.started === p.started
}

// AI 세션 프로세스의 실행 파일 이름. 데스크톱 앱도 세션마다 이 이름의 프로세스를 띄운다
const SESSION_EXECUTABLES = new Set(['claude', 'codex'])

/**
 * [이 명령을 실행한 AI 세션 프로세스]
 * - 부모를 따라 올라가며 실행 파일 이름이 claude, codex 인 첫 프로세스를 찾는다
 * - 반환값: 세션 밖(사용자 터미널 등)에서 실행했으면 undefined
 */
export function findSessionProcess(): (ProcessId & { name: string }) | undefined {
  let pid = process.ppid
  for (let depth = 0; depth < 20 && pid > 1; depth++) {
    const info = processInfo(pid)
    if (!info) return undefined
    const name = info.exe.slice(info.exe.lastIndexOf('/') + 1)
    if (SESSION_EXECUTABLES.has(name)) return { pid, started: info.started, name }
    pid = info.ppid
  }
  return undefined
}

export function currentProcess(): ProcessId {
  const info = processInfo(process.pid)
  if (!info) throw new Error(`자기 프로세스(${process.pid}) 정보를 읽지 못함`)
  return { pid: process.pid, started: info.started }
}
