#import "desktop_darwin.h"
#import <stdlib.h>
#import <string.h>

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
    @autoreleasepool {
        NSPasteboard *pb = clipboardForName(name);
        if (!pb) return -1;
        NSString *str = [pb stringForType:NSPasteboardTypeString];
        if (!str) return 0;
        NSData *utf8 = [str dataUsingEncoding:NSUTF8StringEncoding];
        if (!utf8) return -3;
        if (utf8.length > maxBytes) return -2;
        if (utf8.length == 0) return 0;
        char *buf = (char *)malloc(utf8.length);
        if (!buf) return -1;
        memcpy(buf, utf8.bytes, utf8.length);
        *outText = buf;
        *outLen = utf8.length;
        return 0;
    }
}

int pfClipboardWrite(const char *name, const char *text, size_t len, size_t maxBytes) {
    if (len > maxBytes) return -2;
    @autoreleasepool {
        NSPasteboard *pb = clipboardForName(name);
        if (!pb) return -1;
        NSString *str = @"";
        if (len > 0) {
            if (!text) return -1;
            str = [[[NSString alloc] initWithBytes:text length:len encoding:NSUTF8StringEncoding] autorelease];
            if (!str) return -3;
        }
        [pb clearContents];
        return [pb setString:str forType:NSPasteboardTypeString] ? 0 : -1;
    }
}
