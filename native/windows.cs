// Windows 에서 프로세스와 파일 목록을 읽는다 (src/windows.ts). macOS 의 ps, find 를 대신한다
// - 사용법: ps | list <기준 폴더> <follow|links> <하위 폴더>... | format <폴더>
// - Node 로는 다른 프로세스의 부모와 명령줄을 읽을 수 없고, PowerShell 로 읽으면 4초가 걸린다 (실측). 이 프로그램은 0.03초다
// - Windows 에 들어 있는 C# 컴파일러가 처음 쓸 때 컴파일한다. C# 5 문법만 쓸 수 있다
// - 출력은 UTF-8 이고 한 줄에 하나, 칸은 탭으로 나눈다. Windows 의 파일 이름에는 탭과 줄바꿈을 쓸 수 없다
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;

static class Program
{
    static StreamWriter _out;
    static bool _failed;

    static int Main(string[] args)
    {
        _out = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false), 1 << 16);
        if (args.Length == 1 && args[0] == "ps") Processes();
        else if (args.Length > 3 && args[0] == "list") foreach (var dir in args.Skip(3)) List(args[1], dir, args[2] == "follow");
        else if (args.Length == 2 && args[0] == "format") _out.Write(new DriveInfo(Path.GetPathRoot(args[1])).DriveFormat);
        else Fail("사용법: ps | list <기준 폴더> <follow|links> <하위 폴더>... | format <폴더>");
        _out.Flush();
        return _failed ? 1 : 0;
    }

    static void Fail(string message)
    {
        var bytes = new UTF8Encoding(false).GetBytes(message + "\n");
        using (var error = Console.OpenStandardError()) error.Write(bytes, 0, bytes.Length);
        _failed = true;
    }

    static string Reason() { return new Win32Exception(Marshal.GetLastWin32Error()).Message; }

    const long UnixEpoch = 116444736000000000;
    // 100나노초 단위의 시각을 밀리초로. Node 가 파일 시각을 Date 로 바꿀 때처럼 반올림한다
    static long Milliseconds(long time) { return (time - UnixEpoch + 5000) / 10000; }

    // ---------------- ps ----------------

    class Info
    {
        public uint Pid, Parent;
        public long Started;
        public string Exe, Command;
    }

    /// <summary>
    /// [프로세스 목록]
    /// - pid, 부모 pid, 시작 시각(ms), 실행 파일 이름, 명령줄. 명령줄은 macOS 의 ps 처럼 인자를 공백으로 이은 것이다
    /// - 다른 사용자의 프로세스는 시작 시각이 0 이고 명령줄이 실행 파일 이름이다
    /// - 부모가 끝나면 그 pid 를 다른 프로그램이 이어서 쓸 수 있다. 자식보다 나중에 시작했으면 부모가 아니므로 0 으로 적는다
    /// </summary>
    static void Processes()
    {
        var all = new Dictionary<uint, Info>();
        IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
        if (snapshot == (IntPtr)(-1)) { Fail("프로세스 목록을 읽지 못함: " + Reason()); return; }
        var e = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
        for (bool more = Process32FirstW(snapshot, ref e); more; more = Process32NextW(snapshot, ref e))
        {
            var info = new Info { Pid = e.Pid, Parent = e.Parent, Exe = e.Exe, Command = e.Exe };
            if (Read(info)) all[e.Pid] = info;
        }
        CloseHandle(snapshot);
        foreach (var p in all.Values)
        {
            Info parent;
            if (all.TryGetValue(p.Parent, out parent) && parent.Started > p.Started && p.Started > 0) p.Parent = 0;
            _out.Write(p.Pid + "\t" + p.Parent + "\t" + p.Started + "\t" + p.Exe + "\t" + Line(p.Command) + "\n");
        }
    }

    // 반환값: 이미 끝난 프로세스면 false. 누가 핸들을 잡고 있으면 끝난 뒤에도 목록에 남는다
    static bool Read(Info info)
    {
        const uint QueryLimited = 0x1000, StillActive = 259;
        IntPtr process = OpenProcess(QueryLimited, false, info.Pid);
        if (process == IntPtr.Zero) return true;
        try
        {
            uint code;
            if (GetExitCodeProcess(process, out code) && code != StillActive) return false;
            long created, exited, kernel, user;
            if (GetProcessTimes(process, out created, out exited, out kernel, out user)) info.Started = Milliseconds(created);
            string line = CommandLine(process);
            if (!string.IsNullOrEmpty(line)) info.Command = string.Join(" ", Arguments(line));
            return true;
        }
        finally { CloseHandle(process); }
    }

    static string CommandLine(IntPtr process)
    {
        const int ProcessCommandLineInformation = 60;
        int size;
        NtQueryInformationProcess(process, ProcessCommandLineInformation, IntPtr.Zero, 0, out size);
        if (size == 0) return null;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            if (NtQueryInformationProcess(process, ProcessCommandLineInformation, buffer, size, out size) != 0) return null;
            // UNICODE_STRING. 길이(바이트) 뒤 8바이트 자리에 문자열 주소가 있다 (64비트)
            return Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, IntPtr.Size), (ushort)Marshal.ReadInt16(buffer) / 2);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    static string[] Arguments(string line)
    {
        int count;
        IntPtr list = CommandLineToArgvW(line, out count);
        if (list == IntPtr.Zero) return new[] { line };
        try { return Enumerable.Range(0, count).Select(i => Marshal.PtrToStringUni(Marshal.ReadIntPtr(list, i * IntPtr.Size))).ToArray(); }
        finally { LocalFree(list); }
    }

    static string Line(string text) { return new string(text.Select(c => c < ' ' ? ' ' : c).ToArray()); }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct ProcessEntry
    {
        public uint Size, Usage, Pid;
        public IntPtr Heap;
        public uint Module, Threads, Parent;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Exe;
    }

    [DllImport("kernel32", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32")] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
    [DllImport("ntdll")] static extern int NtQueryInformationProcess(IntPtr process, int what, IntPtr buffer, int size, out int needed);
    [DllImport("shell32", CharSet = CharSet.Unicode)] static extern IntPtr CommandLineToArgvW(string line, out int count);
    [DllImport("kernel32")] static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);

    // ---------------- list ----------------

    /// <summary>
    /// [폴더 안의 모든 것]
    /// - 종류(f 파일, r 읽기 전용 파일, d 폴더, l 링크), 크기, 수정 시각(ms), 기준 폴더에서의 경로('/' 로 나눔)
    /// - follow 면 링크(심볼릭 링크, junction)를 따라가 가리키는 것의 종류와 내용으로 적고, 상위 폴더를 가리키는 링크는 건너뛴다. 아니면 l 로 적고 들어가지 않는다
    /// - 읽는 사이 지워진 것은 넘어간다. 하위 폴더 자체가 없거나 권한이 없어 읽지 못하면 실패한다
    /// </summary>
    static void List(string root, string dir, bool follow)
    {
        string path = Path.Combine(Long(root), dir.Replace('/', '\\')), real = RealPath(path);
        if (real == null) { Fail(Path.Combine(root, dir) + ": " + Reason()); return; }
        Walk(path, dir, follow, real, new List<string>());
    }

    // real: 링크를 모두 푼 이 폴더의 경로. above: 링크를 따라오기 전 폴더들의 경로
    static void Walk(string path, string name, bool follow, string real, List<string> above)
    {
        const int Missing = 2, NoPath = 3, Basic = 1, LargeFetch = 2;
        FindData e;
        IntPtr find = FindFirstFileExW(path + "\\*", Basic, out e, 0, IntPtr.Zero, LargeFetch);
        if (find == (IntPtr)(-1))
        {
            int code = Marshal.GetLastWin32Error();
            if (code != Missing && code != NoPath) Fail(name + ": " + new Win32Exception(code).Message);
            return;
        }
        var folders = new List<FindData>();
        do
        {
            if (e.Name == "." || e.Name == "..") continue;
            if ((e.Attributes & (uint)FileAttributes.Directory) != 0 || IsLink(e)) folders.Add(e);
            else Print((e.Attributes & (uint)FileAttributes.ReadOnly) != 0 ? 'r' : 'f', e.Size, e.Written, Inside(name, e.Name));
        } while (FindNextFileW(find, out e));
        FindClose(find);

        foreach (var f in folders)
        {
            string at = path + "\\" + f.Name, shown = Inside(name, f.Name);
            if (!IsLink(f)) { Print('d', 0, 0, shown); Walk(at, shown, follow, real + "\\" + f.Name, above); continue; }
            if (!follow) { Print('l', 0, 0, shown); continue; }
            string target = RealPath(at);
            if (target == null) continue; // 가리키는 것이 없는 링크
            if ((f.Attributes & (uint)FileAttributes.Directory) == 0)
            {
                IntPtr file = FindFirstFileExW(target, Basic, out e, 0, IntPtr.Zero, 0);
                if (file == (IntPtr)(-1)) continue;
                FindClose(file);
                Print((e.Attributes & (uint)FileAttributes.ReadOnly) != 0 ? 'r' : 'f', e.Size, e.Written, shown);
                continue;
            }
            var here = new List<string>(above) { real };
            if (here.Any(p => (p + "\\").StartsWith(target + "\\", StringComparison.OrdinalIgnoreCase))) continue;
            Print('d', 0, 0, shown);
            Walk(at, shown, true, target, here);
        }
    }

    static string Inside(string dir, string name) { return dir == "" ? name : dir + "/" + name; }

    // OneDrive 의 파일과 앱 실행 별칭도 재분석 지점이다. 다른 곳을 가리키는 두 가지만 링크로 본다
    static bool IsLink(FindData e)
    {
        const uint Symlink = 0xA000000C, Junction = 0xA0000003;
        return (e.Attributes & (uint)FileAttributes.ReparsePoint) != 0 && (e.Tag == Symlink || e.Tag == Junction);
    }

    static void Print(char kind, long size, long written, string name)
    {
        _out.Write(kind + "\t" + size + "\t" + (kind == 'd' || kind == 'l' ? 0 : Milliseconds(written)) + "\t" + name + "\n");
    }

    // 260자가 넘는 경로도 읽는 표기
    static string Long(string path)
    {
        path = path.Replace('/', '\\').TrimEnd('\\');
        if (path.StartsWith(@"\\?\")) return path;
        return path.StartsWith(@"\\") ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + path;
    }

    // 링크를 모두 푼 경로. 없으면 null
    static string RealPath(string path)
    {
        const uint ShareAll = 7, OpenExisting = 3, BackupSemantics = 0x02000000;
        IntPtr handle = CreateFileW(path, 0, ShareAll, IntPtr.Zero, OpenExisting, BackupSemantics, IntPtr.Zero);
        if (handle == (IntPtr)(-1)) return null;
        try
        {
            var text = new StringBuilder(32768);
            return GetFinalPathNameByHandleW(handle, text, text.Capacity, 0) == 0 ? null : text.ToString();
        }
        finally { CloseHandle(handle); }
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4, CharSet = CharSet.Unicode)]
    struct FindData
    {
        public uint Attributes;
        public long Created, Accessed, Written;
        public uint SizeHigh, SizeLow, Tag, Reserved;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string ShortName;
        public long Size { get { return (long)SizeHigh << 32 | SizeLow; } }
    }

    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr FindFirstFileExW(string path, int level, out FindData data, int search, IntPtr filter, int flags);
    [DllImport("kernel32", CharSet = CharSet.Unicode)] static extern bool FindNextFileW(IntPtr find, out FindData data);
    [DllImport("kernel32")] static extern bool FindClose(IntPtr find);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern uint GetFinalPathNameByHandleW(IntPtr file, StringBuilder path, int size, uint flags);
}
