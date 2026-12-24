# 누르기, 마우스, 키, 배속

## 누를 것 찾기

- `ui` 가 찾는 것: UGUI, UI Toolkit, `OnMouseDown` 이나 포인터 이벤트를 받는 물체. 위에서 아래, 왼쪽에서 오른쪽 순서다
- `ui` 가 못 찾는 것: `OnGUI` 로 그린 것, 입력을 직접 읽는 코드(`Input.GetMouseButton`, `Mouse.current`, 직접 만든 레이캐스트), World Space 나 RenderTexture 에 그린 UI Toolkit. `screenshot` 으로 화면을 보고 좌표로 누른다. 누르기 자체는 이런 것에도 들어간다
- 누른 곳을 직접 계산하는 게임의 물체: `tap <오브젝트 이름> --timeout 0.1` 이 실패하면서 화면 위치를 알려 준다. 그 좌표로 누른다
- 글자와 이름은 대소문자, 띄어쓰기 수, 서식 태그를 무시하고 전체가 같아야 한다. 여러 개가 맞으면 누르지 않고 후보와 좌표를 알려 준다. 목록의 칸처럼 이름이 같은 것은 좌표로 누른다
- `3,500` 처럼 좌표로도 읽히는 것은, 그 글자가 지금 화면에 있으면 글자로 본다
- `잘려서 안 보임: X 밖` 은 목록을 넘겨야 나온다. `drag` 로 목록을 넘긴 뒤 누른다
- `가려짐: X` 는 X 가 위를 덮고 있다는 뜻이다. 이것과 `Raycast Target 이 켜진 그림이 없음`, `Blocks Raycasts 가 꺼짐`, `켜진 GraphicRaycaster 가 없음`, `PhysicsRaycaster 가 없음` 은 실제 기기에서도 눌리지 않는 상태다. 눌려야 하는 버튼이면 게임 버그일 수 있다
- `tap` 의 출력은 누른 자리에 있던 것이다. 눌러서 무엇이 바뀌었는지는 `--until` 이나 다음 `tap` 으로 확인한다

## 누른 결과 기다리기

- `--until` 의 식은 누르기 전에 등록하므로, 누르자마자 지나가는 순간도 잡는다. `tap` 을 끝낸 뒤 `wait` 를 하면 그사이에 지나갈 수 있다
- 누르기 전부터 참인 식이면 누르지 않고 실패한다. 눌러야만 참이 되는 식을 쓴다 (`Popup.IsOpen`, `Player.Gold < 100`)
- 여러 개를 누르다가 도중에 참이 되면 나머지는 누르지 않는다. 출력의 `누름` 줄로 어디까지 눌렀는지 본다

## 여러 가지 누르기

- 길게 누르기: `tap 공격 --hold 2`. 실제 시간이라 배속 중이면 게임 시간으로는 더 길다
- 목록 넘기기: `drag 540,1400 540,600`. 누른 것이 도착한 자리에서 멈춘 뒤에 떼므로 더 미끄러지지 않는다. PC 게임이면 `scroll 540,900 -5` 도 된다
- 칸에 놓기: `drag <아이템> <칸>`. `ui` 는 누를 수 있는 것만 보여 주지만, `drag`, `scroll`, `move`, `--right` 는 목록, 놓는 칸, 툴팁처럼 누르지 못하는 것도 이름으로 찾는다
- 조이스틱: `drag <조이스틱> 300,1200 --hold 3`. 0.3초 안에 옮기고 남은 시간은 누른 채 있는다
- 시점 돌리기: `move 960,540 1260,540`. 움직인 거리가 `Mouse X`, `Mouse Y` 축과 `<Pointer>/delta` 에 들어간다. 버튼을 누르고 돌리는 게임은 `drag` 를 쓰고, 오른쪽 버튼이면 `--right` 를 붙인다
- 커서를 잠갔을 때만 시점을 돌리거나 입력을 받는 게임: 창이 없는 에디터에서는 `Cursor.lockState` 에 `Locked` 를 넣어도 `None` 으로 남는다. 포크에서 그 조건을 빼고 확인한다
- 조준, 툴팁: `move <대상>`. 마우스는 다음 입력까지 그 자리에 있다
- 오른쪽 버튼: `tap 960,540 --right`. `OnMouseDown` 은 왼쪽 버튼에만 온다. 휠: `scroll 960,540 3` 은 위로 세 칸이고, 한 프레임에 한 칸씩 굴린다
- `move`, `scroll`, `--right` 는 `OnGUI` 의 `Event.current` 에 들어가지 않는다
- 두 손가락과 게임패드는 없다. 그 입력으로 바뀌는 값을 `eval` 로 바꾸거나 부르는 함수를 부른다
- 화면 크기가 바뀌면 좌표도 바뀐다. `size` 로 바꾼 뒤에는 `ui` 나 `screenshot` 을 다시 본다

## 키

- 이름은 `KeyCode` 와 Input System 의 `Key` 둘 다 된다: `Space`, `Enter`, `Escape`, `W`, `1`, `F1`, `UpArrow`, `LeftShift+W`. 한쪽에만 있는 이름(`Plus`, `JoystickButton0` 등)은 그쪽에만 들어간다
- `Input.GetKey`, `Input.GetAxis`, `Keyboard.current`, Input Action 에 들어간다. `OnGUI` 의 `Event.current` 와 UI Toolkit 의 `KeyDownEvent` 에는 들어가지 않는다
- `eval`, `wait`, `--until` 의 식에서 입력을 직접 읽으면(`Input.GetKeyDown`, `Mouse.current`, `Keyboard.current`) 누르는 중에도 거짓이다. 눌렸는지는 게임이 바뀐 결과로 확인한다
- 글자 입력칸은 `eval` 로 넣는다: `GameObject.Find("InputName").GetComponent<TMPro.TMP_InputField>().text = "abc"`

## 터치만 읽는 게임

Input System 의 `Touchscreen.current`, `EnhancedTouch` 만 읽는 게임에는 마우스가 터치로 바뀌게 켠 뒤 누른다. 게임을 시작할 때마다 다시 켠다.

```bash
unity-rt eval 'UnityEngine.InputSystem.EnhancedTouch.TouchSimulation.Enable(); return 0;'
```

옛 Input Manager 의 `Input.touches` 에는 그냥 들어간다.

## 배속

- `speed`, `--speed` 는 `timeScale` 을 바꾸지 않는다. 한 프레임에 지나는 시간을 고정하고 프레임을 더 자주 돌린다. 게임이 스스로 `timeScale` 로 배속해도 같이 쓸 수 있다
- `max` 로 얼마나 빨라지는지는 게임에 따라 다르다. 게임이 무거우면 정한 배수보다 느릴 수 있다
- `--speed` 는 기다리는 동안만 쓰고, 끝나면 `speed` 로 정한 배속으로 돌아온다. 게임을 정지하면 보통 속도가 된다
- 서버 응답을 기다리는 동안에도 게임 시간은 빨리 간다. 접속 제한 시간을 게임 시간으로 재는 코드는 배속 중에 실패할 수 있으므로, 로그인과 서버 통신은 보통 속도로 한다
