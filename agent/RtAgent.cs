// unity-rt 에디터 에이전트
// - 사용자 프로젝트에 파일로 들어가지 않는다. rt 가 컴파일한 dll 을 Unity CLI script eval 로 슬롯 에디터에 올린다.
// - 도메인 리로드 때 스스로 내려가고, rt 가 다시 올린다.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using UnityEditor;
using UnityEngine;
using UnityEngine.Experimental.Rendering;
using UnityEngine.Rendering;

namespace UnityRt
{
    public static class Agent
    {
        const int Width = 1280;
        const int Height = 720;
        const int JpegQuality = 70;

        static HttpListener _listener;
        static Thread _acceptThread;
        static int _port;
        static readonly ConcurrentQueue<Action> MainQueue = new ConcurrentQueue<Action>();
        static readonly Stopwatch Clock = Stopwatch.StartNew();

        // 최신 프레임 (워커 스레드가 쓰고 HTTP 스레드가 읽음)
        static readonly object FrameLock = new object();
        static byte[] _latestJpeg;
        static int _latestFrameId;
        static int _latestGameFrame;

        // 메인 스레드 전용
        static RenderTexture _rt;
        static double _lastCaptureMs;
        static int _readbackInFlight;
        static int _lastCapturedGameFrame = -1;
        static int _streamClients;
        static double _captureIntervalMs = 1000.0 / 30.0;
        static readonly Queue<double> CaptureTimes = new Queue<double>();
        static string _lastError;
        static int _targetFrameRate = 60;

        // 뷰어 heartbeat: 뷰어는 2초마다 /state 를 부른다. 이 시간 동안 아무 요청도 없으면 뷰어가 죽은 것으로 보고 에디터를 끈다
        const double HeartbeatTimeoutMs = 60000;
        static long _lastRequestTicks;

        /// <summary>
        /// [에이전트 시작]
        /// - 같은 포트로 이미 돌고 있으면 그대로 두고 상태만 반환
        /// - 반환값: 상태 문자열
        /// </summary>
        public static string Start(int port)
        {
            if (_listener != null && _listener.IsListening && _port == port)
                return "already running on " + port;
            Stop();

            _port = port;
            Interlocked.Exchange(ref _lastRequestTicks, Clock.Elapsed.Ticks);
            _listener = new HttpListener();
            _listener.Prefixes.Add("http://127.0.0.1:" + port + "/");
            _listener.Start();
            _acceptThread = new Thread(AcceptLoop) { IsBackground = true, Name = "unity-rt accept" };
            _acceptThread.Start();

            EditorApplication.update -= Tick;
            EditorApplication.update += Tick;
            AssemblyReloadEvents.beforeAssemblyReload -= Stop;
            AssemblyReloadEvents.beforeAssemblyReload += Stop;
            EditorApplication.playModeStateChanged -= OnPlayModeChanged;
            EditorApplication.playModeStateChanged += OnPlayModeChanged;
            // Play 도중 재주입되면 EnteredPlayMode 를 이미 지나쳤으므로 여기서 적용
            if (EditorApplication.isPlaying && _targetFrameRate > 0)
                Application.targetFrameRate = _targetFrameRate;
            return "started on " + port;
        }

        /// <summary>
        /// [에이전트 중지]
        /// - 도메인 리로드 직전에도 불린다. 소켓을 닫아야 다음 주입이 같은 포트를 쓸 수 있다
        /// </summary>
        public static void Stop()
        {
            EditorApplication.update -= Tick;
            EditorApplication.playModeStateChanged -= OnPlayModeChanged;
            AssemblyReloadEvents.beforeAssemblyReload -= Stop;
            try { _listener?.Stop(); _listener?.Close(); } catch (Exception) { /* 이미 닫힌 소켓 */ }
            _listener = null;
            if (_rt != null) { _rt.Release(); UnityEngine.Object.DestroyImmediate(_rt); _rt = null; }
        }

        static void OnPlayModeChanged(PlayModeStateChange s)
        {
            if (s == PlayModeStateChange.EnteredPlayMode && _targetFrameRate > 0)
                Application.targetFrameRate = _targetFrameRate;
        }

        // ---------------- 메인 스레드 ----------------

        static void Tick()
        {
            while (MainQueue.TryDequeue(out var a))
            {
                try { a(); } catch (Exception e) { _lastError = e.Message; }
            }
            double now = Clock.Elapsed.TotalMilliseconds;
            if (HeartbeatLost(now)) return;
            // 다른 경로(Unity 내부)로 Game 창이 생겨도 0.5초 안에 닫는다
            if (now - _lastWindowCheckMs > 500)
            {
                _lastWindowCheckMs = now;
                CloseGameViews();
            }
            if (Volatile.Read(ref _streamClients) == 0) return;

            int gameFrame = Time.frameCount;
            bool paused = EditorApplication.isPlaying && EditorApplication.isPaused;
            // 일시정지 중에는 프레임이 바뀔 때만 (1프레임 진행 직후) 다시 찍는다
            if (paused && gameFrame == _lastCapturedGameFrame) return;
            if (now - _lastCaptureMs < _captureIntervalMs) return;
            if (Volatile.Read(ref _readbackInFlight) > 1) return;
            _lastCaptureMs = now;
            Capture(gameFrame);
        }

        /// <summary>
        /// [뷰어 heartbeat 끊김 처리]
        /// - batchmode 슬롯 에디터에서 뷰어 요청이 HeartbeatTimeoutMs 동안 없으면 에디터를 끈다 (뷰어가 비정상 종료돼 혼자 남은 경우)
        /// - 요청 시각은 HTTP 스레드가 기록하므로 메인 스레드가 오래 막혀도 오판하지 않는다
        /// - GUI 에디터에 주입된 경우 사용자의 에디터이므로 끄지 않는다
        /// - 반환값: 에디터를 끄기 시작했으면 true
        /// </summary>
        static bool HeartbeatLost(double nowMs)
        {
            if (!Application.isBatchMode) return false;
            double last = TimeSpan.FromTicks(Interlocked.Read(ref _lastRequestTicks)).TotalMilliseconds;
            if (nowMs - last < HeartbeatTimeoutMs) return false;
            UnityEngine.Debug.Log("[unity-rt] 뷰어 heartbeat 가 " + (int)((nowMs - last) / 1000) + "초 동안 없어 슬롯 에디터를 종료함");
            Stop();
            EditorApplication.Exit(0);
            return true;
        }

        static readonly Type GameViewType = typeof(EditorWindow).Assembly.GetType("UnityEditor.GameView");
        static double _lastWindowCheckMs;

        /// <summary>
        /// [batchmode 에디터의 Game 창 닫기]
        /// - 일시정지를 풀면 Unity 가 Play 화면용 Game 창을 찾고, 없으면 새로 만들어 화면에 띄운다 (batchmode 도 동일, 실측)
        /// - 캡처는 카메라를 직접 렌더하므로 Game 창이 필요 없다
        /// - GUI 에디터에 주입된 경우 사용자의 창이므로 건드리지 않는다
        /// </summary>
        static void CloseGameViews()
        {
            if (!Application.isBatchMode || GameViewType == null) return;
            foreach (var o in Resources.FindObjectsOfTypeAll(GameViewType))
                ((EditorWindow)o).Close();
        }

        static Camera FindCamera()
        {
            if (Camera.main != null && Camera.main.isActiveAndEnabled) return Camera.main;
            foreach (var c in Camera.allCameras)
                if (c.isActiveAndEnabled && c.targetTexture == null) return c;
            return null;
        }

        static void Capture(int gameFrame)
        {
            var cam = FindCamera();
            if (cam == null) { _lastError = "no active camera"; return; }
            if (_rt == null)
            {
                _rt = new RenderTexture(Width, Height, 24, RenderTextureFormat.ARGB32) { name = "unity-rt capture" };
                _rt.Create();
            }
            var prev = cam.targetTexture;
            cam.targetTexture = _rt;
            cam.Render();
            cam.targetTexture = prev;
            _lastCapturedGameFrame = gameFrame;
            Interlocked.Increment(ref _readbackInFlight);
            AsyncGPUReadback.Request(_rt, 0, TextureFormat.RGBA32, req =>
            {
                if (req.hasError) { Interlocked.Decrement(ref _readbackInFlight); _lastError = "readback failed"; return; }
                var pixels = req.GetData<byte>().ToArray();
                Task.Run(() =>
                {
                    try
                    {
                        var jpg = ImageConversion.EncodeArrayToJPG(pixels, GraphicsFormat.R8G8B8A8_UNorm, Width, Height, 0, JpegQuality);
                        lock (FrameLock)
                        {
                            _latestJpeg = jpg;
                            _latestFrameId++;
                            _latestGameFrame = gameFrame;
                            Monitor.PulseAll(FrameLock);
                        }
                    }
                    catch (Exception e) { _lastError = e.Message; }
                    finally { Interlocked.Decrement(ref _readbackInFlight); }
                });
                lock (CaptureTimes)
                {
                    CaptureTimes.Enqueue(Clock.Elapsed.TotalMilliseconds);
                    while (CaptureTimes.Count > 60) CaptureTimes.Dequeue();
                }
            });
        }

        static double StreamFps()
        {
            lock (CaptureTimes)
            {
                if (CaptureTimes.Count < 2) return 0;
                var arr = CaptureTimes.ToArray();
                double span = arr[arr.Length - 1] - arr[0];
                return span <= 0 ? 0 : (arr.Length - 1) * 1000.0 / span;
            }
        }

        // 메인 스레드에서 실행하고 결과를 기다린다
        static string OnMain(Func<string> f)
        {
            var tcs = new TaskCompletionSource<string>();
            MainQueue.Enqueue(() =>
            {
                try { tcs.SetResult(f()); } catch (Exception e) { tcs.SetException(e); }
            });
            if (!tcs.Task.Wait(3000)) throw new TimeoutException("main thread busy");
            return tcs.Task.Result;
        }

        /// <summary>
        /// [Play 시작]
        /// - 열린 씬이 저장되지 않은 빈 씬이면 Build Settings 의 첫 활성 씬을 연다 (batchmode 에디터는 빈 씬으로 열림)
        /// - 반환값: 연 씬 경로를 담은 JSON
        /// </summary>
        static string Play()
        {
            string opened = null;
            if (string.IsNullOrEmpty(UnityEngine.SceneManagement.SceneManager.GetActiveScene().path))
            {
                foreach (var s in EditorBuildSettings.scenes)
                {
                    if (!s.enabled) continue;
                    UnityEditor.SceneManagement.EditorSceneManager.OpenScene(s.path);
                    opened = s.path;
                    break;
                }
            }
            EditorApplication.isPlaying = true;
            return "{\"ok\":true,\"openedScene\":" + (opened == null ? "null" : "\"" + opened + "\"") + "}";
        }

        static string StateJson()
        {
            int jpegFrame;
            lock (FrameLock) jpegFrame = _latestGameFrame;
            return "{" +
                   "\"isPlaying\":" + (EditorApplication.isPlaying ? "true" : "false") +
                   ",\"isPaused\":" + (EditorApplication.isPaused ? "true" : "false") +
                   ",\"frame\":" + Time.frameCount +
                   ",\"scene\":\"" + UnityEngine.SceneManagement.SceneManager.GetActiveScene().path + "\"" +
                   ",\"shownFrame\":" + jpegFrame +
                   ",\"streamFps\":" + StreamFps().ToString("F1", System.Globalization.CultureInfo.InvariantCulture) +
                   ",\"clients\":" + Volatile.Read(ref _streamClients) +
                   ",\"lastError\":" + (_lastError == null ? "null" : "\"" + _lastError.Replace("\"", "'") + "\"") +
                   "}";
        }

        // ---------------- HTTP ----------------

        static void AcceptLoop()
        {
            var listener = _listener;
            while (listener != null && listener.IsListening)
            {
                HttpListenerContext ctx;
                try { ctx = listener.GetContext(); }
                catch (Exception) { return; }
                Interlocked.Exchange(ref _lastRequestTicks, Clock.Elapsed.Ticks);
                ThreadPool.QueueUserWorkItem(_ => Handle(ctx));
            }
        }

        static void Handle(HttpListenerContext ctx)
        {
            var res = ctx.Response;
            res.AddHeader("Access-Control-Allow-Origin", "*");
            res.AddHeader("Cache-Control", "no-store");
            try
            {
                string path = ctx.Request.Url.AbsolutePath;
                string method = ctx.Request.HttpMethod;
                if (method == "GET" && path == "/stream") { Stream(res); return; }
                if (method == "GET" && path == "/frame.jpg") { Frame(res); return; }

                string body;
                switch (method + " " + path)
                {
                    case "GET /state": body = OnMain(StateJson); break;
                    case "POST /play": body = OnMain(Play); break;
                    case "POST /stop": body = OnMain(() => { EditorApplication.isPlaying = false; return "{\"ok\":true}"; }); break;
                    case "POST /pause": body = OnMain(() => { EditorApplication.isPaused = true; return StateJson(); }); break;
                    case "POST /resume": body = OnMain(() => { EditorApplication.isPaused = false; CloseGameViews(); return StateJson(); }); break;
                    case "POST /step":
                        body = OnMain(() =>
                        {
                            if (!EditorApplication.isPlaying) return "{\"ok\":false,\"error\":\"not playing\"}";
                            EditorApplication.isPaused = true;
                            EditorApplication.Step();
                            return StateJson();
                        });
                        break;
                    default:
                        res.StatusCode = 404; body = "{\"error\":\"not found\"}"; break;
                }
                Write(res, "application/json", Encoding.UTF8.GetBytes(body));
            }
            catch (Exception e)
            {
                try { res.StatusCode = 500; Write(res, "application/json", Encoding.UTF8.GetBytes("{\"error\":\"" + e.Message.Replace("\"", "'") + "\"}")); }
                catch (Exception) { /* 연결이 이미 끊김 */ }
            }
        }

        static void Write(HttpListenerResponse res, string type, byte[] bytes)
        {
            res.ContentType = type;
            res.ContentLength64 = bytes.Length;
            res.OutputStream.Write(bytes, 0, bytes.Length);
            res.Close();
        }

        static void Frame(HttpListenerResponse res)
        {
            byte[] jpg;
            lock (FrameLock) jpg = _latestJpeg;
            if (jpg == null) { res.StatusCode = 204; res.Close(); return; }
            Write(res, "image/jpeg", jpg);
        }

        // MJPEG: 새 프레임이 생길 때마다 한 장씩 보낸다
        static void Stream(HttpListenerResponse res)
        {
            const string boundary = "rtframe";
            res.ContentType = "multipart/x-mixed-replace; boundary=" + boundary;
            res.SendChunked = true;
            Interlocked.Increment(ref _streamClients);
            try
            {
                var output = res.OutputStream;
                int sentId = -1;
                while (_listener != null && _listener.IsListening)
                {
                    byte[] jpg; int id; int gf;
                    lock (FrameLock)
                    {
                        while (_latestFrameId == sentId && _listener != null)
                            Monitor.Wait(FrameLock, 1000);
                        jpg = _latestJpeg; id = _latestFrameId; gf = _latestGameFrame;
                    }
                    if (jpg == null || id == sentId) continue;
                    var head = Encoding.ASCII.GetBytes("--" + boundary + "\r\nContent-Type: image/jpeg\r\nContent-Length: " + jpg.Length + "\r\nX-Game-Frame: " + gf + "\r\n\r\n");
                    output.Write(head, 0, head.Length);
                    output.Write(jpg, 0, jpg.Length);
                    output.Write(new byte[] { 13, 10 }, 0, 2);
                    output.Flush();
                    sentId = id;
                }
            }
            catch (Exception) { /* 뷰어가 연결을 끊음 */ }
            finally
            {
                Interlocked.Decrement(ref _streamClients);
                try { res.Close(); } catch (Exception) { }
            }
        }
    }
}
