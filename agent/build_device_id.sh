#!/bin/sh
# device_id.c 를 macOS 와 Windows 용으로 만든다. Mac 에서 실행한다
# - Windows 용 링커(lld-link)는 Unity 의 Android 모듈에 들어 있는 것을 쓴다
set -e
cd "$(dirname "$0")"
hash=-DSOURCE_HASH=\"$(shasum -a 256 device_id.c | cut -c1-64)\"
xcrun clang -dynamiclib -arch arm64 -arch x86_64 -mmacosx-version-min=11 -Os -Wall -Werror -fvisibility=hidden "$hash" -install_name @rpath/device-id.dylib -o device-id.dylib device_id.c

link=$(ls /Applications/Unity/Hub/Editor/*/PlaybackEngines/AndroidPlayer/NDK/toolchains/llvm/prebuilt/*/bin/lld-link | tail -1)
object=$(mktemp)
trap 'rm -f "$object"' EXIT
xcrun clang -target x86_64-pc-windows-msvc -ffreestanding -fno-stack-protector -Os -Wall -Werror "$hash" -c -o "$object" device_id.c
"$link" /nologo /dll /noimplib /nodefaultlib /Brepro /entry:_DllMainCRTStartup /out:device-id.dll "$object"
