---
name: unity-rt
description: Unity 6 프로젝트를 원본과 사용자 에디터를 건드리지 않고 사본(슬롯) batchmode 에디터에서 Play 하며 런타임 디버깅한다. 실시간 게임 화면을 사용자와 같이 보고(웹 뷰어), 일시정지, 1프레임 진행, 조건부 정지, 런타임 값 조회, 콘솔 로그, 캡처, 임시 테스트 코드 실행을 한다. "유니티 런타임 디버깅", "Play 해서 확인", "게임 화면 같이 보자", "이 값이 언제 바뀌는지", "특정 시점에 멈춰", "스킬 쓴 순간 화면", "unity runtime debug", "play mode test", "break when" 요청에 쓴다.
---

# unity-rt

## 구조

- 원본 프로젝트를 APFS clone 으로 복사한 **슬롯** `~/.unity-rt/slots/<슬롯>/project` 를 창 없는 batchmode 에디터로 연다
- 원본 프로젝트 파일과 사용자가 연 Unity 에디터는 건드리지 않는다
- 사본은 제품 이름에 ` (rt)` 를 붙여 PlayerPrefs, persistentDataPath 를 원본과 분리한다. 그래서 사본 Play 는 처음 설치한 상태(로그인 정보, 저장 파일 없음)로 시작한다
- 게임 화면은 웹 뷰어(localhost)로 사용자와 같이 본다
- 런타임 조작은 공식 Unity CLI(`unity command`)로 한다

## 꼭 지킬 것

1. 모든 `unity command` 에 `--project-path <사본 경로>` 를 붙인다. 빠뜨리면 사용자 에디터에 붙는다
2. `capture game_view` 는 `--source camera` 만 쓴다. `screen` 은 batchmode 에서도 Game 창을 사용자 화면에 띄운다
3. 원본 프로젝트 파일은 사용자가 고치라고 한 것만 고친다. 실험, 임시 코드는 슬롯이나 eval 에서 한다
4. `rt` 가 실패하면 출력된 오류를 그대로 사용자에게 알린다. 포트 충돌 오류는 사용자 에디터를 지키려고 멈춘 것이므로 우회하지 않는다

## rt 실행

`rt` 는 이 SKILL.md 가 있는 폴더 기준 `../../bin/rt.ts` 이다.

```bash
RT="node <이 SKILL.md 폴더>/../../bin/rt.ts"
```

필요한 것: macOS, Unity 6 이상(프로젝트 버전이 설치돼 있어야 함), Unity CLI `unity`, Node 22.18 이상. 없으면 사용자에게 알린다.

| 명령 | 하는 일 |
|---|---|
| `$RT up <프로젝트 경로> [--name <슬롯>]` | 사본 생성(처음만), 슬롯 에디터 실행, 에이전트 주입, 뷰어 실행. 출력에 뷰어 URL 과 사본 경로 |
| `$RT sync <슬롯>` | 원본 변경을 사본에 반영, 컴파일 완료까지 대기. 컴파일 오류면 오류 목록과 함께 실패. Play 중이면 거부 |
| `$RT status <슬롯>` | 에디터, 에이전트, 뷰어 상태와 경로 (JSON) |
| `$RT down <슬롯> [--rm]` | 슬롯 에디터와 뷰어 종료. `--rm` 은 사본까지 삭제 |

슬롯 이름 기본값은 프로젝트 폴더 이름. `up` 이 "이미 실행 중" 을 알리면 다른 세션이 같은 슬롯을 쓰고 있을 수 있다. 사용자에게 알리고, 따로 써야 하면 `--name` 으로 다른 슬롯을 만든다. 첫 `up` 은 프로젝트 크기에 따라 수십 초에서 수 분 걸리므로 시간 제한을 넉넉히 둔다.

## 흐름

### 1. 띄우기

```bash
$RT up /path/to/Project
```

출력의 `뷰어:` URL 을 사용자에게 보여 준다. Claude 데스크톱 앱이면 브라우저 패널에 연다. 이후 `P=<사본 경로>`, `V=<뷰어 URL>` 로 쓴다.

### 2. 게임 조작 (뷰어 API)

| 요청 | 하는 일 |
|---|---|
| `curl -s -X POST $V/api/play` | Play 시작. 열린 씬이 없으면 Build Settings 첫 씬을 연다 |
| `curl -s -X POST $V/api/stop` | Play 정지 |
| `curl -s -X POST $V/api/pause` | 일시정지 |
| `curl -s -X POST $V/api/resume` | 재개 |
| `curl -s -X POST $V/api/step` | 일시정지 상태에서 1프레임 진행 |
| `curl -s $V/api/state` | `isPlaying`, `isPaused`, `frame`, `scene` |

특정 씬에서 시작하려면 Play 전에 `unity --no-banner command --project-path "$P" scene open --path Assets/Scenes/Foo.unity` 로 연다.

사용자도 뷰어에서 같은 버튼을 누른다. 조작 전에 `state` 를 읽어 사용자가 이미 멈췄는지 확인한다.

### 3. 관찰

공통 앞부분: `unity --no-banner command --project-path "$P" --result-only --format json`

| 목적 | 명령 (공통 앞부분 뒤) |
|---|---|
| 런타임 값 조회, 조작 | `script eval -- --code 'return UnityEngine.Time.frameCount;'` |
| 긴 코드 | 파일에 쓰고 `script eval -- --file /abs/path.cs` (사본 Assets 밖에 둔다) |
| 콘솔 로그 | `console get --tail 50 --level warn`, 이어 읽기는 응답의 `cursor`, `session` 을 `--since`, `--since-session` 으로 |
| 화면 저장 | `capture game_view --source camera --output-path /abs/path.png` |
| 조건부 정지 (공개 멤버) | `job wait --condition '{"member":"UnityEngine.Time.frameCount","op":"greaterThan","value":500}' --on-met '{"pause":true}' --poll-interval-ms 16 --timeout 60` |

`job wait`:
- 인스턴스 멤버는 `"find-type":"<타입>"` 을 더한다. **공개 필드, 프로퍼티만 읽는다** (비공개는 오류)
- 오래 기다릴 때는 `--async true` 로 걸고 `job wait_status --wait-id <id>` 로 확인, `job wait_cancel` 로 해제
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

### 4. 코드 고치고 다시 확인

1. 원본 프로젝트의 코드를 고친다 (사용자가 요청한 수정)
2. Play 중이면 `curl -s -X POST $V/api/stop`
3. `$RT sync <슬롯>`
4. Play 해서 다시 확인

`sync` 는 사본에만 있는 파일을 지운다. 사본 Assets 에 직접 넣은 임시 코드는 다음 `sync` 때 사라진다.

### 5. 끝내기

`$RT down <슬롯>`. 사본은 남아 다음 `up` 이 빠르다. 사용자가 원하면 `--rm`.

## 사용자와 함께

- 무엇을 할지(어느 씬, 어떤 조건에서 멈출지) 한 줄로 먼저 말하고 실행한다
- 멈춘 뒤에는 무엇을 봤는지 프레임 번호와 함께 알린다. 사용자가 뷰어에서 직접 보며 1프레임씩 넘길 수 있다
- 뷰어 화면은 메인 카메라 렌더다. Screen Space Overlay UI 는 뷰어에 안 나온다. UI 는 `capture game_view --source camera` (URP, HDRP 에서 overlay 포함) 로 확인한다
