<h1 align="center">unity-rt</h1>
<p align="center"><b>작업 중인 Unity 에디터를 방해하지 않고, AI가 백그라운드에서 게임을 병렬로 디버깅합니다</b></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Unity-6%2B-black?logo=unity&logoColor=white" alt="Unity 6+">
  <img src="https://img.shields.io/badge/Claude%20Code%20%7C%20Codex-plugin-d97757" alt="Claude Code, Codex 플러그인">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20(beta)-lightgrey" alt="macOS 지원, Windows 베타">
</p>

<p align="center"><b>기여자</b></p>

<table align="center">
  <tr>
    <td align="center">
      <a href="https://github.com/cookapps-jhhwang"><img src="https://avatars.githubusercontent.com/u/307880645?s=128&v=4" width="64" height="64" alt="황준혁 프로필 사진"><br><b>황준혁</b></a><br>
      <sub>Unity CLI 없이 실행, 프로젝트 프로필, 시작 훅, 치트 (<a href="https://github.com/FuJiGraphics/n-unity-rt/pull/1">#1</a>)</sub>
    </td>
  </tr>
</table>

<p align="center">
  <img src="docs/demo.gif" alt="Unity 인스턴스 3개에서 상점, 치명타, 전투 종료를 병렬로 디버깅하는 데모" width="800">
  <br><sub>Unity 인스턴스 3개를 병렬로 디버깅하는 데모 (실제 속도, AI 응답 시간 제외, 버그는 데모용으로 넣은 것)</sub>
</p>

AI에게 Unity 작업을 맡기면 테스트 단계에서 막힙니다. AI가 내 에디터에서 컴파일하고 Play Mode에 들어가면 그동안 나는 기다려야 하고, 테스트도 한 번에 하나씩만 돌릴 수 있습니다.

unity-rt는 **프로젝트 포크(로컬 복제본)를 headless Unity 인스턴스로 실행**합니다. AI가 백그라운드에서 버그를 재현하고, 코드를 수정하고, 다시 테스트하는 동안 나는 에디터에서 하던 작업을 계속하면 됩니다.

- **에디터 간섭 없음**: 열려 있는 에디터와 별개로 실행됩니다. 프로젝트에 패키지를 설치할 필요도 없습니다.
- **병렬 실행**: 인스턴스를 여러 개 띄워 서로 다른 케이스를 동시에 테스트합니다. 세이브 데이터와 PlayerPrefs는 인스턴스마다 분리됩니다.
- **빠른 피드백**: 런타임 값 조회는 0.3초, 코드 수정 후 재실행은 5.4초 걸립니다. ([측정 환경](#performance))
- **프레임 단위 디버깅**: 조건식이 `true`가 되는 프레임에서 일시정지하고, 한 프레임씩 진행합니다.

> **English**: A Claude Code and Codex plugin that lets AI debug your Unity 6 game in the background. It runs several headless copies of your project in parallel, so your open editor is never interrupted. Works on macOS, and Windows support is in beta. Messages and docs are in Korean.

## 설치

AI에게 맡기는 방법이 가장 간단합니다.

> https://github.com/FuJiGraphics/n-unity-rt 읽고 요구 사항 확인한 다음 설치해 줘

직접 설치하려면 터미널에서 다음 명령어를 실행하세요.

```bash
# Claude Code
claude plugin marketplace add FuJiGraphics/n-unity-rt
claude plugin install unity-rt@unity-rt

# Codex
codex plugin marketplace add FuJiGraphics/n-unity-rt
codex plugin add unity-rt@unity-rt
```

**요구 사항**

- macOS (Apple Silicon에서 테스트) 또는 Windows 10, 11 64비트 (베타, [Windows에서 다른 점](#windows))
- Unity 6 이상 (6000.3, 6000.4, 6000.6에서 테스트)
- Node.js 22.18 이상
- (선택) [Unity CLI](https://docs.unity.com/en-us/unity-cli/use-unity-cli): `unity-rt unity` 명령을 쓸 때만 필요합니다

## 사용법

Unity 프로젝트 폴더에서 새 세션을 열고 평소처럼 요청하면 됩니다.

- "골드가 부족해도 구매되는 버그 재현하고 수정해 줘"
- "난이도 3개 병렬로 돌려서 에러 나는 곳 찾아 줘"
- "치명타 터지는 프레임에서 멈추고 데미지 확인해 줘"
- "전투 끝까지 4배속으로 돌리고 보상 확인해 줘"

<p align="center">
  <img src="docs/side-by-side.png" alt="왼쪽에는 AI와의 대화창, 오른쪽에는 치명타 프레임에서 일시정지한 게임 화면" width="800">
  <br><sub>게임 화면은 실제 캡처, 대화창은 실제 디버깅 결과를 바탕으로 재현한 이미지</sub>
</p>

Claude 데스크톱 앱에서는 게임 화면이 대화창 옆에 열리고, 터미널에서는 기본 브라우저에 열립니다. AI가 실행한 작업은 화면 아래에 로그로 표시됩니다.

Claude Code에서는 슬래시 커맨드도 사용할 수 있습니다.

| 커맨드 | 설명 |
|---|---|
| `/unity-rt:play [테스트할 내용]` | 게임을 실행하고 테스트 |
| `/unity-rt:close` | 실행 중인 인스턴스 종료 |
| `/unity-rt:clean` | 사용하지 않는 프로젝트 포크 삭제 |

## 주요 기능

| 기능 | 설명 |
|---|---|
| **런타임 값 조회, 수정** | 실행 중인 게임에서 C# 코드를 실행합니다. 콘솔 로그와 에러도 확인할 수 있습니다 |
| **조건부 일시정지** | C# 조건식이 `true`가 되는 프레임에서 멈추고, 프레임 단위로 진행합니다 |
| **배속 실행** | `deltaTime`을 유지한 채 프레임을 더 자주 실행하므로, 물리와 판정이 1배속과 동일합니다 |
| **입력 시뮬레이션** | 텍스트나 오브젝트 이름으로 버튼을 찾아 클릭합니다. 드래그, 스크롤, 키보드, 마우스 이동도 지원합니다 |
| **실시간 뷰어** | 브라우저에서 게임 화면을 실시간으로 보면서 직접 일시정지하거나 프레임을 넘길 수 있습니다 |

입력은 UGUI, UI Toolkit, Input System, 레거시 Input Manager를 지원합니다.

## 동작 방식

```
원본 프로젝트 (작업 중인 에디터)
  ├─ 포크 1 → headless Unity ─┐
  ├─ 포크 2 → headless Unity ─┼─ AI: 입력, 값 조회, 일시정지, 재실행
  └─ 포크 3 → headless Unity ─┘
```

1. **복제**: 프로젝트 포크를 만듭니다. macOS에서는 APFS clone을 사용해 변경된 데이터만 용량을 차지합니다. Windows에서는 파일을 실제로 복사하므로 포크마다 프로젝트 크기만큼 용량을 씁니다.
2. **실행**: Unity를 전용 홈 디렉터리에서 batchmode로 실행합니다. macOS에서는 sandbox로 원본 프로젝트에 쓰지 못하게 막습니다.
3. **디버깅**: AI가 실행 중인 게임에 입력을 보내고, 런타임 값과 로그를 확인합니다.
4. **재실행**: 코드를 수정하면 변경된 파일만 동기화한 뒤, 다시 컴파일해서 실행합니다.
5. **정리**: 20분 동안 사용하지 않은 인스턴스는 자동으로 종료하고, 오래된 포크는 삭제합니다.

## 다른 방법과 비교

| | 테스트 중 내 에디터 | 병렬 실행 | 적합한 작업 |
|---|---|---|---|
| **unity-rt** | **계속 사용 가능** | **가능** | 런타임 버그 재현, 원인 분석, 수정 후 검증 |
| Unity MCP | AI가 점유 | 에디터당 1개 | 씬, 프리팹, 에셋 편집 |
| 직접 Play | 내가 테스트 | 1개 | 조작감, 연출 확인 |

씬이나 프리팹 편집이 필요하면 [Unity 공식 플러그인](https://docs.unity.com/en-us/ai/unity-plugin/claude-code)과 함께 사용하세요.

<a name="performance"></a>
## 성능

데모 게임을 Apple M5 Pro, 메모리 24GB 환경에서 측정했습니다. 인스턴스 시작을 제외한 항목은 3개를 실행한 상태에서 측정했습니다.

| 작업 | 소요 시간 |
|---|---|
| 런타임 값 조회, 스크린샷 | 0.3초 |
| 버튼 클릭 | 0.5초 |
| 코드 수정 후 재실행 (동기화, 컴파일, Play) | 5.4초 |
| 첫 인스턴스 시작 | 33~52초 |
| 추가 인스턴스 시작 | 27~28초 |

메모리는 인스턴스당 1.1~1.3GB를 사용했습니다. 프로젝트 규모에 따라 메모리 사용량이 늘고, 최초 실행에 몇 분이 걸릴 수 있습니다.

## 주의 사항

- **게임은 실제 서버에 접속합니다.** 인스턴스마다 device ID가 달라서, 게스트 로그인을 사용하는 게임은 새 계정이 생성될 수 있습니다. 결제처럼 실제 서비스에 영향을 주는 작업은 AI가 임의로 실행하지 않도록 지침에 명시되어 있습니다.
- 멀티터치와 게임패드 입력은 지원하지 않습니다.
- 에디터에서 실행하므로 프레임 타임이 실제 빌드와 다릅니다. 성능 측정용으로는 적합하지 않습니다.
- 서버 응답처럼 실제 시간에 의존하는 로직에는 배속이 적용되지 않습니다.
- macOS에서 프로젝트가 홈 디렉터리와 다른 볼륨에 있으면, 환경 변수 `UNITY_RT_HOME`에 프로젝트와 같은 볼륨의 경로를 지정하세요.

<a name="windows"></a>
### Windows에서 다른 점

Windows 지원은 베타입니다. 프로젝트 복제, 동기화, 프로세스 처리는 GitHub Actions의 Windows에서 자동으로 테스트합니다. 실제 PC에서는 [기여자](https://github.com/FuJiGraphics/n-unity-rt/pull/1)가 Windows 11, Unity 6000.3 환경에서 인스턴스 실행, Play, 버튼 클릭, 조건 대기, 런타임 값 조회, 로그, 스크린샷을 확인했습니다. 키보드 입력, 마우스 이동, 드래그, 스크롤과 다른 Unity 버전은 아직 확인하지 못했습니다. 문제가 있으면 [Issues](https://github.com/FuJiGraphics/n-unity-rt/issues)에 남겨 주세요.

| 항목 | 내용 |
|---|---|
| **디스크 용량** | 파일을 실제로 복사하므로 포크마다 프로젝트 크기만큼 용량을 쓰고, 처음 열 때 더 오래 걸립니다. 공간이 부족하면 복사하기 전에 알려 줍니다. Windows 11 24H2 이상에서 프로젝트와 `UNITY_RT_HOME`을 같은 [Dev Drive](https://learn.microsoft.com/windows/dev-drive/)에 두면 macOS처럼 변경된 데이터만 용량을 차지합니다 |
| **쓰기 권한** | 포크가 원본 프로젝트나 다른 폴더에 쓰는 것을 막지 않습니다. 절대 경로로 파일을 쓰는 에디터 스크립트가 있으면 주의하세요. 클립보드와 다른 앱 실행도 막지 않습니다 |
| **로그인 정보** | PlayerPrefs, 세이브 데이터, device ID는 분리되지만 Windows 자격 증명 관리자는 함께 사용합니다. Firebase Auth처럼 여기에 로그인 정보를 저장하는 SDK는 포크에서 로그아웃하면 내 에디터에서도 로그아웃될 수 있습니다 |
| **긴 경로** | 포크의 경로가 260자를 넘는 파일은 Unity가 읽지 못할 수 있습니다. 해당하는 파일이 있으면 열 때 알려 주며, `UNITY_RT_HOME`을 `C:\rt`처럼 짧은 경로로 지정하면 해결됩니다 |
| **ARM64 에디터** | device ID를 분리하지 못합니다. x64 에디터를 사용하세요 |

<details><summary><b>저장 위치, 권한, 네트워크</b></summary>

- **저장 위치**: 프로젝트 포크, 세이브 데이터, 포크에서 수정한 파일의 백업은 `~/.unity-rt`에 저장합니다. PlayerPrefs는 제품 이름 뒤에 `(unity-rt ...)`를 붙여 macOS는 `~/Library/Preferences`, Windows는 레지스트리에 따로 저장합니다. Windows의 세이브 데이터(`persistentDataPath`)도 같은 방식으로 `AppData\LocalLow`에 저장합니다.
- **쓰기 권한**: macOS에서는 포크, 인스턴스 전용 홈 디렉터리, 임시 디렉터리, Unity 라이선스와 캐시 경로에만 쓸 수 있습니다. 다른 앱 실행과 클립보드 접근은 차단합니다. Windows에서는 이 제한이 없습니다.
- **인증 정보**: private 패키지를 받을 수 있도록 Git, SSH, npm, UPM 설정과 Git credential을 읽기 전용으로 사용합니다.
- **네트워크**: 플러그인은 외부로 데이터를 전송하지 않으며, 뷰어와 CLI는 `127.0.0.1`로만 통신합니다. Unity의 패키지 다운로드와 라이선스 확인, 게임의 서버 통신은 그대로 발생합니다. AI가 읽은 로그와 스크린샷은 사용 중인 AI 서비스로 전송됩니다.
- **바이너리**: 프로젝트 복제용 `native/clone-tree`(macOS)와 device ID 분리용 `agent/device-id.dylib`, `agent/device-id.dll`이 포함되어 있습니다. 소스는 `native/clone_tree.c`, `agent/device_id.c`, 빌드 스크립트는 `package.json`에 있습니다. Windows에서는 `native/windows.cs`를 .NET Framework에 포함된 컴파일러로 빌드해 `~/.unity-rt/bin`에 저장합니다.
</details>

<details><summary><b>AI 없이 CLI로 사용하기</b></summary>

샘플 프로젝트를 실행하려면 Unity 6000.3.15f1이 필요합니다.

```bash
git clone https://github.com/FuJiGraphics/n-unity-rt
cd n-unity-rt
bin/unity-rt open samples/Spinner
bin/unity-rt play Spinner --until 'Time.time > 5' --speed 4 --pause
bin/unity-rt eval Spinner 'return Time.frameCount;'
bin/unity-rt screenshot Spinner spinner.png
bin/unity-rt close Spinner
```

`Spinner`는 인스턴스 이름이며, `open`을 실행하면 `슬롯:` 항목에 출력됩니다. 전체 명령어는 `bin/unity-rt help`로 확인하세요.
</details>

<details><summary><b>업데이트, 삭제</b></summary>

| | Claude Code | Codex |
|---|---|---|
| 업데이트 | `claude plugin marketplace update unity-rt`<br>`claude plugin update unity-rt@unity-rt` | `codex plugin marketplace upgrade unity-rt` |
| 삭제 | `claude plugin uninstall unity-rt@unity-rt` | `codex plugin remove unity-rt@unity-rt` |

삭제하기 전에 `/unity-rt:clean`을 실행하면 남아 있는 프로젝트 포크도 정리됩니다.
</details>

## 기여

이슈와 PR 모두 환영합니다.

- **버그 제보**: [Issues](https://github.com/FuJiGraphics/n-unity-rt/issues)에 Unity 버전과 `unity-rt` 출력 메시지를 함께 남겨 주세요.
- **PR**: 올리기 전에 `npm test`를 실행해 주세요. 별도로 설치할 npm 패키지는 없습니다.

## 라이선스

[MIT](LICENSE)

unity-rt는 개인 프로젝트이며 Unity Technologies와 관련이 없습니다.
