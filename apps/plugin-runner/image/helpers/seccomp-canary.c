/*
 * seccomp-canary (spec 038 design 3, startup step 3; smoke runnerLimitsCheck). The only build-stage C program:
 * compiled with the distribution gcc in the image build stage, never copied into the sandbox root. Node cannot
 * call ptrace, hence C.
 *
 * Forks a child that asks to be traced and stops itself, then issues PTRACE_PEEKDATA (default) or PTRACE_POKEDATA
 * (`poke`) on it. Only the custom plugin-runner profile refuses these requests (the moby default profile and
 * `unconfined` allow them), so printing EPERM proves the custom profile is loaded.
 *
 * Output: one line — EPERM, ALLOWED, or the errno name/number. Exit 0 only for EPERM.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/ptrace.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

static long target_word = 42;

int main(int argc, char **argv) {
  int poke = argc > 1 && strcmp(argv[1], "poke") == 0;
  pid_t child = fork();
  if (child < 0) {
    printf("FORK-FAILED\n");
    return 2;
  }
  if (child == 0) {
    ptrace(PTRACE_TRACEME, 0, NULL, NULL); /* refused under the custom profile; the stop below still happens */
    raise(SIGSTOP);
    _exit(0);
  }
  int status = 0;
  waitpid(child, &status, WUNTRACED);
  errno = 0;
  long r = poke ? ptrace(PTRACE_POKEDATA, child, &target_word, (void *)7L) : ptrace(PTRACE_PEEKDATA, child, &target_word, NULL);
  int err = errno;
  kill(child, SIGKILL);
  waitpid(child, &status, 0);
  if (r == -1 && err == EPERM) {
    printf("EPERM\n");
    return 0;
  }
  if (err == 0) {
    printf("ALLOWED\n");
    return 1;
  }
  printf("%s\n", strerrorname_np(err) != NULL ? strerrorname_np(err) : "ERRNO");
  return 1;
}
