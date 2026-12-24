// 폴더를 통째로 복제한다 (APFS clone). 사본을 만들 때 쓴다 (src/slot.ts createCopy)
// - 사용법: clone-tree <원본 폴더> <새 폴더>. 원본이 심볼릭 링크면 링크가 가리키는 폴더를 복제한다. 안쪽 링크는 링크 그대로 둔다
// - cp -c 는 파일마다 따로 복제해, 파일이 20만 개인 프로젝트에서 40초 넘게 걸린다. 폴더 단위로 복제하면 몇 초다 (실측)
// - 폴더 하나를 복제하는 동안 그 안에 쓰려는 프로그램은 기다린다. 큰 폴더를 한 번에 하면 사용자가 연 Unity 가 몇 초 멈추므로
//   (실측: Library 전체를 한 번에 하면 7초) 파일이 UNIT 개보다 많은 폴더는 나눠서 한다
// - 폴더에 바로 든 파일부터 한다. Library 의 데이터베이스가 그 파일이고, 거기에 적힌 결과물은 하위 폴더에 있다.
//   순서가 반대면 복제하는 사이 생긴 결과물이 데이터베이스에만 있게 된다
// - 복제하는 사이 원본에서 지워진 파일은 넘어간다. 사용자가 연 Unity 가 임시 파일을 계속 만들고 지운다
// - 새 폴더에는 모두 쓸 수 있다. 읽기 전용 폴더를 통째로 복제하면 그대로 읽기 전용이 되므로 하나씩 만든다
// 고친 뒤 npm run build:clone-tree 로 clone-tree 를 다시 만든다. Xcode 가 없는 Mac 에서도 쓰도록 만든 파일을 같이 커밋한다
#include <copyfile.h>
#include <dirent.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/clonefile.h>
#include <sys/param.h>
#include <sys/stat.h>

#define UNIT 1000

// 커밋한 파일이 지금 소스로 만든 것인지 테스트가 확인한다
__attribute__((used)) static const char source_hash[] = "source:" SOURCE_HASH;

typedef struct Folder {
  char *name;
  int files;              // 하위 폴더까지 모두 센 수
  int locked;             // 읽기 전용 폴더인지. 하위 폴더에 있어도 그렇다
  struct Folder **inner;  // 하위 폴더
  int count;
} Folder;

static int failed;

static void fail(const char *path) {
  fprintf(stderr, "%s: %s\n", path, strerror(errno));
  failed = 1;
}

static void *need(void *memory) {
  if (memory) return memory;
  fprintf(stderr, "메모리가 부족함\n");
  exit(1);
}

static char *join(const char *dir, const char *name) {
  char *path;
  if (asprintf(&path, "%s/%s", dir, name) < 0) need(NULL);
  return path;
}

static int skipped(const struct dirent *e) { return !strcmp(e->d_name, ".") || !strcmp(e->d_name, ".."); }

// 읽을 수 없는 폴더는 여기서 넘어가고, 복제할 때 실패로 알린다
static Folder *scan(const char *path, const char *name) {
  Folder *f = need(calloc(1, sizeof *f));
  f->name = need(strdup(name));
  struct stat st;
  f->locked = !stat(path, &st) && !(st.st_mode & S_IWUSR);
  DIR *dir = opendir(path);
  if (!dir) return f;
  for (struct dirent *e; (e = readdir(dir));) {
    if (skipped(e)) continue;
    f->files++;
    if (e->d_type != DT_DIR) continue;
    char *at = join(path, e->d_name);
    f->inner = need(realloc(f->inner, (size_t)(f->count + 1) * sizeof *f->inner));
    Folder *inner = f->inner[f->count++] = scan(at, e->d_name);
    f->files += inner->files;
    f->locked |= inner->locked;
    free(at);
  }
  closedir(dir);
  return f;
}

static int make(const char *from, const char *to) {
  struct stat st;
  // 안에 만들 수 있어야 하므로 쓰기 권한을 더한다
  if (stat(from, &st) || mkdir(to, (st.st_mode & 07777) | S_IRWXU)) { fail(to); return 0; }
  return 1;
}

// 한 번에 복제하지 못한 것: 다른 디스크에 있거나, 읽을 수 없는 파일이나 소켓이 든 폴더. 폴더면 안쪽을 하나씩 한다
static void piece(const char *from, const char *to) {
  if (!clonefile(from, to, CLONE_NOFOLLOW) || errno == ENOENT) return;
  struct stat st;
  if (lstat(from, &st)) { if (errno != ENOENT) fail(from); return; }
  if (S_ISSOCK(st.st_mode) || S_ISFIFO(st.st_mode)) return;
  if (!S_ISDIR(st.st_mode)) {
    if (copyfile(from, to, NULL, COPYFILE_ALL | COPYFILE_NOFOLLOW) && errno != ENOENT) fail(from);
    return;
  }
  if (!make(from, to)) return;
  DIR *dir = opendir(from);
  if (!dir) { fail(from); return; }
  for (struct dirent *e; (e = readdir(dir));) {
    if (skipped(e)) continue;
    char *a = join(from, e->d_name), *b = join(to, e->d_name);
    piece(a, b);
    free(a);
    free(b);
  }
  closedir(dir);
}

static void copy(const char *from, const char *to, const Folder *f) {
  if (!make(from, to)) return;
  DIR *dir = opendir(from);
  if (!dir) { fail(from); return; }
  for (struct dirent *e; (e = readdir(dir));) {
    if (e->d_type == DT_DIR) continue;
    char *a = join(from, e->d_name), *b = join(to, e->d_name);
    piece(a, b);
    free(a);
    free(b);
  }
  closedir(dir);
  for (int i = 0; i < f->count; i++) {
    char *a = join(from, f->inner[i]->name), *b = join(to, f->inner[i]->name);
    if (f->inner[i]->files <= UNIT && !f->inner[i]->locked) piece(a, b);
    else copy(a, b, f->inner[i]);
    free(a);
    free(b);
  }
}

int main(int argc, char **argv) {
  char from[MAXPATHLEN];
  if (argc != 3) { fprintf(stderr, "사용법: clone-tree <원본 폴더> <새 폴더>\n"); return 2; }
  if (!realpath(argv[1], from)) { fail(argv[1]); return 1; }
  copy(from, argv[2], scan(from, ""));
  return failed;
}
