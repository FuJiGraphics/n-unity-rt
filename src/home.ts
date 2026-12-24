// 포크 Unity 를 다른 컴퓨터에서 켠 것처럼 분리: 전용 홈, 전용 에디터 설정, 밖에 쓰기 금지 (Windows 에서는 쓰기를 막지 않는다)
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { removePath, RT_HOME, WINDOWS } from './files.ts'
import type { Slot } from './slot.ts'
import { run } from './sys.ts'

// 받은 패키지를 두는 곳. 내용 해시로 저장해 여러 에디터가 같이 쓴다
const PACKAGES = 'Library/Caches/Unity/upm'
// 실제 홈과 같이 쓰는 폴더. 라이선스가 없으면 켜지지 않고, 패키지와 컴파일 캐시(내용 해시별 저장)가 없으면 몇 GB 를 다시 받는다
const SHARED = ['Library/Unity', 'Library/Caches/com.unity3d.UnityEditor', PACKAGES]
// 읽기만 하는 설정. Git 주소의 패키지와 인증이 필요한 패키지 저장소에 쓴다. HTTPS 인증 정보는 키체인에 있어 gitLogin 이 맡는다
const CONFIG = ['.gitconfig', '.config/git', '.netrc', '.ssh', '.npmrc', '.upmconfig.toml']

// 포크의 제품 이름에 붙이는 것. PlayerPrefs 와 세이브 폴더가 제품 이름으로 나뉜다 (slot.ts isolateProduct)
export const productSuffix = (name: string) => ` (unity-rt ${name})`

/**
 * [포크 전용 홈 폴더]
 * - 슬롯 폴더 밖에 이름별로 둔다. 포크를 지워도 저장 파일이 로그인 정보(PlayerPrefs)와 함께 남아야 한다
 */
export function homeDir(name: string): string {
  return join(RT_HOME, 'homes', name)
}

/**
 * [다시 받을 수 있는 캐시 폴더]
 * - 게임이 내려받은 에셋 번들 등. 슬롯을 지울 때 같이 지운다
 * - Windows 에서는 전용 홈이 아니라 실제 홈에 회사와 제품 이름으로 생긴다 (Unity 문서의 Caching 위치)
 */
export function cacheFolder(slot: Slot): string {
  return WINDOWS ? join(homedir(), 'AppData', 'LocalLow', 'Unity', `${slot.product?.replace('/', '_')}${productSuffix(slot.name)}`) : join(homeDir(slot.name), 'Library', 'Caches')
}

/**
 * [사용자가 옮겨 둔 패키지 캐시]
 * - 환경 변수나 .upmconfig.toml 로 옮길 수 있다. 포크의 패키지 관리자도 이 설정을 따르고, 쓰지 못하면 Unity 가 켜지다 꺼진다 (실측)
 * - 반환값: 옮기지 않았으면 빈 목록
 */
function movedCache(real: string): string[] {
  const config = join(real, '.upmconfig.toml')
  const root = process.env.UPM_CACHE_ROOT ?? (existsSync(config) ? readFileSync(config, 'utf8').match(/^\s*cacheRoot\s*=\s*(["'])(.+)\1/m)?.[2] : undefined)
  if (!root) return []
  mkdirSync(root, { recursive: true })
  return [realpathSync(root)]
}

async function makeHome(name: string, real: string): Promise<string> {
  const home = homeDir(name)
  mkdirSync(home, { recursive: true })
  for (const p of SHARED) mkdirSync(join(real, p), { recursive: true })
  for (const p of [...SHARED, ...CONFIG].filter(p => existsSync(join(real, p)))) {
    mkdirSync(dirname(join(home, p)), { recursive: true })
    // 0.4.2 까지는 패키지 캐시가 이름마다 따로 있었다
    if (p === PACKAGES && lstatSync(join(home, p), { throwIfNoEntry: false })?.isDirectory()) removePath(join(home, p))
    if (!lstatSync(join(home, p), { throwIfNoEntry: false })) symlinkSync(join(real, p), join(home, p))
  }
  await makeKeychain(realpathSync(home))
  return realpathSync(home)
}

/**
 * [포크 전용 키체인]
 * - Firebase Auth 등이 로그인 정보를 저장한다. 사용자 키체인을 같이 쓰면 포크에서 로그아웃할 때 사용자 에디터의 로그인도 지워진다
 * - 홈에 키체인이 없거나 잠겨 있으면 저장할 때 사용자 화면에 창이 뜬다 (실측). 켤 때마다 풀어 둔다. Mac 을 다시 켜면 잠긴다
 */
async function makeKeychain(home: string): Promise<void> {
  const file = join(home, 'Library', 'Keychains', 'unity-rt.keychain-db')
  const security = async (...args: string[]) => {
    const r = await run('/usr/bin/security', [...args, file], { env: { ...process.env, HOME: home } })
    if (!r.ok) throw new Error(`포크용 키체인 준비 실패 (${args[0]}): ${r.stderr.trim()}`)
  }
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true })
    mkdirSync(join(home, 'Library', 'Preferences'), { recursive: true })
    await security('create-keychain', '-p', '')
  }
  // 이 설정은 HOME 아래에 저장돼 사용자 설정은 그대로다 (실측). 이름을 login 으로 하면 지정하지 않아도 되지만 풀리지 않는다
  await security('list-keychains', '-s')
  await security('default-keychain', '-s')
  await security('unlock-keychain', '-p', '')
  await security('set-keychain-settings') // 시간이 지나도 잠그지 않는다
}

/**
 * [HTTPS Git 인증]
 * - 비공개 Git 패키지를 받을 때 필요하다. 조회(get)만 사용자 홈에서 한다. 저장과 삭제는 넘기지 않아 사용자 키체인(Windows 는 자격 증명 관리자)은 바뀌지 않는다
 * - home: 사용자 홈으로 되돌리는 환경 변수
 */
function gitLogin(home: Record<string, string>): NodeJS.ProcessEnv {
  const back = Object.entries(home).map(([name, value]) => `${name}='${value}'`).join(' ')
  const helper = `!f() { test "$1" != get || env -u GIT_CONFIG_COUNT -u CFFIXED_USER_HOME ${back} git credential fill; }; f`
  return { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: helper }
}

/**
 * [Windows 의 전용 홈]
 * - Windows 는 레지스트리에 '%USERPROFILE%\AppData\Local' 처럼 적힌 폴더 목록을 읽는다. USERPROFILE 을 바꾸면 전용 홈의 폴더가 나온다 (실측).
 *   사용자마다 위치가 다르고(OneDrive 등), 폴더가 없으면 Windows 가 오류를 준다. 목록에 있는 것을 모두 만들어 둔다
 * - AppData\LocalLow(세이브 폴더)는 USERPROFILE 을 바꿔도 실제 홈의 것이 나온다 (실측). 제품 이름으로 나뉜다 (slot.ts isolateProduct)
 * - AppData\Local\Unity 만 실제 홈과 같이 쓴다. 라이선스와 받은 패키지가 있다. 심볼릭 링크는 관리자 권한이 필요해 junction 을 쓴다
 * - Git 과 SSH 는 HOME 이나 HOMEDRIVE 를 보므로 사용자 설정을 그대로 쓴다. Unity 패키지 관리자의 설정 파일만 복사한다
 * - 반환값: 바꿀 환경 변수
 */
async function windowsHome(name: string): Promise<NodeJS.ProcessEnv> {
  const real = homedir(), home = homeDir(name)
  const list = await run(join(process.env.SystemRoot!, 'System32', 'reg.exe'), ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders'])
  for (const [, folder] of list.stdout.matchAll(/%USERPROFILE%\\(.+?)\s*$/gim)) mkdirSync(join(home, folder), { recursive: true })
  const local = join('AppData', 'Local'), roaming = join('AppData', 'Roaming'), shared = join(local, 'Unity')
  mkdirSync(join(home, local), { recursive: true })
  mkdirSync(join(home, roaming), { recursive: true })
  mkdirSync(join(real, shared), { recursive: true })
  if (!lstatSync(join(home, shared), { throwIfNoEntry: false })) symlinkSync(join(real, shared), join(home, shared), 'junction')
  for (const f of ['.upmconfig.toml', '.npmrc']) {
    removePath(join(home, f))
    if (existsSync(join(real, f))) copyFileSync(join(real, f), join(home, f))
  }
  return {
    // 저장된 로그인이 없을 때 Git 이 로그인 창을 띄우지 않게 한다
    ...gitLogin({ USERPROFILE: real, APPDATA: process.env.APPDATA!, LOCALAPPDATA: process.env.LOCALAPPDATA! }), GCM_INTERACTIVE: 'never',
    USERPROFILE: home, APPDATA: join(home, roaming), LOCALAPPDATA: join(home, local),
  }
}

/**
 * [분리해서 켜는 명령]
 * - HOME, CFFIXED_USER_HOME: 세이브 폴더(persistentDataPath), 캐시, SDK 저장 파일, 키체인이 전용 홈으로 간다.
 *   Firestore 처럼 저장 파일을 한 프로세스만 열 수 있는 SDK 는 같은 홈을 쓰면 나중에 연 Unity 가 죽는다 (실측)
 * - -useTestPrefs: EditorPrefs 를 com.unity3d.Unity_AutomatedTest 에 저장한다. 없으면 사용자 에디터의 '마지막 프로젝트' 등이 바뀐다 (실측)
 * - 샌드박스: 포크, 전용 홈, 임시 폴더, 같이 쓰는 폴더에만 쓸 수 있다. 다른 프로그램 끄기, 앱 열기와 조종, 클립보드도 막는다. 하위 프로세스에도 적용된다
 * - VBCSCompiler 금지: C# 컴파일 서버는 같은 Unity 버전의 모든 에디터가 하나를 같이 쓴다. 샌드박스 안에서 켜진 서버에
 *   사용자 에디터가 붙으면 원본 폴더에 쓰지 못해 사용자 쪽 컴파일이 실패한다 (실측). 막으면 csc 가 서버 없이 스스로 컴파일한다
 * - PlayerPrefs 는 macOS 가 홈과 무관하게 한 곳에 저장한다. 제품 이름으로 나눈다 (slot.ts isolateProduct)
 * - Windows 에서는 홈만 나눈다. 밖에 쓰기, 클립보드, 앱 열기는 막지 않는다
 */
export async function isolatedCommand(name: string, dir: string, source: string, bin: string, args: string[]): Promise<{ cmd: string, args: string[], env: NodeJS.ProcessEnv }> {
  if (WINDOWS) return { cmd: bin, args: ['-useTestPrefs', ...args], env: { ...process.env, NODE_COMPILE_CACHE: undefined, ...await windowsHome(name) } }
  const real = realpathSync(homedir()), home = await makeHome(name, real)
  const paths = (list: string[]) => list.map(p => `(subpath ${JSON.stringify(p)})`).join(' ')
  // 뒤에 있는 규칙이 앞의 규칙보다 우선한다. 원본이 임시 폴더 안에 있어도 막히도록 원본 금지를 따로 둔다
  const profile = ['(version 1)', '(allow default)', '(deny file-write*)',
    `(allow file-write* ${paths(['/dev', '/private/tmp', '/private/var/tmp', '/private/var/folders'])})`,
    `(deny file-write* ${paths([realpathSync(source)])})`,
    `(allow file-write* ${paths([realpathSync(dir), home, ...SHARED.map(p => realpathSync(join(real, p))), ...movedCache(real)])})`,
    '(deny file-read* (regex #"/VBCSCompiler[.]dll$"))',
    '(deny signal)', '(allow signal (target same-sandbox))',
    '(deny lsopen)', '(deny appleevent-send)', '(deny mach-lookup (global-name "com.apple.pasteboard.1"))'].join('\n')
  // NODE_COMPILE_CACHE 는 bin/unity-rt 가 정한 것이다. Unity 패키지 관리자도 Node 라 이 폴더에 쓰려고 한다
  return { cmd: '/usr/bin/sandbox-exec', args: ['-p', profile, bin, '-useTestPrefs', ...args], env: { ...process.env, NODE_COMPILE_CACHE: undefined, ...gitLogin({ HOME: real }), HOME: home, CFFIXED_USER_HOME: home } }
}
