// 게임에 입력 보내기: 누르기, 끌기, 마우스 옮기기, 휠, 키
using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Text.RegularExpressions;
using Unity.Collections;
using UnityEditor;
using UnityEngine;

namespace UnityRt
{
    /// <summary>
    /// [게임에 넣는 입력]
    /// - 창이 없는 에디터에는 실제 마우스와 키보드가 닿지 않는다. 실제 입력이 들어오는 자리에 넣어 게임 코드, UI, 물체(OnMouseDown)가 평소처럼 받게 한다
    /// - 프로젝트가 켠 입력 방식에 모두 넣는다. 옛 Input Manager 와 Input System 을 둘 다 켠 프로젝트에는 실제 마우스도 양쪽에 들어온다
    /// </summary>
    static class GameInput
    {
        const BindingFlags Any = BindingFlags.Static | BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

        public enum Phase { Down, Move, Up }

        // 마우스로도 읽힌다 (Input.simulateMouseWithTouches). IMGUI 는 어느 입력 방식이든 이것으로 받는다
        static readonly MethodInfo Touch = typeof(Input).GetMethod("SimulateTouch", Any, null, new[] { typeof(Touch) }, null);

        /// <summary>
        /// [옛 Input Manager 를 켠 프로젝트인지]
        /// - 끈 프로젝트에서 Input 을 읽으면 예외가 난다
        /// </summary>
        public static bool Legacy
        {
            get { try { Input.GetMouseButton(0); return true; } catch (InvalidOperationException) { return false; } }
        }

        // OnMouseDown 이 오는 프로젝트인지. Input System 만 켠 프로젝트에는 Unity 6000.4 부터 온다
        public static bool MouseMessages
        {
            get { return Legacy || (InputPackage.On && Type.GetType("UnityEngineInternal.Input.NativeInputSystem, UnityEngine.InputModule")?.GetMethod("DoSendMouseEvents", Any) != null); }
        }

        // 끌면 옛 입력의 Mouse X, Mouse Y 축도 움직이는지
        public static bool AxesMove { get { return LegacyInput.On || !Legacy; } }

        static Vector2 _at;

        /// <summary>
        /// [누르거나 마우스를 옮기는 한 단계]
        /// - at: 화면 왼쪽 아래 기준 픽셀. Down 한 번, 움직일 때마다 Move, Up 한 번
        /// - 이동량은 Down 뒤로 움직인 만큼만 넣는다. 첫 자리까지 간 거리를 넣으면, 이동량으로 시점을 돌리는 게임에서 누를 때마다 화면이 돌아간다
        /// - button: 0 누르지 않음, 1 왼쪽, 2 오른쪽. SimulateTouch 는 왼쪽 버튼으로만 읽힌다. 나머지는 IMGUI 에 오지 않는다
        /// </summary>
        public static void Pointer(Vector2 at, Phase phase, int button)
        {
            if (Touch == null) throw new MissingMemberException("Unity " + Application.unityVersion + " 에 누르기용 내부 함수 Input.SimulateTouch 가 없음");
            if (button == 1) Touch.Invoke(null, new object[] { new Touch { fingerId = 0, position = at, phase = phase == Phase.Down ? TouchPhase.Began : phase == Phase.Move ? TouchPhase.Moved : TouchPhase.Ended } });
            var moved = phase == Phase.Down ? Vector2.zero : at - _at;
            _at = at;
            if (Legacy)
            {
                if (button != 1 || (moved != Vector2.zero && LegacyInput.On)) LegacyInput.Mouse(button != 1 ? at : (Vector2?)null, moved, 0);
                if (button == 2 && phase != Phase.Move) LegacyInput.Key(KeyCode.Mouse1, phase == Phase.Down);
            }
            if (InputPackage.On) InputPackage.Mouse(at, moved, phase == Phase.Up ? 0 : button, 0);
        }

        // 휠 굴리기. 1 이 위로 한 칸이다. 프레임마다 한 번 부른다. IMGUI 에는 오지 않는다
        public static void Scroll(Vector2 at, int notch)
        {
            _at = at;
            if (Legacy) LegacyInput.Mouse(at, Vector2.zero, notch);
            if (InputPackage.On) InputPackage.Mouse(at, Vector2.zero, 0, notch);
        }

        // 둘 다 켠 프로젝트에서 옛 입력에만 있는 키(Plus, JoystickButton0 등)는 옛 입력에만 넣는다
        public static void Keys(KeyCode[] keys, bool down)
        {
            bool legacy = Legacy;
            if (InputPackage.On) InputPackage.Keyboard(down ? keys : new KeyCode[0], legacy);
            if (legacy) foreach (var k in keys) LegacyInput.Key(k, down);
        }

        // 두 입력 방식에서 이름이 다른 키와 줄여 쓴 이름. KeyCode 이름으로 바꾼다
        static readonly Dictionary<string, string> Names = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["Enter"] = "Return", ["Esc"] = "Escape", ["Control"] = "LeftControl", ["Shift"] = "LeftShift", ["Alt"] = "LeftAlt", ["Command"] = "LeftCommand", ["Cmd"] = "LeftCommand",
            ["Up"] = "UpArrow", ["Down"] = "DownArrow", ["Left"] = "LeftArrow", ["Right"] = "RightArrow", ["PrintScreen"] = "Print",
        };

        /// <summary>
        /// [키 이름 읽기]
        /// - "W", "LeftShift+W" 처럼 쓴다. KeyCode 이름과 Input System 의 Key 이름을 모두 받는다
        /// </summary>
        public static KeyCode[] ParseKeys(string text)
        {
            return text.Split('+').Select(part =>
            {
                string name = Regex.Replace(part.Trim(), "Ctrl$", "Control", RegexOptions.IgnoreCase);
                name = Regex.Replace(name, "^(Digit)?(?=[0-9]$)", "Alpha", RegexOptions.IgnoreCase);
                name = Regex.Replace(name, "^Numpad", "Keypad", RegexOptions.IgnoreCase);
                if (Names.TryGetValue(name, out var other)) name = other;
                // 숫자와 쉼표도 읽으므로 이름만 넘긴다. "A,D" 를 두 값을 합친 다른 키(E)로 읽는다
                if (!Regex.IsMatch(name, "^[A-Za-z][A-Za-z0-9]*$") || !Enum.TryParse<KeyCode>(name, true, out var key) || key == KeyCode.None)
                    throw new ArgumentException("모르는 키: " + (part.Trim() == "" ? text : part) + ". 예: Space, Enter, Escape, W, 1, F1, UpArrow, LeftShift+W");
                return key;
            }).ToArray();
        }

        /// <summary>
        /// [Input System 패키지]
        /// - 패키지라 없는 프로젝트도 있다. 참조하지 않고 이름으로 찾는다
        /// </summary>
        static class InputPackage
        {
            static readonly Assembly Package = AppDomain.CurrentDomain.GetAssemblies().FirstOrDefault(a => a.GetName().Name == "Unity.InputSystem");
            // 다음 게임 업데이트에서 넣을 이벤트. 에디터 업데이트가 먼저 읽으면 게임에는 오지 않는다
            static readonly Queue<Action> Pending = new Queue<Action>();
            static readonly Action Hook = Flush;

            public static readonly bool On = Package != null && Handler() != 0;

            // Player 설정의 Active Input Handling. 0 옛 Input Manager, 1 Input System, 2 둘 다
            static int Handler()
            {
                var settings = AssetDatabase.LoadAllAssetsAtPath("ProjectSettings/ProjectSettings.asset").FirstOrDefault();
                return settings == null ? 0 : new SerializedObject(settings).FindProperty("activeInputHandler").intValue;
            }

            static Type T(string name) { return Package.GetType("UnityEngine.InputSystem." + name, true); }

            // buttons: 누르고 있는 버튼. 1 왼쪽, 2 오른쪽
            public static void Mouse(Vector2 at, Vector2 moved, int buttons, int notch)
            {
                object state = Activator.CreateInstance(T("LowLevel.MouseState"));
                state.GetType().GetField("position").SetValue(state, at);
                state.GetType().GetField("delta").SetValue(state, moved);
                state.GetType().GetField("scroll").SetValue(state, new Vector2(0, notch));
                state.GetType().GetField("buttons").SetValue(state, (ushort)buttons);
                Queue("Mouse", state);
            }

            // 누르고 있는 키 전체. 빈 목록이면 모두 뗀다. skipUnknown 이 아니면 없는 키는 실패한다
            public static void Keyboard(KeyCode[] keys, bool skipUnknown)
            {
                object state = Activator.CreateInstance(T("LowLevel.KeyboardState"));
                var set = state.GetType().GetMethod("Set", new[] { T("Key"), typeof(bool) });
                foreach (var k in keys)
                {
                    string name = Regex.Replace(Regex.Replace(Regex.Replace(k.ToString(), "^Alpha", "Digit"), "^Keypad", "Numpad"), "Control$", "Ctrl");
                    if (name == "Return") name = "Enter";
                    if (name == "Print") name = "PrintScreen";
                    // 대소문자만 다른 이름도 있다 (Numlock, NumLock)
                    string known = Enum.GetNames(T("Key")).FirstOrDefault(n => n.Equals(name, StringComparison.OrdinalIgnoreCase));
                    if (known != null) set.Invoke(state, new[] { Enum.Parse(T("Key"), known), true });
                    else if (!skipUnknown) throw new ArgumentException("Input System 에 없는 키: " + name);
                }
                Queue("Keyboard", state);
            }

            static void Queue(string layout, object state)
            {
                Pending.Enqueue(() =>
                {
                    var system = T("InputSystem");
                    // Supported Devices 에 마우스나 키보드가 없는 프로젝트도 있다
                    object device = T(layout).GetProperty("current").GetValue(null)
                        ?? system.GetMethod("AddDevice", new[] { typeof(string), typeof(string), typeof(string) }).Invoke(null, new object[] { layout, null, null });
                    system.GetMethods().First(m => m.Name == "QueueStateEvent" && m.IsGenericMethod).MakeGenericMethod(state.GetType()).Invoke(null, new[] { device, state, -1.0 });
                });
                var before = T("InputSystem").GetEvent("onBeforeUpdate");
                before.RemoveEventHandler(null, Hook);
                before.AddEventHandler(null, Hook);
            }

            static void Flush()
            {
                const int Dynamic = 1, Fixed = 2, Manual = 16;
                int now = Convert.ToInt32(T("LowLevel.InputState").GetProperty("currentUpdateType").GetValue(null));
                if ((now & (Dynamic | Fixed | Manual)) == 0) return;
                T("InputSystem").GetEvent("onBeforeUpdate").RemoveEventHandler(null, Hook);
                while (Pending.Count > 0) Pending.Dequeue()();
            }
        }

        /// <summary>
        /// [옛 Input Manager]
        /// - 넣는 함수가 없어 입력 상태를 저장한 것을 고쳐 되돌린다. 이동량과 휠은 한 프레임 뒤에 Unity 가 지운다
        /// - 저장한 상태는 누르고 있는 키, 이번 프레임에 누른 키, 이번 프레임에 뗀 키, 이동량과 휠(16바이트), 마우스 위치(12바이트), 다른 값(8바이트) 순서로 끝난다 (6000.3, 6000.4, 6000.6 실측).
        ///   이동량은 Mouse X, Mouse Y 축이 읽는다. SimulateTouch 는 넣지 않는다
        /// - 에디터 업데이트에서 불러야 한다. 게임 프레임 안에서 부르면 뗀 것이 그 프레임 끝에 지워져 GetKeyUp 이 오지 않는다 (실측)
        /// - Unity 가 없앨 예정이라고 밝힌 API 다. 없는 버전에서도 나머지는 되도록 이름으로 찾는다
        /// </summary>
        static class LegacyInput
        {
            const int Position = 20, Motion = 36;

            static readonly Type State = Type.GetType("UnityEngine.ClusterSerialization, UnityEngine.ClusterRendererModule");
            static readonly MethodInfo Save = State?.GetMethod("SaveInputManagerState"), Restore = State?.GetMethod("RestoreInputManagerState");

            public static bool On { get { return Save != null && Restore != null; } }

            // at 이 null 이면 위치는 그대로 둔다
            public static void Mouse(Vector2? at, Vector2 moved, int notch)
            {
                if (!On) throw new MissingMemberException("Unity " + Application.unityVersion + " 에서는 옛 Input Manager 에 왼쪽 누르기 말고 다른 마우스 입력을 보낼 수 없음. 그 입력으로 바뀌는 값을 eval 로 바꾸기");
                bool known = Edit((state, size) =>
                {
                    if (state.ReinterpretLoad<Vector2>(size - Position) != (Vector2)Input.mousePosition) return false;
                    if (at != null) state.ReinterpretStore(size - Position, at.Value);
                    // 옛 입력은 1픽셀을 0.5로 센다. 여기에 축의 Sensitivity 가 곱해진다
                    state.ReinterpretStore(size - Motion, state.ReinterpretLoad<Vector4>(size - Motion) + new Vector4(moved.x / 2, moved.y / 2, 0, notch));
                    return true;
                });
                // 마우스가 0,0 에 있으면 넣기 전에는 형식이 달라도 알 수 없다
                if (!known || (at != null && (Vector2)Input.mousePosition != at.Value)) throw new MissingMemberException("Unity " + Application.unityVersion + " 은 옛 입력 상태의 형식이 달라 마우스를 움직일 수 없음");
            }

            /// <summary>
            /// [키 누르기, 떼기]
            /// - 키 목록 셋은 크기가 같고, 앞에 비트 수와 바이트 수가 4바이트씩 있다. 키 하나가 비트 하나다. 셋 다 이 형식일 때만 고친다
            /// </summary>
            public static void Key(KeyCode key, bool down)
            {
                bool known = On && Edit((state, size) =>
                {
                    int bytes = Enumerable.Range(1, 64).Select(words => words * 4).FirstOrDefault(n => Enumerable.Range(1, 3).All(i =>
                    {
                        int head = size - Motion - (n + 8) * i, bits = head < 0 ? 0 : state.ReinterpretLoad<int>(head);
                        return bits > (int)key && bits <= n * 8 && bits > (n - 4) * 8 && state.ReinterpretLoad<int>(head + 4) == n;
                    }));
                    if (bytes == 0) return false;
                    int up = size - Motion - bytes + (int)key / 8, pressed = up - bytes - 8, held = pressed - bytes - 8;
                    byte bit = (byte)(1 << ((int)key % 8));
                    if (((state[held] & bit) != 0) == down) return true;
                    state[held] ^= bit;
                    state[down ? pressed : up] |= bit;
                    return true;
                });
                if (!known || Input.GetKey(key) != down) throw new MissingMemberException("Unity " + Application.unityVersion + " 에서는 옛 Input Manager 에 키를 보낼 수 없음. 키를 눌렀을 때 부르는 게임 함수를 eval 로 부르기");
            }

            // change: 상태와 그 크기를 받아 고친다. 모르는 형식이면 false 를 돌려주고, 그때는 되돌리지 않는다
            static bool Edit(Func<NativeArray<byte>, int, bool> change)
            {
                using (var state = new NativeArray<byte>(1 << 16, Allocator.Temp))
                {
                    int size = (int)Save.Invoke(null, new object[] { state });
                    if (!change(state, size)) return false;
                    Restore.Invoke(null, new object[] { state.GetSubArray(0, size) });
                    return true;
                }
            }
        }
    }
}
