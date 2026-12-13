// Fixture for a live non-leader thread with an exited process leader.
#include <pthread.h>
#include <stdlib.h>
#include <unistd.h>
static pthread_t leader;
static void *worker(void *protocol) {
  if (pthread_join(leader, NULL)) abort();
  if (protocol) {
    char query;
    if (read(0,&query,1) != 1) abort();
    usleep(200000);
    if (write(1,&query,1) != 1) abort();
    // Closing the protocol as part of normal shutdown is not a hang.
    close(1);
    return NULL;
  }
  volatile char *block = malloc(16*1024*1024);
  if (!block) abort();
  for (size_t i=0;i<16*1024*1024;i+=4096) block[i]=1;
  sleep(3);
  return NULL;
}
int main(int argc, char **argv) {
  leader = pthread_self();
  pthread_t t;
  if (pthread_create(&t,NULL,worker,argc > 1 ? argv[1] : NULL)) return 1;
  pthread_exit(NULL);
}
