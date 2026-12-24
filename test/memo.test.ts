// 제목 메모가 포크를 지운 뒤에도 남고 다른 프로젝트와 섞이지 않는지
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'unity-rt-memo-'))
process.env.UNITY_RT_HOME = home
const { removePath } = await import('../src/files.ts')
const { allMemos, readMemo, writeMemo } = await import('../src/memo.ts')
after(() => removePath(home))

const slotOf = (name: string, product: string, source = `/${product}`) => ({ name, product, source })
const text = (name: string, product: string) => readMemo(slotOf(name, product))?.text

test('메모는 포크마다 하나이고, 새로 쓰면 바뀌고 빈 글이면 지워진다', () => {
  const slot = slotOf('게임', '가')
  assert.equal(readMemo(slot), undefined)
  writeMemo(slot, '')
  writeMemo(slot, '  개발 서버\n게스트   "123" ')
  assert.equal(text('게임', '가'), '개발 서버 게스트 "123"')
  writeMemo(slot, '로컬 계정')
  assert.equal(text('게임', '가'), '로컬 계정')
  writeMemo(slot, ' ')
  assert.equal(readMemo(slot), undefined)
  assert.deepEqual(allMemos(), [])
})

test('이름이 같은 다른 프로젝트의 메모와 섞이지 않는다', async () => {
  writeMemo(slotOf('게임', '가'), '첫 메모')
  await new Promise(r => setTimeout(r, 5))
  writeMemo(slotOf('게임', '나'), '둘째 메모')
  assert.deepEqual([text('게임', '가'), text('게임', '나'), text('게임', '다')], ['첫 메모', '둘째 메모', undefined])
  assert.deepEqual(allMemos().map(m => [m.name, m.text, m.source]), [['게임', '둘째 메모', '/나'], ['게임', '첫 메모', '/가']])
  writeMemo(slotOf('게임', '나'), '')
  assert.equal(text('게임', '가'), '첫 메모')
})

test('같은 프로젝트를 다른 폴더(worktree)에서 열면 메모가 이어진다', () => {
  writeMemo(slotOf('게임-2', '가', '/작업 1'), '시험용 계정')
  assert.equal(readMemo(slotOf('게임-2', '가', '/작업 2'))?.text, '시험용 계정')
})
