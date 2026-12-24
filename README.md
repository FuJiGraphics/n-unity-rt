<h1 align="center">unity-rt</h1>
<p align="center"><b>작업 중인 Unity 에디터는 그대로 두고, AI 가 뒤에서 게임을 여러 개 동시에 디버깅합니다</b></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Unity-6%20%EC%9D%B4%EC%83%81-black?logo=unity&logoColor=white" alt="Unity 6 이상">
  <img src="https://img.shields.io/badge/Claude%20Code%20%7C%20Codex-plugin-d97757" alt="Claude Code, Codex 플러그인">
  <img src="https://img.shields.io/badge/platform-macOS-lightgrey" alt="macOS">
</p>

<p align="center">
  <img src="docs/demo.gif" alt="사본 3개에서 상점, 치명타, 전투 끝을 동시에 디버깅하는 화면" width="800">
  <br><sub>사본 3개를 동시에 디버깅하는 화면입니다. 실제 속도이고, AI 가 생각하는 시간은 들어 있지 않습니다. 데모 게임에 일부러 넣은 버그를 찾습니다.</sub>
</p>

AI 에게 Unity 코드를 맡겨도 확인은 결국 에디터에서 해야 합니다. AI 가 내 에디터에서 컴파일하고 Play 하는 동안에는 내 작업이 멈추고, 한 번에 한 가지만 확인할 수 있습니다.

unity-rt 는 **프로젝트의 사본을 만들어 창 없이 뒤에서 실행합니다**. AI 는 그 사본에서 버그를 재현하고, 값을 읽고, 코드를 고쳐 다시 확인합니다. 그동안 나는 에디터에서 하던 작업을 계속합니다.

- **작업을 방해하지 않습니다.** 사본은 창도 소리도 없이 돌고, 원본 파일과 열어 둔 에디터를 건드리지 않습니다. 프로젝트에 설치하는 것도 없습니다.
- **여러 개를 동시에 확인합니다.** 사본마다 저장 파일과 로그인 정보가 따로라 서로 섞이지 않습니다.
- **빠릅니다.** 값 읽기 0.3초, 고친 코드를 반영하고 다시 Play 하기까지 5.4초입니다 ([측정 조건](#speed)).
- **정확한 순간을 잡습니다.** 조건이 참이 되는 바로 그 프레임에서 멈추고, 한 프레임씩 넘깁니다.

> **English**: A Claude Code and Codex plugin that lets AI debug your Unity 6 game in the background. It runs several headless copies of your project in parallel, so your open editor is never interrupted. macOS only for now, and help with a Windows port is welcome. Messages and docs are in Korean.

## 설치

AI 에게 이렇게 말하면 됩니다.

> https://github.com/FuJiGraphics/n-unity-rt 를 읽고 필요한 것을 확인한 뒤 설치해 줘

직접 설치하려면 터미널에서 실행합니다.

```bash
# Claude Code
claude plugin marketplace add FuJiGraphics/n-unity-rt
claude plugin install unity-rt@unity-rt

# Codex
codex plugin marketplace add FuJiGraphics/n-unity-rt
codex plugin add unity-rt@unity-rt
```

**필요한 것**: macOS, Unity 6 이상, [Unity CLI](https://docs.unity.com/en-us/unity-cli/use-unity-cli), Node.js 22.18 이상. Apple Silicon 과 Unity 6000.3, 6000.4, 6000.6 에서 시험했습니다.

## 이렇게 시키면 됩니다

Unity 프로젝트 폴더에서 새 세션을 열고 말합니다.

- "골드가 모자랄 때도 구매되는 버그를 재현하고 고쳐 줘"
- "난이도 3개를 동시에 돌려서 어디서 오류가 나는지 찾아 줘"
- "치명타가 터지는 순간에 멈춰서 피해량이 맞는지 봐 줘"
- "전투가 끝날 때까지 빨리 감아서 보상을 확인해 줘"

Claude 데스크톱 앱에서는 게임 화면이 대화 옆에 뜹니다. 사본마다 탭이 하나씩 열리고, AI 가 무엇을 확인하는지 아래에 쌓입니다. 터미널에서는 기본 브라우저에 열립니다.

<p align="center">
  <img src="docs/side-by-side.png" alt="왼쪽은 AI 와의 대화, 오른쪽은 치명타가 터진 프레임에서 멈춘 게임 화면. 위에 사본 3개의 탭이 있다" width="800">
  <br><sub>게임 화면은 실제 캡처이고, 대화 부분은 실제 결과를 옮겨 재현했습니다.</sub>
</p>

Claude Code 에서는 명령으로도 시작할 수 있습니다.

| 명령 | 하는 일 |
|---|---|
| `/unity-rt:play [확인할 내용]` | 게임을 켜서 화면을 같이 보며 확인 |
| `/unity-rt:close` | 켜 둔 게임을 지금 끄기 |
| `/unity-rt:clean` | 안 쓰는 사본을 모두 지우기 |

## 어떻게 동작하나요

```
원본 프로젝트 (내가 쓰는 에디터)
  ├─ 사본 1: 창 없는 Unity ─┐
  ├─ 사본 2: 창 없는 Unity ─┼─ AI 가 조작하고, 값을 읽고, 원하는 순간에 멈춤
  └─ 사본 3: 창 없는 Unity ─┘
```

1. macOS 의 파일 복제 기능(APFS clone)으로 사본을 만듭니다. 파일을 실제로 복사하지 않아 빠르고, 용량은 바뀐 만큼만 늘어납니다.
2. 사본마다 Unity 를 창 없이 실행합니다. macOS 샌드박스 안에서 돌기 때문에 원본에는 쓸 수 없습니다.
3. AI 가 사본의 게임을 조작하고 값을 읽습니다. 화면과 AI 가 하는 일은 브라우저에서 실시간으로 볼 수 있습니다.
4. 코드를 고치면 바뀐 파일만 사본에 반영하고 다시 Play 합니다.
5. 20분 동안 쓰지 않으면 게임을 끄고, 오래된 사본은 지웁니다.

## 다른 방법과 무엇이 다른가요

| | 확인하는 동안 내 에디터 | 동시에 확인 | 잘 맞는 일 |
|---|---|---|---|
| **unity-rt** | **계속 쓸 수 있음** | **사본 여러 개** | 실행 중인 게임의 버그 재현, 원인 찾기, 고친 뒤 확인 |
| 에디터에 연결하는 MCP | AI 가 컴파일하고 Play 하는 동안 같이 기다림 | 에디터마다 1개 | 장면, 프리팹, 에셋 편집 |
| 직접 Play | 확인하는 동안 사용 중 | 1개 | 조작감, 연출처럼 사람이 느껴야 하는 것 |

장면이나 프리팹을 편집하는 [Unity 공식 플러그인](https://docs.unity.com/en-us/ai/unity-plugin/claude-code) 같은 도구와 함께 써도 됩니다.

## 할 수 있는 것

| 기능 | 설명 |
|---|---|
| **값 확인** | 실행 중인 게임의 값을 C# 으로 읽고 바꿉니다. 로그와 새로 난 오류를 모아서 봅니다 |
| **조건에서 멈춤** | C# 식이 참이 되는 프레임에서 멈추고 한 프레임씩 넘깁니다 |
| **빨리 감기** | 한 프레임의 게임 시간은 그대로 두고 더 자주 실행하므로 물리와 판정이 보통 속도와 같습니다 |
| **조작** | 화면의 글자나 이름으로 버튼을 찾아 누릅니다. 끌기, 휠, 키보드, 마우스 이동도 됩니다. UGUI, UI Toolkit, Input System, 옛 Input Manager 를 지원합니다 |
| **같이 보기** | 브라우저에서 게임 화면을 보면서 직접 멈추거나 한 프레임씩 넘길 수 있습니다 |

<a name="speed"></a>
## 속도와 메모리

위 데모 게임으로 Apple M5 Pro, 메모리 24GB 에서 쟀습니다. 사본을 여는 시간 말고는 3개를 켜 둔 채 잰 값입니다.

| 하는 일 | 걸린 시간 |
|---|---|
| 값 읽기, 화면 저장 | 0.3초 |
| 버튼 누르기 | 0.5초 |
| 고친 코드를 반영하고 다시 Play | 5.4초 |
| 두 번째, 세 번째 사본 열기 | 27초, 28초 |
| 첫 사본 열기 | 52초 |

메모리는 사본 하나에 1.1~1.3GB 를 썼습니다. 프로젝트가 크면 더 쓰고, 처음 열 때 몇 분 걸릴 수 있습니다. 여유 메모리가 25% 아래로 내려가면 다 쓴 사본을 끄도록 안내합니다.

## 알아 둘 점

- **게임은 실제 서버에 접속합니다.** 사본마다 기기 ID 가 달라, 기기 ID 로 로그인하는 게임에서는 새 계정이 생길 수 있습니다. AI 는 결제나 다른 유저에게 보이는 일을 허락 없이 하지 않도록 지시받습니다.
- 두 손가락 터치와 게임패드 입력은 지원하지 않습니다.
- 사본에서 잰 프레임 시간은 실제 게임의 성능이 아닙니다.
- 서버 응답처럼 실제 시간을 쓰는 것은 빨리 감기로 빨라지지 않습니다.
- 프로젝트와 홈 폴더가 다른 디스크에 있으면 환경 변수 `UNITY_RT_HOME` 을 프로젝트와 같은 디스크의 폴더로 지정합니다.

<details><summary><b>실행하고 저장하는 것</b> (저장 위치, 쓰기 제한, 네트워크)</summary>

- **저장**: 사본, 사본별 저장 파일, 사본에서 고친 파일의 보관본을 `~/.unity-rt` 에 둡니다. 게임 설정(PlayerPrefs)은 `~/Library/Preferences` 에 이름 뒤에 `(unity-rt ...)` 를 붙여 따로 저장합니다.
- **쓰기 제한**: 사본의 Unity 는 사본 폴더, 사본 전용 홈, 임시 폴더, Unity 의 라이선스와 캐시 폴더에만 쓸 수 있습니다. 다른 앱 열기와 클립보드는 막혀 있습니다.
- **사용자 설정**: 비공개 패키지를 받을 수 있도록 Git, SSH, npm, Unity 패키지 관리자의 설정과 Git 로그인 정보를 읽기만 합니다.
- **네트워크**: 플러그인이 직접 외부로 보내는 데이터는 없습니다. 화면과 명령은 `127.0.0.1` 로만 주고받습니다. Unity 의 패키지 다운로드와 라이선스 확인, 게임 자신의 서버 통신은 그대로 일어납니다. AI 가 읽은 로그와 화면은 사용 중인 AI 앱으로 전달됩니다.
- **실행 파일**: 폴더를 빠르게 복제하는 프로그램과 사본의 기기 ID 를 나누는 라이브러리가 들어 있습니다. 소스는 `native/clone_tree.c`, `agent/device_id.c` 이고, 만드는 명령은 `package.json` 에 있습니다.
</details>

<details><summary><b>AI 없이 써 보기</b> (예제 프로젝트)</summary>

예제를 열려면 Unity 6000.3.15f1 이 필요합니다.

```bash
git clone https://github.com/FuJiGraphics/n-unity-rt
cd n-unity-rt
bin/unity-rt open samples/Spinner
bin/unity-rt play Spinner --until 'Time.time > 5' --speed 4 --pause
bin/unity-rt eval Spinner 'return Time.frameCount;'
bin/unity-rt screenshot Spinner spinner.png
bin/unity-rt close Spinner
```

`Spinner` 는 사본의 이름이고, `open` 이 출력하는 `슬롯:` 에서 볼 수 있습니다. 모든 명령은 `bin/unity-rt help` 로 볼 수 있습니다.
</details>

<details><summary><b>업데이트와 삭제</b></summary>

| | Claude Code | Codex |
|---|---|---|
| 업데이트 | `claude plugin marketplace update unity-rt` 실행 후 `claude plugin update unity-rt@unity-rt` | `codex plugin marketplace upgrade unity-rt` |
| 삭제 | `claude plugin uninstall unity-rt@unity-rt` | `codex plugin remove unity-rt@unity-rt` |

삭제하기 전에 `/unity-rt:clean` 을 실행하면 남은 사본도 지워집니다.
</details>

## 기여하기

버그와 제안은 [Issues](https://github.com/FuJiGraphics/n-unity-rt/issues) 에 남겨 주세요. Unity 버전과 `unity-rt` 가 출력한 메시지를 같이 적어 주시면 도움이 됩니다. 코드를 고쳤다면 `npm test` 를 통과한 뒤 Pull Request 를 보내 주세요. 설치할 npm 패키지는 없습니다.

**Windows 포팅을 도와주실 분을 찾습니다.** 시작하기 전에 Issues 에 알려 주세요. macOS 기능에 기대는 곳은 아래와 같습니다.

| 부분 | 지금 쓰는 macOS 기능 | 파일 |
|---|---|---|
| 사본 만들기, 바뀐 파일 반영 | APFS clone, `cp -c`, `rsync`, `find`, `chmod` | `native/clone_tree.c`, `src/slot.ts` |
| 쓰기 제한, 사본 전용 홈 | `sandbox-exec`, `~/Library`, 키체인 | `src/home.ts` |
| PlayerPrefs 분리 | `~/Library/Preferences` | `src/slot.ts` |
| 사본별 기기 ID | `device-id.dylib` | `agent/device_id.c`, `agent/DeviceId.cs` |
| 옛 Input Manager 의 키 입력 | dyld 와 에디터 실행 파일의 심볼 표로 C++ 함수 찾기 | `agent/GameInput.cs` |
| 프로세스, 포트, 메모리 조회 | `ps`, `lsof`, `sysctl` | `src/sys.ts` |

## 라이선스

[MIT](LICENSE). Unity Technologies 와 관계없는 개인 프로젝트입니다.
