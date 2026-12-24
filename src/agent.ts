// 에디터 에이전트: 컴파일, 포크에 설치, 상태 조회, 명령
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { removePath, rename, ROOT, RT_HOME, WINDOWS, writeAtomic } from './files.ts'
import type { Slot } from './slot.ts'
import { freePort, run } from './sys.ts'
import { compilerPaths, editorAppPath } from './unity.ts'

// 포크의 Packages 아래에만 만드는 폴더. 원본 반영(sync)에서 제외한다
export const AGENT_PACKAGE = 'com.fujigraphics.unity-rt-agent'
// 에이전트가 읽는 설정 (포트, 해상도). 에이전트가 포트를 옮기면 직접 고쳐 쓴다
export const AGENT_CONFIG = 'Library/unity-rt.json'

const AGENT_DLL = 'UnityRt.Editor.dll'
/**
 * [에이전트 dll 의 임포트 설정]
 * - isExplicitlyReferenced: 프로젝트의 어셈블리가 자동으로 참조하지 않게 한다. 참조하면 에이전트가 바뀔 때마다 프로젝트 전체를 다시 컴파일한다 (작은 프로젝트에서 28초, 실측)
 * - 모든 버전이 읽는 옛 형식(serializedVersion 2)으로 쓴다. 새 형식은 옛 버전이 읽지 못해 에이전트를 불러오지 않는다 (2022.3 에서 실측)
 */
const AGENT_META = `fileFormatVersion: 2
guid: 5f0c1f6e0b7d4a5e9c3a7d21c4e8b960
PluginImporter:
  externalObjects: {}
  serializedVersion: 2
  isExplicitlyReferenced: 1
  validateReferences: 0
  platformData:
  - first:
      Any:
    second:
      enabled: 0
      settings: {}
  - first:
      Editor: Editor
    second:
      enabled: 1
      settings:
        DefaultValueInitialized: true
`
// 켤 때 이 dll 을 옛 API 에서 새 API 로 바꾸는 검사에서 뺀다. 그 버전의 Unity 로 컴파일했으므로 바꿀 것이 없다
export const AGENT_ASSET = `Packages/${AGENT_PACKAGE}/Editor/${AGENT_DLL}`
// 포크의 기기 ID 를 바꾸는 라이브러리 (agent/device_id.c). 에이전트가 Library 에서 불러온다
const DEVICE_ID = WINDOWS ? 'device-id.dll' : 'device-id.dylib'
const SOURCES = readdirSync(join(ROOT, 'agent')).filter(f => f.endsWith('.cs')).sort().map(f => join(ROOT, 'agent', f))

/**
 * [에이전트 dll 컴파일]
 * - 해당 Unity 설치에 들어 있는 컴파일러와 참조 dll 을 쓴다. 별도 SDK 불필요
 * - 프로젝트가 아니라 여기서 컴파일하는 이유: 프로젝트에 컴파일 오류가 있어도 dll 은 올라온다
 * - 결과는 소스와 Unity 버전의 해시로 구분해 다시 쓴다
 */
async function buildAgent(editorVersion: string): Promise<string> {
  const hash = createHash('sha256').update(editorVersion)
  for (const f of SOURCES) hash.update(readFileSync(f))
  const outDir = join(RT_HOME, 'agent')
  // 어셈블리 이름은 -out 의 파일 이름으로 정해지고, Unity 는 dll 파일 이름과 다르면 로드하지 않는다. 그래서 폴더로 구분한다
  const built = join(outDir, `${editorVersion}-${hash.digest('hex').slice(0, 12)}`)
  const out = join(built, AGENT_DLL)
  if (existsSync(out)) return out

  const { scripting, dotnet, csc } = compilerPaths(await editorAppPath(editorVersion))
  const api = join(scripting, 'UnityReferenceAssemblies', 'unity-4.8-api')
  const engine = join(scripting, 'Managed', 'UnityEngine')
  const refs = [
    join(api, 'mscorlib.dll'), join(api, 'System.dll'), join(api, 'System.Core.dll'), join(api, 'Facades', 'netstandard.dll'),
    ...readdirSync(engine).filter(f => f.endsWith('.dll')).map(f => join(engine, f)),
  ]
  const tmp = join(outDir, `build-${process.pid}`)
  mkdirSync(tmp, { recursive: true })
  // 참조가 180개까지 있어 명령줄에 적으면 Windows 의 한도(32767자)에 가까워진다
  const list = join(tmp, 'refs.rsp')
  writeFileSync(list, refs.map(f => `-r:"${f}"`).join('\n'))
  const r = await run(dotnet, [csc, '-nologo', '-noconfig', '-nostdlib', '-target:library', '-optimize', '-langversion:9', '-utf8output',
    '-nowarn:0649', ...WINDOWS ? ['-define:WINDOWS'] : [], `-out:${join(tmp, AGENT_DLL)}`, `@${list}`, ...SOURCES])
  if (!r.ok) throw new Error(`에이전트 컴파일 실패 (Unity ${editorVersion})\n${(r.stdout || r.stderr).trim().split('\n').slice(0, 10).join('\n')}`)
  // 다른 세션이 동시에 만들었을 수 있다. 폴더째 바꾸면 한쪽이 실패하므로 파일만 바꿔 넣는다 (내용은 같다)
  mkdirSync(built, { recursive: true })
  rename(join(tmp, AGENT_DLL), out)
  removePath(tmp)
  return out
}

/**
 * [포크에 에이전트 설치]
 * - 에디터를 켜기 전에 부른다. 켜진 에디터에 패키지를 더하면 전체를 다시 컴파일한다
 * - 임베디드 패키지로 넣어 에디터가 켜질 때와 도메인 리로드 뒤에 스스로 시작한다
 */
export async function installAgent(slot: Slot): Promise<void> {
  const dll = await buildAgent(slot.editorVersion)
  const dir = join(slot.project, 'Packages', AGENT_PACKAGE)
  const target = join(dir, 'Editor', AGENT_DLL)
  if (!existsSync(target) || !readFileSync(target).equals(readFileSync(dll))) {
    removePath(dir)
    mkdirSync(join(dir, 'Editor'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: AGENT_PACKAGE, version: '1.0.0', displayName: 'unity-rt agent (slot copy only)' }, null, 2))
    copyFileSync(dll, target)
    writeFileSync(`${target}.meta`, AGENT_META)
  }
  const old = readConfig(slot)
  // 원본을 Unity 로 연 적이 없으면 Library 가 없다
  mkdirSync(join(slot.project, 'Library'), { recursive: true })
  // 새 파일로 바꿔 넣는다. 있던 파일에 덮어쓰면 macOS 가 서명이 깨진 것으로 보고 불러오는 프로세스를 끝낸다
  const library = join(slot.project, 'Library', `unity-rt-${DEVICE_ID}`)
  copyFileSync(join(ROOT, 'agent', DEVICE_ID), `${library}.tmp`)
  rename(`${library}.tmp`, library)
  writeAtomic(join(slot.project, AGENT_CONFIG), JSON.stringify({ slot: slot.name, port: await freePort(), width: old?.width ?? 0, height: old?.height ?? 0 }))
}

type AgentConfig = { slot: string, port: number, width: number, height: number }

function readConfig(slot: Slot): AgentConfig | undefined {
  const file = join(slot.project, AGENT_CONFIG)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as AgentConfig : undefined
}

export function agentPort(slot: Slot): number | undefined {
  return readConfig(slot)?.port
}

// 에이전트가 주는 상태 (agent/RtAgent.cs State)
export type AgentState = {
  slot: string, pid: number, instance: string, unity: string
  isPlaying: boolean, willPlay: boolean, isPaused: boolean, isCompiling: boolean, isUpdating: boolean
  isResolving: boolean, resolveError: string | null, refreshes: number, refreshCompiling: boolean
  compileFailed: boolean, compileErrors: string[], activity: string, activityAgeMs: number
  // 마지막으로 게임을 시작한 시각 (ms). 이번에 켠 뒤 시작한 적이 없으면 0
  playedAt: number
  // 코드를 다시 불러오지 않고 시작했는지
  fast: boolean
  frame: number, scene: string, cameras: number, width: number, height: number
  // 게임을 시작한 뒤 난 오류 수, 배속 (1 보통, 0 최대)
  errors: number, speed: number
  // 게임 소리를 껐는지. 켤 때 끈다
  muted: boolean
  screenError: string | null, commandError: string | null
  // 기기 ID 를 사용자 에디터와 다르게 만들지 못한 이유
  deviceIdError: string | null
  tickAgeMs: number, shownFrame: number, streams: number
}

// 명령을 받을 수 있는 상태. 임포트가 메인 스레드를 막는 동안에는 isUpdating 이 갱신되지 않으므로 마지막으로 돈 시각도 본다
export const isCalm = (s: AgentState) => !s.isCompiling && !s.isUpdating && !s.isResolving && s.tickAgeMs < 1000

// ok: 응답함, refused: 연결할 수 없음 (켜는 중이거나 도메인 리로드 중), slow: 연결은 됐는데 응답이 늦음
export type AgentReply = { kind: 'ok', state: AgentState } | { kind: 'refused' } | { kind: 'slow' }

/**
 * [에이전트 상태 조회]
 * - 바쁨과 끊김을 구분해 돌려준다. 하나로 합치면 살아 있는 에디터를 끊긴 것으로 보게 된다
 * - 응답의 슬롯 이름과 pid 를 대조한다. 리로드로 포트가 빈 사이 다른 프로그램이 그 포트를 쓸 수 있다
 */
export async function askAgent(slot: Slot): Promise<AgentReply> {
  const port = agentPort(slot)
  if (!port) return { kind: 'refused' }
  try {
    const r = await fetch(`http://127.0.0.1:${port}/state`, { signal: AbortSignal.timeout(2500) })
    const state = await r.json() as AgentState
    return state.slot === slot.name && state.pid === slot.editorPid ? { kind: 'ok', state } : { kind: 'refused' }
  } catch (e) {
    return (e as Error).name === 'TimeoutError' ? { kind: 'slow' } : { kind: 'refused' }
  }
}

export type CommandReply = { ok: boolean, accepted?: boolean, error?: string, state?: AgentState }

/**
 * [에이전트에 명령 보내기]
 * - accepted: 에디터가 바빠 아직 실행되지 않음. 실행 결과는 상태로 확인한다
 * - 응답을 받기 전에 연결이 끊긴 것도 accepted 로 본다. Play 시작은 도메인 리로드로 연결이 바로 끊길 수 있다
 */
export async function tellAgent(slot: Slot, action: string, query: Record<string, string> = {}): Promise<CommandReply> {
  const port = agentPort(slot)
  const q = new URLSearchParams(query).toString()
  let r: Response
  try {
    r = await fetch(`http://127.0.0.1:${port}/${action}${q ? `?${q}` : ''}`, { method: 'POST', signal: AbortSignal.timeout(5000) })
  } catch (e) {
    if (((e as Error).cause as NodeJS.ErrnoException | undefined)?.code === 'ECONNREFUSED') return { ok: false, error: '에디터가 코드를 다시 불러오는 중' }
    return { ok: true, accepted: true }
  }
  return await r.json().catch(() => ({ ok: true, accepted: true })) as CommandReply
}

/**
 * [에이전트에 묻고 결과 받기]
 * - 누르기, 목록처럼 끝난 결과가 필요한 것. 실패하면 에이전트가 준 이유를 던진다
 */
export async function queryAgent<T>(slot: Slot, method: 'GET' | 'POST', route: string, query: Record<string, string> = {}, timeoutMs = 30_000): Promise<T> {
  let reply: T & { ok: boolean, error?: string }
  try {
    const r = await fetch(`http://127.0.0.1:${agentPort(slot)}/${route}?${new URLSearchParams(query)}`, { method, signal: AbortSignal.timeout(timeoutMs) })
    reply = await r.json() as T & { ok: boolean, error?: string }
  } catch (e) {
    throw new Error((e as Error).name === 'TimeoutError' ? `Unity 가 ${Math.round(timeoutMs / 1000)}초 동안 응답하지 않음. 계속되면: unity-rt restart ${slot.name}` : `Unity 와 연결이 끊김. 확인: unity-rt status ${slot.name}`)
  }
  if (!reply.ok) throw new Error(reply.error)
  return reply
}

export async function movePort(slot: Slot): Promise<void> {
  await tellAgent(slot, 'move-port')
}
