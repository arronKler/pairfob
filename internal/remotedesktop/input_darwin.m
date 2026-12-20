#import "desktop_darwin.h"

static const NSUInteger kMaxUnicodeChunk = 20;

static uint8_t held;
static uint64_t heldKeys[4];
static BOOL capsLockOn;
static CGPoint lastPoint;
static CGPoint lastClick;
static int lastButton = -1, clickCount;
static NSTimeInterval lastClickTime;

static BOOL isModifierKeyCode(CGKeyCode kc) {
    switch (kc) {
        case 54: case 55: // MetaRight, MetaLeft
        case 56: case 60: // ShiftLeft, ShiftRight
        case 57:          // CapsLock
        case 58: case 61: // AltLeft, AltRight
        case 59: case 62: // ControlLeft, ControlRight
            return YES;
        default:
            return NO;
    }
}

static BOOL isKeyHeld(CGKeyCode kc) {
    return kc < 256 && (heldKeys[kc >> 6] & (1ULL << (kc & 63))) != 0;
}

static void setKeyHeld(CGKeyCode kc, BOOL down) {
    if (kc >= 256) return;
    if (down) heldKeys[kc >> 6] |= (1ULL << (kc & 63));
    else heldKeys[kc >> 6] &= ~(1ULL << (kc & 63));
}

static CGEventFlags heldModifierFlags(void) {
    CGEventFlags f = 0;
    if (isKeyHeld(56) || isKeyHeld(60)) f |= kCGEventFlagMaskShift;
    if (isKeyHeld(59) || isKeyHeld(62)) f |= kCGEventFlagMaskControl;
    if (isKeyHeld(58) || isKeyHeld(61)) f |= kCGEventFlagMaskAlternate;
    if (isKeyHeld(55) || isKeyHeld(54)) f |= kCGEventFlagMaskCommand;
    if (capsLockOn) f |= kCGEventFlagMaskAlphaShift;
    return f;
}

static NSUInteger pfNextUnicodeChunkLen(const UniChar *chars, NSUInteger remaining) {
    if (remaining <= kMaxUnicodeChunk) return remaining;
    NSUInteger chunk = kMaxUnicodeChunk;
    UniChar last = chars[chunk - 1];
    UniChar next = chars[chunk];
    if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) {
        chunk--;
    }
    return chunk;
}

static void postKeyboardEvent(CGKeyCode kc, BOOL keyDown, BOOL isRepeat, CGEventFlags flags, NSUInteger len, const UniChar *chars) {
    CGEventRef e = CGEventCreateKeyboardEvent(NULL, kc, keyDown);
    if (!e) return;
    CGEventSetFlags(e, flags);
    if (isRepeat) CGEventSetIntegerValueField(e, kCGKeyboardEventAutorepeat, 1);
    if (len) CGEventKeyboardSetUnicodeString(e, len, chars);
    CGEventPost(kCGHIDEventTap, e);
    CFRelease(e);
}

static void postModifierEvent(CGKeyCode kc, BOOL keyDown, CGEventFlags flags) {
    CGEventRef e = CGEventCreateKeyboardEvent(NULL, kc, keyDown);
    if (!e) return;
    CGEventSetType(e, kCGEventFlagsChanged);
    CGEventSetFlags(e, flags);
    CGEventPost(kCGHIDEventTap, e);
    CFRelease(e);
}

static void postUnicodeChunks(CGKeyCode kc, CGEventFlags flags, const UniChar *chars, NSUInteger len) {
    if (!len) {
        postKeyboardEvent(kc, true, NO, flags, 0, NULL);
        postKeyboardEvent(kc, false, NO, flags, 0, NULL);
        return;
    }
    NSUInteger off = 0;
    while (off < len) {
        NSUInteger chunk = pfNextUnicodeChunkLen(chars + off, len - off);
        postKeyboardEvent(kc, true, NO, flags, chunk, chars + off);
        postKeyboardEvent(kc, false, NO, flags, chunk, chars + off);
        off += chunk;
    }
}

void PFReleaseButtons(void) {
    CGEventType ups[] = {kCGEventLeftMouseUp, kCGEventRightMouseUp, kCGEventOtherMouseUp};
    for (int i = 0; i < 3; i++) {
        if (!(held & (1 << i))) continue;
        CGEventRef e = CGEventCreateMouseEvent(NULL, ups[i], lastPoint, i);
        if (e) { CGEventPost(kCGHIDEventTap, e); CFRelease(e); }
    }
    held = 0;
    capsLockOn = NO;
    for (int word = 0; word < 4; word++) {
        uint64_t mask = heldKeys[word];
        if (!mask) continue;
        for (int bit = 0; bit < 64; bit++) {
            if (!(mask & (1ULL << bit))) continue;
            CGKeyCode kc = (CGKeyCode)(word * 64 + bit);
            setKeyHeld(kc, NO);
            if (isModifierKeyCode(kc)) {
                postModifierEvent(kc, false, heldModifierFlags());
            } else {
                postKeyboardEvent(kc, false, NO, heldModifierFlags(), 0, NULL);
            }
        }
        heldKeys[word] = 0;
    }
}

static NSDictionary *keyMap(void) {
    static NSDictionary *keys;
    if (!keys) keys = [@{
        @"KeyA":@0,@"KeyS":@1,@"KeyD":@2,@"KeyF":@3,@"KeyH":@4,@"KeyG":@5,@"KeyZ":@6,
        @"KeyX":@7,@"KeyC":@8,@"KeyV":@9,@"IntlBackslash":@10,@"KeyB":@11,@"KeyQ":@12,@"KeyW":@13,@"KeyE":@14,
        @"KeyR":@15,@"KeyY":@16,@"KeyT":@17,@"Digit1":@18,@"Digit2":@19,@"Digit3":@20,
        @"Digit4":@21,@"Digit6":@22,@"Digit5":@23,@"Equal":@24,@"Digit9":@25,@"Digit7":@26,
        @"Minus":@27,@"Digit8":@28,@"Digit0":@29,@"BracketRight":@30,@"KeyO":@31,@"KeyU":@32,
        @"BracketLeft":@33,@"KeyI":@34,@"KeyP":@35,@"Enter":@36,@"KeyL":@37,@"KeyJ":@38,
        @"Quote":@39,@"KeyK":@40,@"Semicolon":@41,@"Backslash":@42,@"Comma":@43,@"Slash":@44,
        @"KeyN":@45,@"KeyM":@46,@"Period":@47,@"Tab":@48,@"Space":@49,@"Backquote":@50,
        @"Backspace":@51,@"Escape":@53,@"MetaRight":@54,@"MetaLeft":@55,@"ShiftLeft":@56,
        @"CapsLock":@57,@"AltLeft":@58,@"ControlLeft":@59,@"ShiftRight":@60,@"AltRight":@61,
        @"ControlRight":@62,
        @"NumpadDecimal":@65,@"NumpadMultiply":@67,@"NumpadAdd":@69,@"NumLock":@71,
        @"NumpadDivide":@75,@"NumpadEnter":@76,@"NumpadSubtract":@78,@"NumpadEqual":@81,
        @"Numpad0":@82,@"Numpad1":@83,@"Numpad2":@84,@"Numpad3":@85,@"Numpad4":@86,
        @"Numpad5":@87,@"Numpad6":@88,@"Numpad7":@89,@"Numpad8":@91,@"Numpad9":@92,
        @"IntlYen":@93,@"IntlRo":@94,@"NumpadComma":@95,
        @"Home":@115,@"PageUp":@116,@"Delete":@117,@"End":@119,
        @"PageDown":@121,@"ArrowLeft":@123,@"ArrowRight":@124,@"ArrowDown":@125,@"ArrowUp":@126,
        @"F1":@122,@"F2":@120,@"F3":@99,@"F4":@118,@"F5":@96,@"F6":@97,
        @"F7":@98,@"F8":@100,@"F9":@101,@"F10":@109,@"F11":@103,@"F12":@111,
        @"F13":@105,@"F14":@107,@"F15":@113,@"F16":@106,@"F17":@64,@"F18":@79,@"F19":@80,@"F20":@90
    } retain];
    return keys;
}

void PFInput(NSDictionary *p, CGRect bounds) {
    NSString *kind = p[@"kind"];
    if ([kind isEqual:@"release"]) { PFReleaseButtons(); return; }
    if (!AXIsProcessTrusted()) { PFStop(@"Accessibility permission was revoked"); return; }
    BOOL isKeyDown = [kind isEqual:@"keydown"];
    BOOL isKeyUp = [kind isEqual:@"keyup"];
    if ([kind isEqual:@"text"] || [kind isEqual:@"key"] || isKeyDown || isKeyUp) {
        NSString *s = p[@"text"];
        NSNumber *code = keyMap()[p[@"code"] ?: @""];
        if (isKeyDown || isKeyUp) {
            if (!code) return;
        } else if (!s && !code) {
            return;
        }
        NSUInteger len = s.length;
        if (len > 4096) return;
        UniChar chars[4096];
        if (len) [s getCharacters:chars range:NSMakeRange(0, len)];
        int mods = [p[@"modifiers"] intValue];
        CGEventFlags flags = ((mods & 1) ? kCGEventFlagMaskShift : 0) | ((mods & 2) ? kCGEventFlagMaskControl : 0)
            | ((mods & 4) ? kCGEventFlagMaskAlternate : 0) | ((mods & 8) ? kCGEventFlagMaskCommand : 0);
        CGKeyCode kc = code ? code.unsignedShortValue : 0;
        if (code && isModifierKeyCode(kc)) {
            if (isKeyDown || isKeyUp) {
                if (kc == 57 && isKeyDown && !isKeyHeld(kc)) capsLockOn = !capsLockOn;
                setKeyHeld(kc, isKeyDown);
                postModifierEvent(kc, isKeyDown, flags | heldModifierFlags());
                return;
            }
            if (kc == 57) capsLockOn = !capsLockOn;
            setKeyHeld(kc, YES);
            postModifierEvent(kc, YES, flags | heldModifierFlags());
            setKeyHeld(kc, NO);
            postModifierEvent(kc, NO, flags | heldModifierFlags());
            return;
        }
        CGEventFlags combined = flags | heldModifierFlags();
        if (isKeyDown || isKeyUp) {
            BOOL repeat = isKeyDown && isKeyHeld(kc);
            setKeyHeld(kc, isKeyDown);
            if (isKeyUp) {
                postKeyboardEvent(kc, false, NO, combined, 0, NULL);
            } else if (len <= kMaxUnicodeChunk) {
                postKeyboardEvent(kc, true, repeat, combined, len, chars);
            } else {
                NSUInteger off = 0;
                while (off < len) {
                    NSUInteger chunk = pfNextUnicodeChunkLen(chars + off, len - off);
                    postKeyboardEvent(kc, true, repeat && off == 0, combined, chunk, chars + off);
                    if (off + chunk < len) {
                        postKeyboardEvent(kc, false, NO, combined, chunk, chars + off);
                    }
                    off += chunk;
                }
            }
            return;
        }
        if (code) setKeyHeld(kc, NO);
        postUnicodeChunks(kc, combined, chars, len);
        return;
    }
    lastPoint = CGPointMake(bounds.origin.x + [p[@"x"] doubleValue] * (bounds.size.width - 1),
                            bounds.origin.y + [p[@"y"] doubleValue] * (bounds.size.height - 1));
    int button = [p[@"button"] isEqual:@"right"] ? 1 : [p[@"button"] isEqual:@"middle"] ? 2 : 0;
    CGEventRef e = NULL;
    if ([kind isEqual:@"scroll"]) {
        e = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitPixel, 2, -[p[@"dy"] intValue], -[p[@"dx"] intValue]);
        if (e) CGEventSetLocation(e, lastPoint);
    } else {
        CGEventType types[][3] = {
            { kCGEventLeftMouseDown, kCGEventRightMouseDown, kCGEventOtherMouseDown },
            { kCGEventLeftMouseUp, kCGEventRightMouseUp, kCGEventOtherMouseUp },
            { kCGEventLeftMouseDragged, kCGEventRightMouseDragged, kCGEventOtherMouseDragged }
        };
        CGEventType type = kCGEventMouseMoved;
        if ([kind isEqual:@"down"]) { held |= 1 << button; type = types[0][button]; }
        else if ([kind isEqual:@"up"]) { held &= ~(1 << button); type = types[1][button]; }
        else if (held) { button = held & 1 ? 0 : held & 2 ? 1 : 2; type = types[2][button]; }
        e = CGEventCreateMouseEvent(NULL, type, lastPoint, button);
        if (e && [kind isEqual:@"down"]) {
            NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
            BOOL repeated = button == lastButton && now-lastClickTime <= NSEvent.doubleClickInterval &&
                hypot(lastPoint.x-lastClick.x,lastPoint.y-lastClick.y) <= 4;
            clickCount = repeated ? MIN(clickCount+1,3) : 1;
            lastButton = button; lastClick = lastPoint; lastClickTime = now;
        }
        if (e && ([kind isEqual:@"down"] || [kind isEqual:@"up"]))
            CGEventSetIntegerValueField(e,kCGMouseEventClickState,clickCount);
    }
    if (e) {
        CGEventFlags modFlags = heldModifierFlags();
        if (modFlags) CGEventSetFlags(e, CGEventGetFlags(e) | modFlags);
        CGEventPost(kCGHIDEventTap, e);
        CFRelease(e);
    }
}
