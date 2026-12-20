#import "../desktop_darwin.h"

typedef struct {
    CGEventType type;
    int64_t keycode;
    int64_t autorepeat;
} RecordedEvent;

static RecordedEvent recorded[32];
static int recordedCount;

static void mockCGEventPost(CGEventTapLocation tap, CGEventRef event) {
    (void)tap;
    if (recordedCount < 32) {
        recorded[recordedCount].type = CGEventGetType(event);
        recorded[recordedCount].keycode = CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
        recorded[recordedCount].autorepeat = CGEventGetIntegerValueField(event, kCGKeyboardEventAutorepeat);
        recordedCount++;
    }
}

static Boolean mockAXIsProcessTrusted(void) { return true; }

#define CGEventPost mockCGEventPost
#define AXIsProcessTrusted mockAXIsProcessTrusted
#import "../input_darwin.m"
#undef AXIsProcessTrusted
#undef CGEventPost

void PFStop(NSString *reason) {
    fprintf(stderr, "unexpected PFStop: %s\n", reason.UTF8String);
    abort();
}

int main(void) {
    @autoreleasepool {
        CGRect bounds = CGRectMake(0, 0, 1920, 1080);

        // 1. First keydown: autorepeat == 0.
        PFInput(@{@"kind": @"keydown", @"code": @"KeyA", @"modifiers": @0}, bounds);
        if (recordedCount != 1) return 1;
        if (recorded[0].type != kCGEventKeyDown || recorded[0].keycode != 0 || recorded[0].autorepeat != 0) return 2;
        if (!isKeyHeld(0)) return 3;

        // 2. Second keydown while held: autorepeat == 1.
        PFInput(@{@"kind": @"keydown", @"code": @"KeyA", @"modifiers": @0}, bounds);
        if (recordedCount != 2) return 4;
        if (recorded[1].type != kCGEventKeyDown || recorded[1].keycode != 0 || recorded[1].autorepeat != 1) return 5;

        // 3. keyup clears held bit and posts keyUp; next keydown has autorepeat == 0.
        PFInput(@{@"kind": @"keyup", @"code": @"KeyA", @"modifiers": @0}, bounds);
        if (recordedCount != 3) return 6;
        if (recorded[2].type != kCGEventKeyUp || recorded[2].keycode != 0 || recorded[2].autorepeat != 0) return 7;
        if (isKeyHeld(0)) return 8;

        PFInput(@{@"kind": @"keydown", @"code": @"KeyA", @"modifiers": @0}, bounds);
        if (recordedCount != 4) return 9;
        if (recorded[3].type != kCGEventKeyDown || recorded[3].keycode != 0 || recorded[3].autorepeat != 0) return 10;

        // 4. Hold another regular key (KeyS=1), a modifier (ShiftLeft=56), and a mouse button,
        // then verify release clears all held keys and buttons cleanly.
        PFInput(@{@"kind": @"keydown", @"code": @"KeyS", @"modifiers": @0}, bounds);
        PFInput(@{@"kind": @"keydown", @"code": @"ShiftLeft", @"modifiers": @1}, bounds);
        PFInput(@{@"kind": @"down", @"button": @"left", @"x": @0.5, @"y": @0.5}, bounds);
        if (recordedCount != 7) return 11;
        if (recorded[4].type != kCGEventKeyDown || recorded[4].keycode != 1 || recorded[4].autorepeat != 0) return 12;
        if (recorded[5].keycode != 56 || recorded[5].autorepeat != 0) return 13;
        if (recorded[6].type != kCGEventLeftMouseDown) return 14;

        PFInput(@{@"kind": @"release"}, bounds);
        // Expect 1 mouse up + 3 key releases (KeyA=0, KeyS=1, ShiftLeft=56).
        if (recordedCount != 11) return 15;
        if (recorded[7].type != kCGEventLeftMouseUp) return 16;
        if (recorded[8].type != kCGEventKeyUp || recorded[8].keycode != 0 || recorded[8].autorepeat != 0) return 17;
        if (recorded[9].type != kCGEventKeyUp || recorded[9].keycode != 1 || recorded[9].autorepeat != 0) return 18;
        if (recorded[10].keycode != 56 || recorded[10].autorepeat != 0) return 19;
        if (held != 0 || isKeyHeld(0) || isKeyHeld(1) || isKeyHeld(56)) return 20;

        // Subsequent release posts nothing, and next keydown starts non-repeating.
        PFInput(@{@"kind": @"release"}, bounds);
        if (recordedCount != 11) return 21;
        PFInput(@{@"kind": @"keydown", @"code": @"KeyA", @"modifiers": @0}, bounds);
        if (recordedCount != 12) return 22;
        if (recorded[11].type != kCGEventKeyDown || recorded[11].keycode != 0 || recorded[11].autorepeat != 0) return 23;
    }
    return 0;
}
