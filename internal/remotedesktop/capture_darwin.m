#import "desktop_darwin.h"
#import <AudioToolbox/AudioToolbox.h>
#import <stdatomic.h>

typedef struct {
    atomic_bool retired;
} PFEncoderContext;

static VTCompressionSessionRef encoder;
static PFEncoderContext *encoderCtx;
static SCStream *stream API_AVAILABLE(macos(13.0));
static dispatch_queue_t frames;
static CVPixelBufferRef latest;
static double lastEncoded;
static dispatch_source_t refresh;
static SCContentFilter *selectedFilter API_AVAILABLE(macos(13.0));
static SCStreamConfiguration *probeConfig API_AVAILABLE(macos(13.0));
// Accessed only on the serial frames queue. Encoder callbacks receive their
// own revision through sourceFrameRefCon and never read mutable capture state.
static uint64_t revision, observationToken;
static double lastEvidence, encodedEvidence;
static BOOL probing, needsKeyframe;
static CGDirectDisplayID activeDisplayID;
static NSString *activeQuality;
static int activeWidth, activeHeight;
static BOOL activeAudio, audioOutputAdded;

static double hostNow(void) { return CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock())); }

static void reportEvidence(uint64_t token) {
    if (!observationToken || !revision) return;
    double age = hostNow()-lastEvidence;
    uint64_t payload[] = {CFSwapInt64HostToBig(token),
        CFSwapInt64HostToBig(lastEvidence > 0 && age >= 0 && age < 2.5 ? (uint64_t)(age*1e6) : UINT64_MAX)};
    PFWrite(3,revision,[NSData dataWithBytes:payload length:sizeof(payload)]);
}

static void encoded(void *ctx, void *source, OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
    @autoreleasepool {
        (void)flags;
        PFEncoderContext *ectx = (PFEncoderContext *)ctx;
        if (ectx && atomic_load(&ectx->retired)) return;
        if (status) { PFStop(@"H.264 encoder interrupted"); return; }
        if (!sample) return;
        CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sample);
        CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample);
        if (!block) return;
        double submitted = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample));
        double duration = fmax(0.0,hostNow()-submitted);
        uint64_t metadata[] = {CFSwapInt64HostToBig((uintptr_t)source),CFSwapInt64HostToBig((uint64_t)(duration*1e6))};
        NSMutableData *out = [NSMutableData dataWithBytes:metadata length:sizeof(metadata)];
        uint8_t start[] = {0,0,0,1};
        CFArrayRef att = CMSampleBufferGetSampleAttachmentsArray(sample, false);
        BOOL key = !att || CFArrayGetCount(att) == 0 || !CFDictionaryContainsKey(CFArrayGetValueAtIndex(att, 0), kCMSampleAttachmentKey_NotSync);
        if (key) {
            size_t count = 0;
            if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt,0,NULL,NULL,&count,NULL)) return;
            for (size_t i = 0; i < count; i++) {
                const uint8_t *ptr; size_t size;
                if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt,i,&ptr,&size,NULL,NULL)) return;
                [out appendBytes:start length:4]; [out appendBytes:ptr length:size];
            }
        }
        size_t len = CMBlockBufferGetDataLength(block);
        for (size_t off = 0; off < len;) {
            uint32_t n;
            if (len-off < 4 || CMBlockBufferCopyDataBytes(block,off,4,&n)) return;
            n = ntohl(n); off += 4;
            if (!n || n > len-off) return;
            [out appendBytes:start length:4];
            size_t dest = out.length;
            [out increaseLengthBy:n];
            if (CMBlockBufferCopyDataBytes(block,off,n,(uint8_t *)out.mutableBytes+dest)) return;
            off += n;
        }
        PFWrite(4,(uint64_t)(submitted*1e6),out);
    }
}

static void encode(BOOL force) {
    if (!latest) return;
    CMTime pts = CMClockGetTime(CMClockGetHostTimeClock());
    lastEncoded = CMTimeGetSeconds(pts);
    encodedEvidence = lastEvidence;
    NSDictionary *opts = force ? @{(id)kVTEncodeFrameOptionKey_ForceKeyFrame:@YES} : nil;
    if (VTCompressionSessionEncodeFrame(encoder,latest,pts,kCMTimeInvalid,(CFDictionaryRef)opts,(void *)(uintptr_t)revision,NULL))
        PFStop(@"Unable to encode display");
}

static void acceptImage(CVPixelBufferRef image, double evidence) {
    CVPixelBufferRetain(image);
    if (latest) CVPixelBufferRelease(latest);
    latest = image;
    revision++;
    lastEvidence = evidence;
    reportEvidence(0);
    encode(needsKeyframe);
    needsKeyframe = NO;
}

// Request a new, independent capture when the primary stream is silent.
// Never turn an old cached buffer or a process timer into a freshness proof.
API_AVAILABLE(macos(13.0))
static void checkCapture(void) {
    double now = hostNow();
    if (lastEvidence > 0 && now >= lastEvidence && now-lastEvidence < 0.65 &&
        (!needsKeyframe || lastEvidence > encodedEvidence)) {
        reportEvidence(observationToken);
        if (needsKeyframe) { encode(YES); needsKeyframe = NO; }
        return;
    }
    if (probing) return;
    if (!PFUnlocked()) { PFStop(@"Mac is locked"); return; }
    probing = YES;
    uint64_t before = revision;
    PFProbeDisplay(selectedFilter,probeConfig,frames,^(CVPixelBufferRef image){
        probing = NO;
        if (!PFUnlocked()) { PFStop(@"Mac is locked"); return; }
        // A primary frame may have superseded this shot. Bound the lifetime
        // of the asynchronous shot using its start time on the same clock.
        if (revision == before && image && hostNow()-now < 1.5) {
            if (!PFSameCapture(latest,image)) acceptImage(image,now);
            else lastEvidence = fmax(lastEvidence,now);
        }
        reportEvidence(observationToken);
        double age = hostNow()-lastEvidence;
        if (needsKeyframe && lastEvidence > encodedEvidence && age >= 0 && age < 1.5 && latest) {
            encode(YES); needsKeyframe = NO;
        }
    });
}

void PFObserveCapture(uint64_t token) {
    if (!token) return;
    dispatch_async(frames, ^{
        observationToken = token;
        checkCapture();
    });
}

API_AVAILABLE(macos(13.0))
static void requestKeyframe(void) {
    needsKeyframe = YES;
    checkCapture();
}

void PFEncoderFeedback(BOOL keyframe, NSInteger bitrate) {
    dispatch_async(frames, ^{
        if (encoder && bitrate >= 500000 && bitrate <= 12000000)
            VTSessionSetProperty(encoder,kVTCompressionPropertyKey_AverageBitRate,(CFNumberRef)@(bitrate));
        if (keyframe) {
            if (@available(macOS 13.0,*)) requestKeyframe();
        }
    });
}

API_AVAILABLE(macos(13.0))
@interface PFFrames : NSObject<SCStreamOutput,SCStreamDelegate>
@end
@implementation PFFrames
- (void)stream:(SCStream *)s didStopWithError:(NSError *)error { PFStop(error.localizedDescription); }
- (void)stream:(SCStream *)s didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
    if (!CMSampleBufferIsValid(sample)) return;
    if (type == SCStreamOutputTypeAudio) { PFAudioFrame(sample); return; }
    NSArray *att = (NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample,NO);
    NSNumber *status = [att.firstObject objectForKey:SCStreamFrameInfoStatus];
    if (!status) return;
    NSNumber *displayTime = [att.firstObject objectForKey:SCStreamFrameInfoDisplayTime];
    double evidence = displayTime ? CMTimeGetSeconds(CMClockMakeHostTimeFromSystemUnits(displayTime.unsignedLongLongValue)) : 0;
    if (status.integerValue == SCFrameStatusIdle) {
        if (latest) lastEvidence = fmax(lastEvidence,evidence);
        return;
    }
    if (status.integerValue != SCFrameStatusComplete && status.integerValue != SCFrameStatusStarted) {
        PFStop(@"Display is no longer active"); return;
    }
    CVPixelBufferRef image = CMSampleBufferGetImageBuffer(sample);
    if (!image) return;
    acceptImage(image,evidence);
}
@end

static PFFrames *streamSink API_AVAILABLE(macos(13.0));

static void qualityParams(NSString *quality, int *maxEdge, int *fps, int *bitrate) {
    BOOL detail = [quality isEqual:@"detail"], motion = [quality isEqual:@"motion"];
    *maxEdge = detail ? 2560 : motion ? 1280 : 1920;
    *fps = detail ? 30 : 60;
    *bitrate = detail ? 12000000 : motion ? 4500000 : 8000000;
}

static void retireEncoder(VTCompressionSessionRef session, PFEncoderContext *ctx) {
    if (ctx) atomic_store(&ctx->retired, true);
    if (session) {
        VTCompressionSessionCompleteFrames(session, kCMTimeInvalid);
        VTCompressionSessionInvalidate(session);
        CFRelease(session);
    }
    free(ctx);
}

static void replaceEncoder(VTCompressionSessionRef newEnc, PFEncoderContext *newCtx) {
    VTCompressionSessionRef oldEnc = encoder;
    PFEncoderContext *oldCtx = encoderCtx;
    encoder = newEnc;
    encoderCtx = newCtx;
    retireEncoder(oldEnc, oldCtx);
}

static OSStatus createEncoder(int width, int height, NSString *quality,
                              VTCompressionSessionRef *outSession, PFEncoderContext **outCtx) {
    int maxEdge = 0, fps = 0, bitrate = 0;
    qualityParams(quality, &maxEdge, &fps, &bitrate);
    (void)maxEdge;
    PFEncoderContext *ctx = calloc(1, sizeof(PFEncoderContext));
    if (!ctx) return memFullErr;
    VTCompressionSessionRef session = NULL;
    NSDictionary *spec = @{(id)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder:@YES};
    OSStatus status = VTCompressionSessionCreate(NULL, width, height, kCMVideoCodecType_H264,
        (CFDictionaryRef)spec, NULL, NULL, encoded, ctx, &session);
    if (status != noErr || !session) {
        free(ctx);
        return status ? status : kVTParameterErr;
    }
    NSDictionary *props = @{
        (id)kVTCompressionPropertyKey_RealTime:@YES,
        (id)kVTCompressionPropertyKey_AllowFrameReordering:@NO,
        (id)kVTCompressionPropertyKey_ProfileLevel:(id)kVTProfileLevel_H264_Baseline_AutoLevel,
        (id)kVTCompressionPropertyKey_AverageBitRate:@(bitrate),
        (id)kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration:@1,
        (id)kVTCompressionPropertyKey_MaxKeyFrameInterval:@(fps)
    };
    status = VTSessionSetProperties(session, (CFDictionaryRef)props);
    if (status == noErr) {
        (void)VTSessionSetProperty(session, kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, (CFTypeRef)@YES);
        status = VTCompressionSessionPrepareToEncodeFrames(session);
    }
    if (status != noErr) {
        retireEncoder(session, ctx);
        return status;
    }
    *outSession = session;
    *outCtx = ctx;
    return noErr;
}

API_AVAILABLE(macos(13.0))
static SCStreamConfiguration *makeProbeConfig(SCStreamConfiguration *cfg) {
    SCStreamConfiguration *probe = [[SCStreamConfiguration new] autorelease];
    probe.width = cfg.width;
    probe.height = cfg.height;
    probe.pixelFormat = cfg.pixelFormat;
    probe.showsCursor = cfg.showsCursor;
    return probe;
}

// Shared capture configuration path for startup and hot reconfiguration.
API_AVAILABLE(macos(13.0))
static SCStreamConfiguration *prepareCaptureConfig(SCDisplay *d, NSString *quality, BOOL *ioAudio,
                                                   BOOL allowAudioFallback,
                                                   BOOL needEncoder,
                                                   VTCompressionSessionRef *outEncoder,
                                                   PFEncoderContext **outCtx,
                                                   int *outWidth, int *outHeight,
                                                   NSString **outError) {
    int maxEdge = 0, fps = 0, bitrate = 0;
    qualityParams(quality, &maxEdge, &fps, &bitrate);
    (void)bitrate;
    size_t w = CGDisplayPixelsWide(d.displayID), h = CGDisplayPixelsHigh(d.displayID);
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(d.displayID);
    if (mode) {
        size_t pw = CGDisplayModeGetPixelWidth(mode), ph = CGDisplayModeGetPixelHeight(mode);
        if (pw > 0 && ph > 0) {
            w = pw;
            h = ph;
        }
        CGDisplayModeRelease(mode);
    }
    if (!w) w = (size_t)d.width;
    if (!h) h = (size_t)d.height;
    double scale = fmin(1.0, (double)maxEdge / MAX(w, h));
    int encW = MAX(2, (int)(w * scale) / 2 * 2);
    int encH = MAX(2, (int)(h * scale) / 2 * 2);
    SCStreamConfiguration *cfg = [[SCStreamConfiguration new] autorelease];
    cfg.width = encW;
    cfg.height = encH;
    cfg.minimumFrameInterval = CMTimeMake(1, fps);
    cfg.queueDepth = 3;
    cfg.showsCursor = YES;
    cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    BOOL audio = ioAudio ? *ioAudio : NO;
    if (audio && !PFPrepareAudio()) {
        if (allowAudioFallback) {
            audio = NO;
            if (ioAudio) *ioAudio = NO;
        } else {
            if (outError) *outError = @"System audio encoder unavailable";
            return nil;
        }
    }
    cfg.capturesAudio = audio;
    cfg.sampleRate = 48000;
    cfg.channelCount = 2;
    if (needEncoder) {
        if (createEncoder(encW, encH, quality, outEncoder, outCtx) != noErr) {
            if (outError) *outError = @"Hardware H.264 encoder unavailable";
            return nil;
        }
    }
    if (outWidth) *outWidth = encW;
    if (outHeight) *outHeight = encH;
    return cfg;
}

void PFStartCapture(SCDisplay *d, NSString *quality, BOOL audio, void (^ready)(NSError *)) {
    NSString *errMsg = nil;
    VTCompressionSessionRef newEnc = NULL;
    PFEncoderContext *newCtx = NULL;
    int encW = 0, encH = 0;
    SCStreamConfiguration *cfg = prepareCaptureConfig(d, quality, &audio, YES, YES, &newEnc, &newCtx, &encW, &encH, &errMsg);
    if (!cfg) {
        PFStop(errMsg ?: @"Capture initialization failed");
        return;
    }
    replaceEncoder(newEnc, newCtx);
    activeDisplayID = d.displayID;
    [activeQuality release];
    activeQuality = [quality copy];
    activeWidth = encW;
    activeHeight = encH;
    activeAudio = audio;
    PFSetAudioEnabled(audio);
    streamSink = [PFFrames new];
    selectedFilter = [[SCContentFilter alloc] initWithDisplay:d excludingWindows:@[]];
    probeConfig = [makeProbeConfig(cfg) retain];
    stream = [[SCStream alloc] initWithFilter:selectedFilter configuration:cfg delegate:streamSink];
    frames = dispatch_queue_create("pairfob.desktop.frames",DISPATCH_QUEUE_SERIAL);
    NSError *error = nil;
    if (![stream addStreamOutput:streamSink type:SCStreamOutputTypeScreen sampleHandlerQueue:frames error:&error] ||
        (audio && ![stream addStreamOutput:streamSink type:SCStreamOutputTypeAudio sampleHandlerQueue:frames error:&error])) {
        PFStop(error.localizedDescription); return;
    }
    audioOutputAdded = audio;
    [stream startCaptureWithCompletionHandler:^(NSError *err) {
        ready(err);
        if (err) return;
        refresh = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER,0,0,frames);
        dispatch_source_set_timer(refresh,dispatch_time(DISPATCH_TIME_NOW,NSEC_PER_SEC/2),NSEC_PER_SEC/2,0);
        dispatch_source_set_event_handler(refresh,^{
            if (!observationToken && hostNow()-lastEncoded >= 0.45) requestKeyframe();
        });
        dispatch_resume(refresh);
    }];
}

void PFReconfigureCapture(SCDisplay *d, NSString *quality, BOOL audio, void (^completion)(NSError *)) {
    SCDisplay *targetDisplay = d;
    NSString *targetQuality = [[(quality ?: @"balanced") copy] autorelease];
    void (^done)(NSError *) = [[completion copy] autorelease];
    dispatch_async(frames, ^{
        if (!stream || !targetDisplay) {
            NSError *err = [NSError errorWithDomain:@"pairfob.desktop" code:1
                                           userInfo:@{NSLocalizedDescriptionKey: @"Capture stream unavailable"}];
            if (done) done(err);
            return;
        }
        BOOL displayChanged = (targetDisplay.displayID != activeDisplayID);
        BOOL prevAudio = activeAudio;
        BOOL needEncoder = displayChanged || ![targetQuality isEqualToString:activeQuality];
        if (!audio) {
            // Drop any residual audio callbacks immediately before updateConfiguration settles.
            PFSetAudioEnabled(NO);
            PFResetAudio();
        }
        NSString *errMsg = nil;
        VTCompressionSessionRef newEnc = NULL;
        PFEncoderContext *newCtx = NULL;
        int encW = 0, encH = 0;
        BOOL reqAudio = audio;
        SCStreamConfiguration *cfg = prepareCaptureConfig(targetDisplay, targetQuality, &reqAudio, NO, needEncoder,
                                                          &newEnc, &newCtx, &encW, &encH, &errMsg);
        if (!cfg) {
            if (!audio && prevAudio) PFSetAudioEnabled(YES);
            NSError *err = [NSError errorWithDomain:@"pairfob.desktop" code:2
                                           userInfo:@{NSLocalizedDescriptionKey: errMsg ?: @"Reconfigure failed"}];
            if (done) done(err);
            return;
        }
        if (audio && !audioOutputAdded) {
            NSError *addErr = nil;
            if (![stream addStreamOutput:streamSink type:SCStreamOutputTypeAudio sampleHandlerQueue:frames error:&addErr]) {
                retireEncoder(newEnc, newCtx);
                NSError *err = addErr ?: [NSError errorWithDomain:@"pairfob.desktop" code:3
                                                         userInfo:@{NSLocalizedDescriptionKey: @"Unable to attach system audio"}];
                if (done) done(err);
                return;
            }
            audioOutputAdded = YES;
        }
        SCContentFilter *newFilter = displayChanged
            ? [[[SCContentFilter alloc] initWithDisplay:targetDisplay excludingWindows:@[]] autorelease]
            : nil;
        SCStreamConfiguration *newProbe = makeProbeConfig(cfg);
        void (^applyConfig)(NSError *) = [[^(NSError *filterErr) {
            if (filterErr) {
                dispatch_async(frames, ^{
                    retireEncoder(newEnc, newCtx);
                    if (!audio && prevAudio) PFSetAudioEnabled(YES);
                    if (done) done(filterErr);
                });
                return;
            }
            [stream updateConfiguration:cfg completionHandler:^(NSError *cfgErr) {
                dispatch_async(frames, ^{
                    if (cfgErr) {
                        if (newFilter && selectedFilter) {
                            [stream updateContentFilter:selectedFilter completionHandler:^(NSError *rollbackErr){ (void)rollbackErr; }];
                        }
                        retireEncoder(newEnc, newCtx);
                        if (!audio && prevAudio) PFSetAudioEnabled(YES);
                        if (done) done(cfgErr);
                        return;
                    }
                    if (newFilter) {
                        [selectedFilter release];
                        selectedFilter = [newFilter retain];
                    }
                    [probeConfig release];
                    probeConfig = [newProbe retain];
                    if (newEnc) {
                        replaceEncoder(newEnc, newCtx);
                    }
                    activeDisplayID = targetDisplay.displayID;
                    [activeQuality release];
                    activeQuality = [targetQuality copy];
                    activeWidth = encW;
                    activeHeight = encH;
                    activeAudio = audio;
                    if (audio) {
                        PFResetAudio();
                        PFSetAudioEnabled(YES);
                    } else {
                        PFSetAudioEnabled(NO);
                        PFResetAudio();
                    }
                    if (displayChanged || newEnc) {
                        if (latest) { CVPixelBufferRelease(latest); latest = NULL; }
                        lastEvidence = 0;
                        encodedEvidence = 0;
                        revision++;
                        requestKeyframe();
                    }
                    if (done) done(nil);
                });
            }];
        } copy] autorelease];
        if (newFilter) {
            [stream updateContentFilter:newFilter completionHandler:applyConfig];
        } else {
            applyConfig(nil);
        }
    });
}
