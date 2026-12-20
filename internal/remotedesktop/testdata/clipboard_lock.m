#import <Cocoa/Cocoa.h>

static BOOL fakeUnlocked = NO;
void PFStop(NSString *reason) { (void)reason; }
BOOL PFUnlocked(void) { return fakeUnlocked; }

#import "../clipboard_darwin.m"

int main(void) {
    @autoreleasepool {
        char *out = NULL;
        size_t len = 0;
        // 1) Locked: read and write both fail closed with -4.
        fakeUnlocked = NO;
        if (pfClipboardRead("pairfob.test.lock", &out, &len, 1024) != -4) return 1;
        if (pfClipboardWrite("pairfob.test.lock", "secret", 6, 1024) != -4) return 2;

        // 2) Unlocked: write > maxBytes returns -2; valid write/read round-trips cleanly.
        fakeUnlocked = YES;
        if (pfClipboardWrite("pairfob.test.lock", "12345", 5, 4) != -2) return 3;
        if (pfClipboardWrite("pairfob.test.lock", "hello", 5, 1024) != 0) return 4;
        if (pfClipboardRead("pairfob.test.lock", &out, &len, 1024) != 0) return 5;
        if (!out || len != 5 || memcmp(out, "hello", 5) != 0) return 6;
        free(out);
        return 0;
    }
}
