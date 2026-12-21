// The client's git. Agents can write to the repositories T3 works in, so a repository's hooks and settings must not
// be able to run programs here, next to the GitHub sign-in. Landlock lets git start only git, its helpers and gh:
// even a shell is refused, however late the repository was changed. Terminals get plain git.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef ASKPASS
#define ASKPASS "/usr/local/bin/quotient-askpass"
#endif
#ifndef GH
#define GH "/usr/local/bin/gh"
#endif
#ifndef LANDLOCK_ACCESS_FS_REFER
#define LANDLOCK_ACCESS_FS_REFER (1ULL << 1)
#endif
#define GIT "/usr/bin/git"

static void fail(const char *message) {
  fprintf(stderr, "fatal: Quotient git: %s\n", message);
  exit(128);
}

static int askpass(const char *prompt) {
  // Exact prompts only: git names the host it is talking to, so no other host is ever answered.
  if (!strcmp(prompt, "Username for 'https://github.com': ")) return puts("x-access-token") < 0;
  if (strcmp(prompt, "Password for 'https://x-access-token@github.com': ")) return 1;
  execl(GH, "gh", "auth", "token", "--hostname", "github.com", NULL);
  return 1;
}

static void allow(int rules, const char *path, unsigned long long access, int optional) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) {
    if (optional && errno == ENOENT) return;
    fail("cannot open an allowed path");
  }
  struct landlock_path_beneath_attr rule = { .parent_fd = fd, .allowed_access = access };
  if (syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0)) fail("cannot install an execution rule");
  close(fd);
}

static void restrict_execution(void) {
  // Landlock refuses every move between directories unless told otherwise, and renaming a branch needs one.
  // Kernels before 5.19 cannot be told, so branch renames fail there.
  struct landlock_ruleset_attr attr = { .handled_access_fs = LANDLOCK_ACCESS_FS_EXECUTE };
  int moves = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION) >= 2;
  if (moves) attr.handled_access_fs |= LANDLOCK_ACCESS_FS_REFER;
  int rules = syscall(SYS_landlock_create_ruleset, &attr, sizeof(attr), 0);
  if (rules < 0) fail("Landlock is unavailable");
  if (moves) allow(rules, "/", LANDLOCK_ACCESS_FS_REFER, 0);
  allow(rules, GIT, LANDLOCK_ACCESS_FS_EXECUTE, 0);
  allow(rules, "/usr/lib/git-core", LANDLOCK_ACCESS_FS_EXECUTE, 0);
  allow(rules, ASKPASS, LANDLOCK_ACCESS_FS_EXECUTE, 1);
  allow(rules, GH, LANDLOCK_ACCESS_FS_EXECUTE, 1);
  allow(rules, "/lib64/ld-linux-x86-64.so.2", LANDLOCK_ACCESS_FS_EXECUTE, 1);
  allow(rules, "/lib/ld-linux-aarch64.so.1", LANDLOCK_ACCESS_FS_EXECUTE, 1);
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || syscall(SYS_landlock_restrict_self, rules, 0)) fail("cannot restrict execution");
  close(rules);
}

static int one_of(const char *value, const char *const *list) {
  for (; *list; list++) if (!strcmp(value, *list)) return 1;
  return 0;
}

/** Repository settings that could send the sign-in through another server. */
static void check_connection(char **argv, int command) {
  int out[2];
  if (pipe2(out, O_CLOEXEC)) fail("cannot read the repository settings");
  pid_t child = fork();
  if (child < 0) fail("cannot read the repository settings");
  if (!child) {
    char *args[command + 6];
    int n = 0;
    for (int i = 0; i < command; i++) args[n++] = argv[i];
    args[n++] = "-c"; args[n++] = "safe.directory=*";
    args[n++] = "config"; args[n++] = "--list"; args[n++] = "--show-scope"; args[n] = NULL;
    int null = open("/dev/null", O_RDWR);
    if (null < 0 || dup2(out[1], 1) < 0 || dup2(null, 0) < 0 || dup2(null, 2) < 0) _exit(128);
    execv(GIT, args);
    _exit(128);
  }
  close(out[1]);
  FILE *settings = fdopen(out[0], "r");
  char *line = NULL;
  size_t size = 0;
  int refused = 0;
  while (settings && getline(&line, &size, settings) > 0) {
    char *key = strchr(line, '\t');
    if (!key || (strncmp(line, "local\t", 6) && strncmp(line, "worktree\t", 9))) continue;
    key++;
    char *value = strchr(key, '=');
    if (value) *value = 0;
    char *last = strrchr(key, '.');
    if (!strncmp(key, "http.", 5) || !strncmp(key, "url.", 4) || (!strncmp(key, "remote.", 7) && last && (!strncmp(last, ".proxy", 6) || !strcmp(last, ".vcs")))) refused = 1;
  }
  free(line);
  if (settings) fclose(settings);
  while (waitpid(child, NULL, 0) < 0 && errno == EINTR) {}
  if (refused) fail("this repository's own settings change how git connects (http, url or proxy). Remove them, or run git from a terminal");
}

int main(int argc, char **argv) {
  const char *name = strrchr(argv[0], '/');
  if (!strcmp(name ? name + 1 : argv[0], "quotient-askpass")) return argc == 2 ? askpass(argv[1]) : 1;
  umask(0002);
  argv[0] = "git";
  if (isatty(0) || isatty(1)) {
    execv(GIT, argv);
    fail("cannot start git");
  }
  static const char *const with_value[] = { "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--attr-source", "--super-prefix", NULL };
  static const char *const diffs[] = { "diff", "log", "show", "diff-tree", "diff-index", "diff-files", "format-patch", "whatchanged", NULL };
  static const char *const connects[] = { "fetch", "pull", "push", "ls-remote", "remote", "submodule", NULL };
  int command = 1;
  while (command < argc && argv[command][0] == '-') command += one_of(argv[command], with_value) ? 2 : 1;
  setenv("GIT_ASKPASS", ASKPASS, 1);
  setenv("GIT_EDITOR", ":", 1);
  setenv("GIT_SEQUENCE_EDITOR", ":", 1);
  restrict_execution();
  if (command < argc) {
    if (one_of(argv[command], connects)) check_connection(argv, command);
    // Just before the command, so they win over earlier -c options and the repository.
    static char *settings[] = { "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "credential.helper=", "-c", "safe.directory=*" };
    int extra = sizeof(settings) / sizeof(*settings), n = 0;
    char **args = calloc(argc + extra + 3, sizeof(char *));
    if (!args) fail("out of memory");
    for (int i = 0; i < command; i++) args[n++] = argv[i];
    for (int i = 0; i < extra; i++) args[n++] = settings[i];
    args[n++] = argv[command];
    int diff = one_of(argv[command], diffs);
    if (diff) args[n++] = "--no-ext-diff";
    if (diff || !strcmp(argv[command], "blame")) args[n++] = "--no-textconv";
    for (int i = command + 1; i < argc; i++) args[n++] = argv[i];
    argv = args;
  }
  execv(GIT, argv);
  fail("cannot start git");
}
