// PID 1 inside one Bubblewrap PID namespace. Lean maps gigabytes of shared
// read-only libraries, so RLIMIT_AS/RSS would reject legitimate imports.
// Instead charge anonymous pages (including swap) across this branch. No
// wall-clock deadline. Kernel PID namespace teardown removes all descendants.
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

// Return 2 if the task no longer carries an address space. A group leader
// can finish before its threads; only count a shared address space once.
static int charge(const char *path, unsigned long long *remaining) {
  FILE *f = fopen(path, "r");
  if (!f) return (errno == ENOENT || errno == ESRCH) ? 2 : -1;
  char line[256];
  unsigned long long cost = 0;
  int result = 2;
  for (;;) {
    errno = 0;
    if (!fgets(line, sizeof(line), f)) {
      if (ferror(f)) result = (errno == ENOENT || errno == ESRCH) ? 2 : -1;
      break;
    }
    unsigned long long kb;
    if (sscanf(line,"RssAnon: %llu", &kb) == 1 || sscanf(line,"VmSwap: %llu", &kb) == 1) {
      cost += kb;
      result = 0;
    }
  }
  fclose(f);
  if (result) return result;
  if (cost > *remaining) return 1;
  *remaining -= cost;
  return 0;
}

static int charge_threads(int pid, unsigned long long *remaining) {
  char path[96];
  snprintf(path, sizeof(path), "/proc/%d/task", pid);
  DIR *dir = opendir(path);
  if (!dir) return (errno == ENOENT || errno == ESRCH) ? 0 : -1;
  int result;
  for (;;) {
    errno = 0;
    struct dirent *entry = readdir(dir);
    if (!entry) {
      result = (errno && errno != ENOENT && errno != ESRCH) ? -1 : 0;
      break;
    }
    int tid = atoi(entry->d_name);
    if (tid <= 0 || tid == pid) continue;
    snprintf(path, sizeof(path), "/proc/%d/task/%d/status", pid, tid);
    result = charge(path, remaining);
    if (result != 2) break;
  }
  closedir(dir);
  return result;
}

static int over_budget(unsigned long long remaining) {
  DIR *dir = opendir("/proc");
  if (!dir) return -1;
  struct dirent *entry;
  int result = 0;
  while (!result) {
    errno = 0;
    entry = readdir(dir);
    if (!entry) {
      if (errno) result = -1;
      break;
    }
    int pid = atoi(entry->d_name);
    if (pid <= 1) continue;
    char path[64];
    snprintf(path, sizeof(path), "/proc/%d/status", pid);
    result = charge(path, &remaining);
    if (result == 2) result = charge_threads(pid, &remaining);
  }
  closedir(dir);
  return result;
}

static int holds_protocol(int pid, int tid, const struct stat pipes[2]) {
  for (int i=0; i<2; i++) {
    char path[96];
    struct stat current;
    snprintf(path, sizeof(path), "/proc/%d/task/%d/fd/%d", pid, tid, i);
    if (stat(path, &current) || current.st_dev != pipes[i].st_dev || current.st_ino != pipes[i].st_ino)
      return 0;
  }
  return 1;
}

static int protocol_alive(int pid, const struct stat pipes[2]) {
  if (holds_protocol(pid, pid, pipes)) return 1;
  // The leader can exit without closing the other threads' descriptors.
  char path[64];
  snprintf(path, sizeof(path), "/proc/%d/task", pid);
  DIR *dir = opendir(path);
  if (!dir) return 0;
  struct dirent *entry;
  int found = 0;
  while (!found && (entry = readdir(dir))) {
    int tid = atoi(entry->d_name);
    if (tid > 0 && tid != pid) found = holds_protocol(pid, tid, pipes);
  }
  closedir(dir);
  return found;
}

int main(int argc, char **argv) {
  if (argc < 4 || getpid() != 1) return 125;
  unsigned long long limit = strtoull(argv[1], NULL, 10) / 1024;
  if (!limit) return 125;
  const int protocol = atoi(argv[2]);
  struct stat pipes[2];
  if (protocol && (fstat(STDIN_FILENO, &pipes[0]) || fstat(STDOUT_FILENO, &pipes[1]))) return 125;
  sigset_t set, old;
  sigemptyset(&set);
  sigaddset(&set, SIGCHLD);
  if (sigprocmask(SIG_BLOCK, &set, &old)) return 125;
  pid_t main_pid = fork();
  if (main_pid < 0) return 125;
  if (!main_pid) {
    sigprocmask(SIG_SETMASK, &old, NULL);
    execvp(argv[3], &argv[3]);
    perror("Lean Tools exec");
    _exit(127);
  }
  // Do not keep the command's protocol pipes alive after it closes them.
  close(STDIN_FILENO);
  close(STDOUT_FILENO);
  const struct timespec sample = {0, 50000000};
  int lost = 0;
  for (;;) {
    int status;
    pid_t pid;
    while ((pid = waitpid(-1, &status, WNOHANG)) > 0) {
      if (pid == main_pid)
        return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    }
    if (pid < 0 && errno != EINTR) return 125;
    // The outer bwrap supervisor also holds the protocol descriptors.
    // EOF alone cannot detect a server that lost a pipe and hung.
    // A normal exit also drops the descriptors, possibly between waitpid
    // and this sample. Reap first on the next pass before reporting a loss.
    int missing = protocol && !protocol_alive(main_pid, pipes);
    if (missing && lost) {
      fprintf(stderr, "Lean server lost protocol stdin or stdout\n");
      return 125;
    }
    lost = missing;
    int pressure = over_budget(limit);
    if (pressure) {
      fprintf(stderr, "Lean branch: %s (private budget %llu KiB)\n",
              pressure > 0 ? "memory budget exhausted" : "cannot account memory", limit);
      return 125;
    }
    // An unrelated child's SIGCHLD must not shorten the loss confirmation.
    if (missing) nanosleep(&sample, NULL);
    else sigtimedwait(&set, NULL, &sample);
  }
}
