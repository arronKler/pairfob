#import "desktop_darwin.h"
#import <stdlib.h>
#import <string.h>

static void runClipboardSafely(void (^block)(void)) {
    static dispatch_queue_t queue;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        queue = dispatch_queue_create("pairfob.desktop.clipboard", DISPATCH_QUEUE_SERIAL);
    });
    if ([NSThread isMainThread]) {
        block();
        return;
    }
    // Only dispatch_sync to the main queue when AppKit's event loop is running;
    // the Go daemon process does not pump NSApp/CFRunLoop on thread 0.
    if (NSApp && [NSApp isRunning]) {
        dispatch_sync(dispatch_get_main_queue(), block);
        return;
    }
    dispatch_sync(queue, block);
}

static NSPasteboard *clipboardForName(const char *name) {
    if (!name || !name[0]) {
        return [NSPasteboard generalPasteboard];
    }
    NSString *nsName = [NSString stringWithUTF8String:name];
    if (!nsName) return nil;
    return [NSPasteboard pasteboardWithName:nsName];
}

int pfClipboardRead(const char *name, char **outText, size_t *outLen, size_t maxBytes) {
    if (!outText || !outLen) return -1;
    *outText = NULL;
    *outLen = 0;
    __block int rc = -1;
    runClipboardSafely(^{
        @autoreleasepool {
            if (!PFUnlocked()) {
                rc = -4;
                return;
            }
            NSPasteboard *pb = clipboardForName(name);
            if (!pb) {
                rc = -1;
                return;
            }
            NSString *str = [pb stringForType:NSPasteboardTypeString];
            if (!str) {
                rc = 0;
                return;
            }
            NSData *utf8 = [str dataUsingEncoding:NSUTF8StringEncoding];
            if (!utf8) {
                rc = -3;
                return;
            }
            if (utf8.length > maxBytes) {
                rc = -2;
                return;
            }
            if (utf8.length == 0) {
                rc = 0;
                return;
            }
            char *buf = (char *)malloc(utf8.length);
            if (!buf) {
                rc = -1;
                return;
            }
            memcpy(buf, utf8.bytes, utf8.length);
            *outText = buf;
            *outLen = utf8.length;
            rc = 0;
        }
    });
    return rc;
}

int pfClipboardWrite(const char *name, const char *text, size_t len, size_t maxBytes) {
    if (len > maxBytes) return -2;
    __block int rc = -1;
    runClipboardSafely(^{
        @autoreleasepool {
            if (!PFUnlocked()) {
                rc = -4;
                return;
            }
            NSPasteboard *pb = clipboardForName(name);
            if (!pb) {
                rc = -1;
                return;
            }
            NSString *str = @"";
            if (len > 0) {
                if (!text) {
                    rc = -1;
                    return;
                }
                str = [[[NSString alloc] initWithBytes:text length:len encoding:NSUTF8StringEncoding] autorelease];
                if (!str) {
                    rc = -3;
                    return;
                }
            }
            [pb clearContents];
            rc = [pb setString:str forType:NSPasteboardTypeString] ? 0 : -1;
        }
    });
    return rc;
}
