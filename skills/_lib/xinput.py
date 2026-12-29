#!/usr/bin/env python3
# Minimal X11 input driver for THIS session's desktop (S3 / connect-* playbooks).
#
# The session desktop is a bare Xvfb + x11vnc pair — no xdotool, no accessibility
# stack. libX11 + libXtst are always present (Chrome needs them), so we drive
# the pointer/keyboard through the XTEST extension via ctypes. stdlib only.
#
# Usage (DISPLAY must be this session's display — the host sets it):
#   xinput.py move X Y
#   xinput.py click X Y [button]      # button 1=left (default) 2=middle 3=right
#   xinput.py dblclick X Y
#   xinput.py drag X1 Y1 X2 Y2        # press at 1, move in steps, release at 2
#   xinput.py scroll X Y DY           # wheel at X,Y: DY>0 scrolls down, DY<0 up (|DY| ticks)
#   xinput.py key  NAME[+NAME...]     # e.g. Return, Tab, Escape, ctrl+l, ctrl+a, alt+F4
#   xinput.py type TEXT               # any printable text, newline and tab (URLs, one-time
#                                     # device codes). NEVER passwords / 2FA / OTP — those are
#                                     # the human's (request_screen). Text that cannot be typed
#                                     # → error 3 before a key goes out.
#   xinput.py type-secret             # HOST ONLY (sign_in's vault fill): the value comes on stdin, never argv
#                                     # (argv shows in `ps`), is checked whole before a key goes out, and no error
#                                     # ever names a character of it.
#   xinput.py size                    # prints "W H" of the root window
#
# Exit codes: 0 ok · 2 usage · 3 unsupported text · 4 cannot open DISPLAY.
import ctypes
import ctypes.util
import os
import sys
import time
import unicodedata

MODS = {
    'ctrl': 'Control_L', 'control': 'Control_L',
    'alt': 'Alt_L', 'shift': 'Shift_L', 'super': 'Super_L', 'meta': 'Super_L',
}
# Names for keys whose keysym name is not the character itself.
NAMED = {
    'enter': 'Return', 'return': 'Return', 'tab': 'Tab', 'esc': 'Escape', 'escape': 'Escape',
    'space': 'space', 'backspace': 'BackSpace', 'delete': 'Delete', 'home': 'Home', 'end': 'End',
    'pageup': 'Prior', 'pagedown': 'Next', 'up': 'Up', 'down': 'Down', 'left': 'Left', 'right': 'Right',
}


def die(msg, code=2):
    sys.stderr.write(f'xinput: {msg}\n')
    sys.exit(code)


def libs():
    x = ctypes.util.find_library('X11') or 'libX11.so.6'
    t = ctypes.util.find_library('Xtst') or 'libXtst.so.6'
    try:
        X = ctypes.cdll.LoadLibrary(x)
        T = ctypes.cdll.LoadLibrary(t)
    except OSError as e:
        die(f'cannot load X11/XTest libraries: {e}', 4)
    X.XOpenDisplay.restype = ctypes.c_void_p
    X.XOpenDisplay.argtypes = [ctypes.c_char_p]
    X.XCloseDisplay.argtypes = [ctypes.c_void_p]
    X.XFlush.argtypes = [ctypes.c_void_p]
    X.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
    X.XStringToKeysym.restype = ctypes.c_ulong
    X.XStringToKeysym.argtypes = [ctypes.c_char_p]
    X.XKeysymToKeycode.restype = ctypes.c_ubyte
    X.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
    X.XKeycodeToKeysym.restype = ctypes.c_ulong
    X.XKeycodeToKeysym.argtypes = [ctypes.c_void_p, ctypes.c_ubyte, ctypes.c_int]
    X.XDisplayKeycodes.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
    X.XGetKeyboardMapping.restype = ctypes.POINTER(ctypes.c_ulong)
    X.XGetKeyboardMapping.argtypes = [ctypes.c_void_p, ctypes.c_ubyte, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
    X.XChangeKeyboardMapping.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_ulong), ctypes.c_int]
    X.XFree.argtypes = [ctypes.c_void_p]
    X.XDefaultScreen.argtypes = [ctypes.c_void_p]
    X.XDisplayWidth.argtypes = [ctypes.c_void_p, ctypes.c_int]
    X.XDisplayHeight.argtypes = [ctypes.c_void_p, ctypes.c_int]
    T.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
    T.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
    T.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
    return X, T


class Driver:
    def __init__(self):
        if not os.environ.get('DISPLAY'):
            die('DISPLAY is not set — this session has no desktop yet (open Chrome via skills/_lib/chrome.sh first)', 4)
        self.X, self.T = libs()
        self.d = self.X.XOpenDisplay(None)
        if not self.d:
            die(f'cannot open DISPLAY {os.environ.get("DISPLAY")}', 4)

    def close(self):
        self.X.XFlush(self.d)
        self.X.XSync(self.d, 0)
        self.X.XCloseDisplay(self.d)

    def size(self):
        s = self.X.XDefaultScreen(self.d)
        return self.X.XDisplayWidth(self.d, s), self.X.XDisplayHeight(self.d, s)

    def move(self, x, y):
        self.T.XTestFakeMotionEvent(self.d, -1, int(x), int(y), 0)
        self.X.XFlush(self.d)

    def click(self, x, y, button=1, times=1):
        self.move(x, y)
        time.sleep(0.05)
        for _ in range(times):
            self.T.XTestFakeButtonEvent(self.d, button, 1, 0)
            self.T.XTestFakeButtonEvent(self.d, button, 0, 0)
            self.X.XFlush(self.d)
            time.sleep(0.08)

    def drag(self, x1, y1, x2, y2, steps=12):
        self.move(x1, y1)
        time.sleep(0.05)
        self.T.XTestFakeButtonEvent(self.d, 1, 1, 0)
        self.X.XFlush(self.d)
        for i in range(1, steps + 1):
            self.move(int(x1) + (int(x2) - int(x1)) * i / steps, int(y1) + (int(y2) - int(y1)) * i / steps)
            time.sleep(0.02)
        self.T.XTestFakeButtonEvent(self.d, 1, 0, 0)
        self.X.XFlush(self.d)

    def scroll(self, x, y, dy):
        self.move(x, y)
        time.sleep(0.05)
        button = 5 if int(dy) > 0 else 4
        for _ in range(min(abs(int(dy)), 50)):
            self.T.XTestFakeButtonEvent(self.d, button, 1, 0)
            self.T.XTestFakeButtonEvent(self.d, button, 0, 0)
            self.X.XFlush(self.d)
            time.sleep(0.02)

    def _keycode(self, keysym):
        kc = self.X.XKeysymToKeycode(self.d, keysym)
        if not kc:
            return 0, False
        # Does this keycode produce the keysym unshifted, or only with Shift?
        plain = self.X.XKeycodeToKeysym(self.d, kc, 0)
        return kc, plain != keysym

    def _press(self, kc, down):
        self.T.XTestFakeKeyEvent(self.d, kc, 1 if down else 0, 0)
        self.X.XFlush(self.d)

    def key(self, combo):
        parts = [p for p in combo.split('+') if p]
        if not parts:
            die('empty key combo')
        mods, main = [], parts[-1]
        for p in parts[:-1]:
            name = MODS.get(p.lower())
            if not name:
                die(f'unknown modifier {p!r}')
            mods.append(name)
        main_name = NAMED.get(main.lower(), main)
        keysym = self.X.XStringToKeysym(main_name.encode())
        if not keysym and len(main) == 1:
            keysym = ord(main)
        if not keysym:
            die(f'unknown key {main!r}')
        kc, need_shift = self._keycode(keysym)
        if not kc:
            die(f'key {main!r} is not on the keymap')
        held = []
        for m in mods + (['Shift_L'] if need_shift else []):
            mkc = self.X.XKeysymToKeycode(self.d, self.X.XStringToKeysym(m.encode()))
            self._press(mkc, True)
            held.append(mkc)
        self._press(kc, True)
        self._press(kc, False)
        for mkc in reversed(held):
            self._press(mkc, False)
        time.sleep(0.03)

    def _spare_keycodes(self):
        """The keycodes with no symbol, and how many symbols the keymap has for each keycode."""
        lo, hi, per = ctypes.c_int(), ctypes.c_int(), ctypes.c_int()
        self.X.XDisplayKeycodes(self.d, ctypes.byref(lo), ctypes.byref(hi))
        count = hi.value - lo.value + 1
        syms = self.X.XGetKeyboardMapping(self.d, lo.value, count, ctypes.byref(per))
        n = per.value
        spare = [lo.value + k for k in range(count) if not any(syms[k * n + c] for c in range(n))]
        self.X.XFree(syms)
        return spare, n

    def _map(self, codes, keysym, per):
        for kc, ch in codes:
            row = (ctypes.c_ulong * per)(*([keysym(ch)] * per))
            self.X.XChangeKeyboardMapping(self.d, kc, per, row, 1)
        self.X.XSync(self.d, 0)
        # An app reads the new keymap when it gets the change, not when the key arrives.
        time.sleep(0.15)

    def _chars(self, text, extra):
        for ch in text:
            if ch in '\n\t':
                self.key('Return' if ch == '\n' else 'Tab')
                continue
            kc, need_shift = (extra[ch], False) if ch in extra else self._keycode(ord(ch))
            if need_shift:
                skc = self.X.XKeysymToKeycode(self.d, self.X.XStringToKeysym(b'Shift_L'))
                self._press(skc, True)
            self._press(kc, True)
            self._press(kc, False)
            if need_shift:
                self._press(skc, False)
            time.sleep(0.015)

    def type(self, text):
        text = text.replace('\r\n', '\n')
        for ch in text:
            if not ch.isprintable() and ch not in '\n\t' and unicodedata.category(ch) != 'Cf':
                die(f'character {ch!r} cannot be typed, so nothing was typed', 3)
        # A character that the keymap does not have borrows a spare key. The key is empty again at the end.
        missing = {ch for ch in text if ch not in '\n\t' and not (ord(ch) <= 0x7e and self._keycode(ord(ch))[0])}
        if not missing:
            return self._chars(text, {})
        spare, per = self._spare_keycodes()
        if not spare:
            die('the keymap has no spare key for this text, so nothing was typed', 3)
        rest = text
        while rest:
            here, end = [], 0
            while end < len(rest):
                ch = rest[end]
                if ch in missing and ch not in here:
                    if len(here) == len(spare):
                        break
                    here.append(ch)
                end += 1
            codes = list(zip(spare, here))
            try:
                self._map(codes, lambda ch: ord(ch) if ord(ch) <= 0xff else 0x01000000 | ord(ch), per)
                self._chars(rest[:end], {ch: kc for kc, ch in codes})
                self.X.XSync(self.d, 0)
                time.sleep(0.15)
            finally:
                self._map(codes, lambda ch: 0, per)
            rest = rest[end:]

    def type_secret(self, value):
        # every character first: nothing is typed when one of them cannot be, and the error names none
        if not value or any(not (0x20 <= ord(ch) <= 0x7e) for ch in value):
            die('the value has a character that cannot be typed here (printable ASCII only)', 3)
        codes = []
        for ch in value:
            kc, need_shift = self._keycode(ord(ch))
            if not kc:
                die('the value has a character that is not on the keymap', 3)
            codes.append((kc, need_shift))
        skc = self.X.XKeysymToKeycode(self.d, self.X.XStringToKeysym(b'Shift_L'))
        for kc, need_shift in codes:
            if need_shift:
                self._press(skc, True)
            self._press(kc, True)
            self._press(kc, False)
            if need_shift:
                self._press(skc, False)
            time.sleep(0.015)


def main(argv):
    if len(argv) < 2:
        die(__doc__ or 'usage: xinput.py <move|click|dblclick|drag|scroll|key|type|size> ...')
    cmd, args = argv[1], argv[2:]
    drv = Driver()
    try:
        if cmd == 'size':
            print('%d %d' % drv.size())
        elif cmd == 'move' and len(args) == 2:
            drv.move(*args)
        elif cmd == 'click' and len(args) in (2, 3):
            drv.click(args[0], args[1], int(args[2]) if len(args) == 3 else 1)
        elif cmd == 'dblclick' and len(args) == 2:
            drv.click(args[0], args[1], 1, times=2)
        elif cmd == 'drag' and len(args) == 4:
            drv.drag(*args)
        elif cmd == 'scroll' and len(args) == 3:
            drv.scroll(*args)
        elif cmd == 'key' and len(args) == 1:
            drv.key(args[0])
        elif cmd == 'type' and len(args) == 1:
            drv.type(args[0])
        elif cmd == 'type-secret' and not args:
            drv.type_secret(sys.stdin.read())
        else:
            die(f'bad usage: {cmd} {args}')
    finally:
        drv.close()


if __name__ == '__main__':
    main(sys.argv)
