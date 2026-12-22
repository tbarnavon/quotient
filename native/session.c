#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/landlock.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif

static void fail(const char *message) {
  fprintf(stderr, "Session isolation unavailable: %s\n", message);
  exit(125);
}

static unsigned identity(const char *value) {
  char *end;
  errno = 0;
  unsigned long n = strtoul(value, &end, 10);
  if (errno || !*value || *end || n == 0 || n > 265535) fail("invalid identity");
  return (unsigned)n;
}

static void allow(int rules, const char *path, uint64_t access, int optional) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) {
    if (optional && errno == ENOENT) return;
    fail("cannot open allowed path");
  }
  struct stat s;
  if (fstat(fd, &s)) fail("cannot inspect allowed path");
  if (!S_ISDIR(s.st_mode)) access &= LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_TRUNCATE;
  struct landlock_path_beneath_attr rule = { .parent_fd = fd, .allowed_access = access };
  if (syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0)) fail("cannot install filesystem rule");
  close(fd);
}

int main(int argc, char **argv) {
  int abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (abi < 3) fail("Landlock ABI 3 or newer is required");
  if (argc == 2 && !strcmp(argv[1], "--check")) {
    printf("Landlock ABI %d\n", abi);
    return 0;
  }
  if (argc < 7) fail("invalid invocation");
  int node_cli = !strcmp(argv[5], "--node-cli");
  // One executable plus the single helper program it starts, passed as argv[7].
  int with_helper = !strcmp(argv[5], "--with-helper");
  int single_executable = node_cli || with_helper || !strcmp(argv[5], "--single-executable");
  if ((!single_executable && strcmp(argv[5], "--")) || (node_cli && (argc < 9 || argv[7][0] != '/')) || (with_helper && (argc < 8 || argv[7][0] != '/'))) fail("invalid invocation");
  if (single_executable && argv[6][0] != '/') fail("absolute native executable required");
  unsigned uid = identity(argv[1]), gid = identity(argv[2]);
  if (geteuid() == 0) {
    if (uid < 200000) fail("identity outside reserved session range");
  } else if (uid != getuid() || gid != getgid()) fail("privileged identity setup is required");
  if (argv[3][0] != '/' || argv[4][0] != '/' || !strcmp(argv[3], "/") || !strcmp(argv[4], "/")) fail("invalid session paths");

  uint64_t read = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
  uint64_t write = LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE | LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_SYM | LANDLOCK_ACCESS_FS_REFER;
  struct landlock_ruleset_attr attr = { .handled_access_fs = (1ULL << 15) - 1 };
  int rules = syscall(SYS_landlock_create_ruleset, &attr, sizeof(attr), 0);
  if (rules < 0) fail("cannot create filesystem ruleset");
  allow(rules, argv[3], read | (single_executable ? 0 : write), 0);
  allow(rules, argv[4], read | write, 0);
  if (single_executable) {
    allow(rules, argv[6], read | LANDLOCK_ACCESS_FS_EXECUTE, 0);
    if (with_helper) allow(rules, argv[7], LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_EXECUTE, 0);
    allow(rules, "/usr/share/zoneinfo", read, 1);
    allow(rules, "/usr/share/ca-certificates", read, 1);
    if (node_cli) {
      allow(rules, argv[7], read, 0);
      allow(rules, "/usr/lib", read, 0);
      allow(rules, "/etc/ld.so.cache", LANDLOCK_ACCESS_FS_READ_FILE, 1);
      allow(rules, "/lib64/ld-linux-x86-64.so.2", read | LANDLOCK_ACCESS_FS_EXECUTE, 1);
      allow(rules, "/lib/ld-linux-aarch64.so.1", read | LANDLOCK_ACCESS_FS_EXECUTE, 1);
    }
  } else {
    const char *system_dirs[] = { "/usr", "/bin", "/lib", "/lib64", "/app/dist", "/app/node_modules", NULL };
    for (int i = 0; system_dirs[i]; i++) allow(rules, system_dirs[i], read | LANDLOCK_ACCESS_FS_EXECUTE, 1);
  }
  allow(rules, "/etc/ssl", read | (single_executable ? 0 : LANDLOCK_ACCESS_FS_EXECUTE), 1);
  const char *system_files[] = { "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf", "/etc/localtime", "/dev/urandom", "/dev/random", NULL };
  for (int i = 0; system_files[i]; i++) allow(rules, system_files[i], LANDLOCK_ACCESS_FS_READ_FILE, 1);
  // Node CLI sessions use synthetic identities without an OS login shell.
  if (!node_cli) {
    allow(rules, "/etc/passwd", LANDLOCK_ACCESS_FS_READ_FILE, 1);
    allow(rules, "/etc/group", LANDLOCK_ACCESS_FS_READ_FILE, 1);
  }
  allow(rules, "/dev/null", LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE, 0);

  if (geteuid() == 0) {
    gid_t credentials = uid;
    if (setgroups(1, &credentials) || setresgid(gid, gid, gid) || setresuid(uid, uid, uid)) fail("cannot drop Unix identity");
  }
  if (getuid() != uid || geteuid() != uid || getgid() != gid || getegid() != gid) fail("identity mismatch");
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)) fail("cannot restrict privileges");
  if (syscall(SYS_landlock_restrict_self, rules, 0)) fail("cannot enter filesystem boundary");
  close(rules);
  if (chdir(argv[3])) fail("cannot enter session directory");
  if (syscall(SYS_close_range, 3U, ~0U, 0)) fail("cannot close inherited descriptors");
  umask(0002);
  if (node_cli || with_helper) {
    argv[7] = argv[6];
    execv(argv[6], &argv[7]);
    fail("cannot launch isolated CLI");
  }
  execvp(argv[6], &argv[6]);
  fail("cannot launch official CLI");
}
