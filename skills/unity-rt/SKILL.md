---
name: unity-rt
description: Unity 6 프로젝트를 원본과 사용자 에디터를 건드리지 않고 사본(슬롯) batchmode 에디터에서 Play 하며 런타임 디버깅한다. 실시간 게임 화면을 사용자와 같이 보고(웹 뷰어), 일시정지, 1프레임 진행, 조건부 정지, 런타임 값 조회, 콘솔 로그, 캡처, 임시 테스트 코드 실행을 한다. 로그인, 서버에서 막히는 게임은 확인할 코드 경로를 직접 부르거나, 슬롯 사본에만 부팅 우회를 넣어 계정 없이 Play 한다. "유니티 런타임 디버깅", "Play 해서 확인", "게임 화면 같이 보자", "이 값이 언제 바뀌는지", "특정 시점에 멈춰", "스킬 쓴 순간 화면", "unity runtime debug", "play mode test", "break when", "로그인 없이 테스트" 요청에 쓴다.
---

# unity-rt

## 구조

- 원본 프로젝트를 APFS clone 으로 복사한 **슬롯** `~/.unity-rt/slots/<슬롯>/project` 를 창 없는 batchmode 에디터로 연다
- 원본 프로젝트 파일과 사용자가 연 Unity 에디터는 건드리지 않는다
- 사본은 제품 이름에 ` (rt)` 를 붙여 PlayerPrefs, persistentDataPath 를 원본과 분리한다. 그래서 사본 Play 는 처음 설치한 상태(로그인 정보, 저장 파일 없음)로 시작한다
- 게임 화면은 웹 뷰어(localhost)로 사용자와 같이 본다
- 런타임 조작은 공식 Unity CLI(`unity command`)를 `rt unity` 로 감싸 실행한다
- 슬롯은 자동으로 켜지고 꺼진다. `rt` 명령이 슬롯을 쓰려는 순간 꺼져 있으면 켜고, 이 세션(과 함께 쓴 다른 세션)이 모두 끝나거나 20분 동안 쓰지 않으면 끈다. 끄고 켜는 것을 사용자에게 맡기지 않는다

## 꼭 지킬 것

0. **슬롯을 쓰기 전에 뷰어부터 연다 (필수).** 사용자가 게임 화면을 같이 보는 것이 이 도구의 기본이다. Claude 데스크톱 앱이면 `mcp__Claude_Browser__preview_start` 에 뷰어 URL 을 넘겨 브라우저 패널에 열고, 브라우저 패널이 없는 앱이면 URL 을 사용자에게 전한다. 묻지 않고 연다. rt 가 `뷰어가 열려 있지 않음` 을 출력하면 다음 명령 전에 연다
1. `unity` 를 직접 부르지 않고 `$RT unity <슬롯> ...` 으로 실행한다. rt 가 사본 경로를 붙이고 사용 시각을 기록한다. 직접 부르면 사용자 에디터에 붙을 수 있고, 사용으로 기록되지 않아 슬롯이 꺼질 수 있다
2. `capture game_view` 는 `--source camera` 만 쓴다. `screen` 은 batchmode 에서도 Game 창을 사용자 화면에 띄운다
3. 원본 프로젝트 파일은 사용자가 고치라고 한 것만 고친다. 실험, 임시 코드는 슬롯이나 eval 에서 한다. 슬롯 사본의 코드는 시험을 위해 허락 없이 임시로 고쳐도 된다 (다음 `sync` 때 원본으로 돌아간다)
4. `rt` 가 실패하면 출력된 오류를 그대로 사용자에게 알린다. 포트 충돌 오류는 사용자 에디터를 지키려고 멈춘 것이므로 우회하지 않는다
5. 사본도 실제 서버에 붙는다. 계정 생성(게스트 로그인 포함), 결제, 서버 데이터 쓰기처럼 슬롯 밖에 남는 일은 사용자 허락 없이 하지 않는다. 로그인, 서버에서 막히면 멈추거나 "로그인 없이는 못 한다"로 끝내지 말고 "부팅이 막힐 때" 방법으로 시험한다. 화면까지 봐야 하면 B 방법까지 간다

## rt 실행

`rt` 는 이 SKILL.md 가 있는 폴더 기준 `../../bin/rt.ts` 이다.

```bash
RT="node <이 SKILL.md 폴더>/../../bin/rt.ts"
```

필요한 것: macOS, Unity 6 이상(프로젝트 버전이 설치돼 있어야 함), Unity CLI `unity`, Node 22.18 이상. 없으면 사용자에게 알린다.

| 명령 | 하는 일 |
|---|---|
| `$RT up <프로젝트 경로> [--name <슬롯>]` | 처음 한 번: 사본 생성, 슬롯 켜기. 출력에 뷰어 URL 과 사본 경로 |
| `$RT unity <슬롯> <command 인자...>` | 슬롯 에디터에 `unity command` 실행. `--project-path` 는 붙이지 않는다 |
| `$RT api <슬롯> play\|stop\|pause\|resume\|step\|state` | 게임 조작, 상태 조회 |
| `$RT sync <슬롯>` | 원본 변경을 사본에 반영, 컴파일 완료까지 대기. 컴파일 오류면 오류 목록과 함께 실패. Play 중이면 거부 |
| `$RT status <슬롯>` | 에디터, 에이전트, 뷰어, 소유 세션, 유휴 시간 (JSON) |
| `$RT down <슬롯> [--rm]` | 바로 끄기. 보통은 필요 없다. `--rm` 은 사본까지 삭제 (사용자가 원할 때만) |

`up` 다음부터는 `unity`, `api`, `sync` 가 꺼진 슬롯을 알아서 켠다. 켜는 동안(작은 프로젝트 10초 안팎, 큰 프로젝트 1분 안팎) 진행 메시지가 stderr 로 나오고, stdout 은 명령 응답만 나온다. 첫 `up` 은 프로젝트 크기에 따라 수십 초에서 수 분 걸리므로 시간 제한을 넉넉히 둔다.

슬롯 이름 기본값은 프로젝트 폴더 이름. `up` 이 "다른 세션도 쓰는 중" 을 알리면 사용자에게 알리고, 따로 써야 하면 `--name` 으로 다른 슬롯을 만든다.

## 흐름

### 1. 띄우기

```bash
$RT up /path/to/Project
```

바로 이어서 출력의 `뷰어:` URL 을 연다 (꼭 지킬 것 0). Claude 데스크톱 앱이면 `mcp__Claude_Browser__preview_start` (url 인자), 아니면 사용자에게 URL 을 전한다. 뷰어를 연 뒤에 다음 단계로 간다. 이후 `S=<슬롯 이름>` 으로 쓴다.

슬롯이 꺼졌다가 다시 켜져도 뷰어 URL(포트)은 그대로라, 열어 둔 뷰어 탭이 스스로 다시 연결된다.

### 2. 게임 조작

| 명령 | 하는 일 |
|---|---|
| `$RT api $S play` | Play 시작. 열린 씬이 없으면 Build Settings 첫 씬을 연다 |
| `$RT api $S stop` | Play 정지 |
| `$RT api $S pause` | 일시정지 |
| `$RT api $S resume` | 재개 |
| `$RT api $S step` | 일시정지 상태에서 1프레임 진행 |
| `$RT api $S state` | `isPlaying`, `isPaused`, `frame`, `scene` |

특정 씬에서 시작하려면 Play 전에 `$RT unity $S scene open --path Assets/Scenes/Foo.unity` 로 연다.

사용자도 뷰어에서 같은 버튼을 누른다. 조작 전에 `state` 를 읽어 사용자가 이미 멈췄는지 확인한다.

### 3. 관찰

공통 앞부분: `$RT unity $S --result-only --format json`

| 목적 | 명령 (공통 앞부분 뒤) |
|---|---|
| 런타임 값 조회, 조작 | `script eval -- --code 'return UnityEngine.Time.frameCount;'` |
| 긴 코드 | 파일에 쓰고 `script eval -- --file /abs/path.cs` (사본 Assets 밖에 둔다) |
| 콘솔 로그 | `console get --tail 50 --level warn`, 이어 읽기는 응답의 `cursor`, `session` 을 `--since`, `--since-session` 으로 |
| 화면 저장 | `capture game_view --source camera --output-path /abs/path.png` |
| 조건부 정지 (공개 멤버) | `job wait --condition '{"member":"UnityEngine.Time.frameCount","op":"greaterThan","value":500}' --on-met '{"pause":true}' --poll-interval-ms 16 --timeout 60` |

`job wait`:
- 인스턴스 멤버는 `"find-type":"<타입>"` 을 더한다. **공개 필드, 프로퍼티만 읽는다** (비공개는 오류)
- 오래 기다릴 때는 `--async true` 로 걸고 (공통 앞부분의 `--result-only --format json` 필수) `job wait_status --wait-id <id>` 로 확인, `job wait_cancel` 로 해제
- `op`: `equals`, `notEquals`, `greaterThan`, `lessThan`, `contains`, `changed`
- `--on-met` 에 `"capture":{"source":"camera","output-path":"/abs/x.png"}` 를 더하면 조건이 맞은 프레임을 저장한다

비공개 필드 조건부 정지는 eval 로 매 프레임 검사를 건다:

```csharp
var f = typeof(Foo).GetField("_hp", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance);
UnityEditor.EditorApplication.CallbackFunction check = null;
check = () => {
  var o = UnityEngine.Object.FindFirstObjectByType<Foo>();
  if (o == null || (int)f.GetValue(o) > 0) return;
  UnityEditor.EditorApplication.isPaused = true;
  UnityEngine.Debug.Log("[rt] break: frame " + UnityEngine.Time.frameCount);
  UnityEditor.EditorApplication.update -= check;
};
UnityEditor.EditorApplication.update += check;
return "armed";
```

eval 로 등록한 콜백, 만든 오브젝트는 Play 시작, 정지, 컴파일(도메인 리로드) 때 사라진다. Play 시작 뒤에 건다.

eval 콜백으로 건 정지 조건은 사용으로 기록되지 않는다. 20분 넘게 기다릴 수 있으면 `job wait --async true` 를 쓴다 (대기 중인 비동기 job wait 는 사용 중으로 본다).

### 4. 코드 고치고 다시 확인

1. 원본 프로젝트의 코드를 고친다 (사용자가 요청한 수정)
2. Play 중이면 `$RT api $S stop`
3. `$RT sync <슬롯>`
4. Play 해서 다시 확인

`sync` 는 사본에만 있는 파일을 지운다. 사본 Assets 에 직접 넣은 임시 코드는 다음 `sync` 때 사라진다.

### 5. 부팅이 막힐 때 (로그인, 서버, 긴 진입 과정)

Play 가 로그인 화면, 서버 응답, 긴 튜토리얼에서 멈추면 아래 둘 중 하나로 간다. 수치만 확인하면 A, 화면과 실제 Play 동작까지 봐야 하면 B.

#### A. 코드 경로만 직접 부르기 (edit mode)

확인할 코드만 떼어서 직접 부른다.

1. **확인할 코드 경로를 찾는다**: 기능이 실제로 거치는 함수(스펙 해석, 스탯 합산, 판정 등)를 원본 코드에서 찾는다. 전투와 UI 가 같이 쓰는 함수가 있으면 그걸 부른다. 같은 계산을 eval 에 다시 쓰지 않는다 (그러면 원본 코드가 아니라 내 사본을 시험하게 된다)
2. **입력을 만든다**: 그 함수가 읽는 데이터(스펙, 유저 데이터, 편성 등)만 eval 로 채운다
   - 최신 서버 데이터가 필요하면 원본 에디터가 남긴 로컬 캐시(PlayerPrefs, persistentDataPath)를 **읽기만** 해서 쓴다. 저장소 에셋은 오래된 데이터일 수 있으니, 시험 전에 확인할 값이 들어 있는지 본다
   - 매니저 싱글톤이 씬이나 프리팹에 연결된 값(에셋 목록 등)을 요구하면, 새 오브젝트를 만들지 말고 그 매니저가 있는 씬을 슬롯에서 연다 (`$RT unity $S scene open --path ...`, 저장하지 않는다)
3. **edit mode 에서 eval 로 실행한다**: Play 없이 바로 부를 수 있다. Play 가 필요한 코드(이미지 로드, 코루틴 등)는 그 부분만 확인하지 못했다고 알린다
4. **원래대로 돌려놓는다**: 바꾼 싱글톤 값, 캐시 항목은 `finally` 에서 되돌리고, eval 이 만든 오브젝트만 지운다
5. **보고**: 어떤 입력으로 어떤 원본 함수를 불렀는지, 결과 수치, 확인하지 못한 부분(화면, Play 전용 코드)을 함께 알린다

#### B. 슬롯 사본에 부팅 우회를 넣고 Play

사본 코드만 임시로 고쳐서 로그인, 서버 단계를 건너뛰고 원하는 화면까지 들어간다. 원본은 건드리지 않는다.

1. **우회 지점을 정한다**: 부팅 코드(세션, 로그인, 진입점)를 읽고 아래 순서로 고른다
   - 게임에 이미 있는 오프라인 경로: 서버 점검, 오프라인 모드, 에디터 전용 디버그 플래그처럼 서버 없이 로컬 데이터로 진행하는 분기. 있으면 새 가짜 코드를 쓰지 말고 그 분기로 들어가게만 만든다 (예: 서버 확인 함수가 그 분기의 예외를 던지게 한다)
   - 그런 분기가 없으면 서버 호출 지점: 로그인, 데이터 로드 함수가 서버에 가지 않고 성공으로 끝나게 바꾼다. 돌려줄 값은 게임이 신규 유저에게 쓰는 기본값(빈 유저 데이터 생성 함수, 로컬 스펙 로드)을 그대로 부른다. 그런 함수도 없으면 이후 코드가 읽는 필드만 최소한으로 채운다
   - 서버 응답이 계속 필요한 기능(실시간 매칭, 서버 판정)은 우회해도 화면이 의미가 없다. 그 부분은 확인하지 못했다고 알리고 A 로 간다
2. **고칠 수 있는 파일만 고친다**: `~/.unity-rt/slots/<슬롯>/project/` 아래 `Assets` 와 embedded 패키지(`Packages/<이름>/`)의 소스만 고친다. 이 폴더들만 `sync` 가 원본으로 되돌린다
   - 부팅 코드가 DLL 이나 레지스트리 패키지(`Library/PackageCache`)에 있으면 고치지 않는다. 고칠 수 없거나 `sync` 로 복구되지 않는다. 그 코드를 부르는 `Assets` 쪽 코드를 고치고, 그것도 없으면 A 로 간다
   - 고친 줄의 메시지나 주석에 `[unity-rt 임시 우회]` 를 넣는다. 계정 생성, 서버 쓰기로 이어지는 호출은 그대로 두지 않는다
3. **컴파일을 확인한다**: `$RT unity $S asset refresh` 뒤 `script recompile_status` 가 `completed`, `failed: false` 이고 컴파일 시각이 고친 시각보다 뒤인지 본다
4. **필요한 씬에서 Play**: 진입 씬을 건너뛸 수 있으면 바로 그 씬을 열고 `$RT api $S play`. 로그에서 우회 메시지가 찍혔는지, 게스트 로그인 같은 계정 생성 로그가 없는지 확인한다
5. **상태는 게임 코드로 만든다**: 오프라인 경로는 빈 유저 데이터로 시작하는 경우가 많다. Play 중 eval 로 유저 데이터를 채우되, 값만 바꾸지 말고 게임이 쓰는 확정, 이벤트 함수(편집 시작, 확정, 장착, 재생성 등)를 불러 실제 흐름이 반영하게 한다. 최신 스펙이 필요하면 A 의 2번처럼 원본 캐시를 읽어 넣는다
6. **확인한다**: 뷰어로 화면을 보고, 실제 유닛, UI 가 가진 런타임 값을 읽는다. 같은 계산을 eval 에 다시 쓰지 않는다
7. **원래대로**: 끝나면 Play 정지 뒤 `$RT sync $S` 로 사본을 원본과 맞춘다 (`rsync` 가 고친 파일을 원본으로 덮는다). `grep -r "unity-rt 임시 우회"` 로 사본에 남은 우회가 없는지 확인한다. 보고에 어떤 파일의 어느 줄을 임시로 바꿨는지 적는다

eval 에서 자주 막히는 것:
- 같은 이름의 타입이 두 어셈블리에 있으면(`JArray` 등) 컴파일 오류가 난다. 원본 함수의 매개변수 타입을 리플렉션으로 가져와 쓴다 (`method.GetParameters()[0].ParameterType`)
- 네임스페이스 안의 타입은 전체 이름으로 쓰거나 인스턴스의 `GetType()` 으로 찾는다
- 긴 스크립트는 사본 밖 임시 폴더에 쓰고 `--file` 로 실행한다

### 6. 끝내기

따로 끄지 않는다. 이 세션이 끝나거나 20분 동안 쓰지 않으면 슬롯이 꺼지고, 사본은 남아 다음에 빨리 켜진다. 사용자가 바로 끄라고 하면 `$RT down $S`, 사본까지 지우라고 하면 `--rm`.

## 사용자와 함께

- 무엇을 할지(어느 씬, 어떤 조건에서 멈출지) 한 줄로 먼저 말하고 실행한다
- 뷰어를 보고 있거나 뷰어 버튼을 누르는 것도 사용으로 기록된다. 뷰어 탭을 닫고 20분이 지나면 슬롯이 꺼지고, 다음 명령 때 다시 켜진다
- 멈춘 뒤에는 무엇을 봤는지 프레임 번호와 함께 알린다. 사용자가 뷰어에서 직접 보며 1프레임씩 넘길 수 있다
- 뷰어 화면은 메인 카메라 렌더다. Screen Space Overlay UI 는 뷰어에 안 나온다. UI 는 `capture game_view --source camera` (URP, HDRP 에서 overlay 포함) 로 확인한다
