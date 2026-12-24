// 게임 화면에서 누를 수 있는 것 찾기, 이름이나 글자로 누르기
using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Text.RegularExpressions;
using UnityEditor;
using UnityEngine;
using UnityEngine.UIElements;

namespace UnityRt
{
    /// <summary>
    /// [누를 수 있는 것]
    /// - UGUI, UI Toolkit, 물체(OnMouseDown 이나 포인터 이벤트를 받는 Collider). IMGUI(OnGUI)는 위치를 알 수 없어 좌표로 누른다
    /// - UGUI 는 패키지라 없는 프로젝트도 있다. 참조하지 않고 이름으로 찾는다
    /// </summary>
    static class GameUi
    {
        const BindingFlags Any = BindingFlags.Static | BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic;

        // 하려는 입력. 받을 수 있는 것이 서로 다르다. Tap 은 왼쪽 누르기, Right 는 오른쪽 누르기
        public enum Act { Tap, Right, Drag, Move, Scroll }

        public class Target
        {
            public string Name, Parent;
            public List<string> Texts = new List<string>();
            // 누를 자리. 화면 왼쪽 아래 기준 픽셀
            public Vector2 At;
            // 지금 누를 수 없는 이유. 없으면 null
            public string Blocked;

            public bool Is(string wanted)
            {
                return Same(Name, wanted) || Texts.Any(t => Same(t, wanted)) || (Parent != null && Same(Parent + "/" + Name, wanted));
            }

            /// <summary>
            /// [누를 자리 정하기]
            /// - place: 크기에 대한 비율을 화면 좌표로 바꾼다. why: 그 자리를 누를 수 없는 이유. 누를 수 있으면 null
            /// - 누를 수 있는 자리가 없으면 가운데와 그 이유가 남는다
            /// </summary>
            public void Aim(Func<Vector2, Vector2> place, Func<Vector2, string> why)
            {
                foreach (var part in Parts)
                {
                    var at = place(part);
                    string blocked = why(at);
                    if (blocked != null && part != Parts[0]) continue;
                    At = at;
                    Blocked = blocked;
                    if (blocked == null) return;
                }
            }

            // 왼쪽 위 기준 좌표. 저장한 화면 그림에서 보이는 위치와 같다
            public string Point { get { return Mathf.RoundToInt(At.x) + "," + Mathf.RoundToInt(GameScreen.Size.y - At.y); } }

            // 큰 버튼은 글자가 많다. 앞의 것만 보여 준다
            public string Text { get { return string.Join(" / ", Texts.Take(4)); } }

            public string Label { get { return Name + (Texts.Count > 0 ? " \"" + Text + "\"" : ""); } }

            public override string ToString() { return Point + " " + Label; }
        }

        static bool Same(string a, string b) { return string.Equals(Clean(a), Clean(b), StringComparison.OrdinalIgnoreCase); }

        // 서식 태그와 줄바꿈을 뺀 글자
        static string Clean(string text) { return Regex.Replace(Regex.Replace(text ?? "", "<[^<>]*>", ""), @"\s+", " ").Trim(); }

        // 켜져 있는 것만. FindObjectsByType 은 Unity 버전마다 인자가 다르다
        static IEnumerable<T> Active<T>() where T : MonoBehaviour { return Resources.FindObjectsOfTypeAll<T>().Where(b => b.isActiveAndEnabled && b.gameObject.scene.IsValid()); }

        static bool OnScreen(Vector2 p) { return p.x >= 0 && p.y >= 0 && p.x < GameScreen.Size.x && p.y < GameScreen.Size.y; }

        // 눌러 볼 자리. 목록에서 잘려 일부만 보이는 것도 있어 가운데가 안 되면 네 방향을 더 본다
        static readonly Vector2[] Parts = { new Vector2(.5f, .5f), new Vector2(.5f, .8f), new Vector2(.5f, .2f), new Vector2(.2f, .5f), new Vector2(.8f, .5f) };

        // ---------------- UGUI ----------------

        static Type U(string name) { return Type.GetType("UnityEngine." + name + ", UnityEngine.UI"); }
        static readonly Type EventSystem = U("EventSystems.EventSystem"), Raycaster = U("EventSystems.BaseRaycaster"), Graphic = U("UI.Graphic"), Selectable = U("UI.Selectable");
        static readonly Type Click = U("EventSystems.IPointerClickHandler"), Drag = U("EventSystems.IDragHandler"), Wheel = U("EventSystems.IScrollHandler"), Enter = U("EventSystems.IPointerEnterHandler");
        static readonly Type[] PressHandlers = { Click, U("EventSystems.IPointerDownHandler") }, MouseHandlers = PressHandlers.Concat(new[] { Drag, U("EventSystems.IDropHandler"), Wheel, Enter }).ToArray();
        static readonly Type[] Masks = { U("UI.RectMask2D"), U("UI.Mask") };

        /// <summary>
        /// [그 입력의 대상이 되는 이벤트]
        /// - 왼쪽 누르기 말고는 누르지 못하는 것도 대상이다: 목록(ScrollRect), 놓는 칸, 툴팁. 오른쪽 버튼도 마우스가 올라가 있을 때 버튼을 직접 읽는 게임이 많다
        /// - 반환값: 그 입력을 받는 것부터. 좌표로 했을 때 무엇이 받았는지 알리는 데 쓴다
        /// </summary>
        static IEnumerable<Type> HandlersOf(Act act)
        {
            if (act == Act.Tap) return PressHandlers;
            var first = act == Act.Drag ? Drag : act == Act.Scroll ? Wheel : act == Act.Move ? Enter : Click;
            return MouseHandlers.OrderByDescending(h => h == first);
        }

        static Component CurrentEventSystem { get { return EventSystem?.GetProperty("current").GetValue(null) as Component; } }

        /// <summary>
        /// [그 자리에서 입력을 받는 것]
        /// - 맨 위에 있는 것이 먼저 온다. EventSystem 이 없으면 빈 목록
        /// - UGUI 말고도 나온다: 물체(PhysicsRaycaster 를 쓰는 프로젝트), UI Toolkit 패널
        /// </summary>
        static List<GameObject> Hits(Vector2 at)
        {
            var system = CurrentEventSystem;
            if (system == null) return new List<GameObject>();
            var data = Activator.CreateInstance(U("EventSystems.PointerEventData"), new object[] { system });
            data.GetType().GetProperty("position").SetValue(data, at);
            var hits = (System.Collections.IList)Activator.CreateInstance(typeof(List<>).MakeGenericType(U("EventSystems.RaycastResult")));
            EventSystem.GetMethod("RaycastAll").Invoke(system, new object[] { data, hits });
            return hits.Cast<object>().Select(h => (GameObject)h.GetType().GetProperty("gameObject").GetValue(h)).ToList();
        }

        // 맨 위에 있는 것에서 부모로 올라가며 이벤트를 받는 첫 오브젝트. Unity 가 받을 곳을 정하는 방법과 같다
        static GameObject Receiver(GameObject top, Type handler)
        {
            for (var t = top.transform; t != null; t = t.parent)
                if (t.GetComponents(handler).Any(c => !(c is Behaviour b) || b.isActiveAndEnabled)) return t.gameObject;
            return null;
        }

        // top 이 맨 위에 있을 때 go 가 받는지. 마우스가 올라간 것은 부모 모두가 받는다
        static bool Receives(GameObject go, GameObject top, Type handler)
        {
            return handler == Enter ? top.transform.IsChildOf(go.transform) && Receiver(go, Enter) == go : Receiver(top, handler) == go;
        }

        /// <summary>
        /// [눌러도 받지 못하는 이유]
        /// - top: 그 자리에서 대신 받는 것. 원인이 다른데 가려졌다고 하면 엉뚱한 곳을 찾게 된다. 목록에서 잘린 자리에는 뒤에 있는 것이 나온다
        /// </summary>
        static string WhyNot(GameObject go, GameObject top, Vector2 at, Camera camera)
        {
            if (CurrentEventSystem == null) return "EventSystem 이 꺼져 있음";
            // 안쪽 Canvas 의 그림은 바깥 Canvas 의 레이캐스터가 찾지 않는다
            var canvas = go.GetComponentsInParent<Canvas>().FirstOrDefault(c => c.isActiveAndEnabled);
            if (canvas == null) return "화면에 없음: Canvas 가 꺼짐";
            if (!canvas.GetComponents(Raycaster).Any(r => ((Behaviour)r).isActiveAndEnabled)) return "입력을 받지 않음: Canvas " + canvas.name + " 에 켜진 GraphicRaycaster 가 없음";
            if (!go.GetComponentsInChildren(Graphic).Any(g => (bool)Graphic.GetProperty("raycastTarget").GetValue(g))) return "Raycast Target 이 켜진 그림이 없음";
            foreach (var group in go.GetComponentsInParent<CanvasGroup>().Where(g => g.enabled))
            {
                if (!group.blocksRaycasts) return "입력을 받지 않음: " + group.name + " 의 CanvasGroup 에서 Blocks Raycasts 가 꺼짐";
                if (group.ignoreParentGroups) break;
            }
            foreach (var mask in go.GetComponentsInParent<ICanvasRaycastFilter>().Where(f => Masks.Any(m => m.IsInstanceOfType(f))))
                if (!mask.IsRaycastLocationValid(at, camera)) return "잘려서 안 보임: " + ((Component)mask).name + " 밖";
            return !OnScreen(at) ? "화면 밖" : top == null ? "입력을 받지 않음" : "가려짐: " + top.name;
        }

        static Target Ugui(GameObject go, HashSet<GameObject> all, Act act)
        {
            var canvas = go.GetComponentInParent<Canvas>();
            if (canvas == null) return null;
            canvas = canvas.rootCanvas;
            var camera = canvas.renderMode == RenderMode.ScreenSpaceOverlay ? null : canvas.worldCamera != null ? canvas.worldCamera : canvas.renderMode == RenderMode.WorldSpace ? Camera.main : null;
            if (canvas.targetDisplay != 0 || (camera != null && camera.targetTexture != null)) return null;
            var rect = (RectTransform)go.transform;
            // 이벤트를 받는 오브젝트는 크기가 없고 자식 그림만 있는 구조도 있다
            if (rect.rect.width < 1 || rect.rect.height < 1) rect = go.GetComponentsInChildren(Graphic).Select(g => (RectTransform)g.transform).FirstOrDefault(r => r.rect.width >= 1 && r.rect.height >= 1);
            if (rect == null) return null;
            var target = Describe(go, all);
            target.Aim(part => RectTransformUtility.WorldToScreenPoint(camera, rect.TransformPoint(Rect.NormalizedToPoint(rect.rect, part))), at =>
            {
                var top = OnScreen(at) ? Hits(at).FirstOrDefault() : null;
                return top != null && HandlersOf(act).Any(h => Receives(go, top, h)) ? null : WhyNot(go, top, at, camera);
            });
            // 눌리지 않는 버튼도 툴팁은 뜨고, 그 위에서 굴린 휠은 목록이 받는다
            if (act != Act.Move && act != Act.Scroll && target.Blocked == null && Selectable != null && go.GetComponent(Selectable) is Component s && !(bool)Selectable.GetMethod("IsInteractable").Invoke(s, null)) target.Blocked = "비활성 (interactable 꺼짐)";
            return target;
        }

        static readonly Dictionary<Type, PropertyInfo> TextProperties = new Dictionary<Type, PropertyInfo>();

        /// <summary>
        /// [이름과 글자]
        /// - 안쪽에 다른 버튼이 있으면 그 버튼의 글자는 뺀다. 팝업 전체가 누르기를 받으면 안쪽 글자가 모두 팝업의 것이 된다
        /// </summary>
        static Target Describe(GameObject go, HashSet<GameObject> all)
        {
            var target = new Target { Name = go.name, Parent = go.transform.parent != null ? go.transform.parent.name : null };
            if (Graphic == null) return target;
            foreach (var g in go.GetComponentsInChildren(Graphic))
            {
                var type = g.GetType();
                if (!TextProperties.TryGetValue(type, out var text)) TextProperties[type] = text = type.GetProperty("text", typeof(string));
                if (text == null) continue;
                var owner = g.transform;
                while (owner.gameObject != go && !all.Contains(owner.gameObject)) owner = owner.parent;
                var clean = Clean((string)text.GetValue(g));
                if (owner.gameObject == go && clean != "") target.Texts.Add(clean);
            }
            return target;
        }

        // ---------------- 물체 ----------------

        static readonly Dictionary<Type, (bool Press, bool Hover)> MouseTypes = new Dictionary<Type, (bool, bool)>();

        static bool Declares(Type type, params string[] messages)
        {
            for (var t = type; t != null && t != typeof(MonoBehaviour); t = t.BaseType)
                if (messages.Any(m => t.GetMethod(m, Any | BindingFlags.DeclaredOnly, null, Type.EmptyTypes, null) != null)) return true;
            return false;
        }

        // OnMouseDown 처럼 물체가 받는 메시지가 있는지. 마우스가 올라갔을 때만 받는 것은 왼쪽 누르기의 대상이 아니다
        static bool HasMouseMessage(Type type, Act act)
        {
            if (!MouseTypes.TryGetValue(type, out var has))
                MouseTypes[type] = has = (Declares(type, "OnMouseDown", "OnMouseDrag", "OnMouseUp", "OnMouseUpAsButton"), Declares(type, "OnMouseEnter", "OnMouseOver", "OnMouseExit"));
            return has.Press || (has.Hover && act != Act.Tap);
        }

        static bool HasMouseMessage(GameObject go, Act act) { return go.GetComponents<MonoBehaviour>().Any(b => b != null && HasMouseMessage(b.GetType(), act)); }

        // 그 자리에서 OnMouseDown 을 받는 물체. 3D 와 2D 를 따로 찾아 둘 다 받는다. Rigidbody 가 있으면 Collider 가 아니라 그 물체가 받는다
        static List<GameObject> MouseHits(Camera camera, Vector2 at)
        {
            var hits = new List<GameObject>();
            var ray = camera.ScreenPointToRay(at);
            int mask = camera.cullingMask & camera.eventMask;
            if (Physics.Raycast(ray, out var solid, camera.farClipPlane, mask)) hits.Add(solid.rigidbody != null ? solid.rigidbody.gameObject : solid.collider.gameObject);
            var flat = Physics2D.GetRayIntersection(ray, camera.farClipPlane, mask);
            if (flat.collider != null) hits.Add(flat.rigidbody != null ? flat.rigidbody.gameObject : flat.collider.gameObject);
            return hits;
        }

        // 물체에 Collider 가 없고 자식에만 있어도 Rigidbody 가 있으면 물체가 받는다
        static IEnumerable<Bounds> Colliders(GameObject go)
        {
            return go.GetComponentsInChildren<Collider>().Where(c => c.enabled).Select(c => c.bounds).Concat(go.GetComponentsInChildren<Collider2D>().Where(c => c.enabled).Select(c => c.bounds));
        }

        // 물체를 화면에 그리는 카메라와 화면 위치
        static IEnumerable<(Camera Camera, Vector2 At)> Views(GameObject go, Vector3 center)
        {
            foreach (var camera in Camera.allCameras)
            {
                if (camera.targetTexture != null || (camera.cullingMask & (1 << go.layer)) == 0) continue;
                var at = camera.WorldToScreenPoint(center);
                if (at.z > 0 && OnScreen(at)) yield return (camera, at);
            }
        }

        /// <summary>
        /// [이름이 같은 물체의 화면 위치]
        /// - 누른 곳을 스스로 계산하는 게임(Physics.Raycast 등)의 물체에는 입력을 받는 것이 붙어 있지 않다
        /// </summary>
        static List<string> Spots(string name)
        {
            return Resources.FindObjectsOfTypeAll<Transform>().Where(t => !(t is RectTransform) && t.gameObject.activeInHierarchy && t.gameObject.scene.IsValid() && Same(t.name, name)).Select(t => t.gameObject)
                .SelectMany(go => Views(go, Colliders(go).Concat(go.GetComponentsInChildren<Renderer>().Select(r => r.bounds)).Select(b => b.center).Append(go.transform.position).First()).Take(1))
                .Select(v => new Target { At = v.At }.Point).Distinct().Take(10).ToList();
        }

        static Target Physical(GameObject go, HashSet<GameObject> all, Act act)
        {
            var bounds = Colliders(go).Take(1).ToArray();
            if (bounds.Length == 0) return null;
            var target = Describe(go, all);
            target.Blocked = "화면 밖";
            // 두 방식을 같이 쓰는 물체도 있다. 포인터 이벤트는 카메라에 PhysicsRaycaster 가 있어야 온다
            bool message = GameInput.MouseMessages && HasMouseMessage(go, act), pointer = HandlersOf(act).Any(h => h != null && go.GetComponent(h) != null);
            foreach (var (camera, at) in Views(go, bounds[0].center))
            {
                var hits = message ? MouseHits(camera, at) : new List<GameObject>();
                var top = pointer ? Hits(at).FirstOrDefault() : null;
                bool receives = hits.Contains(go) || (top != null && HandlersOf(act).Any(h => Receives(go, top, h)));
                if (top != null) hits.Add(top);
                target.At = at;
                target.Blocked = receives ? null : hits.Count > 0 ? "가려짐: " + string.Join(", ", hits.Select(h => h.name).Distinct())
                    : "입력을 받지 않음" + (pointer && camera.GetComponent(U("EventSystems.PhysicsRaycaster")) == null ? ": 카메라 " + camera.name + " 에 PhysicsRaycaster 가 없음" : "");
                if (receives) break;
            }
            return target;
        }

        // ---------------- UI Toolkit ----------------

        static readonly MethodInfo HasHandlers = typeof(CallbackEventHandler).GetMethod("HasBubbleUpHandlers", Any);

        static bool Pressable(VisualElement e)
        {
            if (e is Button) return true;
            for (var t = e.GetType(); t != null; t = t.BaseType) if (t.IsGenericType && t.GetGenericTypeDefinition() == typeof(BaseField<>)) return true;
            // 직접 콜백을 단 것. Unity 가 만든 요소는 안에서 쓰는 콜백이 있어 이름을 붙인 것만 본다
            return (e.name ?? "") != "" && !e.name.StartsWith("unity-") && e.pickingMode == PickingMode.Position && HasHandlers != null && (bool)HasHandlers.Invoke(e, null);
        }

        // 누르지 못해도 끌기와 휠을 받는 것
        static bool IsList(VisualElement e) { return e is ScrollView || e is BaseVerticalCollectionView; }

        static string NameOf(VisualElement e) { return string.IsNullOrEmpty(e.name) ? e.GetType().Name : e.name; }

        static readonly MethodInfo Panels = typeof(PanelSettings).Assembly.GetType("UnityEngine.UIElements.UIElementsRuntimeUtility")?.GetMethod("GetSortedPlayerPanels", Any);
        static readonly PropertyInfo PanelMode = typeof(PanelSettings).GetProperty("renderMode", Any);

        /// <summary>
        /// [화면에 그리는 UI Toolkit 패널]
        /// - UIDocument 와 PanelRenderer(6000.5 부터)가 모두 패널에 붙고, 다른 문서 안에 든 문서는 부모의 패널에 들어 있다. 그래서 문서가 아니라 패널마다 한 번 본다
        /// - World Space 와 RenderTexture 에 그리는 것은 화면 좌표로 바꿀 수 없어 뺀다
        /// - 반환값: 위에 있는 것부터
        /// </summary>
        static List<VisualElement> Roots()
        {
            if (Panels == null || PanelMode == null) throw new MissingMemberException("Unity " + Application.unityVersion + " 에 UI Toolkit 화면을 찾는 내부 함수 GetSortedPlayerPanels, renderMode 가 없음");
            return ((System.Collections.IEnumerable)Panels.Invoke(null, null)).OfType<IRuntimePanel>()
                .Where(p => p.panelSettings.targetTexture == null && p.panelSettings.targetDisplay == 0 && PanelMode.GetValue(p.panelSettings).ToString() != "WorldSpace")
                .Select(p => p.visualTree).Reverse().ToList();
        }

        // 위쪽 기준 화면 좌표를 패널 좌표로 바꾼다. 패널 설정에 따라 크기 배율이 다르다
        static Vector2 ToPanel(IPanel panel, float x, float y) { return RuntimePanelUtils.ScreenToPanel(panel, new Vector2(x, y)); }

        // EventSystem 이 있는 장면에서는 패널마다 이것을 단 오브젝트가 생겨 UGUI 와 앞뒤를 따진다
        static readonly Type PanelHandler = U("UIElements.PanelEventHandler");

        static bool IsPanel(GameObject go, IPanel panel = null)
        {
            var handler = PanelHandler == null ? null : go.GetComponent(PanelHandler);
            return handler != null && (panel == null || PanelHandler.GetProperty("panel").GetValue(handler) == panel);
        }

        // 그 자리를 누를 수 있으면 null
        static string WhyNot(VisualElement e, Vector2 at)
        {
            var point = ToPanel(e.panel, at.x, GameScreen.Size.y - at.y);
            for (var list = e.GetFirstAncestorOfType<ScrollView>(); list != null; list = list.GetFirstAncestorOfType<ScrollView>())
                if (!list.contentViewport.worldBound.Contains(point)) return "잘려서 안 보임: " + NameOf(list) + " 밖";
            if (!OnScreen(at)) return "화면 밖";
            if (!e.enabledInHierarchy) return "비활성";
            foreach (var root in Roots())
            {
                var picked = root.panel.Pick(ToPanel(root.panel, at.x, GameScreen.Size.y - at.y));
                if (root.panel == e.panel && picked == null) return "입력을 받지 않음";
                if (picked != null && picked != e && !e.Contains(picked)) return "가려짐: " + NameOf(picked);
                if (root.panel == e.panel) break;
            }
            var hits = Hits(at);
            return hits.FindIndex(h => IsPanel(h, e.panel)) > 0 ? "가려짐: " + hits[0].name : null;
        }

        static void Toolkit(VisualElement e, Act act, List<Target> found, Target inside)
        {
            if (e.resolvedStyle.display == DisplayStyle.None || e.resolvedStyle.visibility == Visibility.Hidden) return;
            if (Pressable(e) || (act != Act.Tap && IsList(e)))
            {
                Vector2 zero = ToPanel(e.panel, 0, 0), scale = (ToPanel(e.panel, 1000, 1000) - zero) / 1000;
                inside = new Target { Name = NameOf(e) };
                inside.Aim(part =>
                {
                    var point = Rect.NormalizedToPoint(e.worldBound, part);
                    return new Vector2((point.x - zero.x) / scale.x, GameScreen.Size.y - (point.y - zero.y) / scale.y);
                }, at => WhyNot(e, at));
                found.Add(inside);
            }
            if (inside != null && e is TextElement text && Clean(text.text) != "") inside.Texts.Add(Clean(text.text));
            foreach (var child in e.hierarchy.Children()) Toolkit(child, act, found, inside);
        }

        // ---------------- 목록 ----------------

        /// <summary>
        /// [지금 있는 누를 수 있는 것 모두]
        /// - wanted 를 주면 이름이나 글자가 맞는 것만 자리를 확인한다. 큰 화면에서 모두 확인하면 오래 걸린다
        /// - 반환값: 위에서 아래, 왼쪽에서 오른쪽 순서
        /// </summary>
        public static List<Target> Find(string wanted = null, Act act = Act.Tap)
        {
            var handlers = HandlersOf(act).Where(h => h != null).ToArray();
            var found = new List<Target>();
            var objects = new HashSet<GameObject>();
            bool mouse = GameInput.MouseMessages;
            foreach (var b in Active<MonoBehaviour>())
                if (handlers.Any(h => h.IsInstanceOfType(b)) || (mouse && HasMouseMessage(b.GetType(), act))) objects.Add(b.gameObject);
            foreach (var go in objects)
            {
                if (wanted != null && !Describe(go, objects).Is(wanted)) continue;
                var target = go.transform is RectTransform ? Ugui(go, objects, act) : Physical(go, objects, act);
                if (target != null) found.Add(target);
            }
            var toolkit = new List<Target>();
            foreach (var root in Roots()) Toolkit(root, act, toolkit, null);
            found.AddRange(toolkit.Where(t => wanted == null || t.Is(wanted)));
            return found.OrderByDescending(t => Mathf.Round(t.At.y / 20)).ThenBy(t => t.At.x).ToList();
        }

        // 좌표로 했을 때 무엇이 받는지 알린다
        static string Under(Vector2 at, Act act)
        {
            var top = Hits(at).FirstOrDefault();
            var go = top == null || IsPanel(top) ? null : HandlersOf(act).Select(h => Receiver(top, h)).FirstOrDefault(r => r != null);
            if (go != null) return Describe(go, new HashSet<GameObject>()).Label;
            foreach (var root in Roots())
                for (var e = root.panel.Pick(ToPanel(root.panel, at.x, GameScreen.Size.y - at.y)); e != null; e = e.parent)
                    if (act == Act.Scroll ? IsList(e) : Pressable(e) || (act == Act.Drag && IsList(e))) return NameOf(e);
            var hits = Camera.allCameras.Where(c => c.targetTexture == null).SelectMany(c => MouseHits(c, at)).ToList();
            if (GameInput.MouseMessages && hits.Find(h => HasMouseMessage(h, act)) is GameObject hit) return hit.name;
            // 게임이 누른 곳을 스스로 계산하면 이런 것도 눌린다
            top = top ?? hits.FirstOrDefault();
            return top != null ? "(이벤트를 받지 않음: " + top.name + ")" : "(찾은 것 없음)";
        }

        // ---------------- 누르기 ----------------

        const double SettleMs = 100, SettleLimitMs = 1000;

        static double Now { get { return EditorApplication.timeSinceStartup * 1000; } }

        /// <summary>
        /// [누를 자리 기다리기]
        /// - what: "960,740" 처럼 왼쪽 위 기준 좌표나, 이름, 글자. 글자와 이름은 나타나서 누를 수 있게 될 때까지 기다린다
        ///   가격 "3,500" 처럼 좌표로도 읽히는 것은 그 글자가 지금 있으면 글자로 본다
        /// - 팝업이 움직이며 나오는 동안에는 기다린다. 누른 자리와 뗀 자리가 달라지면 눌리지 않는다. 계속 움직이는 것은 1초 뒤에 누른다
        /// - 매 Tick 이어서 부른다. 찾으면 done 을 부르고 끝난다
        /// </summary>
        static IEnumerable<string> Locate(string what, Act act, double timeoutMs, Action<Target> done)
        {
            var m = Regex.Match(what, @"^\s*(\d+)\s*,\s*(\d+)\s*$");
            if (m.Success && Find(what, act).Count == 0)
            {
                var at = new Vector2(int.Parse(m.Groups[1].Value), GameScreen.Size.y - int.Parse(m.Groups[2].Value));
                if (!OnScreen(at)) throw new ArgumentException("화면 밖의 좌표: " + what + ". 화면 크기는 " + GameScreen.Size.x + "x" + GameScreen.Size.y);
                done(new Target { At = at });
                yield break;
            }
            double start = Now, seenAt = 0, nextAt = 0;
            Target last = null;
            while (true)
            {
                if (Now < nextAt) { yield return null; continue; }
                nextAt = Now + SettleMs;
                var all = Find(what, act);
                var ready = all.Where(t => t.Blocked == null).ToList();
                if (ready.Count > 1) throw new InvalidOperationException(ready.Count + "개라 고를 수 없음 ('" + what + "'). 좌표로 누르기: " + string.Join(", ", ready.Take(10).Select(t => t.Point + " " + t.Parent + "/" + t.Name)));
                if (ready.Count == 1)
                {
                    if (seenAt == 0) seenAt = Now;
                    if ((last != null && Vector2.Distance(last.At, ready[0].At) < 3) || Now - seenAt > SettleLimitMs) { done(ready[0]); yield break; }
                }
                else seenAt = 0; // 사라졌다. 다시 나오면 움직임이 멈출 때까지 새로 기다린다
                last = ready.FirstOrDefault();
                if (last == null && Now - start > timeoutMs) throw new InvalidOperationException(WhyMissing(what, act, all));
                yield return null;
            }
        }

        // all: 이름이나 글자가 맞는데 누를 수 없는 것
        static string WhyMissing(string what, Act act, List<Target> all)
        {
            if (all.Count > 0) return "누를 수 없음 ('" + what + "'). " + string.Join(", ", all.Take(5).Select(t => t.Point + " " + t.Name + " - " + t.Blocked));
            string why = "찾지 못함";
            if (act == Act.Tap && Find(what, Act.Right).Any(t => t.Blocked == null)) why = "왼쪽 누르기는 받지 않음 (drag, scroll, move, tap --right 만 됨)";
            else if (Spots(what) is var spots && spots.Count > 0) return "입력 이벤트를 받는 물체가 아님 ('" + what + "'). 누른 곳을 게임이 직접 계산하면 좌표로 누르기: " + string.Join(" / ", spots);
            var others = string.Join(", ", Find().Where(t => t.Blocked == null).Take(15));
            return why + " ('" + what + "'). 지금 누를 수 있는 것: " + (others != "" ? others : "없음");
        }

        static bool Held(double untilMs, int frame) { return Now < untilMs || Time.frameCount < frame; }

        /// <summary>
        /// [누르기, 끌기, 마우스 옮기기]
        /// - button: 0 누르지 않음, 1 왼쪽, 2 오른쪽
        /// - 매 Tick 한 단계씩 진행한다. to 가 없으면 제자리에 있는다. 옮길 때는 0.3초 안에 옮기고 남은 시간은 그 자리에 머문다
        /// - 누른 프레임과 뗀 프레임이 다르게, 적어도 두 프레임은 누르고 있는다. 뗀 뒤에도 게임이 처리할 때까지 두 프레임을 기다린다
        /// - 중간에 그만두면(Dispose) 뗀다
        /// - 반환값: 누르기 전에는 null, 누른 뒤에는 누른 것
        /// </summary>
        public static IEnumerator<string> Press(string from, string to, int button, double holdMs, double timeoutMs)
        {
            var act = button == 0 ? Act.Move : to != null ? Act.Drag : button == 2 ? Act.Right : Act.Tap;
            Target a = null, b = null;
            foreach (var _ in Locate(from, act, timeoutMs, t => a = t)) yield return null;
            // 끌어 놓는 칸은 누를 수 없는 상태여도 받는다. 마우스를 옮기는 것과 같게 찾는다
            if (to != null) foreach (var _ in Locate(to, Act.Move, timeoutMs, t => b = t)) yield return null;
            string what = a.Point + " " + (a.Name != null ? a.Label : Under(a.At, act)) + (b == null ? "" : " -> " + b.Point + (GameInput.AxesMove ? "" : ". 이 Unity 에서는 Mouse X, Mouse Y 축이 움직이지 않음"));
            Vector2 at = a.At;
            try
            {
                if (act == Act.Move)
                {
                    // 바로 옆을 거쳐 간다. 이미 그 자리에 있으면 움직임이 없고, EventSystem 없이 쓰는 UI Toolkit 은 처음 받은 위치를 기억만 한다
                    GameInput.Pointer(at + (at.x < 1 ? Vector2.right : Vector2.left), GameInput.Phase.Down, 0);
                    for (int f = Time.frameCount; Time.frameCount == f;) yield return what;
                }
                GameInput.Pointer(at, GameInput.Phase.Down, button);
                double start = Now, moveMs = Math.Min(holdMs, 300);
                int frame = Time.frameCount;
                for (int moved = frame; Held(start + holdMs, frame + (b == null ? 2 : 5));)
                {
                    yield return what;
                    if (b == null || Time.frameCount == moved) continue;
                    moved = Time.frameCount;
                    Vector2 next = Vector2.Lerp(a.At, b.At, (float)((Now - start) / moveMs));
                    if (next != at) GameInput.Pointer(at = next, GameInput.Phase.Move, button);
                }
                if (b != null && at != b.At)
                {
                    GameInput.Pointer(at = b.At, GameInput.Phase.Move, button);
                    for (int f = Time.frameCount; Time.frameCount == f;) yield return what;
                }
            }
            finally { GameInput.Pointer(at, GameInput.Phase.Up, button); }
            for (int f = Time.frameCount; Time.frameCount < f + 2;) yield return what;
        }

        // notches: 양수가 위로. 반환값은 Press 와 같다
        public static IEnumerator<string> Scroll(string on, int notches, double timeoutMs)
        {
            Target t = null;
            foreach (var _ in Locate(on, Act.Scroll, timeoutMs, found => t = found)) yield return null;
            string what = t.Point + " " + (t.Name != null ? t.Label : Under(t.At, Act.Scroll));
            // 부호만 보고 한 단계씩 바꾸는 게임이 많다. 한 프레임에 한 칸씩 굴린다
            for (int i = 0; i < Math.Abs(notches); i++)
            {
                GameInput.Scroll(t.At, Math.Sign(notches));
                for (int f = Time.frameCount; Time.frameCount == f;) yield return what;
            }
            for (int f = Time.frameCount; Time.frameCount < f + 2;) yield return what;
        }

        // 여러 키는 '+' 로 이으면 함께 누른다
        public static IEnumerator<string> Keys(string keys, double holdMs)
        {
            var parsed = GameInput.ParseKeys(keys);
            string what = string.Join("+", parsed);
            try
            {
                GameInput.Keys(parsed, true);
                double start = Now;
                for (int frame = Time.frameCount; Held(start + holdMs, frame + 2);) yield return what;
            }
            finally { GameInput.Keys(parsed, false); }
            for (int f = Time.frameCount; Time.frameCount < f + 2;) yield return what;
        }
    }
}
