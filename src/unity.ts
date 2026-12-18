// Unity 설치, 공식 Unity CLI 호출
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * [프로젝트의 Unity 버전]
 * - ProjectSettings/ProjectVersion.txt 의 m_EditorVersion 을 읽는다
 */
export function projectEditorVersion(projectPath: string): string {
  const file = join(projectPath, 'ProjectSettings', 'ProjectVersion.txt')
  if (!existsSync(file)) throw new Error(`Unity 프로젝트가 아님: ${file} 없음`)
  const m = readFileSync(file, 'utf8').match(/m_EditorVersion:\s*(\S+)/)
  if (!m) throw new Error(`${file} 에 m_EditorVersion 없음`)
  return m[1]
}

/**
 * [Unity 에디터 설치 경로]
 * - unity editors --installed 결과에서 버전이 같은 설치를 찾는다
 * - 반환값: Unity.app 경로
 */
export function editorAppPath(version: string): string {
  const out = execFileSync('unity', ['editors', '--installed', '--format', 'json', '--no-banner'], { encoding: 'utf8' })
  const list: Array<{ version: string, location: string }> = JSON.parse(out).data.items
  const hit = list.find(e => e.version === version)
  if (!hit) throw new Error(`Unity ${version} 미설치. 설치: unity install ${version}`)
  return hit.location
}

export function editorBinary(app: string): string {
  return join(app, 'Contents', 'MacOS', 'Unity')
}

export type UnityResult = { ok: boolean, code: number | null, stdout: string, stderr: string }

/**
 * [Unity CLI 실행]
 * - 실패해도 throw 하지 않고 종료 코드와 출력을 돌려준다. 판단은 호출한 쪽에서 한다
 */
export function unity(args: string[], timeoutMs = 60_000): UnityResult {
  const r = spawnSync('unity', ['--no-banner', '--non-interactive', ...args], { encoding: 'utf8', timeout: timeoutMs })
  return { ok: r.status === 0, code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

/**
 * [script eval 실행]
 * - 반환값: 에디터가 돌려준 result 값 (JSON)
 */
export function scriptEval(projectPath: string, code: string, timeoutSec = 15): unknown {
  // script eval 의 --timeout 은 pipeline 1.1.0 기준 초 단위. 버전마다 단위가 달랐으므로 Editor 의 도움말 기준으로 맞춘다
  const r = unity(['command', 'script', 'eval', '--project-path', projectPath, '--result-only', '--format', 'json', '--', '--code', code, '--timeout', String(timeoutSec)], (timeoutSec + 10) * 1000)
  if (!r.ok) throw new Error(`script eval 실패 (exit ${r.code}): ${(r.stderr || r.stdout).trim()}`)
  return JSON.parse(r.stdout)
}
