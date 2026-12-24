using System;
using System.Reflection;
using UnityEditor;
using UnityEngine;

namespace UnityRt
{
    /// <summary>
    /// [창 없는 게임 화면]
    /// - Unity 의 Game 창이 쓰는 내부 함수를 창 없이 불러 카메라 전부, Overlay UI, IMGUI 를 한 장에 그린다
    /// - 게임이 보는 해상도(Screen, Canvas, Camera)를 지정한다. 지정하지 않으면 batchmode 는 640x480 이다
    /// - 공개 API 로는 되지 않는다: ScreenCapture 는 빈 화면, Camera.Render 는 Overlay UI 가 빠짐 (6000.3 실측)
    /// </summary>
    static class GameScreen
    {
        const BindingFlags Any = BindingFlags.Static | BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;
        delegate void RenderFn(RenderTexture target, int targetDisplay, Vector2 mousePosition, bool gizmos, bool renderIMGUI);

        static Type _hostView;
        static MethodInfo _setWindow, _setMainSize, _setDisplaySize, _focusInstance;
        static FieldInfo _focusInPlay;
        static RenderFn _renderAll;
        static RenderTexture _full;

        public static Vector2Int Size { get; private set; }

        /// <summary>
        /// [내부 함수 찾기]
        /// - 하나라도 없으면 이름과 Unity 버전을 담아 실패한다. 이 경우 화면만 못 보고 조작은 된다
        /// </summary>
        public static void Init()
        {
            var editor = typeof(EditorWindow).Assembly;
            _hostView = Need(editor.GetType("UnityEditor.HostView"), "HostView");
            _setWindow = Need(_hostView.GetMethod("SetWindow", Any), "SetWindow");
            _setMainSize = Need(_hostView.GetMethod("SetMainPlayModeViewSize", Any), "SetMainPlayModeViewSize");
            _setDisplaySize = Need(_hostView.GetMethod("SetDisplayViewSize", Any), "SetDisplayViewSize");
            var focus = Need(editor.GetType("UnityEditor.WindowFocusState"), "WindowFocusState");
            _focusInstance = Need(focus.GetMethod("get_instance", Any), "WindowFocusState.instance");
            _focusInPlay = Need(focus.GetField("m_CurrentlyInPlayMode", Any), "m_CurrentlyInPlayMode");
            var render = Need(typeof(EditorGUIUtility).GetMethod("RenderPlayModeViewCamerasInternal", Any), "RenderPlayModeViewCamerasInternal");
            _renderAll = (RenderFn)Delegate.CreateDelegate(typeof(RenderFn), render);
        }

        static T Need<T>(T found, string name) where T : class
        {
            if (found == null) throw new MissingMemberException("Unity " + Application.unityVersion + " 에 화면 캡처용 내부 함수 " + name + " 가 없음");
            return found;
        }

        /// <summary>
        /// [게임 해상도 지정]
        /// - Screen 은 다음 프레임부터 바뀌고 Play 시작 뒤에도 유지된다
        /// - 두 함수를 다 불러야 한다. 앞의 것만 부르면 Screen 만 바뀌고 Canvas, Camera 는 그대로다 (실측)
        /// - 빈 창에 붙이는 과정(SetWindow)이 없으면 옛 엔진에서는 바뀌지 않고 640x480 그대로다 (2022.3 실측. 6000.3 부터는 없어도 된다)
        /// </summary>
        public static void SetSize(Vector2Int size)
        {
            var view = ScriptableObject.CreateInstance(_hostView);
            view.hideFlags = HideFlags.HideAndDontSave;
            try
            {
                _setWindow.Invoke(view, new object[] { null });
                var v = new Vector2(size.x, size.y);
                _setMainSize.Invoke(view, new object[] { v });
                _setDisplaySize.Invoke(view, new object[] { 0, v });
                Size = size;
            }
            finally { UnityEngine.Object.DestroyImmediate(view); }
        }

        /// <summary>
        /// [재개할 때 Game 창이 생기지 않게 막기]
        /// - isPaused 를 false 로 정할 때 이 값이 false 면 Unity 가 Game 창을 만들어 사용자 화면에 띄운다. 멈춰 있지 않았어도 그렇다 (실측). 게임 중 매 Tick 부른다
        /// </summary>
        public static void PreventGameWindow()
        {
            _focusInPlay.SetValue(_focusInstance.Invoke(null, null), true);
        }

        /// <summary>
        /// [화면 그리기]
        /// - output 은 게임 해상도와 비율이 같아야 한다. 크기는 작아도 된다
        /// - 로드 뒤 첫 호출은 Overlay UI 가 빠질 수 있다 (실측). 한 장만 필요하면 다음 Tick 에 한 번 더 부른 것을 쓴다
        /// </summary>
        public static void Render(RenderTexture output)
        {
            if (_full == null || _full.width != Size.x || _full.height != Size.y)
            {
                Release();
                _full = new RenderTexture(Size.x, Size.y, 24, RenderTextureFormat.ARGB32) { name = "unity-rt screen", hideFlags = HideFlags.HideAndDontSave };
                _full.Create();
            }
            var active = RenderTexture.active;
            RenderTexture.active = _full;
            GL.Clear(true, true, Color.black);
            RenderTexture.active = null;
            _renderAll(_full, 0, Vector2.zero, false, true);
            // Metal, Direct3D 는 결과가 위아래로 뒤집혀 나온다
            if (SystemInfo.graphicsUVStartsAtTop) Graphics.Blit(_full, output, new Vector2(1, -1), new Vector2(0, 1));
            else Graphics.Blit(_full, output);
            RenderTexture.active = active;
        }

        public static void Release()
        {
            if (_full == null) return;
            _full.Release();
            UnityEngine.Object.DestroyImmediate(_full);
            _full = null;
        }

        /// <summary>
        /// [프로젝트 설정으로 고른 기본 해상도]
        /// - 화면 방향이 한쪽으로 정해져 있으면 그 방향
        /// - 둘 다 허용이면 WebGL, 창 모드 데스크톱은 설정된 크기, 나머지는 가로
        /// </summary>
        public static Vector2Int DefaultSize()
        {
            var portrait = new Vector2Int(1080, 1920);
            var landscape = new Vector2Int(1920, 1080);
            switch (PlayerSettings.defaultInterfaceOrientation)
            {
                case UIOrientation.Portrait:
                case UIOrientation.PortraitUpsideDown: return portrait;
                case UIOrientation.LandscapeLeft:
                case UIOrientation.LandscapeRight: return landscape;
            }
            bool p = PlayerSettings.allowedAutorotateToPortrait || PlayerSettings.allowedAutorotateToPortraitUpsideDown;
            bool l = PlayerSettings.allowedAutorotateToLandscapeLeft || PlayerSettings.allowedAutorotateToLandscapeRight;
            if (p != l) return p ? portrait : landscape;
            var target = EditorUserBuildSettings.activeBuildTarget;
            if (target == BuildTarget.WebGL) return new Vector2Int(PlayerSettings.defaultWebScreenWidth, PlayerSettings.defaultWebScreenHeight);
            if (BuildPipeline.GetBuildTargetGroup(target) == BuildTargetGroup.Standalone && !PlayerSettings.defaultIsNativeResolution)
                return new Vector2Int(PlayerSettings.defaultScreenWidth, PlayerSettings.defaultScreenHeight);
            return landscape;
        }
    }
}
