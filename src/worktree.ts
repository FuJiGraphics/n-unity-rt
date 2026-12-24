// git 작업 폴더 (git worktree). git 을 실행하지 않고 .git 의 파일만 읽는다. 개발 도구가 없는 Mac 에서 git 을 실행하면 설치 창이 뜬다
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'

/**
 * [폴더가 들어 있는 작업 폴더]
 * - Unity 프로젝트가 저장소의 하위 폴더일 수 있어 위로 올라가며 .git 을 찾는다
 * - git worktree add 로 만든 폴더의 .git 은 폴더가 아니라 <원래 저장소>/worktrees/<이름> 을 가리키는 파일이다. submodule 도 파일이지만 modules 를 가리킨다
 * - 반환값: root 작업 폴더, repository 모든 작업 폴더가 같이 쓰는 .git, linked 추가로 만든 작업 폴더인지. git 저장소가 아니면 undefined
 */
function checkout(dir: string): { root: string, repository: string, linked: boolean } | undefined {
  const git = join(dir, '.git')
  if (!existsSync(git)) return dirname(dir) === dir ? undefined : checkout(dirname(dir))
  if (!statSync(git).isFile()) return { root: dir, repository: git, linked: false }
  const target = resolve(dir, readFileSync(git, 'utf8').replace(/^gitdir:/, '').trim())
  const linked = basename(dirname(target)) === 'worktrees'
  return { root: dir, repository: linked ? dirname(dirname(target)) : target, linked }
}

export function isLinkedWorktree(dir: string): boolean {
  return !!checkout(dir)?.linked
}

/**
 * [같은 저장소의 다른 작업 폴더에 있는 같은 프로젝트]
 * - 지우고 남은 기록(git worktree prune 전)은 폴더가 없으므로 빠진다
 * - 반환값: 실제 경로
 */
export function siblingProjects(project: string): string[] {
  const here = checkout(project)
  if (!here) return []
  const list = join(here.repository, 'worktrees')
  const linked = (existsSync(list) ? readdirSync(list) : []).map(n => join(list, n, 'gitdir')).filter(f => existsSync(f)).map(f => dirname(resolve(dirname(f), readFileSync(f, 'utf8').trim())))
  const roots = basename(here.repository) === '.git' ? [dirname(here.repository), ...linked] : linked
  return roots.map(r => join(r, relative(here.root, project))).filter(p => existsSync(join(p, 'ProjectSettings', 'ProjectVersion.txt'))).map(p => realpathSync.native(p)).filter(p => p !== project)
}
