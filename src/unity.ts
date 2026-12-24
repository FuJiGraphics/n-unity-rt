// Unity 설치, 공식 Unity CLI 호출
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { WINDOWS } from './files.ts'
import { run, type RunResult, UTF8_ENV } from './sys.ts'

// 공식 CLI 는 끝나기 전에 사용 통계를 보낸다. 명령마다 1초씩 늦어지므로 rt 가 부르는 것에서는 보내지 않게 한다 (실측: 1.04초 -> 0.04초)
export const CLI_ENV: NodeJS.ProcessEnv = { ...UTF8_ENV, DO_NOT_TRACK: '1' }

/**
 * [프로젝트의 Unity 버전]
 * - ProjectSettings/ProjectVersion.txt 의 m_EditorVersion 을 읽는다
 * - Unity 6 보다 이전이면 실패한다. 런타임 조작에 쓰는 pipeline 패키지가 Unity 6 부터 된다
 */
export function projectEditorVersion(projectPath: string): string {
  const file = join(projectPath, 'ProjectSettings', 'ProjectVersion.txt')
  if (!existsSync(file)) throw new Error(`Unity 프로젝트 폴더가 아님: ${projectPath} (ProjectSettings/ProjectVersion.txt 없음)`)
  const m = readFileSync(file, 'utf8').match(/m_EditorVersion:\s*(\S+)/)
  if (!m) throw new Error(`${file} 에 m_EditorVersion 없음`)
  if (Number(m[1].split('.')[0]) < 6000) throw new Error(`이 프로젝트는 Unity ${m[1]}. unity-rt 는 Unity 6 이상만 지원`)
  return m[1]
}

/**
 * [Unity 에디터 설치 경로]
 * - 반환값: macOS 는 Unity.app, Windows 는 Unity.exe 가 있는 폴더. 설치돼 있지 않으면 설치 명령을 담아 실패
 */
export async function editorAppPath(version: string): Promise<string> {
  const r = await unity(['editors', '--installed', '--format', 'json'])
  if (!r.ok) throw new Error(`설치된 Unity 목록을 읽지 못함: ${(r.stderr || r.stdout).trim()}`)
  const list: Array<{ version: string, location: string }> = JSON.parse(r.stdout).data.items
  const hit = list.find(e => e.version === version)
  if (!hit) throw new Error(`이 프로젝트의 Unity ${version} 이 설치돼 있지 않음. 설치: unity install ${version}`)
  return WINDOWS ? dirname(hit.location) : hit.location
}

export function editorBinary(app: string): string {
  return WINDOWS ? join(app, 'Unity.exe') : join(app, 'Contents', 'MacOS', 'Unity')
}

/**
 * [Unity 설치에 들어 있는 C# 컴파일러]
 * - 버전마다 위치가 다르다. macOS 는 6000.2 까지 Contents 바로 아래에, 6000.3 부터 Contents/Resources/Scripting 에 있다. Windows 는 모두 Data 아래다 (6000.3, 6000.6 설치 파일로 확인).
 *   그 안에서는 6000.4 까지 DotNetSdkRoslyn, 6000.6 은 DotNetSdk/sdk/<버전>/Roslyn/bincore
 */
export function compilerPaths(app: string): { scripting: string, dotnet: string, csc: string } {
  const contents = join(app, WINDOWS ? 'Data' : 'Contents'), moved = join(contents, 'Resources', 'Scripting')
  const scripting = existsSync(moved) ? moved : contents
  const sdk = join(scripting, 'DotNetSdk', 'sdk')
  const csc = [
    join(scripting, 'DotNetSdkRoslyn', 'csc.dll'),
    ...(existsSync(sdk) ? readdirSync(sdk).map(v => join(sdk, v, 'Roslyn', 'bincore', 'csc.dll')) : []),
  ].find(f => existsSync(f))
  const dotnet = ['NetCoreRuntime', 'DotNetSdk'].map(d => join(scripting, d, WINDOWS ? 'dotnet.exe' : 'dotnet')).find(f => existsSync(f))
  if (!csc || !dotnet) throw new Error(`이 Unity 설치에서 C# 컴파일러를 찾지 못함: ${scripting}`)
  return { scripting, dotnet, csc }
}

/**
 * [Unity CLI 실행]
 * - CLI 가 없으면 바로 실패한다. 그 밖의 실패는 결과로 돌려준다
 */
export async function unity(args: string[], timeoutMs = 60_000): Promise<RunResult> {
  const r = await run('unity', ['--no-banner', '--non-interactive', ...args], { timeoutMs, env: CLI_ENV })
  if (r.missing) throw new Error('Unity CLI(unity 명령)가 없음. 설치 방법: https://docs.unity.com/en-us/unity-cli/use-unity-cli\n  이미 설치했으면 unity 가 있는 폴더가 PATH 에 있는지 확인')
  return r
}

/**
 * [슬롯 에디터에 명령 실행, JSON 결과]
 */
export async function command<T>(project: string, args: string[], timeoutMs = 60_000): Promise<T> {
  const r = await unity(['command', '--project-path', project, '--result-only', '--format', 'json', ...args], timeoutMs)
  if (!r.ok) throw new Error(cliError(r))
  return JSON.parse(r.stdout) as T
}

/**
 * [CLI 실패 문구]
 * - 실패 응답의 JSON 에서 errors[].message 만 뽑는다. JSON 이 아니면 출력 그대로
 */
export function cliError(r: RunResult): string {
  const text = (r.stdout.includes('"errors"') ? r.stdout : r.stderr || r.stdout).trim()
  try {
    const errors = (JSON.parse(text) as { errors?: Array<{ message: string }> }).errors
    if (errors?.length) return errors.map(e => e.message).join('\n')
  } catch { /* JSON 이 아닌 출력 */ }
  return text || `Unity CLI 실패 (exit ${r.code})`
}
