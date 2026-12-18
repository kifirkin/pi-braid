// Low-latency PCM16 mono player. Reads 24 kHz s16le PCM from stdin and
// schedules 20 ms buffers on an AudioQueue. Exit/SIGTERM stops playback at once.
#import <AudioToolbox/AudioToolbox.h>
#import <Foundation/Foundation.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>

#define RATE 24000
#define FRAMES 480
#define BYTES (FRAMES * 2)
#define NBUF 8

static AudioQueueRef gQueue;
static AudioQueueBufferRef gBufs[NBUF];
static int gBusy[NBUF];
static NSCondition *gCond;
static volatile sig_atomic_t gFlush;
static void on_usr1(int sig) { (void)sig; gFlush = 1; }

static void on_done(void *ud, AudioQueueRef q, AudioQueueBufferRef b) {
  [gCond lock];
  for (int i = 0; i < NBUF; i++) if (gBufs[i] == b) gBusy[i] = 0;
  [gCond signal];
  [gCond unlock];
}

static int read_exact(unsigned char *p, int n) {
  int got = 0;
  while (got < n) {
    ssize_t r = read(STDIN_FILENO, p + got, n - got);
    if (r < 0 && errno == EINTR) { if (gFlush) return -2; continue; }
    if (r <= 0) return r == 0 ? 0 : -1;
    got += (int)r;
  }
  return 1;
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  struct sigaction sa; memset(&sa, 0, sizeof(sa)); sa.sa_handler = on_usr1; sigemptyset(&sa.sa_mask); sigaction(SIGUSR1, &sa, NULL);
  gCond = [[NSCondition alloc] init];
  AudioStreamBasicDescription fmt = {0};
  fmt.mSampleRate = RATE;
  fmt.mFormatID = kAudioFormatLinearPCM;
  fmt.mFormatFlags = kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked;
  fmt.mBytesPerPacket = 2;
  fmt.mFramesPerPacket = 1;
  fmt.mBytesPerFrame = 2;
  fmt.mChannelsPerFrame = 1;
  fmt.mBitsPerChannel = 16;
  if (AudioQueueNewOutput(&fmt, on_done, NULL, NULL, NULL, 0, &gQueue) != noErr) return 2;
  for (int i = 0; i < NBUF; i++) {
    if (AudioQueueAllocateBuffer(gQueue, BYTES, &gBufs[i]) != noErr) return 3;
    gBusy[i] = 0;
  }
  float vol = 1.0f;
  if (argc > 1) vol = (float)atof(argv[1]);
  AudioQueueSetParameter(gQueue, kAudioQueueParam_Volume, vol);
  if (AudioQueueStart(gQueue, NULL) != noErr) return 4;

  unsigned char in[BYTES];
  for (;;) {
    int rr = read_exact(in, BYTES);
    if (rr == -2 || gFlush) {
      gFlush = 0;
      AudioQueueStop(gQueue, true);
      [gCond lock]; for (int i = 0; i < NBUF; i++) gBusy[i] = 0; [gCond unlock];
      AudioQueueFlush(gQueue);
      AudioQueueStart(gQueue, NULL);
      continue;
    }
    if (rr <= 0) break;
    int slot = -1;
    [gCond lock];
    for (;;) {
      for (int i = 0; i < NBUF; i++) if (!gBusy[i]) { slot = i; break; }
      if (slot >= 0) break;
      [gCond wait];
    }
    gBusy[slot] = 1;
    [gCond unlock];
    memcpy(gBufs[slot]->mAudioData, in, BYTES);
    gBufs[slot]->mAudioDataByteSize = BYTES;
    AudioQueueEnqueueBuffer(gQueue, gBufs[slot], 0, NULL);
  }
  // Let queued buffers drain on EOF (~<=180 ms), then stop.
  [gCond lock];
  for (;;) {
    int any = 0;
    for (int i = 0; i < NBUF; i++) if (gBusy[i]) any = 1;
    if (!any) break;
    [gCond wait];
  }
  [gCond unlock];
  AudioQueueStop(gQueue, true);
  AudioQueueDispose(gQueue, true);
  return 0;
}
