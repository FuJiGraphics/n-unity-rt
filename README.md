# unity-rt

AI 가 Unity 게임을 직접 켜고, 누르고, 멈춰 보면서 확인하게 해 주는 Claude Code, Codex 플러그인입니다.
게임은 프로젝트의 사본에서 창 없이 돌아가므로, 열어 둔 에디터에서 하던 작업을 그대로 계속할 수 있습니다.

![AI 가 상점에서 물약을 사고, 치명타가 터지는 프레임에서 멈춘 뒤, 전투를 끝까지 진행하는 화면](docs/demo.gif)

위 화면은 AI 가 실제로 조작한 것입니다. 상점에서 물약을 사고, 치명타가 터지는 프레임에서 멈춰 피해량을 확인한 뒤, 2배속으로 끝까지 진행합니다.

> **English**: A Claude Code and Codex plugin that lets AI play-test your Unity 6 game. It runs the game in an isolated headless copy, presses buttons, fast-forwards, pauses on the exact frame a condition becomes true, and reads runtime values, while you watch live in a browser. Your project and your open editor stay untouched. macOS only. Messages and docs are currently in Korean.

## 이렇게 시키면 됩니다

- "상점에서 물약을 사면 골드가 제대로 줄어드는지 눌러서 확인해 줘"
- "치명타가 터지는 순간에 멈춰서 피해량을 보여 줘"
- "전투가 끝날 때까지 빨리 감아서 보상이 맞는지 봐 줘"
- "방금 고친 코드로 다시 확인해 줘"
- "난이도 3개를 동시에 띄워서 각각 확인해 줘"

## 특징

| | |
|---|---|
| **원본은 그대로** | 프로젝트에 설치하는 것이 없고, 원본 파일과 열어 둔 에디터를 건드리지 않습니다. 저장 파일과 로그인 정보도 사본마다 따로입니다 |
| **플레이어처럼 조작** | 화면의 글자나 이름으로 버튼을 찾아 누릅니다. 끌기, 휠, 키보드, 마우스 이동도 됩니다. UGUI, UI Toolkit, Input System, 옛 Input Manager 를 지원합니다 |
| **원하는 프레임에서 멈춤** | C# 식이 참이 되는 바로 그 프레임에서 멈추고, 한 프레임씩 넘깁니다 |
| **빨리 감기** | 한 프레임의 게임 시간은 그대로 두고 더 자주 실행하므로 물리와 판정이 보통 속도와 같습니다 |
| **값 확인** | 실행 중인 게임의 값을 C# 으로 읽고, 로그와 새로 난 오류를 모아서 봅니다 |
| **여러 개 동시에** | 사본을 여러 개 띄워 서로 다른 상황을 한꺼번에 확인합니다 |
| **같이 보기** | 게임 화면과 AI 가 하는 일이 브라우저에 실시간으로 보입니다. 직접 멈추거나 한 프레임씩 넘길 수도 있습니다 |
| **자동 정리** | 20분 동안 쓰지 않으면 게임을 끄고, 오래된 사본은 지웁니다 |

## 필요한 것

- macOS (Apple Silicon 에서 시험했습니다)
- Unity 6 이상 (6000.3, 6000.4, 6000.6 에서 시험했습니다)
- [Unity CLI](https://docs.unity.com/en-us/unity-cli/use-unity-cli)
- Node.js 22.18 이상
- Claude Code 또는 Codex

## 설치

AI 에게 이렇게 말하면 됩니다.

> https://github.com/FuJiGraphics/n-unity-rt 를 읽고 필요한 것을 확인한 뒤 설치해 줘

직접 설치하려면 터미널에서 실행합니다.

**Claude Code**

```bash
claude plugin marketplace add FuJiGraphics/n-unity-rt
claude plugin install unity-rt@unity-rt
```

**Codex**

```bash
codex plugin marketplace add FuJiGraphics/n-unity-rt
codex plugin add unity-rt@unity-rt
```

설치한 뒤 Unity 프로젝트 폴더에서 새 세션을 열고 위의 예처럼 시킵니다. Claude Code 에서는 명령으로도 시작할 수 있습니다.

| 명령 | 하는 일 |
|---|---|
| `/unity-rt:play [확인할 내용]` | 게임을 켜서 화면을 같이 보며 확인 |
| `/unity-rt:close` | 켜 둔 게임을 지금 끄기 |
| `/unity-rt:clean` | 안 쓰는 사본을 모두 지우기 |

프로젝트를 처음 열 때는 크기에 따라 몇 분 걸릴 수 있습니다. 위 화면의 작은 데모는 처음에 44초, 사본을 하나 더 열 때 16초 걸렸습니다.

## AI 없이 써 보기

예제 프로젝트가 들어 있습니다. 예제를 열려면 Unity 6000.3.15f1 이 필요합니다.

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

## 알아 둘 점

- **게임은 실제 서버에 접속합니다.** 사본마다 기기 ID 가 달라, 기기 ID 로 로그인하는 게임에서는 새 계정이 생길 수 있습니다. AI 는 결제나 다른 유저에게 보이는 일을 허락 없이 하지 않도록 지시받습니다.
- 두 손가락 터치와 게임패드 입력은 지원하지 않습니다.
- 사본에서 잰 프레임 시간은 실제 게임의 성능이 아닙니다.
- 서버 응답처럼 실제 시간을 쓰는 것은 빨리 감기로 빨라지지 않습니다.
- 프로젝트와 홈 폴더가 다른 디스크에 있으면 환경 변수 `UNITY_RT_HOME` 을 프로젝트와 같은 디스크의 폴더로 지정합니다.

## 실행하고 저장하는 것

- **저장**: 사본, 사본별 저장 파일, 사본에서 고친 파일의 보관본을 `~/.unity-rt` 에 둡니다. 게임 설정(PlayerPrefs)은 `~/Library/Preferences` 에 이름 뒤에 `(unity-rt ...)` 를 붙여 따로 저장합니다.
- **쓰기 제한**: 사본의 Unity 는 macOS 샌드박스 안에서 실행합니다. 사본 폴더, 사본 전용 홈, 임시 폴더, Unity 의 라이선스와 캐시 폴더에만 쓸 수 있습니다. 다른 앱 열기와 클립보드는 막혀 있습니다.
- **사용자 설정**: 비공개 패키지를 받을 수 있도록 Git, SSH, npm, Unity 패키지 관리자의 설정과 Git 로그인 정보를 읽기만 합니다.
- **네트워크**: 플러그인이 직접 외부로 보내는 데이터는 없습니다. 화면과 명령은 `127.0.0.1` 로만 주고받습니다. Unity 의 패키지 다운로드와 라이선스 확인, 게임 자신의 서버 통신은 그대로 일어납니다. AI 가 읽은 로그와 화면은 사용 중인 AI 앱으로 전달됩니다.
- **실행 파일**: 폴더를 빠르게 복제하는 프로그램과 사본의 기기 ID 를 나누는 라이브러리가 들어 있습니다. 소스는 `native/clone_tree.c`, `agent/device_id.c` 이고, 만드는 명령은 `package.json` 에 있습니다.

## 업데이트와 삭제

| | Claude Code | Codex |
|---|---|---|
| 업데이트 | `claude plugin marketplace update unity-rt` 실행 후 `claude plugin update unity-rt@unity-rt` | `codex plugin marketplace upgrade unity-rt` |
| 삭제 | `claude plugin uninstall unity-rt@unity-rt` | `codex plugin remove unity-rt@unity-rt` |

삭제하기 전에 `/unity-rt:clean` 을 실행하면 남은 사본도 지워집니다.

## 문의와 개발

버그와 제안은 [Issues](https://github.com/FuJiGraphics/n-unity-rt/issues) 에 남겨 주세요. Unity 버전과 `unity-rt` 가 출력한 메시지를 같이 적어 주시면 도움이 됩니다.

시험은 저장소에서 `npm test` 로 실행합니다. 설치할 npm 패키지는 없습니다.

## 라이선스

[unity-rt 라이선스](LICENSE)를 따릅니다.

| 할 수 있는 것 | 허락이 필요한 것 |
|---|---|
| 무료 사용, 회사 업무와 상업적 이용 | 코드 수정, 일부를 떼어 다른 코드에 쓰기 |
| 저작자(FuJiGraphics)와 저장소 주소를 표기하고 그대로 재배포 | AI 모델의 학습에 쓰기 |

수정이나 학습에 쓰려면 [Issues](https://github.com/FuJiGraphics/n-unity-rt/issues) 에서 먼저 허락을 받아 주세요. AI 도구가 이 플러그인을 설치하고 사용하는 것은 학습에 해당하지 않습니다.

Unity Technologies 와 관계없는 개인 프로젝트입니다.
