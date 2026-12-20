#import "desktop_darwin.h"
#import <Carbon/Carbon.h>
#import <stdatomic.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <unistd.h>

static atomic_bool active;
static BOOL control;
static CGRect bounds;
static CGDirectDisplayID displayID;
static NSStatusItem *indicator;
static EventHotKeyRef emergencyHotKey;
static EventHandlerRef emergencyHotKeyHandler;
static NSString *authorizedSelection;
static NSString *currentSourceID;
static NSString *currentDisplayName;
static NSString *currentQuality;
static BOOL currentAudio;
static SCDisplay *currentSCDisplay API_AVAILABLE(macos(13.0));
static NSMutableArray *pendingReconfigs;
static BOOL reconfigInFlight;

static BOOL statusLine(NSDictionary *value) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:NULL];
    return data && fwrite(data.bytes,1,data.length,stdout) == data.length &&
        fputc('\n',stdout) != EOF && fflush(stdout) == 0;
}

// Publish readiness on the main queue, which also owns startup failure and exit.
static void publishDisplay(NSString *name) {
    NSMutableDictionary *payload = [NSMutableDictionary dictionaryWithObject:(name ?: @"") forKey:@"display"];
    if (currentSourceID.length) payload[@"source_id"] = currentSourceID;
    if (currentQuality.length) payload[@"quality"] = currentQuality;
    if (!statusLine(payload)) { PFStop(@"Disconnected"); return; }
    atomic_store(&active,true);
}

static OSStatus emergencyHotKeyTriggered(EventHandlerCallRef next, EventRef event, void *userData) {
    (void)next;
    (void)userData;
    EventHotKeyID hotKeyID;
    if (GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID, NULL, sizeof(hotKeyID), NULL, &hotKeyID) == noErr &&
        hotKeyID.signature == 'PFDK' && hotKeyID.id == 1) {
        PFStop(@"Stopped on Mac");
        return noErr;
    }
    return eventNotHandledErr;
}

static void registerEmergencyHotKey(void) {
    if (emergencyHotKey) return;
    EventTypeSpec spec = { .eventClass = kEventClassKeyboard, .eventKind = kEventHotKeyPressed };
    if (!emergencyHotKeyHandler) {
        if (InstallApplicationEventHandler(NewEventHandlerUPP(emergencyHotKeyTriggered), 1, &spec, NULL, &emergencyHotKeyHandler) != noErr) {
            emergencyHotKeyHandler = NULL;
            return;
        }
    }
    EventHotKeyID hotKeyID = { .signature = 'PFDK', .id = 1 };
    if (RegisterEventHotKey((UInt32)kVK_Escape, (UInt32)(controlKey | optionKey | cmdKey), hotKeyID,
                            GetApplicationEventTarget(), 0, &emergencyHotKey) != noErr) {
        emergencyHotKey = NULL;
    }
}

static void unregisterEmergencyHotKey(void) {
    if (emergencyHotKey) {
        UnregisterEventHotKey(emergencyHotKey);
        emergencyHotKey = NULL;
    }
    if (emergencyHotKeyHandler) {
        RemoveEventHandler(emergencyHotKeyHandler);
        emergencyHotKeyHandler = NULL;
    }
}

static NSString *classifyStopReason(NSString *reason) {
    if (!reason.length) return nil;
    NSString *lower = reason.lowercaseString;
    if ([lower containsString:@"[reason:locked]"] || [lower containsString:@"locked"] ||
        [lower containsString:@"unlock"] || [lower containsString:@"resign"]) {
        return @"locked";
    }
    if ([lower containsString:@"[reason:sleeping]"] || [lower containsString:@"sleep"] ||
        [lower containsString:@"asleep"] || [lower containsString:@"unable to wake"] ||
        [lower containsString:@"inactive"]) {
        return @"sleeping";
    }
    if ([lower containsString:@"[reason:perm_screen]"] || [lower containsString:@"screen recording"] ||
        [lower containsString:@"screen capture"] || [lower containsString:@"tcc"]) {
        return @"perm_screen";
    }
    if ([lower containsString:@"[reason:perm_accessibility]"] || [lower containsString:@"accessibility"]) {
        return @"perm_accessibility";
    }
    if ([lower containsString:@"[reason:stopped_on_host]"] || [lower containsString:@"stopped on mac"] ||
        [lower containsString:@"user stopped"]) {
        return @"stopped_on_host";
    }
    if ([lower containsString:@"[reason:display_unavailable]"] ||
        ([lower containsString:@"display"] &&
         ([lower containsString:@"unavailable"] || [lower containsString:@"changed"] ||
          [lower containsString:@"no longer active"] || [lower containsString:@"not found"]))) {
        return @"display_unavailable";
    }
    return nil;
}

void PFStop(NSString *reason) {
    dispatch_async(dispatch_get_main_queue(),^{
        static BOOL stopping = NO;
        if (stopping) return;
        stopping = YES;
        unregisterEmergencyHotKey();
        NSString *code = classifyStopReason(reason);
        if (code.length) {
            fprintf(stderr, "PF_STOP_REASON:%s\n", code.UTF8String);
            fflush(stderr);
        }
        if (!atomic_load(&active)) {
            NSString *msg = reason.length ? reason : @"Screen sharing ended";
            if (code.length && ![msg hasPrefix:@"[reason:"]) {
                msg = [NSString stringWithFormat:@"[reason:%@] %@", code, msg];
            }
            statusLine(@{@"error": msg});
        }
        PFReleaseButtons();
        exit(0);
    });
}

void PFWrite(uint8_t kind, uint64_t pts, NSData *data) {
    if (!atomic_load(&active) || !data.length) return;
    uint32_t size = htonl((uint32_t)data.length); pts = CFSwapInt64HostToBig(pts);
    flockfile(stdout);
    fwrite(&kind,1,1,stdout); fwrite(&size,1,4,stdout); fwrite(&pts,1,8,stdout);
    BOOL ok = fwrite(data.bytes,1,data.length,stdout)==data.length && fflush(stdout)==0;
    funlockfile(stdout);
    if (!ok) PFStop(@"Disconnected");
}

BOOL PFUnlocked(void) {
    NSDictionary *session = [(NSDictionary *)CGSessionCopyCurrentDictionary() autorelease];
    return session && [session[(id)kCGSessionOnConsoleKey] boolValue] && ![session[@"CGSSessionScreenIsLocked"] boolValue];
}

static NSString *screenSourceID(NSScreen *screen, CGDirectDisplayID ident) {
    NSString *uuid = PFDisplayUUID(screen);
    if (uuid.length) return uuid;
    return ident == CGMainDisplayID() ? @"primary" : [NSString stringWithFormat:@"display-%u", ident];
}

static BOOL displayTargetAuthorized(NSString *selection, NSString *target) {
    if (!selection.length) return NO;
    if (!target.length) return YES;
    if ([selection isEqual:@"all"]) return YES;
    if ([selection isEqual:target]) return YES;
    if ([selection isEqual:@"primary"]) {
        CGDirectDisplayID mainID = CGMainDisplayID();
        for (NSScreen *candidate in NSScreen.screens) {
            CGDirectDisplayID ident = [candidate.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
            if (ident == mainID) {
                NSString *uuid = PFDisplayUUID(candidate);
                return uuid.length && [uuid isEqual:target];
            }
        }
    }
    return NO;
}

static NSScreen *findScreenForTarget(NSString *target, CGDirectDisplayID *outID) {
    CGDirectDisplayID mainID = CGMainDisplayID();
    BOOL wantMain = !target.length || [target isEqual:@"primary"] || [target isEqual:@"all"];
    for (NSScreen *candidate in NSScreen.screens) {
        CGDirectDisplayID ident = [candidate.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
        BOOL match = wantMain
            ? (ident == mainID)
            : ([target isEqual:PFDisplayUUID(candidate)] || [target isEqual:screenSourceID(candidate, ident)]);
        if (match) {
            if (outID) *outID = ident;
            return candidate;
        }
    }
    return nil;
}

static void replyReconfigure(uint64_t seq, NSDictionary *body) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:body options:0 error:NULL];
    if (data) PFWrite(5, seq, data);
}

API_AVAILABLE(macos(13.0))
static void runReconfigure(NSDictionary *evt);

API_AVAILABLE(macos(13.0))
static void finishReconfigure(void) {
    reconfigInFlight = NO;
    if (pendingReconfigs.count > 0) {
        NSDictionary *next = [[pendingReconfigs[0] retain] autorelease];
        [pendingReconfigs removeObjectAtIndex:0];
        runReconfigure(next);
    }
}

API_AVAILABLE(macos(13.0))
static void runReconfigure(NSDictionary *evt) {
    reconfigInFlight = YES;
    uint64_t seq = [evt[@"reconfigure"] unsignedLongLongValue];
    void (^done)(NSDictionary *) = [[^(NSDictionary *reply) {
        replyReconfigure(seq, reply);
        finishReconfigure();
    } copy] autorelease];
    if (!PFUnlocked()) {
        done(@{@"ok":@NO, @"error":@"[reason:locked] Mac is locked"});
        return;
    }
    id selectObj = evt[@"select_display"];
    if (selectObj != nil) {
        if (![selectObj isKindOfClass:[NSString class]] || !((NSString *)selectObj).length) {
            done(@{@"ok":@NO, @"error":@"invalid display target"});
            return;
        }
        NSString *target = (NSString *)selectObj;
        if (!displayTargetAuthorized(authorizedSelection, target)) {
            done(@{@"ok":@NO, @"error":@"display not authorized"});
            return;
        }
        CGDirectDisplayID targetID = 0;
        NSScreen *targetScreen = findScreenForTarget(target, &targetID);
        if (!targetScreen) {
            done(@{@"ok":@NO, @"error":@"display unavailable"});
            return;
        }
        if (CGDisplayIsAsleep(targetID)) {
            done(@{@"ok":@NO, @"error":@"[reason:sleeping] Display is asleep"});
            return;
        }
        NSString *targetName = [[(targetScreen.localizedName.length ? targetScreen.localizedName : @"Display") copy] autorelease];
        NSString *targetSourceID = [[screenSourceID(targetScreen, targetID) copy] autorelease];
        [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *content, NSError *err) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (!PFUnlocked()) {
                    done(@{@"ok":@NO, @"error":@"[reason:locked] Mac is locked"});
                    return;
                }
                SCDisplay *chosen = nil;
                for (SCDisplay *d in content.displays) {
                    if (d.displayID == targetID) { chosen = d; break; }
                }
                if (!chosen) {
                    done(@{@"ok":@NO, @"error": err.localizedDescription ?: @"display unavailable"});
                    return;
                }
                PFReleaseButtons();
                NSString *q = [[(currentQuality ?: @"balanced") copy] autorelease];
                BOOL a = currentAudio;
                PFReconfigureCapture(chosen, q, a, ^(NSError *rerr) {
                    dispatch_async(dispatch_get_main_queue(), ^{
                        if (rerr) {
                            done(@{@"ok":@NO, @"error": rerr.localizedDescription ?: @"display switch failed"});
                            return;
                        }
                        displayID = targetID;
                        bounds = CGDisplayBounds(displayID);
                        [currentSCDisplay release]; currentSCDisplay = [chosen retain];
                        [currentSourceID release]; currentSourceID = [targetSourceID copy];
                        [currentDisplayName release]; currentDisplayName = [targetName copy];
                        size_t w = CGDisplayPixelsWide(targetID);
                        size_t h = CGDisplayPixelsHigh(targetID);
                        if (!w) w = (size_t)chosen.width;
                        if (!h) h = (size_t)chosen.height;
                        done(@{
                            @"ok": @YES,
                            @"display": currentDisplayName ?: @"",
                            @"source_id": currentSourceID ?: @"",
                            @"width": @(w),
                            @"height": @(h),
                            @"quality": currentQuality ?: @"balanced",
                            @"audio": @(currentAudio),
                        });
                    });
                });
            });
        }];
        return;
    }

    NSString *nextQuality = [[(currentQuality ?: @"balanced") copy] autorelease];
    id qualityObj = evt[@"quality"];
    if (qualityObj != nil) {
        if (![qualityObj isKindOfClass:[NSString class]]) {
            done(@{@"ok":@NO, @"error":@"invalid quality preset"});
            return;
        }
        NSString *q = (NSString *)qualityObj;
        if (![q isEqual:@"balanced"] && ![q isEqual:@"detail"] && ![q isEqual:@"motion"]) {
            done(@{@"ok":@NO, @"error":@"invalid quality preset"});
            return;
        }
        nextQuality = q;
    }
    BOOL nextAudio = currentAudio;
    id audioObj = evt[@"audio"];
    if (audioObj != nil) {
        if (![audioObj isKindOfClass:[NSNumber class]]) {
            done(@{@"ok":@NO, @"error":@"invalid audio setting"});
            return;
        }
        nextAudio = [(NSNumber *)audioObj boolValue];
    }
    if (!currentSCDisplay) {
        done(@{@"ok":@NO, @"error":@"display unavailable"});
        return;
    }
    PFReconfigureCapture(currentSCDisplay, nextQuality, nextAudio, ^(NSError *rerr) {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (rerr) {
                done(@{@"ok":@NO, @"error": rerr.localizedDescription ?: @"reconfigure failed"});
                return;
            }
            [currentQuality release]; currentQuality = [nextQuality copy];
            currentAudio = nextAudio;
            done(@{
                @"ok": @YES,
                @"quality": currentQuality ?: @"balanced",
                @"audio": @(currentAudio),
                @"display": currentDisplayName ?: @"",
                @"source_id": currentSourceID ?: @"",
            });
        });
    });
}

API_AVAILABLE(macos(13.0))
static void handleReconfigure(NSDictionary *evt) {
    if (!pendingReconfigs) pendingReconfigs = [NSMutableArray new];
    if (reconfigInFlight) {
        [pendingReconfigs addObject:evt];
        return;
    }
    runReconfigure(evt);
}

@interface PFHost : NSObject
- (void)stop:(id)sender;
@end
@implementation PFHost
- (void)stop:(id)sender { PFStop(@"Stopped on Mac"); }
@end

API_AVAILABLE(macos(13.0))
static void startSharing(NSString *device, NSString *quality, BOOL audio, NSString *selection, NSString *initialDisplay, int wakeChecks) {
    if (!PFUnlocked()) { PFStop(@"Unlock this Mac to share a display"); return; }
    if (!displayTargetAuthorized(selection, initialDisplay)) {
        PFStop(@"Requested display is not authorized");
        return;
    }
    NSString *target = initialDisplay.length ? initialDisplay : selection;
    CGDirectDisplayID selectedID = 0;
    NSScreen *screen = findScreenForTarget(target, &selectedID);
    if (!screen) { PFStop(@"The display selected during desktop setup is unavailable"); return; }
    if (!CGPreflightScreenCaptureAccess()) { PFStop(@"Enable Screen Recording for Pairfob in System Settings on the Mac"); return; }
    if (control && !AXIsProcessTrusted()) { PFStop(@"Enable Accessibility for Pairfob in System Settings on the Mac"); return; }
    if (CGDisplayIsAsleep(selectedID)) {
        if (wakeChecks == 0) {
            IOPMAssertionID activity = kIOPMNullAssertionID;
            if (IOPMAssertionDeclareUserActivity(CFSTR("Pairfob remote desktop connection"),kIOPMUserActiveRemote,&activity) != kIOReturnSuccess) {
                PFStop(@"Unable to wake the selected display"); return;
            }
        }
        if (wakeChecks >= 12) { PFStop(@"The selected display is still asleep"); return; }
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,NSEC_PER_SEC/4),dispatch_get_main_queue(),^{
            startSharing(device,quality,audio,selection,initialDisplay,wakeChecks+1);
        });
        return;
    }
    displayID = selectedID;
    bounds = CGDisplayBounds(displayID);
    NSString *resolvedName = [[(screen.localizedName.length ? screen.localizedName : @"Display") copy] autorelease];
    NSString *resolvedSourceID = [[screenSourceID(screen, selectedID) copy] autorelease];
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *content,NSError *err){
        dispatch_async(dispatch_get_main_queue(),^{
            SCDisplay *chosen=nil;
            for (SCDisplay *d in content.displays) if (d.displayID==displayID) chosen=d;
            if (!PFUnlocked()) { PFStop(@"Unlock this Mac to share a display"); return; }
            if (!chosen) {
                if (!CGPreflightScreenCaptureAccess()) {
                    PFStop(@"Enable Screen Recording for Pairfob in System Settings on the Mac");
                } else {
                    PFStop(err.localizedDescription ?: @"Display unavailable");
                }
                return;
            }
            [currentSCDisplay release]; currentSCDisplay = [chosen retain];
            [currentSourceID release]; currentSourceID = [resolvedSourceID copy];
            [currentDisplayName release]; currentDisplayName = [resolvedName copy];
            [currentQuality release]; currentQuality = [quality copy];
            currentAudio = audio;
            BOOL zh = [NSLocale.preferredLanguages.firstObject hasPrefix:@"zh"];
            PFHost *targetObj = [PFHost new];
            indicator = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
            indicator.button.title = @"Pairfob ●";
            NSMenu *menu = [NSMenu new]; [menu addItemWithTitle:device action:nil keyEquivalent:@""];
            NSString *stopTitle = zh ? @"停止桌面共享 (⌃⌥⌘⎋)" : @"Stop desktop sharing (⌃⌥⌘⎋)";
            NSMenuItem *stop = [menu addItemWithTitle:stopTitle action:@selector(stop:) keyEquivalent:@""];
            stop.target = targetObj; indicator.menu = menu;
            registerEmergencyHotKey();
            PFStartCapture(chosen,quality,audio,^(NSError *error){
                if (error) {
                    if (!PFUnlocked()) { PFStop(@"Unlock this Mac to share a display"); return; }
                    if (!CGPreflightScreenCaptureAccess() ||
                        ([error.domain isEqualToString:SCStreamErrorDomain] && error.code == SCStreamErrorUserDeclined)) {
                        PFStop(@"Enable Screen Recording for Pairfob in System Settings on the Mac");
                        return;
                    }
                    PFStop(error.localizedDescription);
                    return;
                }
                dispatch_async(dispatch_get_main_queue(),^{ publishDisplay(resolvedName); });
            });
        });
    }];
}

int pfDesktopAvailable(void) {
    if (@available(macOS 13.0,*)) return 1;
    return 0;
}

API_AVAILABLE(macos(13.0))
static int runDesktop(const char *label,const char *mode,const char *preset,const char *sound,const char *selection,const char *initialDisplay) {
    @autoreleasepool {
        if (![NSThread isMainThread]) return 1;
        signal(SIGPIPE,SIG_IGN);
        [NSApplication sharedApplication]; [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        control = strcmp(mode,"control")==0;
        NSString *device = [NSString stringWithUTF8String:label];
        NSString *quality = (preset && preset[0]) ? [NSString stringWithUTF8String:preset] : @"balanced";
        NSString *sel = [NSString stringWithUTF8String:selection];
        NSString *initial = (initialDisplay && initialDisplay[0]) ? [NSString stringWithUTF8String:initialDisplay] : @"";
        [authorizedSelection release]; authorizedSelection = [sel copy];
        [currentQuality release]; currentQuality = [quality copy];
        currentAudio = strcmp(sound,"audio")==0;
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{
            char *line = NULL; size_t cap=0; ssize_t n;
            while ((n=getline(&line,&cap,stdin))>=0) {
                @autoreleasepool {
                    id obj = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:line length:n] options:0 error:NULL];
                    if (![obj isKindOfClass:[NSDictionary class]]) continue;
                    NSDictionary *evt = (NSDictionary *)obj;
                    dispatch_sync(dispatch_get_main_queue(),^{
                        if (!atomic_load(&active)) return;
                        if (evt[@"observe"]) { PFObserveCapture([evt[@"observe"] unsignedLongLongValue]); return; }
                        if (evt[@"keyframe"] || evt[@"bitrate"]) {
                            PFEncoderFeedback([evt[@"keyframe"] boolValue], [evt[@"bitrate"] integerValue]); return;
                        }
                        if (evt[@"reconfigure"]) {
                            handleReconfigure(evt); return;
                        }
                        if (control && PFUnlocked() && CGRectEqualToRect(bounds,CGDisplayBounds(displayID))) PFInput(evt,bounds);
                    });
                }
            }
            free(line); PFStop(@"Viewer disconnected");
        });
        [[[NSWorkspace sharedWorkspace] notificationCenter] addObserverForName:NSWorkspaceSessionDidResignActiveNotification object:nil queue:nil usingBlock:^(NSNotification *n){PFStop(@"Mac session resigned");}];
        for (NSString *name in @[NSWorkspaceWillSleepNotification,NSWorkspaceScreensDidSleepNotification]) {
            [[[NSWorkspace sharedWorkspace] notificationCenter] addObserverForName:name object:nil queue:nil usingBlock:^(NSNotification *n){PFStop(@"Mac is sleeping");}];
        }
        [[NSDistributedNotificationCenter defaultCenter] addObserverForName:@"com.apple.screenIsLocked" object:nil queue:nil usingBlock:^(NSNotification *n){PFStop(@"Mac is locked");}];
        [[NSNotificationCenter defaultCenter] addObserverForName:NSApplicationDidChangeScreenParametersNotification object:nil queue:nil usingBlock:^(NSNotification *n){
            if(displayID) PFStop(@"Display configuration changed");
        }];
        dispatch_async(dispatch_get_main_queue(),^{
            startSharing(device,quality,currentAudio,sel,initial,0);
        });
        [NSApp run];
    }
    return 0;
}

int pfRunDesktop(const char *label,const char *mode,const char *preset,const char *sound,const char *selection,const char *initialDisplay) {
    if (@available(macOS 13.0,*)) return runDesktop(label,mode,preset,sound,selection,initialDisplay);
    return 1;
}
