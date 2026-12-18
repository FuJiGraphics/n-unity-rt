// 에디터 에이전트: 컴파일, 주입, 상태 확인
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RT_HOME, type Slot, saveSlot } from './slot.ts'
import { editorAppPath, scriptEval } from './unity.ts'

const AGENT_SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'agent', 'RtAgent.cs')

/**
 * [에이전트 dll 컴파일]
 * - 해당 Unity 설치에 들어 있는 Roslyn 과 참조 dll 로 컴파일한다. 별도 SDK 불필요
 * - 파일명에 소스와 Unity 버전의 해시를 넣는다. 같은 도메인에서 LoadFrom 은 같은 경로를 다시 읽지 않기 때문
 * - 반환값: dll 경로
 */
export function buildAgent(editorVersion: string): string {
  const src = readFileSync(AGENT_SRC)
  const hash = createHash('sha256').update(src).update(editorVersion).digest('hex').slice(0, 12)
  const outDir = join(RT_HOME, 'agent')
  const out = join(outDir, `UnityRt.Agent-${hash}.dll`)
  if (existsSync(out)) return out
  mkdirSync(outDir, { recursive: true })

  const scripting = join(editorAppPath(editorVersion), 'Contents', 'Resources', 'Scripting')
  const api = join(scripting, 'UnityReferenceAssemblies', 'unity-4.8-api')
  const engineDir = join(scripting, 'Managed', 'UnityEngine')
  const refs = [
    join(api, 'mscorlib.dll'), join(api, 'System.dll'), join(api, 'System.Core.dll'),
    join(api, 'Facades', 'netstandard.dll'),
    ...readdirSync(engineDir).filter(f => f.endsWith('.dll')).map(f => join(engineDir, f)),
  ]
  execFileSync(join(scripting, 'NetCoreRuntime', 'dotnet'), [
    join(scripting, 'DotNetSdkRoslyn', 'csc.dll'),
    '-nologo', '-noconfig', '-nostdlib', '-target:library', '-optimize', '-langversion:9',
    `-out:${out}`, ...refs.map(r => `-r:${r}`), AGENT_SRC,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  return out
}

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

/**
 * [에이전트 주입]
 * - Unity CLI script eval 로 dll 을 올리고 Start 를 부른다
 * - 반환값: 에이전트가 돌려준 상태 문자열
 */
export async function injectAgent(slot: Slot): Promise<string> {
  const dll = buildAgent(slot.editorVersion)
  const port = slot.agentPort ?? await freePort()
  // 이전 빌드의 에이전트가 같은 도메인에 남아 포트를 잡고 있으면 먼저 내린다 (dll 이 바뀌면 타입도 다른 타입)
  const code = `foreach (var a in System.AppDomain.CurrentDomain.GetAssemblies()) {
  if (!a.GetName().Name.StartsWith("UnityRt.Agent") || a.Location == ${JSON.stringify(dll)}) continue;
  a.GetType("UnityRt.Agent")?.GetMethod("Stop")?.Invoke(null, null);
}
var asm = System.Reflection.Assembly.LoadFrom(${JSON.stringify(dll)});
return (string)asm.GetType("UnityRt.Agent").GetMethod("Start").Invoke(null, new object[] { ${port} });`
  const result = scriptEval(slot.project, code)
  slot.agentPort = port
  saveSlot(slot)
  return String(result)
}

export async function agentState(slot: Slot): Promise<Record<string, unknown> | undefined> {
  if (!slot.agentPort) return undefined
  try {
    const r = await fetch(`http://127.0.0.1:${slot.agentPort}/state`, { signal: AbortSignal.timeout(1500) })
    return r.ok ? await r.json() as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}
