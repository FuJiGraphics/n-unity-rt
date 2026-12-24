// 게임에 입력 보내기: 누르기, 끌기, 마우스 옮기기, 휠, 키
using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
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
        public static bool AxesMove { get { return LegacyMouse.On || !Legacy; } }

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
                if (button != 1 || (moved != Vector2.zero && LegacyMouse.On)) LegacyMouse.Set(button != 1 ? at : (Vector2?)null, moved, 0);
                if (button == 2 && phase != Phase.Move) LegacyKeys.Set(KeyCode.Mouse1, phase == Phase.Down);
            }
            if (InputPackage.On) InputPackage.Mouse(at, moved, phase == Phase.Up ? 0 : button, 0);
        }

        // 휠 굴리기. 1 이 위로 한 칸이다. 프레임마다 한 번 부른다. IMGUI 에는 오지 않는다
        public static void Scroll(Vector2 at, int notch)
        {
            _at = at;
            if (Legacy) LegacyMouse.Set(at, Vector2.zero, notch);
            if (InputPackage.On) InputPackage.Mouse(at, Vector2.zero, 0, notch);
        }

        // 둘 다 켠 프로젝트에서 옛 입력에만 있는 키(Plus, JoystickButton0 등)는 옛 입력에만 넣는다
        public static void Keys(KeyCode[] keys, bool down)
        {
            bool legacy = Legacy;
            if (InputPackage.On) InputPackage.Keyboard(down ? keys : new KeyCode[0], legacy);
            if (legacy) foreach (var k in keys) LegacyKeys.Set(k, down);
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
        /// [옛 Input Manager 의 마우스 위치, 이동량, 휠]
        /// - 이동량은 Mouse X, Mouse Y 축이 읽는다. SimulateTouch 는 넣지 않는다
        /// - 넣는 함수가 없어 입력 상태를 저장한 것을 고쳐 되돌린다. 끝에서 20바이트 앞이 위치, 36바이트 앞이 이동량과 휠이다 (2022.3, 6000.3, 6000.4, 6000.6 실측).
        ///   이동량과 휠은 한 프레임 뒤에 Unity 가 지운다
        /// - Unity 가 없앨 예정이라고 밝힌 API 다. 없는 버전에서도 나머지는 되도록 이름으로 찾는다
        /// </summary>
        static class LegacyMouse
        {
            static readonly Type State = Type.GetType("UnityEngine.ClusterSerialization, UnityEngine.ClusterRendererModule");
            static readonly MethodInfo Save = State?.GetMethod("SaveInputManagerState"), Restore = State?.GetMethod("RestoreInputManagerState");

            public static bool On { get { return Save != null && Restore != null; } }

            // at 이 null 이면 위치는 그대로 둔다
            public static void Set(Vector2? at, Vector2 moved, int notch)
            {
                if (!On) throw new MissingMemberException("Unity " + Application.unityVersion + " 에서는 옛 Input Manager 에 왼쪽 누르기 말고 다른 마우스 입력을 보낼 수 없음. 그 입력으로 바뀌는 값을 eval 로 바꾸기");
                using (var state = new NativeArray<byte>(1 << 16, Allocator.Temp))
                {
                    int size = (int)Save.Invoke(null, new object[] { state });
                    var known = state.ReinterpretLoad<Vector2>(size - 20) == (Vector2)Input.mousePosition;
                    if (at != null) state.ReinterpretStore(size - 20, at.Value);
                    // 옛 입력은 1픽셀을 0.5로 센다. 여기에 축의 Sensitivity 가 곱해진다
                    state.ReinterpretStore(size - 36, state.ReinterpretLoad<Vector4>(size - 36) + new Vector4(moved.x / 2, moved.y / 2, 0, notch));
                    if (known) Restore.Invoke(null, new object[] { state.GetSubArray(0, size) });
                    // 마우스가 0,0 에 있으면 넣기 전에는 형식이 달라도 알 수 없다
                    if (!known || (at != null && (Vector2)Input.mousePosition != at.Value)) throw new MissingMemberException("Unity " + Application.unityVersion + " 은 옛 입력 상태의 형식이 달라 마우스를 움직일 수 없음");
                }
            }
        }

        /// <summary>
        /// [옛 Input Manager 의 키]
        /// - C# 에서 부를 수 있는 함수가 없다. 에디터 실행 파일의 심볼 표에서 C++ 함수를 찾아 부른다. 심볼 이름에 인자 형식까지 들어 있어 형식이 다른 함수를 부를 일은 없다
        /// - 에디터 업데이트에서 불러야 한다. 게임 프레임 안에서 부르면 뗀 것이 그 프레임 끝에 지워져 GetKeyUp 이 오지 않는다 (실측)
        /// </summary>
        static unsafe class LegacyKeys
        {
            [DllImport("/usr/lib/libSystem.B.dylib")] static extern byte* _dyld_get_image_header(uint image);
            [DllImport("/usr/lib/libSystem.B.dylib")] static extern long _dyld_get_image_vmaddr_slide(uint image);

            [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate IntPtr GetManager();
            [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate void SetKeyState(IntPtr manager, int key, [MarshalAs(UnmanagedType.I1)] bool down);

            static GetManager _manager;
            static SetKeyState _set;

            public static void Set(KeyCode key, bool down)
            {
                if (_set == null)
                {
                    IntPtr manager = Find("__Z15GetInputManagerv"), set = Find("__ZN12InputManager11SetKeyStateEib");
                    if (manager == IntPtr.Zero || set == IntPtr.Zero) throw new MissingMemberException("Unity " + Application.unityVersion + " 에서는 옛 Input Manager 에 키를 보낼 수 없음. 키를 눌렀을 때 부르는 게임 함수를 eval 로 부르기");
                    _manager = Marshal.GetDelegateForFunctionPointer<GetManager>(manager);
                    _set = Marshal.GetDelegateForFunctionPointer<SetKeyState>(set);
                }
                _set(_manager(), (int)key, down);
            }

            /// <summary>
            /// [심볼 찾기]
            /// - 메모리에 올라온 실행 파일(Mach-O, 64비트)의 심볼 표를 읽는다. 처음 한 번 0.4초쯤 걸린다 (실측)
            /// - 반환값: 함수 주소. 없으면 0
            /// </summary>
            static IntPtr Find(string symbol)
            {
                const uint SymbolTable = 0x2, Segment = 0x19, Debug = 0xe0;
                byte* header = _dyld_get_image_header(0);
                long slide = _dyld_get_image_vmaddr_slide(0);
                byte* command = header + 32, table = null;
                byte* linkEdit = null;
                for (uint i = 0, count = *(uint*)(header + 16); i < count; i++, command += *(uint*)(command + 4))
                {
                    if (*(uint*)command == SymbolTable) table = command;
                    // __LINKEDIT 의 메모리 주소에서 파일 안의 위치를 빼면 파일 기준 위치를 주소로 바꿀 수 있다
                    if (*(uint*)command == Segment && Marshal.PtrToStringAnsi((IntPtr)(command + 8)) == "__LINKEDIT") linkEdit = (byte*)(*(long*)(command + 24) - *(long*)(command + 40) + slide);
                }
                if (table == null || linkEdit == null) return IntPtr.Zero;
                byte* symbols = linkEdit + *(uint*)(table + 8), names = linkEdit + *(uint*)(table + 16);
                var wanted = System.Text.Encoding.ASCII.GetBytes(symbol + "\0");
                for (uint i = 0, count = *(uint*)(table + 12); i < count; i++, symbols += 16)
                {
                    long address = *(long*)(symbols + 8);
                    if (address == 0 || (symbols[4] & Debug) != 0) continue;
                    byte* name = names + *(uint*)symbols;
                    int at = 0;
                    while (at < wanted.Length && name[at] == wanted[at]) at++;
                    if (at == wanted.Length) return (IntPtr)(address + slide);
                }
                return IntPtr.Zero;
            }
        }
    }
}
