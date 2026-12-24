/*
 * How a process with threads ends and forks, which the portable probe (../wali-libc/probe.c)
 * leaves out because a WALI program cannot do it. Built for riscv64 Linux and for this machine;
 * the two must print the same.
 *
 *   threads main-exits     the first thread leaves by pthread_exit while another still runs
 *   threads thread-exits   a thread other than the first calls exit
 *   threads fork           a process with a second thread forks; the child has one
 *   threads many           threads created and joined in rounds, their stacks reused
 */
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static int gate[2];

/* Waits for a byte on the gate, so that what it prints comes after what the writer printed. */
static void *gated(void *arg) {
  char byte;
  if (read(gate[0], &byte, 1) != 1) return NULL;
  printf("thread %s\n", (const char *)arg);
  fflush(stdout);
  return NULL;
}

static void *exits(void *arg) {
  (void)arg;
  printf("a thread exits the process\n");
  exit(3);
}

static void *counts(void *arg) {
  __atomic_add_fetch((int *)arg, 1, __ATOMIC_SEQ_CST);
  return NULL;
}

int main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "";
  pthread_t thread;
  if (pipe(gate) != 0) return 1;
  if (strcmp(mode, "main-exits") == 0) {
    pthread_create(&thread, NULL, gated, "ran on after the first one left");
    pthread_detach(thread);
    printf("the first thread leaves\n");
    fflush(stdout);
    if (write(gate[1], "x", 1) != 1) return 1;
    pthread_exit(NULL);
  }
  if (strcmp(mode, "thread-exits") == 0) {
    pthread_create(&thread, NULL, exits, NULL);
    pthread_join(thread, NULL);
    return 9;
  }
  if (strcmp(mode, "fork") == 0) {
    int status = 0;
    pthread_create(&thread, NULL, gated, "of the parent is still there");
    pid_t pid = fork();
    if (pid == 0) {
      printf("the child runs alone\n");
      fflush(stdout);
      _exit(4);
    }
    waitpid(pid, &status, 0);
    printf("the child exited with %d\n", WEXITSTATUS(status));
    fflush(stdout);
    if (write(gate[1], "x", 1) != 1) return 1;
    pthread_join(thread, NULL);
    return 0;
  }
  if (strcmp(mode, "many") == 0) {
    pthread_t threads[16];
    int count = 0;
    for (int round = 0; round < 3; round += 1) {
      for (int index = 0; index < 16; index += 1) pthread_create(&threads[index], NULL, counts, &count);
      for (int index = 0; index < 16; index += 1) pthread_join(threads[index], NULL);
    }
    printf("joined %d threads\n", count);
    return 0;
  }
  fprintf(stderr, "usage: threads main-exits|thread-exits|fork|many\n");
  return 2;
}
