using UnityEngine;

// 시험용 장면: 큐브와 구를 격자로 깔고 돌린다. 2초마다 "스킬" 이 터지며 로그를 남긴다
public class SpinnerDemo : MonoBehaviour
{
    [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterSceneLoad)]
    static void Boot()
    {
        new GameObject("SpinnerDemo").AddComponent<SpinnerDemo>();
    }

    Transform[] _items;
    float _nextSkill = 2f;
    int _skillCount;

    void Start()
    {
        var cam = Camera.main;
        if (cam != null)
        {
            cam.transform.position = new Vector3(0, 7, -14);
            cam.transform.LookAt(Vector3.zero);
        }
        _items = new Transform[300];
        for (int i = 0; i < _items.Length; i++)
        {
            var go = GameObject.CreatePrimitive(i % 2 == 0 ? PrimitiveType.Cube : PrimitiveType.Sphere);
            go.transform.position = new Vector3((i % 20) - 9.5f, 0, (i / 20) - 7f);
            go.transform.localScale = Vector3.one * 0.7f;
            _items[i] = go.transform;
        }
    }

    void Update()
    {
        float t = Time.time;
        for (int i = 0; i < _items.Length; i++)
        {
            _items[i].Rotate(0, 90f * Time.deltaTime, 0);
            _items[i].position = new Vector3(_items[i].position.x, Mathf.Sin(t * 2f + i * 0.2f) * 0.4f, _items[i].position.z);
        }
        if (t >= _nextSkill)
        {
            _nextSkill = t + 2f;
            _skillCount++;
            Debug.Log($"[Spinner] skill #{_skillCount} at frame {Time.frameCount}");
        }
    }
}
