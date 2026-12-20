#import <Cocoa/Cocoa.h>
#import <ApplicationServices/ApplicationServices.h>

// Stub CoreGraphics event posting & AX trust so we can test PFInput and
// 20-UniChar chunking deterministically without injecting real HID events.
typedef struct {
    CGEventType type;
    CGKeyCode keyCode;
    CGEventFlags flags;
    UniChar chars[64];
    UniCharCount len;
} RecordedEvent;

static RecordedEvent recorded[128];
static int recordedCount;

void PFStop(NSString *reason) { (void)reason; abort(); }
BOOL PFUnlocked(void) { return YES; }

static Boolean stubAXTrusted(void) { return true; }
#define AXIsProcessTrusted stubAXTrusted

static void stubSetUnicode(CGEventRef event, UniCharCount stringLength, const UniChar *unicodeString) {
    // Store length + payload into the event's user data or parallel side-table keyed by pointer.
    // Even simpler: use CGEventKeyboardSetUnicodeString directly on the real CGEventRef
    // and read it back via CGEventKeyboardGetUnicodeString in stubPost!
    CGEventKeyboardSetUnicodeString(event, stringLength, unicodeString);
}

static void stubPost(CGEventTapLocation tap, CGEventRef event) {
    (void)tap;
    if (recordedCount >= 128) abort();
    RecordedEvent *rec = &recorded[recordedCount++];
    rec->type = CGEventGetType(event);
    rec->keyCode = (CGKeyCode)CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
    rec->flags = CGEventGetFlags(event);
    rec->len = 0;
    if (rec->type == kCGEventKeyDown || rec->type == kCGEventKeyUp) {
        UniCharCount actual = 0;
        CGEventKeyboardGetUnicodeString(event, 64, &actual, rec->chars);
        rec->len = actual;
    }
}

#define CGEventPost stubPost
#define CGEventKeyboardSetUnicodeString stubSetUnicode
#import "../input_darwin.m"
#undef CGEventPost
#undef CGEventKeyboardSetUnicodeString
#undef AXIsProcessTrusted

int main(void) {
    @autoreleasepool {
        CGRect bounds = CGRectMake(0, 0, 1000, 800);

        // 1) 19 ASCII + 1 surrogate pair emoji (😀 = U+1F600 = D83D DE00) + "xyz" = 24 UniChars.
        // Must split at 19 (never splitting D83D / DE00 across boundary 19/20), then 5.
        recordedCount = 0;
        NSString *text = @"abcdefghijklmnopqrs😀xyz";
        if (text.length != 24) return 1;
        PFInput(@{@"kind": @"text", @"text": text}, bounds);
        if (recordedCount != 4) return 2; // 2 chunks * (down + up)
        if (recorded[0].len != 19 || recorded[1].len != 19) return 3;
        if (recorded[2].len != 5 || recorded[3].len != 5) return 4;
        if (recorded[2].chars[0] != 0xD83D || recorded[2].chars[1] != 0xDE00) return 5;

        // 2) Long 45-char ASCII string -> chunks <= 20 (20, 20, 5).
        recordedCount = 0;
        PFInput(@{@"kind": @"text", @"text": @"012345678901234567890123456789012345678901234"}, bounds);
        if (recordedCount != 6) return 6;
        if (recorded[0].len != 20 || recorded[2].len != 20 || recorded[4].len != 5) return 7;

        // 3) Modifier keydown emits kCGEventFlagsChanged and applies flag to mouse + scroll.
        recordedCount = 0;
        PFInput(@{@"kind": @"keydown", @"code": @"MetaLeft", @"modifiers": @8}, bounds);
        PFInput(@{@"kind": @"down", @"x": @0.5, @"y": @0.5, @"button": @"left"}, bounds);
        PFInput(@{@"kind": @"scroll", @"x": @0.5, @"y": @0.5, @"dx": @0, @"dy": @10}, bounds);
        PFInput(@{@"kind": @"release"}, bounds);
        if (recordedCount < 5) return 8;
        if (recorded[0].type != kCGEventFlagsChanged || recorded[0].keyCode != 55) return 9;
        if ((recorded[0].flags & kCGEventFlagMaskCommand) == 0) return 10;
        if (recorded[1].type != kCGEventLeftMouseDown || (recorded[1].flags & kCGEventFlagMaskCommand) == 0) return 11;
        if (recorded[2].type != kCGEventScrollWheel || (recorded[2].flags & kCGEventFlagMaskCommand) == 0) return 12;
        // Release emits mouse up + modifier flagsChanged cleared.
        if (recorded[3].type != kCGEventLeftMouseUp) return 13;
        if (recorded[4].type != kCGEventFlagsChanged || (recorded[4].flags & kCGEventFlagMaskCommand) != 0) return 14;

        // 4) Numpad, ISO IntlBackslash, JIS IntlRo/IntlYen, F13-F20 mappings.
        recordedCount = 0;
        NSArray *codes = @[@"Numpad0", @"NumpadEnter", @"IntlBackslash", @"IntlYen", @"IntlRo", @"F13", @"F20"];
        CGKeyCode wantKC[] = {82, 76, 10, 93, 94, 105, 90};
        for (NSUInteger i = 0; i < codes.count; i++) {
            PFInput(@{@"kind": @"keydown", @"code": codes[i], @"modifiers": @0}, bounds);
            PFInput(@{@"kind": @"keyup", @"code": codes[i], @"modifiers": @0}, bounds);
            if (recorded[i * 2].keyCode != wantKC[i] || recorded[i * 2].type != kCGEventKeyDown) return 15;
            if (recorded[i * 2 + 1].keyCode != wantKC[i] || recorded[i * 2 + 1].type != kCGEventKeyUp) return 16;
        }
        return 0;
    }
}
