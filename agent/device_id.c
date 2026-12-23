// 사본의 SystemInfo.deviceUniqueIdentifier 를 슬롯 이름별로 다른 값으로 바꾼다 (DeviceId.cs 가 불러온다)
// - 기기 ID 로 계정을 만드는 게임이 사본에서 사용자 에디터와 같은 계정으로 로그인하지 않게 한다
// - Unity 가 준 문자열의 16진수 자리만 다시 채운다. 길이와 형식이 그대로라 게임은 차이를 모른다
// - Unity 의 라이선스 확인은 이 함수를 거치지 않아 영향이 없다
// - C# 대신 C 로 둔 이유: 등록한 함수는 도메인 리로드 뒤에도 남는데, C# 함수는 리로드 때 사라져 Unity 가 죽는다
// 고친 뒤 npm run build:device-id 로 device-id.dylib 를 다시 만든다. Xcode 가 없는 Mac 에서도 쓰도록 만든 파일을 같이 커밋한다
#include <CommonCrypto/CommonDigest.h>
#include <ctype.h>
#include <dlfcn.h>
#include <stdint.h>
#include <string.h>

#define EXPORT __attribute__((visibility("default"), used))

// Unity 가 C# 으로 문자열을 넘기는 형식 (UnityEngine.Bindings.ManagedSpanWrapper)
typedef struct { uint16_t *begin; int length; } Span;

// 커밋한 파일이 지금 소스로 만든 것인지 테스트가 확인한다
EXPORT const char rt_source_hash[] = "source:" SOURCE_HASH;

static void (*original)(Span *);
static char slot[1024];
static int calls;

static void separated(Span *out) {
  original(out);
  calls++;
  if (!out->begin || out->length <= 0) return;
  uint8_t digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256_CTX hash;
  CC_SHA256_Init(&hash);
  CC_SHA256_Update(&hash, out->begin, (CC_LONG)out->length * 2);
  CC_SHA256_Update(&hash, slot, (CC_LONG)strlen(slot));
  CC_SHA256_Final(digest, &hash);
  for (int i = 0, n = 0; i < out->length && n < CC_SHA256_DIGEST_LENGTH * 2; i++) {
    uint16_t c = out->begin[i];
    if (c > 127 || !isxdigit(c)) continue;
    char hex = "0123456789ABCDEF"[(digest[n / 2] >> (n % 2 * 4)) & 15];
    out->begin[i] = (uint16_t)(islower(c) ? tolower(hex) : hex);
    n++;
  }
}

// 반환값: 실패 이유. 성공하면 NULL
EXPORT const char *rt_separate(void *method, const char *name) {
  if (strlcpy(slot, name, sizeof slot) >= sizeof slot) return "slot name too long";
  if (original) return 0;
  void *(*lookup)(void *) = dlsym(RTLD_DEFAULT, "mono_lookup_internal_call");
  void (*add)(const char *, const void *) = dlsym(RTLD_DEFAULT, "mono_add_internal_call");
  if (!lookup || !add) return "mono_add_internal_call not found";
  original = lookup(method);
  if (!original) return "GetDeviceUniqueIdentifier not found";
  add("UnityEngine.SystemInfo::GetDeviceUniqueIdentifier_Injected", separated);
  return 0;
}

EXPORT int rt_calls(void) { return calls; }
