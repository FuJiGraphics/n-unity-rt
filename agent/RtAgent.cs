// unity-rt 에디터 에이전트
// - 원본 프로젝트에는 들어가지 않는다. rt 가 컴파일한 dll 을 슬롯 사본의 Packages 에만 넣는다 (src/agent.ts)
// - 에디터가 켜질 때와 도메인 리로드 뒤에 스스로 시작한다. 밖에서 다시 넣을 필요가 없다
// - 상태 조회는 메인 스레드를 거치지 않는다. 에디터가 바빠도 바로 답해야 "바쁨" 과 "꺼짐" 을 구분할 수 있다
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Unity.Collections;
using UnityEditor;
using UnityEditor.Compilation;
using UnityEngine;
using UnityEngine.Experimental.Rendering;
using UnityEngine.Rendering;
using UnityEngine.SceneManagement;

namespace UnityRt
{
    [InitializeOnLoad]
    public static class Agent
    {
        // rt 가 슬롯을 켤 때 쓴다. 이 파일이 없는 에디터(원본 등)에서는 시작하지 않는다
        const string ConfigFile = "Library/unity-rt.json";

        [Serializable]
        class Config
        {
            public string slot = "";
            public int port = 0;
            // 0 이면 프로젝트 설정으로 고른다
            public int width = 0;
            public int height = 0;
        }

        // 스트림의 긴 변. 게임 해상도와 따로 둬서 전송, 인코딩 비용을 일정하게 한다
        const int StreamLongSide = 1280;
        const int JpegQuality = 75;
        const double PlayIntervalMs = 1000.0 / 30.0;
        // 에디트 모드, 일시정지 중에도 eval 로 장면이 바뀔 수 있으므로 천천히 다시 그린다
        const double IdleIntervalMs = 500;
        // 창이 없으면 수직 동기화가 없어 프레임 제한 없이 돈다
        const int TargetFrameRate = 60;
        // 뷰어 서버는 최대 2초마다 상태를 묻는다. 이 시간 동안 아무 요청도 없으면 뷰어가 비정상 종료된 것으로 보고 에디터를 끈다
        const double HeartbeatTimeoutMs = 60000;
        // 명령을 이 시간 안에 처리하지 못하면 "접수됨" 으로 답한다. 결과는 상태로 확인한다
        const int CommandWaitMs = 1000;
        // 마지막으로 게임을 시작한 시각. SessionState 는 도메인 리로드 뒤에도 남고 에디터를 끄면 사라진다
        const string PlayedAtKey = "unity-rt.playedAt";
        // 이번에 켠 뒤 소리를 이미 껐는지
        const string MutedKey = "unity-rt.muted";

        static readonly Stopwatch Clock = Stopwatch.StartNew();
        // 도메인 리로드마다 바뀐다. 새 코드가 올라왔는지 구분하는 값
        static readonly string Instance = Guid.NewGuid().ToString("N");
        static readonly int Pid = Process.GetCurrentProcess().Id;

        static Config _config;
        static HttpListener _listener;
        static long _lastRequestTicks;
        static long _lastTickTicks;
        static volatile string _snapshot;
        static double _lastSnapshotMs;
        static volatile string _activity = "loaded";
        static long _activityTicks;

        static readonly object QueueLock = new object();
        static readonly Queue<Command> Commands = new Queue<Command>();

        class Command
        {
            public string Name;
            public Func<string> Run;
            public readonly TaskCompletionSource<string> Done = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        // 최신 프레임 (워커 스레드가 쓰고 HTTP 스레드가 읽음)
        static readonly object FrameLock = new object();
        static byte[] _jpeg;
        static int _jpegId;
        static int _jpegOrder;
        static volatile int _shownFrame = -1;
        static int _streamClients;

        // 메인 스레드 전용
        static RenderTexture _streamRt;
        static double _lastCaptureMs = -1e9;
        static int _capturedFrame = -1;
        static int _tickedFrame = -1;
        // 코드를 불러온 뒤 게임, eval, 테스트, 메뉴 중 하나를 실행함. static 값이 처음 상태가 아닐 수 있다
        static volatile bool _touched;
        static bool _fast;
        // --fast 로 시작하는 동안 바꿔 둔 프로젝트의 원래 설정
        static (bool enabled, EnterPlayModeOptions options)? _playOptions;
        static readonly Queue<Readback> Readbacks = new Queue<Readback>();
        static int _captures;
        static int _encoding;
        static volatile string _screenError;
        static string _deviceIdError;
        static volatile string _commandError;
        static readonly List<string> CompileErrors = new List<string>();
        static double _lastWindowCheckMs;
        static UnityEditor.PackageManager.Requests.ListRequest _resolve;
        static volatile string _resolveError;
        static bool _compileSeen;
        static int _refreshes;
        static bool _refreshCompiling;

        static Agent()
        {
            // 에셋 임포트 워커도 batchmode 로 같은 어셈블리를 올린다
            if (!Application.isBatchMode || AssetDatabase.IsAssetImportWorkerProcess() || !File.Exists(ConfigFile)) return;
            _config = JsonUtility.FromJson<Config>(File.ReadAllText(ConfigFile));

            try
            {
                GameScreen.Init();
                GameScreen.SetSize(_config.width > 0 && _config.height > 0 ? new Vector2Int(_config.width, _config.height) : GameScreen.DefaultSize());
            }
            catch (Exception e) when (e is MissingMemberException || e is ArgumentException) { _screenError = e.Message; }

            _deviceIdError = DeviceId.Separate(_config.slot);

            // 창이 없어 어디서 나는 소리인지 알 수 없으므로 끈 채로 시작한다. 재생 상태와 음량 값은 그대로라 게임 동작은 바뀌지 않는다
            // 값은 게임 시작, 컴파일 뒤에도 남고 에디터를 끄면 사라진다 (실측). 켤 때 한 번만 꺼야 그 뒤에 켠 소리가 유지된다
            if (!SessionState.GetBool(MutedKey, false)) { SessionState.SetBool(MutedKey, true); EditorUtility.audioMasterMute = true; }

            _lastRequestTicks = _lastTickTicks = Clock.Elapsed.Ticks;
            TakeSnapshot();
            Listen();

            // eval 은 메모리에서 만든 어셈블리를 불러온다. 파일에서 늦게 불러온 것과 실행 중에 만든 것(IsDynamic)은 eval 이 아니다
            AppDomain.CurrentDomain.AssemblyLoad += (_, e) => { if (!e.LoadedAssembly.IsDynamic && e.LoadedAssembly.Location == "") _touched = true; };

            EditorApplication.update += Tick;
            EditorApplication.quitting += Stop;
            AssemblyReloadEvents.beforeAssemblyReload += Stop;
            EditorApplication.playModeStateChanged += OnPlayModeChanged;
            EditorApplication.pauseStateChanged += _ => TakeSnapshot();
            Application.logMessageReceived += (message, stack, type) =>
            {
                // Client.Resolve 는 실패를 로그로만 알린다
                if (_resolve != null && type != LogType.Log && message.StartsWith("An error occurred while resolving packages")) _resolveError = message;
            };
            CompilationPipeline.compilationStarted += _ => { _compileSeen = true; CompileErrors.Clear(); SetActivity("compiling"); };
            CompilationPipeline.assemblyCompilationFinished += OnAssemblyCompiled;
            CompilationPipeline.compilationFinished += _ => { SetActivity("compiled"); };
        }

        /// <summary>
        /// [HTTP 서버 열기]
        /// - 리로드로 포트가 빈 사이에 다른 프로그램이 가져갔으면 새 포트로 열고 설정 파일에 적는다. rt 와 뷰어는 매번 이 파일에서 포트를 읽는다
        /// </summary>
        static void Listen()
        {
            try { Open(_config.port); }
            catch (Exception e) when (e is HttpListenerException || e is SocketException) { MovePort(); }
        }

        static void MovePort()
        {
            var probe = new TcpListener(IPAddress.Loopback, 0);
            probe.Start();
            _config.port = ((IPEndPoint)probe.LocalEndpoint).Port;
            probe.Stop();
            CloseListener();
            Open(_config.port);
            WriteConfig();
        }

        static void WriteConfig()
        {
            File.WriteAllText(ConfigFile + ".tmp", JsonUtility.ToJson(_config));
            File.Delete(ConfigFile);
            File.Move(ConfigFile + ".tmp", ConfigFile);
        }

        static void Open(int port)
        {
            var listener = new HttpListener();
            listener.Prefixes.Add("http://127.0.0.1:" + port + "/");
            listener.Start();
            _listener = listener;
            new Thread(() => AcceptLoop(listener)) { IsBackground = true, Name = "unity-rt accept" }.Start();
        }

        static void CloseListener()
        {
            var l = _listener;
            _listener = null;
            lock (FrameLock) Monitor.PulseAll(FrameLock);
            // 열린 응답마다 남은 데이터를 다 보낼 때까지 막힌다. 그래서 화면 서버(src/view.ts 의 relay)는 스트림을 항상 끝까지 읽는다
            try { l?.Stop(); l?.Close(); } catch (ObjectDisposedException) { /* 이미 닫힘 */ }
        }

        // 도메인 리로드 직전에 소켓을 닫아야 새 도메인이 같은 포트를 연다
        static void Stop()
        {
            EditorApplication.update -= Tick;
            RestorePlayOptions();
            CloseListener();
            foreach (var r in Readbacks) { r.Request.WaitForCompletion(); r.Pixels.Dispose(); }
            Readbacks.Clear();
            if (_streamRt != null) { _streamRt.Release(); UnityEngine.Object.DestroyImmediate(_streamRt); _streamRt = null; }
            GameScreen.Release();
        }

        static void OnPlayModeChanged(PlayModeStateChange s)
        {
            if (s == PlayModeStateChange.EnteredPlayMode)
            {
                // 보통 방식은 시작하면서 코드를 다시 불러온다. 그 전에 표시하면 지워지므로 시작한 뒤에 한다
                _touched = true;
                RestorePlayOptions();
            }
            if (s == PlayModeStateChange.ExitingEditMode) SessionState.SetString(PlayedAtKey, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture));
            // 게임이 Awake 에서 정한 값은 그대로 둔다
            if (s == PlayModeStateChange.EnteredPlayMode && Application.targetFrameRate <= 0) Application.targetFrameRate = TargetFrameRate;
            SetActivity(s.ToString());
        }

        /// <summary>
        /// [컴파일 실패 여부]
        /// - 이 도메인에서 컴파일을 봤으면 받은 오류로 판단한다. scriptCompilationFailed 는 오류를 고친 컴파일이 끝난 뒤에도 코드를 다시 불러올 때까지 참이다
        /// - 오류 메시지 없이 실패하는 경우(asmdef 이름 중복 등)는 다시 불러오지 않은 채 시간이 지난 것으로 안다
        /// </summary>
        static bool CompileFailed
        {
            get
            {
                if (CompileErrors.Count > 0) return true;
                if (!EditorUtility.scriptCompilationFailed) return false;
                return !_compileSeen || (_activity == "compiled" && Clock.Elapsed.Ticks - Interlocked.Read(ref _activityTicks) > TimeSpan.TicksPerSecond * 3);
            }
        }

        static void SetActivity(string activity)
        {
            _activity = activity;
            Interlocked.Exchange(ref _activityTicks, Clock.Elapsed.Ticks);
            TakeSnapshot();
        }

        /// <summary>
        /// [로그에서 컴파일 오류 찾기]
        /// - 오류가 있는 채로 에디터를 켜면 컴파일이 에이전트보다 먼저 끝나 이벤트를 받지 못한다
        /// - rt 가 켤 때마다 로그를 새로 만든다. 다만 그 뒤에 고친 오류도 남아 있으므로 컴파일을 본 뒤에는 읽지 않는다
        /// </summary>
        static void ReadCompileErrors()
        {
            if (_compileSeen) { CompileErrors.Add("컴파일이 실패했지만 오류 내용을 받지 못함. 로그: " + Application.consoleLogPath); return; }
            using (var reader = new StreamReader(new FileStream(Application.consoleLogPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)))
                for (string line; (line = reader.ReadLine()) != null;)
                    if (line.Contains("): error ") && !CompileErrors.Contains(line)) CompileErrors.Add(line);
            if (CompileErrors.Count == 0) CompileErrors.Add("오류 내용을 찾지 못함. 로그: " + Application.consoleLogPath);
        }

        static void OnAssemblyCompiled(string path, CompilerMessage[] messages)
        {
            foreach (var m in messages)
                if (m.type == CompilerMessageType.Error && !CompileErrors.Contains(m.message)) CompileErrors.Add(m.message);
        }

        // ---------------- 메인 스레드 ----------------

        static void Tick()
        {
            double now = Clock.Elapsed.TotalMilliseconds;
            // 컴퓨터가 잠들었다 깬 직후거나 오래 막혔다 풀린 때. 뷰어가 다시 물을 시간을 준다
            if (now - TimeSpan.FromTicks(Interlocked.Read(ref _lastTickTicks)).TotalMilliseconds > 10000) Interlocked.Exchange(ref _lastRequestTicks, Clock.Elapsed.Ticks);
            Interlocked.Exchange(ref _lastTickTicks, Clock.Elapsed.Ticks);
            if (HeartbeatLost(now)) return;
            if (CompileFailed && CompileErrors.Count == 0) ReadCompileErrors();
            if (DeviceId.Reloading) _deviceIdError = DeviceId.RequestReload();

            // 캡처보다 먼저: 명령이 바꾼 결과가 같은 Tick 의 화면에 나온다
            while (true)
            {
                Command c;
                lock (QueueLock) { if (Commands.Count == 0) break; c = Commands.Dequeue(); }
                try { var r = c.Run(); TakeSnapshot(); c.Done.SetResult(r ?? Ok()); }
                catch (Exception e) { _commandError = e.Message; c.Done.SetResult(Fail(e.Message)); }
            }
            CheckWatches();
            if (_resolve != null && _resolve.IsCompleted) { _resolve = null; TakeSnapshot(); }

            if (_screenError == null && EditorApplication.isPaused) GameScreen.PreventGameWindow();
            if (now - _lastWindowCheckMs > 500) { _lastWindowCheckMs = now; CloseGameViews(); }
            if (now - _lastSnapshotMs >= 50) TakeSnapshot();

            StepShot();
            CaptureForStream(now);
            FinishReadbacks(now);
            RestUntilNextFrame();
        }

        /// <summary>
        /// [다음 게임 프레임까지 쉬기]
        /// - 창 없는 에디터는 Play 중에 쉬지 않고 돈다. 60프레임 게임에서도 초당 9,000번 넘게 돌며 코어 2개 이상을 쓴다 (실측)
        /// - 게임 프레임이 진행되지 않은 Tick 에서만 쉰다. 프레임마다 할 일이 많은 게임은 느려지지 않는다
        /// </summary>
        static void RestUntilNextFrame()
        {
            if (!EditorApplication.isPlaying || EditorApplication.isPaused) return;
            if (Time.frameCount == _tickedFrame) Thread.Sleep(1);
            _tickedFrame = Time.frameCount;
        }

        /// <summary>
        /// [상태 저장]
        /// - 메인 스레드에서만 부른다. HTTP 스레드는 이 문자열만 읽는다
        /// </summary>
        static void TakeSnapshot()
        {
            _lastSnapshotMs = Clock.Elapsed.TotalMilliseconds;
            _snapshot = "\"slot\":" + Json(_config.slot) +
                ",\"pid\":" + Pid +
                ",\"instance\":" + Json(Instance) +
                ",\"unity\":" + Json(Application.unityVersion) +
                ",\"isPlaying\":" + Json(EditorApplication.isPlaying) +
                ",\"willPlay\":" + Json(EditorApplication.isPlayingOrWillChangePlaymode) +
                ",\"isPaused\":" + Json(EditorApplication.isPaused) +
                ",\"isCompiling\":" + Json(EditorApplication.isCompiling) +
                // 컴파일 오류가 있으면 리로드되지 않는다. 그동안은 게임도 시작할 수 없고, 고치면 컴파일 뒤에 리로드된다
                ",\"isUpdating\":" + Json(EditorApplication.isUpdating || (DeviceId.Reloading && !EditorUtility.scriptCompilationFailed)) +
                ",\"isResolving\":" + Json(_resolve != null) +
                ",\"resolveError\":" + Json(_resolveError) +
                ",\"refreshes\":" + _refreshes +
                ",\"refreshCompiling\":" + Json(_refreshCompiling) +
                ",\"compileFailed\":" + Json(CompileFailed) +
                ",\"compileErrors\":" + Json(CompileErrors) +
                ",\"activity\":" + Json(_activity) +
                ",\"fast\":" + Json(_fast) +
                ",\"playedAt\":" + SessionState.GetString(PlayedAtKey, "0") +
                ",\"frame\":" + Time.frameCount +
                ",\"scene\":" + Json(SceneManager.GetActiveScene().path) +
                ",\"cameras\":" + Camera.allCamerasCount +
                ",\"muted\":" + Json(EditorUtility.audioMasterMute) +
                ",\"width\":" + GameScreen.Size.x +
                ",\"height\":" + GameScreen.Size.y +
                ",\"screenError\":" + Json(_screenError) +
                ",\"deviceIdError\":" + Json(_deviceIdError);
        }

        // HTTP 스레드에서 부른다. tickAgeMs 는 메인 스레드가 마지막으로 돈 뒤 지난 시간
        static string State()
        {
            return "{" + _snapshot +
                ",\"tickAgeMs\":" + AgeMs(ref _lastTickTicks) +
                ",\"activityAgeMs\":" + AgeMs(ref _activityTicks) +
                ",\"commandError\":" + Json(_commandError) +
                ",\"shownFrame\":" + _shownFrame +
                ",\"streams\":" + Volatile.Read(ref _streamClients) + "}";
        }

        static string AgeMs(ref long ticks)
        {
            return ((long)TimeSpan.FromTicks(Clock.Elapsed.Ticks - Interlocked.Read(ref ticks)).TotalMilliseconds).ToString(CultureInfo.InvariantCulture);
        }

        static string Ok() { return "{\"ok\":true,\"state\":" + State() + "}"; }
        static string Fail(string message) { return "{\"ok\":false,\"error\":" + Json(message) + "}"; }

        /// <summary>
        /// [뷰어 heartbeat 끊김]
        /// - 요청 시각은 HTTP 스레드가 기록하므로 메인 스레드가 오래 막혀도 오판하지 않는다
        /// - 반환값: 에디터를 끄기 시작했으면 true
        /// </summary>
        static bool HeartbeatLost(double nowMs)
        {
            double last = TimeSpan.FromTicks(Interlocked.Read(ref _lastRequestTicks)).TotalMilliseconds;
            if (nowMs - last < HeartbeatTimeoutMs) return false;
            UnityEngine.Debug.Log("[unity-rt] 뷰어 서버 요청이 " + (int)((nowMs - last) / 1000) + "초 동안 없어 슬롯 에디터를 종료함");
            Stop();
            EditorApplication.Exit(0);
            return true;
        }

        static readonly Type GameViewType = typeof(EditorWindow).Assembly.GetType("UnityEditor.GameView");

        // PreventGameWindow 로 막지 못한 경로(eval 이 직접 창을 여는 경우 등)로 생긴 Game 창을 닫는다
        static void CloseGameViews()
        {
            if (GameViewType == null) return;
            foreach (var o in Resources.FindObjectsOfTypeAll(GameViewType)) ((EditorWindow)o).Close();
        }

        // ---------------- 조건 대기 ----------------

        class WatchState
        {
            public Func<bool> Condition;
            public bool Pause;
            public string Result; // null 이면 대기 중
            public long AskedTicks; // 마지막으로 결과를 물어본 시각
        }

        static readonly ConcurrentDictionary<string, WatchState> Watches = new ConcurrentDictionary<string, WatchState>();

        /// <summary>
        /// [조건 대기 등록]
        /// - rt wait 가 eval 로 부른다. 매 Tick 검사하고, 참이 되면 그 자리에서 멈출 수 있다
        /// - 도메인 리로드(컴파일, Play 시작)로 사라진다. rt 는 instance 가 바뀐 것으로 알아챈다
        /// - 반환값: "<instance>/<id>"
        /// </summary>
        public static string Watch(Func<bool> condition, bool pause)
        {
            var id = Guid.NewGuid().ToString("N").Substring(0, 8);
            Watches[id] = new WatchState { Condition = condition, Pause = pause, AskedTicks = Clock.Elapsed.Ticks };
            return Instance + "/" + id;
        }

        static void CheckWatches()
        {
            foreach (var pair in Watches)
            {
                var w = pair.Value;
                // rt 가 중간에 끊겼다. 남겨 두면 나중에 게임이 이유 없이 멈춘다
                if (Clock.Elapsed.Ticks - Interlocked.Read(ref w.AskedTicks) > TimeSpan.TicksPerSecond * 10) { Watches.TryRemove(pair.Key, out _); continue; }
                if (w.Result != null) continue;
                try
                {
                    if (!w.Condition()) continue;
                    if (w.Pause) EditorApplication.isPaused = true;
                    w.Result = "{\"met\":true,\"frame\":" + Time.frameCount + "}";
                }
                catch (Exception e) { w.Result = "{\"met\":false,\"error\":" + Json(e.GetType().Name + ": " + e.Message) + "}"; }
            }
        }

        // ---------------- 캡처 ----------------

        static void CaptureForStream(double now)
        {
            if (Volatile.Read(ref _streamClients) == 0 || _screenError != null) return;
            int frame = Time.frameCount;
            bool running = EditorApplication.isPlaying && !EditorApplication.isPaused;
            bool stepped = EditorApplication.isPlaying && frame != _capturedFrame;
            if (now - _lastCaptureMs < (running || stepped ? PlayIntervalMs : IdleIntervalMs)) return;
            if (Readbacks.Count + Volatile.Read(ref _encoding) > 1) return;
            _lastCaptureMs = now;
            _capturedFrame = frame;

            float scale = Mathf.Min(1f, StreamLongSide / (float)Mathf.Max(GameScreen.Size.x, GameScreen.Size.y));
            int w = Mathf.Max(1, Mathf.RoundToInt(GameScreen.Size.x * scale)), h = Mathf.Max(1, Mathf.RoundToInt(GameScreen.Size.y * scale));
            if (_streamRt == null || _streamRt.width != w || _streamRt.height != h)
            {
                if (_streamRt != null) { _streamRt.Release(); UnityEngine.Object.DestroyImmediate(_streamRt); }
                _streamRt = new RenderTexture(w, h, 0, RenderTextureFormat.ARGB32) { name = "unity-rt stream", hideFlags = HideFlags.HideAndDontSave };
                _streamRt.Create();
            }
            GameScreen.Render(_streamRt);
            var pixels = new NativeArray<byte>(w * h * 4, Allocator.Persistent, NativeArrayOptions.UninitializedMemory);
            var request = AsyncGPUReadback.RequestIntoNativeArray(ref pixels, _streamRt, 0, TextureFormat.RGBA32);
            Readbacks.Enqueue(new Readback { Request = request, Pixels = pixels, Width = w, Height = h, Frame = frame, Order = ++_captures, StartMs = now });
        }

        class Readback
        {
            public AsyncGPUReadbackRequest Request;
            public NativeArray<byte> Pixels;
            public int Width, Height, Frame, Order;
            public double StartMs;
        }

        /// <summary>
        /// [GPU 에서 가져온 화면을 JPEG 로 압축]
        /// - 완료 콜백은 게임 프레임이 돌 때만 온다. 일시정지, 프레임 진행 중에는 몇 프레임 전 화면에 머무르므로 매 Tick 직접 진행시킨다 (실측)
        /// </summary>
        static void FinishReadbacks(double now)
        {
            while (Readbacks.Count > 0)
            {
                var r = Readbacks.Peek();
                if (!r.Request.done) r.Request.Update();
                if (!r.Request.done && now - r.StartMs < 200) return;
                r.Request.WaitForCompletion();
                Readbacks.Dequeue();
                var pixels = r.Request.hasError ? null : r.Pixels.ToArray();
                r.Pixels.Dispose();
                if (pixels == null) continue; // 다음에 다시 찍는다
                Interlocked.Increment(ref _encoding);
                Task.Run(() =>
                {
                    try
                    {
                        var jpeg = ImageConversion.EncodeArrayToJPG(pixels, GraphicsFormat.R8G8B8A8_UNorm, (uint)r.Width, (uint)r.Height, 0, JpegQuality);
                        lock (FrameLock)
                        {
                            // 두 장을 동시에 압축하면 먼저 찍은 것이 나중에 끝날 수 있다
                            if (r.Order < _jpegOrder) return;
                            _jpegOrder = r.Order;
                            _jpeg = jpeg;
                            _jpegId++;
                            _shownFrame = r.Frame;
                            Monitor.PulseAll(FrameLock);
                        }
                    }
                    finally { Interlocked.Decrement(ref _encoding); }
                });
            }
        }

        class ShotRequest
        {
            public int Renders;
            public double StartMs;
            public readonly TaskCompletionSource<byte[]> Done = new TaskCompletionSource<byte[]>(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        static ShotRequest _shot;

        /// <summary>
        /// [한 장 저장용 캡처]
        /// - 첫 렌더는 Overlay UI 가 빠질 수 있어 버리고, 다음 Tick 의 렌더를 쓴다. 게임 프레임은 진행시키지 않는다
        /// - 셰이더가 컴파일 중이면 임시 색으로 나오므로 끝나기를 기다린다 (최대 10초)
        /// </summary>
        static void StepShot()
        {
            var shot = Volatile.Read(ref _shot);
            if (shot == null) return;
            try
            {
                if (_screenError != null) throw new InvalidOperationException(_screenError);
                double now = Clock.Elapsed.TotalMilliseconds;
                if (shot.Renders == 0) shot.StartMs = now;
                var rt = RenderTexture.GetTemporary(GameScreen.Size.x, GameScreen.Size.y, 0, RenderTextureFormat.ARGB32);
                try
                {
                    GameScreen.Render(rt);
                    shot.Renders++;
                    if (shot.Renders < 2 || (ShaderUtil.anythingCompiling && now - shot.StartMs < 10000)) return;
                    var active = RenderTexture.active;
                    var tex = new Texture2D(rt.width, rt.height, TextureFormat.RGB24, false);
                    RenderTexture.active = rt;
                    tex.ReadPixels(new Rect(0, 0, rt.width, rt.height), 0, 0);
                    RenderTexture.active = active;
                    var png = tex.EncodeToPNG();
                    UnityEngine.Object.DestroyImmediate(tex);
                    Volatile.Write(ref _shot, null);
                    shot.Done.SetResult(png);
                }
                finally { RenderTexture.ReleaseTemporary(rt); }
            }
            catch (Exception e) { Volatile.Write(ref _shot, null); shot.Done.SetException(e); }
        }

        // ---------------- 명령 (메인 스레드에서 실행) ----------------

        /// <summary>
        /// [게임 시작]
        /// - fast: 코드를 다시 불러오지 않고 시작한다 (Unity 의 Enter Play Mode 설정). 큰 프로젝트에서 8초가 1초로 준다 (실측)
        ///   이전 값이 static 에 남아 있을 수 있으면(_touched) 보통 방식으로 시작한다. 프로젝트가 이 설정을 스스로 켜 두었으면 그대로 따른다
        /// </summary>
        static string Play(string scene, bool fast)
        {
            if (EditorApplication.isPlaying)
            {
                if (!string.IsNullOrEmpty(scene)) throw new InvalidOperationException("실행 중에는 장면을 바꿔 시작할 수 없음. 먼저 정지");
                return null;
            }
            if (CompileFailed) throw new InvalidOperationException("컴파일 오류가 있어 시작할 수 없음");
            // batchmode 에디터는 저장되지 않은 빈 장면으로 열린다. 지정이 없으면 Build Settings 의 첫 장면을 연다
            if (string.IsNullOrEmpty(scene) && string.IsNullOrEmpty(SceneManager.GetActiveScene().path))
                foreach (var s in EditorBuildSettings.scenes)
                    if (s.enabled) { scene = s.path; break; }
            if (!string.IsNullOrEmpty(scene))
            {
                if (!File.Exists(scene)) throw new FileNotFoundException("장면 파일이 없음: " + scene);
                UnityEditor.SceneManagement.EditorSceneManager.OpenScene(scene);
            }
            RestorePlayOptions();
            bool enabled = EditorSettings.enterPlayModeOptionsEnabled;
            var options = EditorSettings.enterPlayModeOptions;
            _fast = fast && !_touched && !(enabled && options.HasFlag(EnterPlayModeOptions.DisableDomainReload));
            if (_fast)
            {
                _playOptions = (enabled, options);
                EditorSettings.enterPlayModeOptions = EnterPlayModeOptions.DisableDomainReload;
                EditorSettings.enterPlayModeOptionsEnabled = true;
            }
            EditorApplication.isPlaying = true;
            // 게임 시작을 막는 에디터 코드가 있으면 바로 취소된다
            if (!EditorApplication.isPlayingOrWillChangePlaymode) RestorePlayOptions();
            return null;
        }

        // 시작하지 못하고 끝나도 남지 않게, 시작한 뒤와 다시 시작하기 전, 코드를 다시 불러오기 전에 부른다
        static void RestorePlayOptions()
        {
            if (_playOptions == null) return;
            (EditorSettings.enterPlayModeOptionsEnabled, EditorSettings.enterPlayModeOptions) = _playOptions.Value;
            _playOptions = null;
        }

        static string Step()
        {
            if (!EditorApplication.isPlaying) throw new InvalidOperationException("실행 중이 아님");
            EditorApplication.isPaused = true;
            EditorApplication.Step();
            return null;
        }

        /// <summary>
        /// [패키지 다시 확인]
        /// - asset refresh 는 manifest 와 새 패키지 폴더를 반영하지 않는다
        /// - 끝난 것을 알려 주는 값이 없어, 뒤이어 넣은 목록 요청이 끝나면 끝난 것으로 본다 (요청은 차례로 처리된다)
        /// </summary>
        static string Resolve()
        {
            _resolveError = null;
            UnityEditor.PackageManager.Client.Resolve();
            _resolve = UnityEditor.PackageManager.Client.List(true);
            return null;
        }

        /// <summary>
        /// [바뀐 파일 임포트, 컴파일 시작]
        /// - 컴파일은 돌아온 뒤에도 이어진다. 끝난 것은 rt 가 상태로 확인한다
        /// - 공식 CLI 의 asset refresh 를 쓰지 않는 이유: 컴파일 오류가 있는 채로 켜면 CLI 서버가 없어, 고친 코드를 반영할 수 없다
        /// </summary>
        static string Refresh()
        {
            AssetDatabase.Refresh();
            _refreshes++;
            _refreshCompiling = EditorApplication.isCompiling;
            return null;
        }

        static string Resize(int width, int height)
        {
            if (_screenError != null) throw new InvalidOperationException(_screenError);
            if ((width == 0) != (height == 0) || width < 0 || height < 0 || width > 4096 || height > 4096)
                throw new ArgumentException("크기는 1 에서 4096 사이 (기본값으로 되돌리려면 0, 0)");
            _config.width = width;
            _config.height = height;
            WriteConfig();
            GameScreen.SetSize(width > 0 ? new Vector2Int(width, height) : GameScreen.DefaultSize());
            _lastCaptureMs = -1e9;
            return null;
        }

        /// <summary>
        /// [명령 처리]
        /// - 메인 스레드가 바쁘면 "접수됨" 으로 답한다. 실패로 답하면 나중에 실행된 것을 사용자가 모른다
        /// - 바로 앞에 같은 명령이 기다리는 중이면 새로 넣지 않는다. 여러 번 누른 것이 한꺼번에 실행되지 않게 한다
        /// - name 에 인자를 포함해, 인자가 다르면 다른 명령으로 본다
        /// </summary>
        static string Send(string name, Func<string> run)
        {
            Command c = null;
            _commandError = null; // 앞선 명령의 오류를 이번 명령의 것으로 읽지 않게 한다
            lock (QueueLock)
            {
                foreach (var q in Commands) c = q;
                if (c == null || c.Name != name) { c = new Command { Name = name, Run = run }; Commands.Enqueue(c); }
            }
            return c.Done.Task.Wait(CommandWaitMs) ? c.Done.Task.Result : "{\"ok\":true,\"accepted\":true}";
        }

        // ---------------- HTTP ----------------

        static void AcceptLoop(HttpListener listener)
        {
            while (listener.IsListening)
            {
                HttpListenerContext ctx;
                try { ctx = listener.GetContext(); }
                catch (Exception e) when (e is HttpListenerException || e is ObjectDisposedException || e is InvalidOperationException) { return; } // 닫힘
                Interlocked.Exchange(ref _lastRequestTicks, Clock.Elapsed.Ticks);
                // 상태는 여기서 바로 답한다. 스트림이 많아 스레드 풀이 차도 밀리지 않는다
                if (ctx.Request.HttpMethod == "GET" && ctx.Request.Url.AbsolutePath == "/state") Respond(ctx, 200, State());
                else ThreadPool.QueueUserWorkItem(_ => Handle(ctx, listener));
            }
        }

        static void Handle(HttpListenerContext ctx, HttpListener listener)
        {
            // 브라우저의 다른 웹 페이지가 보낸 요청을 막는다. 뷰어 서버와 rt 는 Origin 을 보내지 않는다
            if (ctx.Request.Headers["Origin"] != null) { Respond(ctx, 403, Fail("Origin 이 있는 요청은 받지 않음")); return; }
            var q = ctx.Request.QueryString;
            try
            {
                string route = ctx.Request.HttpMethod + " " + ctx.Request.Url.AbsolutePath;
                switch (route)
                {
                    case "GET /stream": Stream(ctx.Response, listener); return;
                    case "GET /shot": Shot(ctx); return;
                    case "GET /watch":
                        if (Watches.TryGetValue(q["id"] ?? "", out var w)) { Interlocked.Exchange(ref w.AskedTicks, Clock.Elapsed.Ticks); Respond(ctx, 200, w.Result ?? "{\"met\":false}"); }
                        else Respond(ctx, 200, "{\"met\":false,\"error\":\"조건 대기가 이미 끝남\"}");
                        return;
                    case "POST /unwatch": Watches.TryRemove(q["id"] ?? "", out _); Respond(ctx, 200, "{\"ok\":true}"); return;
                    case "POST /play": var scene = q["scene"]; bool fast = q["fast"] == "1"; Respond(ctx, 200, Send("play " + scene, () => Play(scene, fast))); return;
                    case "POST /stop": Respond(ctx, 200, Send("stop", () => { EditorApplication.isPlaying = false; return null; })); return;
                    case "POST /pause": Respond(ctx, 200, Send("pause", () => { EditorApplication.isPaused = true; return null; })); return;
                    case "POST /resume": Respond(ctx, 200, Send("resume", () => { EditorApplication.isPaused = false; return null; })); return;
                    case "POST /step": Respond(ctx, 200, Send("step", Step)); return;
                    case "POST /mute": Respond(ctx, 200, Send("mute", () => { EditorUtility.audioMasterMute = true; return null; })); return;
                    case "POST /unmute": Respond(ctx, 200, Send("unmute", () => { EditorUtility.audioMasterMute = false; return null; })); return;
                    case "POST /resolve": Respond(ctx, 200, Send("resolve", Resolve)); return;
                    case "POST /refresh": Respond(ctx, 200, Send("refresh", Refresh)); return;
                    case "POST /touched": _touched = true; Respond(ctx, 200, "{\"ok\":true}"); return;
                    case "POST /one-worker": Respond(ctx, 200, Send("one-worker", () => { AssetDatabase.DesiredWorkerCount = 1; AssetDatabase.ForceToDesiredWorkerCount(); return null; })); return;
                    case "POST /size": int width = int.Parse(q["width"]), height = int.Parse(q["height"]); Respond(ctx, 200, Send("size " + width + "x" + height, () => Resize(width, height))); return;
                    // 포트가 다른 프로그램과 겹쳤을 때 rt 가 부른다. 답을 보낸 뒤 옮긴다
                    case "POST /move-port": Respond(ctx, 200, "{\"ok\":true}"); lock (QueueLock) Commands.Enqueue(new Command { Name = "move-port", Run = () => { MovePort(); return null; } }); return;
                    default: Respond(ctx, 404, Fail("없는 주소: " + route)); return;
                }
            }
            catch (Exception e) { Respond(ctx, 500, Fail(e.Message)); }
        }

        static void Shot(HttpListenerContext ctx)
        {
            var mine = new ShotRequest();
            // 이미 찍는 중이면 그 결과를 같이 쓴다
            var shot = Interlocked.CompareExchange(ref _shot, mine, null) ?? mine;
            if (!shot.Done.Task.Wait(20000)) { Respond(ctx, 503, Fail("에디터가 바빠 20초 안에 화면을 그리지 못함")); return; }
            Respond(ctx, 200, "image/png", shot.Done.Task.Result);
        }

        static void Respond(HttpListenerContext ctx, int code, string json) { Respond(ctx, code, "application/json", Encoding.UTF8.GetBytes(json)); }

        static void Respond(HttpListenerContext ctx, int code, string type, byte[] body)
        {
            try
            {
                var res = ctx.Response;
                res.StatusCode = code;
                res.ContentType = type;
                res.ContentLength64 = body.Length;
                res.OutputStream.Write(body, 0, body.Length);
                res.Close();
            }
            catch (Exception e) when (e is IOException || e is HttpListenerException || e is ObjectDisposedException || e is InvalidOperationException) { /* 요청한 쪽이 먼저 끊음 */ }
        }

        // MJPEG: 새 프레임이 생길 때마다 한 장씩 보낸다. 느린 쪽은 밀린 프레임을 건너뛰고 최신 것만 받는다
        static void Stream(HttpListenerResponse res, HttpListener listener)
        {
            res.ContentType = "multipart/x-mixed-replace; boundary=rtframe";
            res.SendChunked = true;
            Interlocked.Increment(ref _streamClients);
            try
            {
                var output = res.OutputStream;
                // 보는 사람이 없는 동안 쌓인 옛 프레임은 보내지 않는다
                int sent;
                lock (FrameLock) sent = _jpegId;
                while (listener.IsListening)
                {
                    byte[] jpeg;
                    lock (FrameLock)
                    {
                        if (_jpegId == sent) Monitor.Wait(FrameLock, 1000);
                        if (_jpegId == sent) continue;
                        jpeg = _jpeg;
                        sent = _jpegId;
                    }
                    var head = Encoding.ASCII.GetBytes("--rtframe\r\nContent-Type: image/jpeg\r\nContent-Length: " + jpeg.Length + "\r\n\r\n");
                    output.Write(head, 0, head.Length);
                    output.Write(jpeg, 0, jpeg.Length);
                    output.Write(new byte[] { 13, 10 }, 0, 2);
                    output.Flush();
                }
            }
            catch (Exception e) when (e is IOException || e is HttpListenerException || e is ObjectDisposedException || e is InvalidOperationException) { /* 보는 쪽이 끊음 */ }
            finally
            {
                Interlocked.Decrement(ref _streamClients);
                try { res.Close(); } catch (Exception e) when (e is IOException || e is HttpListenerException || e is ObjectDisposedException || e is InvalidOperationException) { }
            }
        }

        // ---------------- JSON ----------------

        static string Json(bool b) { return b ? "true" : "false"; }

        static string Json(List<string> list)
        {
            var parts = new string[Math.Min(list.Count, 20)];
            for (int i = 0; i < parts.Length; i++) parts[i] = Json(list[i]);
            return "[" + string.Join(",", parts) + "]";
        }

        static string Json(string s)
        {
            if (s == null) return "null";
            var b = new StringBuilder("\"");
            foreach (char c in s)
            {
                if (c == '"' || c == '\\') b.Append('\\').Append(c);
                else if (c < ' ') b.Append("\\u").Append(((int)c).ToString("x4"));
                else b.Append(c);
            }
            return b.Append('"').ToString();
        }
    }
}
