# eval, wait 요령

- 한 문장이면 `return 식;`, 여러 문장이면 파일에 쓰고 `--file` 로 실행한다. 파일은 사본 `Assets` 밖에 둔다
- 식 안의 큰따옴표 때문에 셸에서는 작은따옴표로 감싼다: `unity-rt eval 'return GameObject.Find("Player").transform.position.x;'`
- Windows 에서는 Git Bash 로 실행하면 위와 같다. PowerShell 은 작은따옴표로 감싸도 큰따옴표를 빼고 넘기므로 `eval` 은 `--file` 로 실행하고, `wait`, `--until` 의 식에서는 큰따옴표를 `\"` 로 쓴다. 공백이 없는 식에 `<`, `>`, `&`, `|` 가 있으면 공백을 하나 넣는다
- `Vector3` 같은 값은 필드가 많아 길게 나온다. 필요한 값만 익명 객체로 돌려준다: `return new { hp = p.Hp, x = p.transform.position.x };`
- 같은 이름의 타입이 두 어셈블리에 있으면(`JArray` 등) 컴파일 오류가 난다. 원본 함수의 매개변수 타입을 리플렉션으로 가져와 쓴다 (`method.GetParameters()[0].ParameterType`)
- eval 로 등록한 콜백, 만든 오브젝트는 게임 시작, 컴파일 때 사라진다. 게임을 시작한 뒤에 넣는다
- 여러 번 부를 도우미가 필요하면 사본 `Assets` 에 스크립트를 만들고 `unity-rt sync --keep` 으로 컴파일한다

## 비공개 멤버

`wait` 의 식 하나에 리플렉션을 쓴다. 없을 수 있는 오브젝트는 `is` 로 거른다. 검사 중 예외가 나면 실패로 끝난다.

```bash
unity-rt wait 'Object.FindFirstObjectByType<Player>() is Player p && (int)typeof(Player).GetField("_hp", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance).GetValue(p) <= 0' --pause --timeout 120
```

## 값이 언제 바뀌는지

이전 값을 기억하려면 `wait` 대신 eval 로 콜백을 건다. 멈춘 뒤 `unity-rt logs --grep '\[rt\]'` 로 본다.

```csharp
var before = Player.Instance.Hp;
UnityEditor.EditorApplication.CallbackFunction check = null;
check = () => {
  if (Player.Instance.Hp == before) return;
  UnityEngine.Debug.Log($"[rt] {before} -> {Player.Instance.Hp}, frame {UnityEngine.Time.frameCount}");
  UnityEditor.EditorApplication.isPaused = true;
  UnityEditor.EditorApplication.update -= check;
};
UnityEditor.EditorApplication.update += check;
return "armed";
```
