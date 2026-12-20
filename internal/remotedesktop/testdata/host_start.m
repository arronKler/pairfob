#import "../desktop_darwin.h"

// Force an encoder callback both before writing the status and before flushing it.
static BOOL testStartup = YES, rejectFlush;
static size_t writeDuringStartup(const void *data,size_t size,size_t count,FILE *file);
static int flushDuringStartup(FILE *file);
#define fwrite writeDuringStartup
#define fflush flushDuringStartup
#import "../host_darwin.m"
#undef fflush
#undef fwrite

// No capture, permission flow, or event injection is expected in this fixture.
NSString *PFDisplayUUID(NSScreen *screen) { abort(); }
void PFInput(NSDictionary *event, CGRect bounds) { abort(); }
void PFReleaseButtons(void) { abort(); }
void PFObserveCapture(uint64_t token) { abort(); }
void PFEncoderFeedback(BOOL keyframe, NSInteger bitrate) { abort(); }
void PFStartCapture(SCDisplay *display, NSString *quality, BOOL audio, void (^ready)(NSError *)) { abort(); }
void PFReconfigureCapture(SCDisplay *display, NSString *quality, BOOL audio, void (^completion)(NSError *)) { abort(); }

static size_t writeDuringStartup(const void *data,size_t size,size_t count,FILE *file) {
    if (testStartup) {
        testStartup = NO;
        PFWrite(1,0,[NSData dataWithBytes:"early" length:5]);
        testStartup = YES;
    }
    return fwrite(data,size,count,file);
}
static int flushDuringStartup(FILE *file) {
    if (testStartup && atomic_load(&active)) abort();
    return rejectFlush ? EOF : fflush(file);
}
int main(int argc,char **argv) {
    @autoreleasepool {
        rejectFlush = argc > 1;
        publishDisplay(@"Test display");
        if (atomic_load(&active) == rejectFlush) return 1;
        testStartup = NO;
        PFWrite(1,0,[NSData dataWithBytes:"ok" length:2]);
    }
    return 0;
}
