#import <AudioToolbox/AudioToolbox.h>
// Exercise lookahead packets (offset==0), real PTS propagation, and non-fatal audio degradation.
static int converterCalls;
static int stops;
static uint64_t writtenPTS[4];
static int writes;
static OSStatus fakeFill(AudioConverterRef c, AudioConverterComplexInputDataProc proc,
                         void *userData, UInt32 *packets, AudioBufferList *out,
                         AudioStreamPacketDescription *desc) {
    (void)c; (void)desc;
    converterCalls++;
    if (converterCalls == 1) {
        // First call emits a lookahead packet without consuming pendingPCM (offset == 0).
        *packets = 1;
        out->mBuffers[0].mDataByteSize = 3;
        return noErr;
    }
    if (converterCalls == 2) {
        UInt32 dummy = 960;
        AudioBufferList in = {0};
        proc(c, &dummy, &in, NULL, userData);
        *packets = 1;
        out->mBuffers[0].mDataByteSize = 3;
        return noErr;
    }
    return -1;
}
#define AudioConverterFillComplexBuffer fakeFill
#import "../audio_darwin.m"
void PFStop(NSString *reason) { (void)reason; stops++; }
void PFWrite(uint8_t kind, uint64_t pts, NSData *payload) {
    (void)kind; (void)payload;
    if (writes < 4) writtenPTS[writes++] = pts;
}
int main(void) {
    @autoreleasepool {
        float samples[1920] = {0};
        // First 960 frames at PTS 1.5s: triggers lookahead (offset=0) + actual consume (offset=960).
        appendPCM(samples, NULL, 960, 1.5);
        if (stopped || stops != 0 || pendingFrames != 0 || writes != 2) return 1;
        if (writtenPTS[0] != 1500000 || writtenPTS[1] != 1500000) return 2;
        // Next 960 frames hit converter failure -> degrades to audio-only stopped without PFStop!
        appendPCM(samples, NULL, 960, 1.52);
        if (!stopped || stops != 0 || pendingFrames != 0) return 3;
        appendPCM(samples, NULL, 960, 1.54);
        PFAudioFrame(NULL);
        return (stops != 0 || pendingFrames != 0) ? 4 : 0;
    }
}
