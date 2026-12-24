// 사본의 SystemInfo.deviceUniqueIdentifier 를 슬롯 이름별로 다른 값으로 바꾼다 (DeviceId.cs 가 불러온다)
// - 기기 ID 로 계정을 만드는 게임이 사본에서 사용자 에디터와 같은 계정으로 로그인하지 않게 한다
// - Unity 가 준 문자열의 16진수 자리만 다시 채운다. 길이와 형식이 그대로라 게임은 차이를 모른다. 글자는 macOS 가 대문자, Windows 가 소문자다
// - Unity 의 라이선스 확인은 이 함수를 거치지 않아 영향이 없다
// - C# 대신 C 로 둔 이유: 등록한 함수는 도메인 리로드 뒤에도 남는데, C# 함수는 리로드 때 사라져 Unity 가 죽는다
// 고친 뒤 npm run build:device-id 로 device-id.dylib 와 device-id.dll 을 다시 만든다. 컴파일러가 없는 컴퓨터에서도 쓰도록 만든 파일을 같이 커밋한다
#include <stddef.h>
#include <stdint.h>

// Unity 가 C# 으로 문자열을 넘기는 형식 (UnityEngine.Bindings.ManagedSpanWrapper)
typedef struct { uint16_t *begin; int length; } Span;

static char slot[1024];

#ifdef _WIN32
// Windows 용도 Mac 에서 만든다. 라이브러리를 하나도 연결하지 않아 C 표준 함수와 SHA-256 을 쓸 수 없다
#define EXPORT __declspec(dllexport)
int _DllMainCRTStartup(void *module, uint32_t reason, void *reserved) { return 1; }

static void fingerprint(const Span *id, uint8_t digest[32]) {
  uint64_t hash = 14695981039346656037u;
  for (int i = 0; i < id->length; i++) hash = (hash ^ id->begin[i]) * 1099511628211u;
  for (const char *c = slot; *c; c++) hash = (hash ^ (uint8_t)*c) * 1099511628211u;
  for (int i = 0; i < 32; i++) {
    hash += 0x9e3779b97f4a7c15u;
    uint64_t mixed = (hash ^ hash >> 30) * 0xbf58476d1ce4e5b9u;
    mixed = (mixed ^ mixed >> 27) * 0x94d049bb133111ebu;
    digest[i] = (uint8_t)(mixed >> 56);
  }
}
#else
#include <CommonCrypto/CommonDigest.h>
#include <string.h>
#define EXPORT __attribute__((visibility("default"), used))

static void fingerprint(const Span *id, uint8_t digest[32]) {
  CC_SHA256_CTX hash;
  CC_SHA256_Init(&hash);
  CC_SHA256_Update(&hash, id->begin, (CC_LONG)id->length * 2);
  CC_SHA256_Update(&hash, slot, (CC_LONG)strlen(slot));
  CC_SHA256_Final(digest, &hash);
}
#endif

// 커밋한 파일이 지금 소스로 만든 것인지 테스트가 확인한다
EXPORT const char rt_source_hash[] = "source:" SOURCE_HASH;

static void (*original)(Span *);
static int calls;

static void separated(Span *out) {
  original(out);
  calls++;
  if (!out->begin || out->length <= 0) return;
  uint8_t digest[32];
  fingerprint(out, digest);
  const char *digits = "0123456789ABCDEF";
  for (int i = 0; i < out->length; i++) if (out->begin[i] >= 'a' && out->begin[i] <= 'f') digits = "0123456789abcdef";
  for (int i = 0, n = 0; i < out->length && n < 64; i++) {
    uint16_t c = out->begin[i];
    if (!(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f') && !(c >= 'A' && c <= 'F')) continue;
    out->begin[i] = (uint16_t)digits[digest[n / 2] >> (n % 2 * 4) & 15];
    n++;
  }
}

/**
 * [기기 ID 를 주는 함수 바꾸기]
 * - lookup, add: Mono 의 mono_lookup_internal_call, mono_add_internal_call
 * - 반환값: 실패 이유. 성공하면 NULL
 */
EXPORT const char *rt_separate(void *method, const char *name, void *(*lookup)(void *), void (*add)(const char *, const void *)) {
  size_t n = 0;
  for (; name[n]; n++) {
    if (n + 1 == sizeof slot) return "slot name too long";
    slot[n] = name[n];
  }
  slot[n] = 0;
  if (original) return NULL;
  original = (void (*)(Span *))lookup(method);
  if (!original) return "GetDeviceUniqueIdentifier not found";
  add("UnityEngine.SystemInfo::GetDeviceUniqueIdentifier_Injected", (const void *)separated);
  return NULL;
}

EXPORT int rt_calls(void) { return calls; }
