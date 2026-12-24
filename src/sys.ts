// 프로세스 실행, 프로세스와 포트 조회
// 모두 비동기다. 뷰어 서버가 이 함수들을 쓰므로 동기로 바꾸면 화면, 상태, 버튼이 함께 멈춘다
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'

export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

// AI 앱이 띄운 셸에는 로캘이 없는 경우가 많다. UTF-8 로캘이 없으면 ps 와 Unity CLI 가 한글 경로를 읽지 못한다 (실측)
export const UTF8_ENV: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'en_US.UTF-8' }
// macOS 명령을 실행하는 환경. PATH 에 Homebrew 의 GNU 도구가 먼저 있어도 macOS 의 것을 쓴다
// cp -c 는 macOS 에만 있고 rsync 는 출력 형식이 다르다. macOS 의 rsync 는 안에서 PATH 의 rsync 를 또 실행해, 경로를 다 적어도 소용없다 (실측)
const MAC_ENV: NodeJS.ProcessEnv = { ...UTF8_ENV, PATH: `/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH}` }

export type RunResult = { ok: boolean, code: number | null, stdout: string, stderr: string, missing: boolean, denied: boolean, error?: string }

/**
 * [명령 실행]
 * - 실패해도 throw 하지 않는다. 판단은 부른 쪽에서 한다
 * - missing: 실행 파일이 없음, denied: 실행이 막힘 (AI 앱의 샌드박스)
 */
export function run(cmd: string, args: string[], opts: { timeoutMs?: number, env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  return new Promise(res => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: opts.env ?? MAC_ENV, timeout: opts.timeoutMs })
    const out: Buffer[] = [], err: Buffer[] = []
    child.stdout.on('data', d => out.push(d))
    child.stderr.on('data', d => err.push(d))
    const done = (code: number | null, error?: NodeJS.ErrnoException) => res({
      ok: code === 0, code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString(),
      missing: error?.code === 'ENOENT', denied: error?.code === 'EPERM' || error?.code === 'EACCES', error: error?.message,
    })
    child.on('error', e => done(null, e))
    child.on('close', code => done(code))
  })
}

// ps 의 시작 시각은 시간대에 따라 다르게 나온다
const PS_ENV = { ...MAC_ENV, TZ: 'UTC' }

async function ps(args: string[]): Promise<string> {
  const r = await run('ps', args, { env: PS_ENV })
  if (r.missing || r.denied) throw new Error('프로세스 목록(ps)을 읽을 수 없음. 샌드박스 안이면 샌드박스 밖에서 실행하도록 승인받아 다시 실행')
  if (r.error) throw new Error(`프로세스 목록(ps) 실행 실패: ${r.error}`)
  return r.stdout
}

/**
 * [우리가 띄운 프로세스인지]
 * - pid 는 재사용되므로 명령줄에 marker(사본 경로, 뷰어 인자)가 있어야 우리 프로세스로 본다
 */
export async function isAlive(pid: number | undefined, marker: string): Promise<boolean> {
  if (!pid) return false
  return (await ps(['-p', String(pid), '-o', 'command='])).includes(marker)
}

// ---------------- 프로세스 식별 (pid + 시작 시각) ----------------

export type ProcessId = { pid: number, started: number }

async function processInfo(pid: number): Promise<{ ppid: number, started: number, exe: string } | undefined> {
  // lstart 는 "Mon Dec 21 10:19:48 2026" 처럼 공백 4개를 포함한 고정 형식
  const m = (await ps(['-p', String(pid), '-o', 'ppid=,lstart=,comm='])).match(/^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/m)
  return m ? { ppid: Number(m[1]), started: Date.parse(`${m[2]} UTC`), exe: m[3].trim() } : undefined
}

export async function isSameProcess(p: ProcessId): Promise<boolean> {
  return (await processInfo(p.pid))?.started === p.started
}

// AI 세션 프로세스의 실행 파일 이름. 데스크톱 앱도 세션마다 이 이름의 프로세스를 띄운다
const SESSION_EXECUTABLES = new Set(['claude', 'codex'])

/**
 * [이 명령을 실행한 AI 세션 프로세스]
 * - 부모를 따라 올라가며 실행 파일 이름이 claude, codex 인 첫 프로세스를 찾는다
 * - 반환값: 세션 밖(사용자 터미널, 뷰어의 다시 켜기)에서 실행했으면 undefined
 */
export async function findSession(): Promise<(ProcessId & { name: string }) | undefined> {
  let pid = process.ppid
  for (let depth = 0; depth < 20 && pid > 1; depth++) {
    const info = await processInfo(pid)
    if (!info) return undefined
    const name = info.exe.slice(info.exe.lastIndexOf('/') + 1)
    if (SESSION_EXECUTABLES.has(name)) return { pid, started: info.started, name }
    pid = info.ppid
  }
  return undefined
}

export async function currentProcess(): Promise<ProcessId> {
  const info = await processInfo(process.pid)
  if (!info) throw new Error(`자기 프로세스(${process.pid}) 정보를 읽지 못함`)
  return { pid: process.pid, started: info.started }
}

/**
 * [프로젝트에서 실행된 프로세스 묶음]
 * - root 와 그 자손, 그리고 실행 파일이 project 안에 있거나 -projectPath 가 project 인 프로세스
 * - 부모(에디터)가 먼저 끝나 고아가 된 자식(패키지가 띄운 프로세스, 임포트 워커)도 잡는다
 * - root 도 명령줄에 project 가 있을 때만 넣는다. 에디터가 끝난 뒤 pid 가 재사용됐으면 관계없는 프로그램이다
 */
export async function processGroup(root: number | undefined, project: string): Promise<number[]> {
  const children = new Map<number, number[]>()
  const group = new Set<number>()
  for (const line of (await ps(['-A', '-o', 'pid=,ppid=,command='])).split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
    if (!m) continue
    const [pid, ppid, cmd] = [Number(m[1]), Number(m[2]), m[3]]
    children.set(ppid, [...children.get(ppid) ?? [], pid])
    if (cmd.startsWith(`${project}/`) || cmd.includes(`-projectPath ${project} `) || cmd.endsWith(`-projectPath ${project}`)
      || (pid === root && cmd.includes(project))) group.add(pid)
  }
  const queue = [...group]
  for (let i = 0; i < queue.length; i++)
    for (const c of children.get(queue[i]) ?? []) if (!group.has(c)) { group.add(c); queue.push(c) }
  return [...group]
}

/**
 * [바로 아래 자식 프로세스]
 * - 명령줄이 command 와 맞는 것만
 */
export async function childrenOf(parent: number, command: RegExp): Promise<number[]> {
  return (await ps(['-A', '-o', 'pid=,ppid=,command='])).split('\n').flatMap(line => {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
    return m && Number(m[2]) === parent && command.test(m[3]) ? [Number(m[1])] : []
  })
}

/**
 * [명령줄로 프로세스 찾기]
 * - 명령줄이 start 로 시작하고 part 를 포함하는 프로세스
 */
export async function findProcesses(start: string, part: string): Promise<number[]> {
  return (await ps(['-A', '-o', 'pid=,command='])).split('\n').flatMap(line => {
    const m = line.match(/^\s*(\d+)\s+(.*)$/)
    return m && m[2].startsWith(start) && m[2].includes(part) ? [Number(m[1])] : []
  })
}

/**
 * [프로세스 종료 신호]
 * - 이미 끝난 프로세스면 넘어간다
 */
export function terminate(pid: number, signal: NodeJS.Signals = 'SIGTERM'): void {
  try { process.kill(pid, signal) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e }
}

// ---------------- 포트 ----------------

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
 * - addr: 127.0.0.1, *, [::1] 처럼 lsof 가 보여 주는 주소
 */
export async function listenSockets(): Promise<ListenSocket[]> {
  const r = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pn'])
  if (r.missing || r.denied) throw new Error('열린 포트 목록(lsof)을 읽을 수 없음')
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

// 여유 메모리 비율(%). macOS 가 압축하거나 비울 수 있는 것까지 센 값이다
export async function freeMemory(): Promise<number> {
  return Number((await run('sysctl', ['-n', 'kern.memorystatus_level'])).stdout)
}
