// 파일 반영 출력 해석, 최근 작업 묶기, 슬롯 이름 검사
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isNewer, removePath, WINDOWS } from '../src/files.ts'
import { type Entry, summarize } from '../src/recent.ts'
import { checkName, parseRsync } from '../src/slot.ts'
import { run } from '../src/sys.ts'
import { splitFrames } from '../src/view.ts'
import { parseNetstat } from '../src/windows.ts'

const mac = { skip: WINDOWS && 'macOS 전용' }

test('rsync 출력에서 바뀐 파일, 권한만 바뀐 파일, 지운 파일을 뽑는다', () => {
  const text = ['>f.st.... Scripts/A.cs', '>f+++++++ 한글 폴더/새 파일.cs', '.d..t.... Scripts/', '.f...p.... Scripts/B.cs', '.f..t.... Scripts/C.cs', 'cd+++++++ New/', '*deleting Old.cs', '*deleting OldDir/', 'cannot delete non-empty directory: X', ''].join('\n')
  assert.deepEqual(parseRsync(text), [
    { path: 'Scripts/A.cs', kind: 'copy' }, { path: '한글 폴더/새 파일.cs', kind: 'copy' }, { path: 'Scripts/B.cs', kind: 'copy' }, { path: 'Old.cs', kind: 'delete' }])
})

test('자모가 분리된 한글 이름은 입력한 이름과 같게 본다', () => {
  assert.equal(checkName('스피너'.normalize('NFD')), '스피너'.normalize('NFC'))
})

test('macOS 기본 rsync 로 한글 파일 이름을 그대로 얻는다', mac, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'unity-rt-test-'))
  mkdirSync(join(dir, '원본/스크립트'), { recursive: true })
  mkdirSync(join(dir, '사본'))
  writeFileSync(join(dir, '원본/스크립트/플레이어 [1].cs'), '')
  const r = await run('rsync', ['-rlpt', '-8', '--itemize-changes', `${dir}/원본/`, `${dir}/사본/`])
  removePath(dir)
  assert.deepEqual(parseRsync(r.stdout), [{ path: '스크립트/플레이어 [1].cs', kind: 'copy' }])
})

test('PATH 앞에 다른 rsync 와 cp 가 있어도 macOS 의 것을 쓴다', mac, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'unity-rt-test-'))
  for (const d of ['bin', 'a', 'b']) mkdirSync(join(dir, d))
  for (const c of ['rsync', 'cp']) writeFileSync(join(dir, 'bin', c), '#!/bin/sh\nexit 9\n', { mode: 0o755 })
  writeFileSync(join(dir, 'a/x.cs'), '')
  const code = `import { run } from ${JSON.stringify(join(import.meta.dirname, '../src/sys.ts'))}
    const [d] = process.argv.slice(1)
    const r = [await run('rsync', ['-r', d + '/a/', d + '/b/']), await run('cp', ['-c', d + '/a/x.cs', d + '/b/y.cs'])]
    console.log(r.map(x => x.code + x.stderr).join())`
  const r = await run(process.execPath, ['--input-type=module', '-e', code, dir], { env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` } })
  removePath(dir)
  assert.equal(r.stdout, '0,0\n', r.stderr)
})

test('지원하지 않는 Node 버전이면 실행하지 않고 알린다', mac, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'unity-rt-test-'))
  const start = (version: string) => {
    writeFileSync(join(dir, 'node'), `#!/bin/sh\n[ "$1" = --version ] && { echo ${version}; exit; }\necho "실행함 $2 $3"\n`, { mode: 0o755 })
    return run(join(import.meta.dirname, '../bin/unity-rt'), ['tap', '구매 확인'], { env: { ...process.env, PATH: `${dir}:/usr/bin:/bin` } })
  }
  for (const v of ['v18.20.4', 'v22.9.0', 'v22.17.1']) assert.match((await start(v)).stderr, /22\.18 이상이 필요/, v)
  for (const v of ['v22.18.0', 'v23.0.0', 'v26.3.0']) assert.equal((await start(v)).stdout, '실행함 tap 구매 확인\n', v)
  removePath(dir)
})

test('Windows 의 netstat 출력에서 언어와 관계없이 LISTEN 포트만 뽑는다', () => {
  const text = ['', '활성 연결', '', '  프로토콜  로컬 주소              외부 주소              상태            PID',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1236', '  TCP    127.0.0.1:7800         0.0.0.0:0              대기            42',
    '  TCP    127.0.0.1:7800         127.0.0.1:50123        ESTABLISHED     42', '  TCP    [::]:445               [::]:0                 ABHÖREN         4',
    '  TCP    [::1]:7801             [::]:0                 LISTENING       43', '  UDP    0.0.0.0:123            *:*                                    99', ''].join('\r\n')
  assert.deepEqual(parseNetstat(text), [{ pid: 1236, addr: '*', port: 135 }, { pid: 42, addr: '127.0.0.1', port: 7800 }, { pid: 4, addr: '*', port: 445 }, { pid: 43, addr: '[::1]', port: 7801 }])
})

test('이어진 같은 작업은 횟수로 묶고 실패는 따로 둔다', () => {
  const e = (text: string, at: number, failed = false): Entry => ({ id: `${at}`, at, end: at, who: 'ai', kind: 'other', text, pid: 0, failed })
  const r = summarize([e('A', 1), e('B', 2), e('B', 3), e('B', 4, true)], new Set(), 10)
  assert.deepEqual(r.map(x => [x.text, x.count, x.failed]), [['B', 1, true], ['B', 2, false], ['A', 1, false]])
})

test('상위 폴더를 가리키는 슬롯 이름을 막는다', () => {
  for (const bad of ['', '.', '..', '../a', 'a/b', '.hidden']) assert.throws(() => checkName(bad))
  for (const bad of ['a:b', 'a?', 'NUL', 'con.txt', '끝 점.', '끝 공백 ']) WINDOWS ? assert.throws(() => checkName(bad), bad) : assert.equal(checkName(bad), bad.normalize('NFC'))
  for (const good of ['Spinner', '한글 이름', 'a-2', 'v6000.6.4']) assert.equal(checkName(good), good)
})

test('버전 비교는 숫자로 한다', () => {
  assert.ok(isNewer('0.10.0', '0.9.9'))
  assert.ok(!isNewer('0.2.0', '0.2.0'))
})

test('스트림이 아무 데서 잘려 와도 JPEG 를 온전하게 꺼낸다', () => {
  const frame = (body: string) => Buffer.from(`--rtframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${body.length}\r\n\r\n${body}\r\n`)
  const all = Buffer.concat([frame('a\r\n\r\nb'), frame(''), frame('ccc')])
  for (let cut = 0; cut <= all.length; cut++) {
    const first = splitFrames(all.subarray(0, cut)), second = splitFrames(Buffer.concat([first.rest, all.subarray(cut)]))
    assert.deepEqual([...first.frames, ...second.frames].map(String), ['a\r\n\r\nb', '', 'ccc'])
    assert.equal(second.rest.length, 0)
  }
})
