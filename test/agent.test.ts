// 에이전트를 만드는 데 쓰는 것: 커밋한 기기 ID 라이브러리, Unity 설치에 든 C# 컴파일러
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { removePath, WINDOWS } from '../src/files.ts'
import { compilerPaths } from '../src/unity.ts'

const agent = join(import.meta.dirname, '../agent')
const tmp = mkdtempSync(join(tmpdir(), 'rt-unity-'))
after(() => removePath(tmp))

// 소스만 고치고 다시 만들지 않으면 포크에는 이전 동작이 들어간다
test('기기 ID 라이브러리는 지금 소스로 만든 것이다 (아니면 npm run build:device-id)', () => {
  const hash = createHash('sha256').update(readFileSync(join(agent, 'device_id.c'))).digest('hex')
  for (const f of ['device-id.dylib', 'device-id.dll']) assert.ok(readFileSync(join(agent, f)).includes(`source:${hash}`), f)
})

test('C# 컴파일러를 Unity 버전마다 다른 자리에서 찾는다', () => {
  const layouts = WINDOWS ? {
    '6000.0 ~ 6000.4': { scripting: 'Data', dotnet: 'NetCoreRuntime/dotnet.exe', csc: 'DotNetSdkRoslyn/csc.dll' },
    '6000.6': { scripting: 'Data', dotnet: 'DotNetSdk/dotnet.exe', csc: 'DotNetSdk/sdk/8.0.318/Roslyn/bincore/csc.dll' },
  } : {
    '6000.0 ~ 6000.2': { scripting: 'Contents', dotnet: 'NetCoreRuntime/dotnet', csc: 'DotNetSdkRoslyn/csc.dll' },
    '6000.3 ~ 6000.4': { scripting: 'Contents/Resources/Scripting', dotnet: 'NetCoreRuntime/dotnet', csc: 'DotNetSdkRoslyn/csc.dll' },
    '6000.6': { scripting: 'Contents/Resources/Scripting', dotnet: 'DotNetSdk/dotnet', csc: 'DotNetSdk/sdk/8.0.318/Roslyn/bincore/csc.dll' },
  }
  for (const [version, { scripting, dotnet, csc }] of Object.entries(layouts)) {
    const app = join(tmp, version, 'Unity.app'), root = join(app, scripting)
    // 어느 버전에나 있는 폴더
    mkdirSync(join(app, WINDOWS ? 'Data' : 'Contents', 'Resources'), { recursive: true })
    for (const f of [dotnet, csc]) {
      mkdirSync(dirname(join(root, f)), { recursive: true })
      writeFileSync(join(root, f), '')
    }
    assert.deepEqual(compilerPaths(app), { scripting: root, dotnet: join(root, dotnet), csc: join(root, csc) }, version)
  }
  assert.throws(() => compilerPaths(join(tmp, '없는 앱')), /C# 컴파일러를 찾지 못함/)
})
