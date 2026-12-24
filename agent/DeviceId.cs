// 사본의 기기 ID 를 사용자 에디터와 다르게 만든다 (device_id.c)
using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using UnityEditor;
using UnityEngine;

namespace UnityRt
{
    static class DeviceId
    {
        const string ReloadedKey = "unity-rt.deviceIdReloaded";
        const double ReloadLimitSec = 30;

        // LibraryFile 은 rt 가 슬롯을 켤 때 넣는다 (src/agent.ts)
#if WINDOWS
        const string LibraryFile = "Library/unity-rt-device-id.dll";

        [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr LoadLibraryW(string path);
        [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandleW(string name);
        [DllImport("kernel32")] static extern IntPtr GetProcAddress(IntPtr library, string name);

        static IntPtr Load(string path) => LoadLibraryW(path);
        static string LoadError() => new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()).Message;
        static IntPtr Find(IntPtr library, string name) => GetProcAddress(library, name);
        static IntPtr FindMono(string name) => GetProcAddress(GetModuleHandleW("mono-2.0-bdwgc.dll"), name);
#else
        const string LibraryFile = "Library/unity-rt-device-id.dylib";
        const int Now = 2;
        static readonly IntPtr AnyLibrary = new IntPtr(-2);

        [DllImport("/usr/lib/libSystem.B.dylib")] static extern IntPtr dlopen(string path, int mode);
        [DllImport("/usr/lib/libSystem.B.dylib")] static extern IntPtr dlsym(IntPtr library, string name);
        [DllImport("/usr/lib/libSystem.B.dylib")] static extern IntPtr dlerror();

        static IntPtr Load(string path)
        {
            // 처음 부를 때는 Mono 가 dlerror 를 찾아 연결하면서 앞의 오류를 지운다. 먼저 한 번 불러 연결해 둔다
            dlerror();
            return dlopen(path, Now);
        }
        static string LoadError() => Marshal.PtrToStringAnsi(dlerror());
        static IntPtr Find(IntPtr library, string name) => dlsym(library, name);
        static IntPtr FindMono(string name) => dlsym(AnyLibrary, name);
#endif

        public static bool Reloading { get; private set; }
        static double _requestedAt;

        delegate IntPtr SeparateFunction(IntPtr method, string slot, IntPtr lookup, IntPtr add);
        delegate int CallsFunction();

        /// <summary>
        /// [기기 ID 분리]
        /// - 도메인 리로드마다 부른다. 등록은 에디터를 끌 때까지 남아 두 번째부터는 확인만 한다
        /// - 이번 도메인에서 다른 코드가 먼저 기기 ID 를 읽었으면 원래 함수가 이미 연결돼 있다. 한 번 리로드하면 바뀐 함수로 연결된다.
        ///   그때까지는 사용자 에디터와 같은 값이 나오므로 Reloading 으로 알린다. rt 는 준비된 것으로 보지 않고 기다린다
        /// - 반환값: 실패 이유. 성공했거나 리로드를 기다리는 중이면 null
        /// </summary>
        public static string Separate(string slot)
        {
            MethodInfo method = typeof(SystemInfo).GetMethod("GetDeviceUniqueIdentifier_Injected", BindingFlags.NonPublic | BindingFlags.Static);
            if (method == null) return "Unity " + Application.unityVersion + " 에서는 지원하지 않음";
            IntPtr library = Load(Path.GetFullPath(LibraryFile));
            if (library == IntPtr.Zero) return LibraryFile + " 를 불러오지 못함. " + LoadError();
            IntPtr lookup = FindMono("mono_lookup_internal_call"), add = FindMono("mono_add_internal_call");
            if (lookup == IntPtr.Zero || add == IntPtr.Zero) return "mono_add_internal_call 을 찾지 못함";

            IntPtr error = Function<SeparateFunction>(library, "rt_separate")(method.MethodHandle.Value, slot, lookup, add);
            if (error != IntPtr.Zero) return Marshal.PtrToStringAnsi(error);

            var calls = Function<CallsFunction>(library, "rt_calls");
            int before = calls();
            _ = SystemInfo.deviceUniqueIdentifier;
            if (calls() > before) return null;
            if (SessionState.GetBool(ReloadedKey, false)) return "바뀐 함수가 불리지 않음";
            SessionState.SetBool(ReloadedKey, true);
            Reloading = true;
            return null;
        }

        /// <summary>
        /// [기다리는 리로드 요청]
        /// - Reloading 인 동안 매 프레임 부른다. 에디터가 켜지는 도중에 요청하면 무시될 수 있어 한가해진 뒤에 한 번 요청한다.
        ///   delayCall 은 앞에 등록된 다른 코드에서 예외가 나면 불리지 않는다
        /// - 리로드를 막아 둔 프로젝트에서 끝없이 기다리지 않게, 시간이 지나면 Reloading 을 끄고 실패로 알린다
        /// - 반환값: 실패 이유. 기다리는 중이면 null
        /// </summary>
        public static string RequestReload()
        {
            double now = EditorApplication.timeSinceStartup;
            if (_requestedAt > 0)
            {
                if (now - _requestedAt < ReloadLimitSec) return null;
                Reloading = false;
                return "코드를 다시 불러오지 못함";
            }
            if (EditorApplication.isCompiling || EditorApplication.isUpdating || EditorUtility.scriptCompilationFailed) return null;
            _requestedAt = now;
            EditorUtility.RequestScriptReload();
            return null;
        }

        static T Function<T>(IntPtr library, string name) where T : Delegate => Marshal.GetDelegateForFunctionPointer<T>(Find(library, name));
    }
}
