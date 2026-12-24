// 포크 Unity 가 사용자 환경을 바꾸지 못하는지. Unity 대신 셸 스크립트를 같은 방법으로 켜서 시험한다
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'unity-rt-home-')))
// 포크와 도구 폴더를 쓰기가 막힌 원본 안에 둔다. 임시 폴더라서 써지는 것과 구분된다
const source = join(base, process.platform === 'win32' ? '원본' : '원본 "1"'), dir = join(source, '슬롯')
process.env.UNITY_RT_HOME = join(source, '도구')
mkdirSync(dir, { recursive: true })
const { removePath, WINDOWS } = await import('../src/files.ts')
const { homeDir, isolatedCommand } = await import('../src/home.ts')
// Windows 는 windows.test.ts 에서 시험한다
const mac = (name: string, work: () => Promise<void>) => test(name, { skip: WINDOWS && 'macOS 전용' }, work)
const outside = join(homedir(), `.unity-rt-test-${process.pid}`)
after(() => { removePath(base); removePath(outside) })

/** Unity 자리에서 셸 스크립트를 실행한다. 반환값: 종료 코드와 출력 */
async function inSlot(script: string, name = '하나') {
  const bin = join(base, 'fake-unity')
  writeFileSync(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  const c = await isolatedCommand(name, dir, source, bin, ['-batchmode'])
  const r = spawnSync(c.cmd, c.args, { env: c.env, encoding: 'utf8' })
  return { ok: r.status === 0, out: r.stdout.trim() }
}

mac('포크 폴더, 전용 홈, 임시 폴더에만 쓸 수 있다', async () => {
  assert.ok((await inSlot(`echo x > '${dir}/a' && echo x > "$HOME/a" && echo x > '${base}/a' && echo x > /dev/null`)).ok)
  for (const file of [outside, join(source, 'a')]) {
    assert.equal((await inSlot(`echo x > '${file}'`)).ok, false, file)
    assert.equal((await inSlot(`/bin/sh -c "echo x > '${file}'"`)).ok, false, `하위 프로세스: ${file}`)
    assert.equal(existsSync(file), false)
  }
})

mac('포크의 링크로 원본 파일을 고칠 수 없다', async () => {
  writeFileSync(join(source, 'b'), '원본')
  assert.equal((await inSlot(`ln -s '${source}/b' '${dir}/b' && echo 포크 > '${dir}/b'`)).ok, false)
  assert.equal(readFileSync(join(source, 'b'), 'utf8'), '원본')
})

mac('실행 파일이 정한 Node 캐시 폴더를 Unity 에 넘기지 않는다', async () => {
  process.env.NODE_COMPILE_CACHE = outside
  try { assert.equal((await inSlot('echo "[$NODE_COMPILE_CACHE]"')).out, '[]') } finally { delete process.env.NODE_COMPILE_CACHE }
})

mac('홈은 포크마다 다르고, 라이선스 폴더만 실제 홈과 같다', async () => {
  const show = 'echo "$HOME|$CFFIXED_USER_HOME"; ls "$HOME/Library/Application Support" 2>/dev/null; echo $1'
  assert.equal((await inSlot(show)).out, `${homeDir('하나')}|${homeDir('하나')}\n-useTestPrefs`)
  assert.equal((await inSlot(show, '둘')).out, `${homeDir('둘')}|${homeDir('둘')}\n-useTestPrefs`)
  assert.equal(realpathSync(join(homeDir('하나'), 'Library/Unity')), realpathSync(join(homedir(), 'Library/Unity')))
  assert.equal(lstatSync(join(homeDir('하나'), 'Library')).isSymbolicLink(), false)
})

mac('패키지 캐시는 사용자와 같이 쓴다. 0.4.2 까지 따로 있던 것은 지운다', async () => {
  const user = join(source, '패키지 사용자'), home = process.env.HOME, PACKAGES = 'Library/Caches/Unity/upm'
  mkdirSync(join(user, PACKAGES), { recursive: true })
  writeFileSync(join(user, PACKAGES, '받은 것'), '사용자')
  mkdirSync(join(homeDir('넷'), PACKAGES), { recursive: true })
  writeFileSync(join(homeDir('넷'), PACKAGES, '옛 것'), '포크')
  process.env.HOME = user
  try {
    for (const name of ['넷', '다섯', '넷']) {
      assert.deepEqual(await inSlot(`cat "$HOME/${PACKAGES}/받은 것" && echo x > "$HOME/${PACKAGES}/${name}" && ls "$HOME/${PACKAGES}" | grep -c '옛 것'`, name), { ok: false, out: '사용자0' }, name)
      assert.ok(existsSync(join(user, PACKAGES, name)))
    }
    // 사용자가 옮겨 둔 캐시에도 쓸 수 있다. 원본 안이라 막혀 있는 자리에서 시험한다
    const moved = join(source, '옮긴 캐시')
    assert.equal((await inSlot(`echo x > '${moved}'`, '넷')).ok, false)
    writeFileSync(join(user, '.upmconfig.toml'), `cacheRoot = "${moved}"\n`)
    assert.ok((await inSlot(`echo x > '${moved}/설정'`, '넷')).ok)
    removePath(join(user, '.upmconfig.toml'))
    process.env.UPM_CACHE_ROOT = join(source, '환경 변수 캐시')
    assert.ok((await inSlot(`echo x > "$UPM_CACHE_ROOT/설정"`, '넷')).ok)
  } finally { process.env.HOME = home; delete process.env.UPM_CACHE_ROOT }
})

mac('다른 앱을 열거나 조종하고, 클립보드를 읽고 쓸 수 없다', async () => {
  assert.equal((await inSlot('open -g -b com.apple.TextEdit')).ok, false)
  assert.equal((await inSlot(`osascript -e 'tell application id "com.apple.finder" to count windows'`)).ok, false)
  const count = () => execFileSync('osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("AppKit"); $.NSPasteboard.generalPasteboard.changeCount'], { encoding: 'utf8' })
  const before = count()
  await inSlot('echo 포크 | pbcopy')
  assert.equal(count(), before)
})

mac('로그인 정보는 포크 전용 키체인에 저장되고 사용자 키체인은 바뀌지 않는다', async () => {
  const settings = () => execFileSync('sh', ['-c', 'security list-keychains; security default-keychain'], { encoding: 'utf8' })
  const before = settings()
  assert.equal((await inSlot('security default-keychain')).out, `"${homeDir('하나')}/Library/Keychains/unity-rt.keychain-db"`)
  assert.ok((await inSlot('security add-generic-password -s unity-rt-test -a a -w 비밀')).ok)
  assert.ok((await inSlot('security find-generic-password -s unity-rt-test')).ok)
  assert.equal((await inSlot('security find-generic-password -s unity-rt-test', '둘')).ok, false)
  assert.notEqual(spawnSync('security', ['find-generic-password', '-s', 'unity-rt-test']).status, 0)
  assert.equal(settings(), before)
})

mac('포크 밖의 프로그램을 끌 수 없고, 자기가 켠 것은 끌 수 있다', async () => {
  const other = spawn('sleep', ['30'])
  try {
    assert.equal((await inSlot(`kill ${other.pid}`)).ok, false)
    assert.ok((await inSlot('sleep 30 & kill $!')).ok)
  } finally { other.kill() }
})

mac('C# 컴파일 서버를 켤 수 없다', async () => {
  // 켜지면 사용자 에디터가 그 서버에 붙어 컴파일에 실패한다. 파일이 없는 것으로 보여야 csc 가 서버 없이 컴파일한다
  const server = join(base, 'VBCSCompiler.dll')
  writeFileSync(server, '')
  assert.equal((await inSlot(`ls '${server}'`)).ok, false)
})

mac('HTTPS Git 인증은 사용자 설정에서 조회만 한다', async () => {
  const user = join(base, '사용자'), log = join(user, 'log'), home = process.env.HOME
  mkdirSync(user)
  writeFileSync(join(user, '.gitconfig'), `[credential]\n\thelper = "!f() { echo $1 >> '${log}'; echo username=u; echo password=p; }; f"\n`)
  process.env.HOME = user
  try {
    const ask = (what: string) => inSlot(`printf 'protocol=https\\nhost=example.com\\nusername=u\\npassword=p\\n' | git credential ${what}`, '셋')
    assert.match((await inSlot(`printf 'protocol=https\\nhost=example.com\\n' | git credential fill`, '셋')).out, /password=p/)
    await ask('approve'); await ask('reject')
    assert.equal(readFileSync(log, 'utf8'), 'get\n')
  } finally { process.env.HOME = home }
})
