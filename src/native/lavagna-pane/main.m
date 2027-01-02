#import <Accelerate/Accelerate.h>
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <WebKit/WebKit.h>

#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

typedef struct {
    uint8_t r;
    uint8_t g;
    uint8_t b;
} PaneRGB;

typedef struct {
    PaneRGB fg;
    PaneRGB bg;
    PaneRGB ansi[6]; // 1..6: red, green, yellow, blue, magenta, cyan
    uint8_t seenMask; // bit 0=fg, bit 1=bg, bits 2..7=ansi[0..5]
} RexTheme;

static struct termios g_orig_termios;
static BOOL g_termios_saved = NO;
static BOOL g_tty_entered = NO;
static BOOL g_no_osc7501 = NO;
static BOOL g_cleaned_up = NO;

#define SHM_RING 4
static char g_shm_ring[SHM_RING][32];
static int g_shm_ring_idx = 0;

static void write_all(int fd, const void *buf, size_t len) {
    const uint8_t *p = (const uint8_t *)buf;
    size_t left = len;
    while (left > 0) {
        ssize_t n = write(fd, p, left);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        p += n;
        left -= (size_t)n;
    }
}

static void write_cstr(const char *s) {
    write_all(STDOUT_FILENO, s, strlen(s));
}

static void cleanup_resources(void) {
    if (g_cleaned_up) return;
    g_cleaned_up = YES;

    if (g_tty_entered) {
        if (!g_no_osc7501) {
            write_cstr("\x1b]7501;state=clear\x1b\\");
        }
        write_cstr("\x1b_Ga=d,d=A,q=2\x1b\\"
                   "\x1b[?2004l"
                   "\x1b[?1016l\x1b[?1006l\x1b[?1003l\x1b[?1000l"
                   "\x1b[<u"
                   "\x1b[?1049l\x1b[?25h");
        g_tty_entered = NO;
    }
    if (g_termios_saved) {
        tcsetattr(STDIN_FILENO, TCSANOW, &g_orig_termios);
        g_termios_saved = NO;
    }
    for (int i = 0; i < SHM_RING; i++) {
        if (g_shm_ring[i][0] != '\0') {
            shm_unlink(g_shm_ring[i]);
            g_shm_ring[i][0] = '\0';
        }
    }
}

static NSString *base64_bytes(const void *ptr, size_t len) {
    NSData *d = [NSData dataWithBytes:ptr length:len];
    return [d base64EncodedStringWithOptions:0];
}

static RexTheme default_rex_theme(void) {
    RexTheme t;
    t.fg = (PaneRGB){ 0xe6, 0xed, 0xf3 };
    t.bg = (PaneRGB){ 0x14, 0x16, 0x1c };
    t.ansi[0] = (PaneRGB){ 0xf8, 0x51, 0x49 }; // red
    t.ansi[1] = (PaneRGB){ 0x3f, 0xb9, 0x50 }; // green
    t.ansi[2] = (PaneRGB){ 0xd2, 0x99, 0x22 }; // yellow
    t.ansi[3] = (PaneRGB){ 0x58, 0xa6, 0xff }; // blue
    t.ansi[4] = (PaneRGB){ 0xbc, 0x8c, 0xff }; // magenta
    t.ansi[5] = (PaneRGB){ 0x39, 0xc5, 0xcf }; // cyan
    t.seenMask = 0;
    return t;
}

static int hex_val(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static BOOL parse_hex_color(const char *s, PaneRGB *out) {
    if (!s || !out) return NO;
    if (s[0] == '#') s++;
    if (strlen(s) != 6) return NO;
    int v[6];
    for (int i = 0; i < 6; i++) {
        v[i] = hex_val(s[i]);
        if (v[i] < 0) return NO;
    }
    out->r = (uint8_t)((v[0] << 4) | v[1]);
    out->g = (uint8_t)((v[2] << 4) | v[3]);
    out->b = (uint8_t)((v[4] << 4) | v[5]);
    return YES;
}

static BOOL parse_osc_rgb_component(const char *start, const char *end, uint8_t *out) {
    size_t len = (size_t)(end - start);
    if (len == 0 || len > 4) return NO;
    uint32_t val = 0;
    for (size_t i = 0; i < len; i++) {
        int h = hex_val(start[i]);
        if (h < 0) return NO;
        val = (val << 4) | (uint32_t)h;
    }
    if (len == 1) *out = (uint8_t)(val * 17U);
    else if (len == 2) *out = (uint8_t)val;
    else if (len == 3) *out = (uint8_t)(val >> 4);
    else *out = (uint8_t)(val >> 8);
    return YES;
}

static BOOL parse_osc_rgb(const char *payload, size_t len, PaneRGB *out) {
    if (len >= 5 && strncasecmp(payload, "rgb:", 4) == 0) {
        const char *p = payload + 4;
        const char *end = payload + len;
        const char *s1 = memchr(p, '/', (size_t)(end - p));
        if (!s1) return NO;
        const char *s2 = memchr(s1 + 1, '/', (size_t)(end - (s1 + 1)));
        if (!s2) return NO;
        return parse_osc_rgb_component(p, s1, &out->r) &&
               parse_osc_rgb_component(s1 + 1, s2, &out->g) &&
               parse_osc_rgb_component(s2 + 1, end, &out->b);
    }
    if (len == 7 && payload[0] == '#') {
        char tmp[8];
        memcpy(tmp, payload, 7);
        tmp[7] = '\0';
        return parse_hex_color(tmp, out);
    }
    return NO;
}

static void apply_osc_theme_reply(const char *body, size_t len, RexTheme *theme) {
    if (len >= 3 && strncmp(body, "10;", 3) == 0) {
        PaneRGB c;
        if (parse_osc_rgb(body + 3, len - 3, &c)) {
            theme->fg = c;
            theme->seenMask |= (1U << 0);
        }
    } else if (len >= 3 && strncmp(body, "11;", 3) == 0) {
        PaneRGB c;
        if (parse_osc_rgb(body + 3, len - 3, &c)) {
            theme->bg = c;
            theme->seenMask |= (1U << 1);
        }
    } else if (len >= 4 && strncmp(body, "4;", 2) == 0) {
        int idx = body[2] - '0';
        if (idx >= 1 && idx <= 6 && body[3] == ';') {
            PaneRGB c;
            if (parse_osc_rgb(body + 4, len - 4, &c)) {
                theme->ansi[idx - 1] = c;
                theme->seenMask |= (uint8_t)(1U << (idx + 1));
            }
        }
    }
}

static double monotonic_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

static NSString *hex_for_rgb(PaneRGB c) {
    return [NSString stringWithFormat:@"#%02x%02x%02x", c.r, c.g, c.b];
}

static double linearize_srgb(uint8_t v) {
    double c = (double)v / 255.0;
    return (c <= 0.04045) ? (c / 12.92) : pow((c + 0.055) / 1.055, 2.4);
}

static BOOL theme_is_dark(PaneRGB bg) {
    double lum = 0.2126 * linearize_srgb(bg.r) +
                 0.7152 * linearize_srgb(bg.g) +
                 0.0722 * linearize_srgb(bg.b);
    return lum < 0.5;
}

// Borderless offscreen window that still acts as key window so WKWebView accepts
// native NSEvent keyDown/mouseDown/drag/selection/iframe events without stealing macOS focus.
@interface OffscreenKeyWindow : NSWindow
@end
@implementation OffscreenKeyWindow
- (BOOL)canBecomeKeyWindow { return YES; }
- (BOOL)isKeyWindow { return YES; }
- (void)keyDown:(NSEvent *)event { (void)event; }
- (void)noResponderFor:(SEL)eventSelector { (void)eventSelector; }
- (void)doCommandBySelector:(SEL)selector { (void)selector; }
@end

// Swallows WKWebView's unhandled-key noop: / noResponderFor: so stray keys never trigger NSBeep().
@interface SilentWKWebView : WKWebView
@end
@implementation SilentWKWebView
- (void)noResponderFor:(SEL)eventSelector { (void)eventSelector; }
- (void)noop:(id)sender { (void)sender; }
- (void)doCommandBySelector:(SEL)selector {
    if (selector == @selector(noop:)) return;
    [super doCommandBySelector:selector];
}
@end

// Weak script message handler to avoid retain cycle with WKUserContentController.
@interface PaneBridge : NSObject <WKScriptMessageHandler>
@property (nonatomic, copy) void (^onDirty)(void);
@property (nonatomic, copy) void (^onClose)(void);
@property (nonatomic, copy) void (^onCopy)(NSString *text);
@end
@implementation PaneBridge
- (void)userContentController:(WKUserContentController *)ucc didReceiveScriptMessage:(WKScriptMessage *)message {
    (void)ucc;
    if ([message.name isEqualToString:@"dlvpDirty"]) {
        if (self.onDirty) self.onDirty();
    } else if ([message.name isEqualToString:@"dlvpClose"]) {
        if (self.onClose) self.onClose();
    } else if ([message.name isEqualToString:@"dlvpCopy"]) {
        if (self.onCopy && [message.body isKindOfClass:[NSString class]]) {
            self.onCopy((NSString *)message.body);
        }
    }
}
@end

@interface LavagnaPaneApp : NSObject <WKNavigationDelegate, WKUIDelegate>
@property (nonatomic, strong) NSString *targetURL;
@property (nonatomic, strong) NSString *statusTitle;
@property (nonatomic, strong) NSString *dumpPngPath;
@property (nonatomic, assign) BOOL noOsc7501;
@property (nonatomic, assign) RexTheme theme;

@property (nonatomic, strong) OffscreenKeyWindow *window;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, strong) PaneBridge *bridge;
@property (nonatomic, strong) id<NSObject> activityToken;

@property (nonatomic, assign) int cols;
@property (nonatomic, assign) int rows;
@property (nonatomic, assign) int xpix;
@property (nonatomic, assign) int ypix;
@property (nonatomic, assign) CGFloat scale;

@property (nonatomic, assign) BOOL loaded;
@property (nonatomic, assign) BOOL snapshotting;
@property (nonatomic, assign) BOOL awaitingAck;
@property (nonatomic, assign) BOOL ackJustCleared;
@property (nonatomic, assign) uint64_t ackSeq;
@property (nonatomic, assign) BOOL dirty;
@property (nonatomic, assign) BOOL frameScheduled;
@property (nonatomic, assign) uint64_t dirtyGen;
@property (nonatomic, assign) double lastFrameMs;
@property (nonatomic, assign) BOOL exiting;

@property (nonatomic, assign) BOOL scrollingInFlight;
@property (nonatomic, assign) double pendingScrollDx;
@property (nonatomic, assign) double pendingScrollDy;
@property (nonatomic, assign) double pendingScrollX;
@property (nonatomic, assign) double pendingScrollY;
@property (nonatomic, assign) BOOL scrollLowResActive;
@property (nonatomic, assign) uint64_t scrollSettleSeq;

@property (nonatomic, assign) uint32_t shmSeq;
@property (nonatomic, assign) int imgSlot;
@property (nonatomic, assign) BOOL hasPrevImg;

@property (nonatomic, assign) BOOL leftDown;
@property (nonatomic, assign) double lastMouseCssX;
@property (nonatomic, assign) double lastMouseCssY;
@property (nonatomic, assign) double lastHoverTime;
@property (nonatomic, assign) NSTimeInterval lastDragTime;
@property (nonatomic, assign) double lastClickTime;
@property (nonatomic, assign) double lastClickX;
@property (nonatomic, assign) double lastClickY;
@property (nonatomic, assign) NSInteger clickCount;
@property (nonatomic, assign) NSInteger eventNum;

@property (nonatomic, strong) NSMutableData *stdinBuf;
@property (nonatomic, assign) BOOL inPaste;
@property (nonatomic, strong) NSMutableData *pasteBuf;

@property (nonatomic, strong) dispatch_source_t stdinSource;
@property (nonatomic, strong) dispatch_source_t sigintSource;
@property (nonatomic, strong) dispatch_source_t sigtermSource;
@property (nonatomic, strong) dispatch_source_t sighupSource;
@property (nonatomic, strong) dispatch_source_t sigwinchSource;
@property (nonatomic, assign) CGColorSpaceRef colorSpace;
@end

@implementation LavagnaPaneApp

- (instancetype)init {
    self = [super init];
    if (self) {
        _cols = 100;
        _rows = 40;
        _xpix = 1600;
        _ypix = 1280;
        _scale = 2.0;
        _statusTitle = @"Lavagna";
        _theme = default_rex_theme();
        _stdinBuf = [NSMutableData data];
        _pasteBuf = [NSMutableData data];
        _colorSpace = CGColorSpaceCreateDeviceRGB();
    }
    return self;
}

- (void)dealloc {
    if (_colorSpace) {
        CGColorSpaceRelease(_colorSpace);
        _colorSpace = NULL;
    }
}

- (void)queryTerminalSize {
    struct winsize ws;
    memset(&ws, 0, sizeof(ws));
    if (ioctl(STDOUT_FILENO, TIOCGWINSZ, &ws) != 0) {
        if (ioctl(STDIN_FILENO, TIOCGWINSZ, &ws) != 0) {
            (void)ioctl(STDERR_FILENO, TIOCGWINSZ, &ws);
        }
    }
    if (ws.ws_col > 0 && ws.ws_row > 0) {
        self.cols = ws.ws_col;
        self.rows = ws.ws_row;
    }
    if (ws.ws_xpixel > 0 && ws.ws_ypixel > 0) {
        self.xpix = ws.ws_xpixel;
        self.ypix = ws.ws_ypixel;
    } else {
        self.xpix = self.cols * 16;
        self.ypix = self.rows * 32;
    }
    double cellH = (double)self.ypix / MAX(1, self.rows);
    self.scale = (cellH >= 24.0) ? 2.0 : 1.0;
}

- (CGFloat)cssW { return (CGFloat)self.xpix / self.scale; }
- (CGFloat)cssH { return (CGFloat)self.ypix / self.scale; }

- (void)queryTerminalTheme {
    const char *query =
        "\x1b]10;?\x1b\\"
        "\x1b]11;?\x1b\\"
        "\x1b]4;1;?\x1b\\"
        "\x1b]4;2;?\x1b\\"
        "\x1b]4;3;?\x1b\\"
        "\x1b]4;4;?\x1b\\"
        "\x1b]4;5;?\x1b\\"
        "\x1b]4;6;?\x1b\\";
    write_cstr(query);

    NSMutableData *buf = [NSMutableData dataWithCapacity:512];
    double startMs = monotonic_ms();
    double lastByteMs = -1.0;
    const double totalBudgetMs = 25.0;
    const double idleExitMs = 4.0;

    RexTheme theme = self.theme;
    for (;;) {
        if (theme.seenMask == 0xFF) break;
        double nowMs = monotonic_ms();
        double elapsed = nowMs - startMs;
        if (elapsed >= totalBudgetMs) break;
        double waitMs = totalBudgetMs - elapsed;
        if (lastByteMs >= 0.0) {
            double idleLeft = idleExitMs - (nowMs - lastByteMs);
            if (idleLeft <= 0.0) break;
            if (idleLeft < waitMs) waitMs = idleLeft;
        }

        struct pollfd pfd;
        pfd.fd = STDIN_FILENO;
        pfd.events = POLLIN;
        pfd.revents = 0;
        int pr = poll(&pfd, 1, (int)ceil(waitMs));
        if (pr <= 0) {
            if (pr < 0 && errno == EINTR) continue;
            break;
        }
        if (!(pfd.revents & POLLIN)) break;

        uint8_t tmp[512];
        ssize_t n = read(STDIN_FILENO, tmp, sizeof(tmp));
        if (n <= 0) break;
        lastByteMs = monotonic_ms();
        [buf appendBytes:tmp length:(NSUInteger)n];

        const uint8_t *bytes = (const uint8_t *)buf.bytes;
        NSUInteger len = buf.length;
        NSUInteger i = 0;
        while (i < len) {
            if (bytes[i] == 0x1b && i + 1 < len && bytes[i + 1] == ']') {
                NSUInteger j = i + 2;
                NSUInteger bodyEnd = 0;
                NSUInteger nextIdx = 0;
                while (j < len) {
                    if (bytes[j] == 0x07) {
                        bodyEnd = j;
                        nextIdx = j + 1;
                        break;
                    }
                    if (bytes[j] == 0x1b && j + 1 < len && bytes[j + 1] == '\\') {
                        bodyEnd = j;
                        nextIdx = j + 2;
                        break;
                    }
                    j++;
                }
                if (nextIdx == 0) break;
                apply_osc_theme_reply((const char *)(bytes + i + 2), bodyEnd - (i + 2), &theme);
                i = nextIdx;
                continue;
            }
            if (bytes[i] == 0x1b && i + 1 >= len) break;
            [self.stdinBuf appendBytes:bytes + i length:1];
            i++;
        }
        if (i > 0) {
            [buf replaceBytesInRange:NSMakeRange(0, i) withBytes:NULL length:0];
        }
    }

    if (buf.length > 0) {
        [self.stdinBuf appendData:buf];
    }
    self.theme = theme;
}

- (void)setupTerminal {
    g_no_osc7501 = self.noOsc7501;
    if (tcgetattr(STDIN_FILENO, &g_orig_termios) == 0) {
        g_termios_saved = YES;
        struct termios raw = g_orig_termios;
        cfmakeraw(&raw);
        raw.c_cc[VMIN] = 1;
        raw.c_cc[VTIME] = 0;
        tcsetattr(STDIN_FILENO, TCSANOW, &raw);
    }

    int flags = fcntl(STDIN_FILENO, F_GETFL, 0);
    if (flags >= 0) fcntl(STDIN_FILENO, F_SETFL, flags | O_NONBLOCK);

    g_tty_entered = YES;
    [self queryTerminalTheme];

    NSMutableString *init = [NSMutableString stringWithString:
        @"\x1b[?1049h"
         "\x1b[?25l"
         "\x1b[?1003h\x1b[?1006h\x1b[?1016h"
         "\x1b[?2004h"
         "\x1b[>1u"];
    if (!self.noOsc7501) {
        NSString *encTitle = base64_bytes(self.statusTitle.UTF8String, strlen(self.statusTitle.UTF8String));
        NSString *encMsg = base64_bytes("Review pronta", 13);
        [init appendFormat:@"\x1b]7501;state=blocked:kind=question:app=lavagna:title=%@:msg=%@\x1b\\",
            encTitle, encMsg];
    }
    write_cstr(init.UTF8String);
}

- (NSString *)themeInjectionScript {
    RexTheme t = self.theme;
    NSString *fg = hex_for_rgb(t.fg);
    NSString *bg = hex_for_rgb(t.bg);
    NSString *red = hex_for_rgb(t.ansi[0]);
    NSString *green = hex_for_rgb(t.ansi[1]);
    NSString *yellow = hex_for_rgb(t.ansi[2]);
    NSString *blue = hex_for_rgb(t.ansi[3]);
    NSString *magenta = hex_for_rgb(t.ansi[4]);
    NSString *cyan = hex_for_rgb(t.ansi[5]);
    NSString *isDark = theme_is_dark(t.bg) ? @"true" : @"false";

    return [NSString stringWithFormat:
        @"(function(){"
         "const theme={fg:'%@',bg:'%@',isDark:%@,ansi:{red:'%@',green:'%@',yellow:'%@',blue:'%@',magenta:'%@',cyan:'%@'}};"
         "window.__lavagnaRexTheme=theme;"
         "window.__lavagnaRexPane=true;"
         "function apply(){const r=document.documentElement;if(!r)return;"
         "r.classList.add('rex-pane');"
         "r.style.setProperty('--rex-fg',theme.fg);"
         "r.style.setProperty('--rex-bg',theme.bg);"
         "r.style.setProperty('--rex-red',theme.ansi.red);"
         "r.style.setProperty('--rex-green',theme.ansi.green);"
         "r.style.setProperty('--rex-yellow',theme.ansi.yellow);"
         "r.style.setProperty('--rex-blue',theme.ansi.blue);"
         "r.style.setProperty('--rex-magenta',theme.ansi.magenta);"
         "r.style.setProperty('--rex-cyan',theme.ansi.cyan);}"
         "apply();"
         "document.addEventListener('DOMContentLoaded',apply);"
         "})();",
        fg, bg, isDark, red, green, yellow, blue, magenta, cyan];
}

- (void)setupWebView {
    if (!self.activityToken) {
        self.activityToken = [[NSProcessInfo processInfo]
            beginActivityWithOptions:(NSActivityUserInitiated | NSActivityLatencyCritical)
                              reason:@"Active Lavagna Rex pane"];
    }
    CGFloat cw = [self cssW];
    CGFloat ch = [self cssH];
    // Position onscreen at near-zero alpha floating above normal/fullscreen windows with mouse
    // passthrough so macOS WindowServer never marks the window occluded, keeping
    // document.visibilityState === "visible" and rAF / compositing running at full 60fps
    // while remaining invisible and never stealing focus or pointer events.
    self.window = [[OffscreenKeyWindow alloc] initWithContentRect:NSMakeRect(0, 0, cw, ch)
                                                        styleMask:NSWindowStyleMaskBorderless
                                                          backing:NSBackingStoreBuffered
                                                            defer:NO];
    self.window.collectionBehavior =
        NSWindowCollectionBehaviorCanJoinAllSpaces |
        NSWindowCollectionBehaviorStationary |
        NSWindowCollectionBehaviorIgnoresCycle |
        NSWindowCollectionBehaviorTransient |
        NSWindowCollectionBehaviorFullScreenAuxiliary;
    self.window.opaque = NO;
    self.window.alphaValue = 0.001;
    self.window.ignoresMouseEvents = YES;
    self.window.level = NSFloatingWindowLevel;
    self.window.hasShadow = NO;
    self.window.releasedWhenClosed = NO;

    PaneRGB bg = self.theme.bg;
    self.window.backgroundColor = [NSColor colorWithDeviceRed:(CGFloat)bg.r / 255.0
                                                        green:(CGFloat)bg.g / 255.0
                                                         blue:(CGFloat)bg.b / 255.0
                                                        alpha:1.0];

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = NO;

    __weak typeof(self) weakSelf = self;
    self.bridge = [[PaneBridge alloc] init];
    self.bridge.onDirty = ^{ [weakSelf markDirty]; };
    self.bridge.onClose = ^{ [weakSelf quitCleanly]; };
    self.bridge.onCopy = ^(NSString *text) { [weakSelf sendClipboardOSC52:text]; };

    WKUserContentController *ucc = [[WKUserContentController alloc] init];
    [ucc addScriptMessageHandler:self.bridge name:@"dlvpDirty"];
    [ucc addScriptMessageHandler:self.bridge name:@"dlvpClose"];
    [ucc addScriptMessageHandler:self.bridge name:@"dlvpCopy"];

    WKUserScript *themeScript = [[WKUserScript alloc] initWithSource:[self themeInjectionScript]
                                                       injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                                    forMainFrameOnly:YES];
    [ucc addUserScript:themeScript];

    NSString *inject = @"(function(){"
        "let scheduled = false;"
        "let suppressScrollPingUntil = 0;"
        "let lastScrollX = -1, lastScrollY = -1, lastScrollEl = null, lastScrollAt = 0;"
        "function ping(){"
        "  if (scheduled) return; scheduled = true;"
        "  requestAnimationFrame(function(){ scheduled = false; try { window.webkit.messageHandlers.dlvpDirty.postMessage(1); } catch(e){} });"
        "}"
        "window.__dlvpPing = ping;"
        "window.__dlvpScroll = function(x,y,dx,dy){"
        "  const now = performance.now();"
        "  if (dx === 0 && lastScrollEl && (lastScrollEl === window || lastScrollEl.isConnected) && (now - lastScrollAt) < 150 && Math.abs(x - lastScrollX) < 4 && Math.abs(y - lastScrollY) < 4) {"
        "    if (lastScrollEl === window) {"
        "      const py = window.scrollY;"
        "      window.scrollBy(0, dy);"
        "      if (window.scrollY !== py) { lastScrollAt = now; suppressScrollPingUntil = now + 90; return true; }"
        "    } else {"
        "      const prevT = lastScrollEl.scrollTop;"
        "      lastScrollEl.scrollTop += dy;"
        "      if (lastScrollEl.scrollTop !== prevT) { lastScrollAt = now; suppressScrollPingUntil = now + 90; return true; }"
        "    }"
        "  }"
        "  let el = document.elementFromPoint(x, y);"
        "  if (el && dx !== 0) el.dispatchEvent(new WheelEvent('wheel', {bubbles:true, cancelable:true, clientX:x, clientY:y, deltaX:dx, deltaY:dy}));"
        "  let cur = el;"
        "  while (cur && cur !== document.documentElement) {"
        "    const maybeY = dy !== 0 && cur.scrollHeight > cur.clientHeight + 1;"
        "    const maybeX = dx !== 0 && cur.scrollWidth > cur.clientWidth + 1;"
        "    if (maybeY || maybeX) {"
        "      const st = getComputedStyle(cur);"
        "      const canY = maybeY && (st.overflowY === 'auto' || st.overflowY === 'scroll');"
        "      const canX = maybeX && (st.overflowX === 'auto' || st.overflowX === 'scroll');"
        "      if (canY || canX) {"
        "        const prevT = cur.scrollTop, prevL = cur.scrollLeft;"
        "        if (canY) cur.scrollTop += dy;"
        "        if (canX) cur.scrollLeft += dx;"
        "        if (cur.scrollTop !== prevT || cur.scrollLeft !== prevL) { lastScrollX = x; lastScrollY = y; lastScrollEl = cur; lastScrollAt = now; suppressScrollPingUntil = now + 90; return true; }"
        "      }"
        "    }"
        "    cur = cur.parentElement;"
        "  }"
        "  const px = window.scrollX, py = window.scrollY;"
        "  window.scrollBy(dx, dy);"
        "  const moved = (window.scrollX !== px || window.scrollY !== py);"
        "  if (moved) { lastScrollX = x; lastScrollY = y; lastScrollEl = window; lastScrollAt = now; suppressScrollPingUntil = now + 90; }"
        "  else { lastScrollEl = null; }"
        "  return moved;"
        "};"
        "window.__dlvpEdit = function(cmd){"
        "  const el = document.activeElement;"
        "  if (!el) return;"
        "  const isText = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';"
        "  if (!isText) { try { document.execCommand(cmd); } catch(e){} ping(); return; }"
        "  const v = el.value || '';"
        "  const start = el.selectionStart ?? v.length;"
        "  const end = el.selectionEnd ?? v.length;"
        "  function replace(from, to, text){"
        "    el.value = v.slice(0, from) + text + v.slice(to);"
        "    const pos = from + text.length;"
        "    el.setSelectionRange(pos, pos);"
        "    el.dispatchEvent(new Event('input', {bubbles:true}));"
        "    ping();"
        "  }"
        "  if (cmd === 'deleteLineStart') {"
        "    if (start !== end) { replace(start, end, ''); return; }"
        "    const nl = v.lastIndexOf('\\n', start - 1);"
        "    const from = (nl >= 0 && nl < start) ? nl + 1 : 0;"
        "    replace(from, start, '');"
        "  } else if (cmd === 'deleteWordBackward') {"
        "    if (start !== end) { replace(start, end, ''); return; }"
        "    let p = start;"
        "    while (p > 0 && /\\s/.test(v[p - 1])) p--;"
        "    while (p > 0 && !/\\s/.test(v[p - 1])) p--;"
        "    replace(p, start, '');"
        "  } else if (cmd === 'deleteLineEnd') {"
        "    if (start !== end) { replace(start, end, ''); return; }"
        "    const nl = v.indexOf('\\n', end);"
        "    const to = nl >= 0 ? nl : v.length;"
        "    replace(start, to, '');"
        "  } else if (cmd === 'deleteWordForward') {"
        "    if (start !== end) { replace(start, end, ''); return; }"
        "    let p = end;"
        "    while (p < v.length && /\\s/.test(v[p])) p++;"
        "    while (p < v.length && !/\\s/.test(v[p])) p++;"
        "    replace(start, p, '');"
        "  } else if (cmd === 'moveLineStart') {"
        "    const nl = v.lastIndexOf('\\n', start - 1);"
        "    const pos = nl >= 0 ? nl + 1 : 0;"
        "    el.setSelectionRange(pos, pos); ping();"
        "  } else if (cmd === 'moveLineEnd') {"
        "    const nl = v.indexOf('\\n', end);"
        "    const pos = nl >= 0 ? nl : v.length;"
        "    el.setSelectionRange(pos, pos); ping();"
        "  } else if (cmd === 'moveWordLeft') {"
        "    let p = start;"
        "    while (p > 0 && /\\s/.test(v[p - 1])) p--;"
        "    while (p > 0 && !/\\s/.test(v[p - 1])) p--;"
        "    el.setSelectionRange(p, p); ping();"
        "  } else if (cmd === 'moveWordRight') {"
        "    let p = end;"
        "    while (p < v.length && !/\\s/.test(v[p])) p++;"
        "    while (p < v.length && /\\s/.test(v[p])) p++;"
        "    el.setSelectionRange(p, p); ping();"
        "  }"
        "};"
        "const origClose = window.close;"
        "window.close = function(){ try { window.webkit.messageHandlers.dlvpClose.postMessage(1); } catch(e){} try { origClose.call(window); } catch(e){} };"
        "if (window.fetch) {"
        "  const origFetch = window.fetch.bind(window);"
        "  window.fetch = function(input, init){"
        "    const u = typeof input === 'string' ? input : (input && input.url) || '';"
        "    return origFetch(input, init).then(function(res){"
        "      if (res && res.ok && /(^|\\/)(submit|cancel)$/.test(u)) { setTimeout(function(){ try { window.webkit.messageHandlers.dlvpClose.postMessage(1); } catch(e){} }, 60); }"
        "      return res;"
        "    });"
        "  };"
        "}"
        "if (navigator.clipboard && navigator.clipboard.writeText) {"
        "  const origWrite = navigator.clipboard.writeText.bind(navigator.clipboard);"
        "  navigator.clipboard.writeText = function(t){ try { window.webkit.messageHandlers.dlvpCopy.postMessage(String(t)); } catch(e){} return origWrite(t).catch(function(){}); };"
        "}"
        "document.addEventListener('DOMContentLoaded', function(){"
        "  const mo = new MutationObserver(function(){ if (performance.now() < suppressScrollPingUntil) return; ping(); });"
        "  mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });"
        "  window.addEventListener('scroll', function(){ if (performance.now() < suppressScrollPingUntil) return; ping(); }, true);"
        "  window.addEventListener('input', ping, true);"
        "  window.addEventListener('change', ping, true);"
        "  window.addEventListener('click', ping, true);"
        "  window.addEventListener('keydown', ping, true);"
        "  window.addEventListener('focus', ping, true);"
        "  window.addEventListener('blur', ping, true);"
        "  window.addEventListener('selectionchange', ping, true);"
        "  window.addEventListener('load', ping, true);"
        "  window.addEventListener('transitionend', ping, true);"
        "  window.addEventListener('animationend', ping, true);"
        "  let lastHoverEl = null;"
        "  const HOVER_SEL = 'button,a,[role=\"button\"],.dline,.md-block,.bench-metric-row,.bench-case-row,.bench-bar,.vis-pin-host,.vis-pin-shield,.file-item,.toc-item,.md-opt-btn';"
        "  document.addEventListener('mouseover', function(e){"
        "    if (performance.now() < suppressScrollPingUntil) return;"
        "    const hit = e.target && e.target.closest ? e.target.closest(HOVER_SEL) : null;"
        "    if (hit !== lastHoverEl) { lastHoverEl = hit; ping(); }"
        "  }, true);"
        "  document.addEventListener('mouseleave', function(){"
        "    if (lastHoverEl !== null) { lastHoverEl = null; ping(); }"
        "  });"
        "  ping();"
        "});"
        "})();";
    WKUserScript *script = [[WKUserScript alloc] initWithSource:inject
                                                  injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                               forMainFrameOnly:YES];
    [ucc addUserScript:script];
    cfg.userContentController = ucc;

    self.webView = [[SilentWKWebView alloc] initWithFrame:NSMakeRect(0, 0, cw, ch) configuration:cfg];
    if (@available(macOS 12.0, *)) {
        self.webView.underPageBackgroundColor = self.window.backgroundColor;
    }
    self.webView.navigationDelegate = self;
    self.webView.UIDelegate = self;
    self.window.contentView = self.webView;
    [self.window orderBack:nil];
    [self.window makeFirstResponder:self.webView];

    NSURL *url = [NSURL URLWithString:self.targetURL];
    if (!url || !url.scheme.length) {
        url = [NSURL fileURLWithPath:self.targetURL];
    }
    if (url.isFileURL) {
        [self.webView loadFileURL:url allowingReadAccessToURL:[url URLByDeletingLastPathComponent]];
    } else {
        [self.webView loadRequest:[NSURLRequest requestWithURL:url]];
    }
}

- (void)setupSignalsAndStdin {
    signal(SIGINT, SIG_IGN);
    signal(SIGTERM, SIG_IGN);
    signal(SIGHUP, SIG_IGN);
    signal(SIGWINCH, SIG_IGN);

    __weak typeof(self) weakSelf = self;
    self.sigintSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(self.sigintSource, ^{ [weakSelf quitCleanly]; });
    dispatch_resume(self.sigintSource);

    self.sigtermSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(self.sigtermSource, ^{ [weakSelf quitCleanly]; });
    dispatch_resume(self.sigtermSource);

    self.sighupSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGHUP, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(self.sighupSource, ^{ [weakSelf quitCleanly]; });
    dispatch_resume(self.sighupSource);

    self.sigwinchSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGWINCH, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(self.sigwinchSource, ^{ [weakSelf handleResize]; });
    dispatch_resume(self.sigwinchSource);

    self.stdinSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(self.stdinSource, ^{ [weakSelf handleStdinReadable]; });
    dispatch_resume(self.stdinSource);
}

- (void)start {
    if (self.dumpPngPath.length > 0) {
        [self setupWebView];
        return;
    }
    [self queryTerminalSize];
    [self setupSignalsAndStdin];
    [self setupTerminal];
    [self setupWebView];
    if (self.stdinBuf.length > 0) {
        [self consumeStdin];
    }
}

- (void)handleResize {
    if (self.exiting) return;
    self.scrollLowResActive = NO;
    self.scrollSettleSeq++;
    [self queryTerminalSize];
    CGFloat cw = [self cssW];
    CGFloat ch = [self cssH];
    [self.window setFrame:NSMakeRect(0, 0, cw, ch) display:NO];
    [self.webView setFrame:NSMakeRect(0, 0, cw, ch)];
    [self markDirty];
}

- (void)sendClipboardOSC52:(NSString *)text {
    if (!text) return;
    NSData *d = [text dataUsingEncoding:NSUTF8StringEncoding];
    if (!d) return;
    NSString *b64 = [d base64EncodedStringWithOptions:0];
    NSString *seq = [NSString stringWithFormat:@"\x1b]52;c;%@\x1b\\", b64];
    write_cstr(seq.UTF8String);
}

#pragma mark - WKNavigationDelegate / WKUIDelegate

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    (void)webView; (void)navigation;
    self.loaded = YES;
    [self.window makeFirstResponder:self.webView];

    if (self.dumpPngPath.length > 0) {
        __weak typeof(self) weakSelf = self;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(80 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            [weakSelf dumpSnapshotAndExit];
        });
        return;
    }

    [self markDirty];
}

- (void)webViewDidClose:(WKWebView *)webView {
    (void)webView;
    [self quitCleanly];
}

- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    (void)webView;
    NSURL *u = action.request.URL;
    NSString *host = u.host;
    BOOL isLoopback = [host isEqualToString:@"127.0.0.1"] ||
                      [host isEqualToString:@"localhost"] ||
                      [host isEqualToString:@"::1"];
    if (action.navigationType == WKNavigationTypeLinkActivated && u && !isLoopback && !u.isFileURL) {
        [[NSWorkspace sharedWorkspace] openURL:u];
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

#pragma mark - Coalesced 60fps Snapshot -> Kitty t=s SHM / PNG Dump

- (void)dumpSnapshotAndExit {
    CGFloat cw = [self cssW];
    CGFloat ch = [self cssH];
    int targetW = self.xpix;
    int targetH = self.ypix;

    WKSnapshotConfiguration *cfg = [[WKSnapshotConfiguration alloc] init];
    cfg.rect = NSMakeRect(0, 0, cw, ch);
    cfg.snapshotWidth = @(cw);
    cfg.afterScreenUpdates = YES;

    __weak typeof(self) weakSelf = self;
    [self.webView takeSnapshotWithConfiguration:cfg completionHandler:^(NSImage * _Nullable image, NSError * _Nullable error) {
        __strong typeof(self) s = weakSelf;
        if (!s) exit(1);
        int code = 1;
        if (image && !error) {
            NSRect proposed = NSMakeRect(0, 0, cw, ch);
            CGImageRef cgImg = [image CGImageForProposedRect:&proposed context:nil hints:nil];
            if (cgImg) {
                CGContextRef ctx = CGBitmapContextCreate(
                    NULL, (size_t)targetW, (size_t)targetH, 8, (size_t)targetW * 4, s.colorSpace,
                    (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big
                );
                if (ctx) {
                    PaneRGB bg = s.theme.bg;
                    CGContextSetRGBFillColor(ctx, (CGFloat)bg.r / 255.0, (CGFloat)bg.g / 255.0, (CGFloat)bg.b / 255.0, 1.0);
                    CGContextFillRect(ctx, CGRectMake(0, 0, targetW, targetH));
                    CGContextDrawImage(ctx, CGRectMake(0, 0, targetW, targetH), cgImg);
                    CGImageRef outImg = CGBitmapContextCreateImage(ctx);
                    if (outImg) {
                        NSURL *destURL = [NSURL fileURLWithPath:s.dumpPngPath];
                        CFStringRef uti = (__bridge CFStringRef)UTTypePNG.identifier;
                        CGImageDestinationRef dest = CGImageDestinationCreateWithURL((__bridge CFURLRef)destURL, uti, 1, NULL);
                        if (dest) {
                            CGImageDestinationAddImage(dest, outImg, NULL);
                            if (CGImageDestinationFinalize(dest)) code = 0;
                            CFRelease(dest);
                        }
                        CGImageRelease(outImg);
                    }
                    CGContextRelease(ctx);
                }
            }
        }
        cleanup_resources();
        exit(code);
    }];
}

- (void)scheduleFallbackDirty {
    if (self.exiting || !self.loaded) return;
    uint64_t gen = self.dirtyGen;
    __weak typeof(self) weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(24 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
        __strong typeof(self) s = weakSelf;
        if (!s || s.exiting) return;
        if (s.dirtyGen == gen) {
            [s markDirty];
        }
    });
}

- (void)flushPendingWork {
    if (self.exiting || !self.loaded || self.dumpPngPath.length > 0) return;
    if (!self.scrollingInFlight && (self.pendingScrollDx != 0.0 || self.pendingScrollDy != 0.0)) {
        [self flushPendingScroll];
        return;
    }
    if (self.snapshotting || self.awaitingAck) return;
    if (self.dirty) {
        if (self.ackJustCleared) {
            self.ackJustCleared = NO;
            [self takeAndEmitSnapshot];
        } else {
            [self markDirty];
        }
    }
}

- (void)markDirty {
    if (self.exiting || !self.loaded || self.dumpPngPath.length > 0) return;
    self.dirtyGen++;
    self.dirty = YES;
    if (self.snapshotting || self.awaitingAck || self.frameScheduled) return;
    if (self.ackJustCleared) {
        self.ackJustCleared = NO;
        [self takeAndEmitSnapshot];
        return;
    }
    double elapsed = monotonic_ms() - self.lastFrameMs;
    if (self.lastFrameMs == 0.0 || elapsed >= 15.0) {
        [self takeAndEmitSnapshot];
        return;
    }
    int64_t delayNs = (int64_t)((15.0 - elapsed) * (double)NSEC_PER_MSEC);
    self.frameScheduled = YES;
    __weak typeof(self) weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delayNs), dispatch_get_main_queue(), ^{
        __strong typeof(self) s = weakSelf;
        if (!s || s.exiting) return;
        s.frameScheduled = NO;
        if (s.dirty && !s.snapshotting && !s.awaitingAck) {
            [s takeAndEmitSnapshot];
        }
    });
}

- (void)takeAndEmitSnapshot {
    if (self.exiting || !self.loaded || self.snapshotting || self.awaitingAck) return;
    self.snapshotting = YES;
    self.dirty = NO;
    self.ackJustCleared = NO;
    self.lastFrameMs = monotonic_ms();

    CGFloat cw = [self cssW];
    CGFloat ch = [self cssH];
    BOOL lowRes = self.scrollLowResActive && self.scale >= 2.0;
    int targetW = lowRes ? MAX(1, self.xpix / 2) : self.xpix;
    int targetH = lowRes ? MAX(1, self.ypix / 2) : self.ypix;

    WKSnapshotConfiguration *cfg = [[WKSnapshotConfiguration alloc] init];
    cfg.rect = NSMakeRect(0, 0, cw, ch);
    cfg.snapshotWidth = @(lowRes ? (cw / 2.0) : cw);
    cfg.afterScreenUpdates = YES;

    __weak typeof(self) weakSelf = self;
    [self.webView takeSnapshotWithConfiguration:cfg completionHandler:^(NSImage * _Nullable image, NSError * _Nullable error) {
        @autoreleasepool {
            (void)error;
            __strong typeof(self) s = weakSelf;
            if (!s || s.exiting) return;
            if (image) {
                NSRect proposed = NSMakeRect(0, 0, cw, ch);
                CGImageRef cgImg = [image CGImageForProposedRect:&proposed context:nil hints:nil];
                if (cgImg) {
                    int emitW = targetW;
                    int emitH = targetH;
                    size_t actualW = CGImageGetWidth(cgImg);
                    size_t actualH = CGImageGetHeight(cgImg);
                    if (actualW > 0 && actualH > 0 &&
                        abs((int)actualW - targetW) <= 2 &&
                        abs((int)actualH - targetH) <= 2) {
                        emitW = (int)actualW;
                        emitH = (int)actualH;
                    }
                    [s emitKittyShmCGImage:cgImg width:emitW height:emitH];
                }
            }
            s.snapshotting = NO;
            [s flushPendingWork];
        }
    }];
}

- (void)emitKittyShmCGImage:(CGImageRef)cgImg width:(int)w height:(int)h {
    if (w <= 0 || h <= 0) return;
    size_t dstRowBytes = (size_t)w * 3;
    size_t byteCount = dstRowBytes * (size_t)h;
    char shmName[32];
    snprintf(shmName, sizeof(shmName), "/dlvp_%d_%u", (int)getpid(), self.shmSeq++);
    shm_unlink(shmName);
    int fd = shm_open(shmName, O_CREAT | O_EXCL | O_RDWR, 0600);
    if (fd < 0) return;
    if (ftruncate(fd, (off_t)byteCount) != 0) {
        close(fd);
        shm_unlink(shmName);
        return;
    }
    void *ptr = mmap(NULL, byteCount, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (ptr == MAP_FAILED) {
        shm_unlink(shmName);
        return;
    }

    vImage_Buffer dst = {
        .data = ptr,
        .height = (vImagePixelCount)h,
        .width = (vImagePixelCount)w,
        .rowBytes = dstRowBytes,
    };

    BOOL converted = NO;
    if (CGImageGetWidth(cgImg) == (size_t)w &&
        CGImageGetHeight(cgImg) == (size_t)h &&
        CGImageGetBitsPerPixel(cgImg) == 32 &&
        CGImageGetBitsPerComponent(cgImg) == 8) {
        CGDataProviderRef provider = CGImageGetDataProvider(cgImg);
        CFDataRef rawData = provider ? CGDataProviderCopyData(provider) : NULL;
        if (rawData) {
            size_t srcRowBytes = CGImageGetBytesPerRow(cgImg);
            CFIndex rawLen = CFDataGetLength(rawData);
            if (srcRowBytes >= (size_t)w * 4 &&
                rawLen > 0 &&
                (size_t)rawLen >= srcRowBytes * (size_t)h) {
                CGBitmapInfo bitmapInfo = CGImageGetBitmapInfo(cgImg);
                CGBitmapInfo byteOrder = bitmapInfo & kCGBitmapByteOrderMask;
                CGImageAlphaInfo alphaInfo = (CGImageAlphaInfo)(bitmapInfo & kCGBitmapAlphaInfoMask);
                BOOL isFirst = (alphaInfo == kCGImageAlphaPremultipliedFirst ||
                                alphaInfo == kCGImageAlphaNoneSkipFirst ||
                                alphaInfo == kCGImageAlphaFirst);
                BOOL isLast = (alphaInfo == kCGImageAlphaPremultipliedLast ||
                               alphaInfo == kCGImageAlphaNoneSkipLast ||
                               alphaInfo == kCGImageAlphaLast);
                vImage_Buffer src = {
                    .data = (void *)CFDataGetBytePtr(rawData),
                    .height = (vImagePixelCount)h,
                    .width = (vImagePixelCount)w,
                    .rowBytes = srcRowBytes,
                };
                vImage_Error err = kvImageInternalError;
                if (byteOrder == kCGBitmapByteOrder32Little && isFirst) {
                    err = vImageConvert_BGRA8888toRGB888(&src, &dst, kvImageNoFlags);
                } else if ((byteOrder == kCGBitmapByteOrder32Big || byteOrder == kCGBitmapByteOrderDefault) && isLast) {
                    err = vImageConvert_RGBA8888toRGB888(&src, &dst, kvImageNoFlags);
                } else if ((byteOrder == kCGBitmapByteOrder32Big || byteOrder == kCGBitmapByteOrderDefault) && isFirst) {
                    err = vImageConvert_ARGB8888toRGB888(&src, &dst, kvImageNoFlags);
                }
                converted = (err == kvImageNoError);
            }
            CFRelease(rawData);
        }
    }

    if (!converted) {
        size_t rgbaRowBytes = (size_t)w * 4;
        size_t rgbaBytes = rgbaRowBytes * (size_t)h;
        void *rgbaBuf = malloc(rgbaBytes);
        if (!rgbaBuf) {
            munmap(ptr, byteCount);
            shm_unlink(shmName);
            return;
        }
        CGContextRef ctx = CGBitmapContextCreate(
            rgbaBuf, (size_t)w, (size_t)h, 8, rgbaRowBytes, self.colorSpace,
            (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big
        );
        if (!ctx) {
            free(rgbaBuf);
            munmap(ptr, byteCount);
            shm_unlink(shmName);
            return;
        }
        CGContextSetBlendMode(ctx, kCGBlendModeCopy);
        CGContextDrawImage(ctx, CGRectMake(0, 0, w, h), cgImg);
        CGContextRelease(ctx);
        vImage_Buffer src = {
            .data = rgbaBuf,
            .height = (vImagePixelCount)h,
            .width = (vImagePixelCount)w,
            .rowBytes = rgbaRowBytes,
        };
        vImage_Error err = vImageConvert_RGBA8888toRGB888(&src, &dst, kvImageNoFlags);
        free(rgbaBuf);
        if (err != kvImageNoError) {
            munmap(ptr, byteCount);
            shm_unlink(shmName);
            return;
        }
    }
    munmap(ptr, byteCount);

    if (g_shm_ring[g_shm_ring_idx][0] != '\0') {
        shm_unlink(g_shm_ring[g_shm_ring_idx]);
    }
    strlcpy(g_shm_ring[g_shm_ring_idx], shmName, sizeof(g_shm_ring[0]));
    g_shm_ring_idx = (g_shm_ring_idx + 1) % SHM_RING;

    NSString *b64Name = base64_bytes(shmName, strlen(shmName));
    uint32_t imgId = (self.imgSlot == 0) ? 1 : 2;
    uint32_t prevId = (self.imgSlot == 0) ? 2 : 1;
    self.imgSlot ^= 1;

    NSMutableString *seq = [NSMutableString stringWithCapacity:256];
    [seq appendString:@"\x1b[?2026h\x1b[H"];
    [seq appendFormat:@"\x1b_Ga=t,f=24,s=%d,v=%d,S=%zu,t=s,i=%u;%@\x1b\\", w, h, byteCount, imgId, b64Name];
    [seq appendFormat:@"\x1b_Ga=p,i=%u,p=1,c=%d,r=%d,C=1,q=2\x1b\\", imgId, self.cols, self.rows];
    if (self.hasPrevImg) {
        [seq appendFormat:@"\x1b_Ga=d,d=i,i=%u,q=2\x1b\\", prevId];
    }
    self.hasPrevImg = YES;
    [seq appendString:@"\x1b[?2026l"];
    self.awaitingAck = YES;
    uint64_t myAckSeq = ++self.ackSeq;
    write_cstr(seq.UTF8String);

    __weak typeof(self) weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(60 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
        __strong typeof(self) s = weakSelf;
        if (!s || s.exiting) return;
        if (s.awaitingAck && s.ackSeq == myAckSeq) {
            s.awaitingAck = NO;
            [s flushPendingWork];
        }
    });
}

#pragma mark - Native NSEvent Mouse & Scroll Delivery

- (NSEventModifierFlags)modsFromSGR:(int)btn {
    NSEventModifierFlags f = 0;
    if (btn & 4) f |= NSEventModifierFlagShift;
    if (btn & 8) f |= NSEventModifierFlagOption;
    if (btn & 16) f |= NSEventModifierFlagControl;
    return f;
}

- (void)queueWheelAtCssX:(double)cssX cssY:(double)cssY dx:(double)dx dy:(double)dy {
    if (!self.loaded || (dx == 0.0 && dy == 0.0)) return;
    if (self.scale >= 2.0) {
        self.scrollLowResActive = YES;
        uint64_t mySeq = ++self.scrollSettleSeq;
        __weak typeof(self) weakSelf = self;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(55 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            __strong typeof(self) s = weakSelf;
            if (!s || s.exiting) return;
            if (s.scrollSettleSeq == mySeq && s.scrollLowResActive) {
                s.scrollLowResActive = NO;
                [s markDirty];
            }
        });
    } else {
        uint64_t mySeq = ++self.scrollSettleSeq;
        __weak typeof(self) weakSelf = self;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(95 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            __strong typeof(self) s = weakSelf;
            if (!s || s.exiting) return;
            if (s.scrollSettleSeq == mySeq) {
                [s markDirty];
            }
        });
    }
    self.pendingScrollX = cssX;
    self.pendingScrollY = cssY;
    self.pendingScrollDx += dx;
    self.pendingScrollDy += dy;
    [self flushPendingScroll];
}

- (void)flushPendingScroll {
    if (self.exiting || !self.loaded || self.scrollingInFlight) return;
    if (self.pendingScrollDx == 0.0 && self.pendingScrollDy == 0.0) return;
    double dx = self.pendingScrollDx;
    double dy = self.pendingScrollDy;
    double x = self.pendingScrollX;
    double y = self.pendingScrollY;
    self.pendingScrollDx = 0.0;
    self.pendingScrollDy = 0.0;
    self.scrollingInFlight = YES;

    NSString *js = [NSString stringWithFormat:@"window.__dlvpScroll ? window.__dlvpScroll(%.1f,%.1f,%.1f,%.1f) : false;", x, y, dx, dy];
    __weak typeof(self) weakSelf = self;
    [self.webView evaluateJavaScript:js completionHandler:^(id _Nullable res, NSError * _Nullable err) {
        (void)err;
        __strong typeof(self) s = weakSelf;
        if (!s || s.exiting) return;
        s.scrollingInFlight = NO;
        BOOL moved = [res isKindOfClass:[NSNumber class]] && [(NSNumber *)res boolValue];
        if (moved) {
            [s markDirty];
        } else {
            [s flushPendingWork];
        }
    }];
}

- (void)handleSGRMouseBtn:(int)btn px:(int)x py:(int)y pressed:(BOOL)pressed {
    double cssX = MAX(0.0, (double)(x - 1) / self.scale);
    double cssY = MAX(0.0, (double)(y - 1) / self.scale);
    self.lastMouseCssX = cssX;
    self.lastMouseCssY = cssY;

    NSPoint winPt = NSMakePoint(cssX, [self cssH] - cssY);
    NSEventModifierFlags mods = [self modsFromSGR:btn];
    NSTimeInterval ts = NSProcessInfo.processInfo.systemUptime;

    int wheelBase = btn & ~(4 | 8 | 16);
    if (wheelBase >= 64 && wheelBase <= 67) {
        if (!pressed) return;
        double dx = (wheelBase == 66) ? -40.0 : (wheelBase == 67 ? 40.0 : 0.0);
        double dy = (wheelBase == 64) ? -40.0 : (wheelBase == 65 ? 40.0 : 0.0);
        if ((mods & NSEventModifierFlagShift) && dy != 0.0 && dx == 0.0) {
            dx = dy;
            dy = 0.0;
        }
        [self queueWheelAtCssX:cssX cssY:cssY dx:dx dy:dy];
        return;
    }

    BOOL isMotion = (btn & 32) != 0;
    int b = btn & 3;

    if (isMotion) {
        if (self.leftDown) {
            if (ts - self.lastDragTime < 0.016) return;
            self.lastDragTime = ts;
            NSEvent *ev = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDragged
                                             location:winPt
                                        modifierFlags:mods
                                            timestamp:ts
                                         windowNumber:self.window.windowNumber
                                              context:nil
                                          eventNumber:++self.eventNum
                                           clickCount:self.clickCount
                                             pressure:1.0];
            [self.webView mouseDragged:ev];
            [self markDirty];
        } else {
            if (ts - self.lastHoverTime < 0.016) return;
            self.lastHoverTime = ts;
            NSEvent *ev = [NSEvent mouseEventWithType:NSEventTypeMouseMoved
                                             location:winPt
                                        modifierFlags:mods
                                            timestamp:ts
                                         windowNumber:self.window.windowNumber
                                              context:nil
                                          eventNumber:++self.eventNum
                                           clickCount:0
                                             pressure:0.0];
            [self.webView mouseMoved:ev];
        }
        return;
    }

    if ((b == 0 || b == 2) && self.scrollLowResActive) {
        self.scrollLowResActive = NO;
        self.scrollSettleSeq++;
        [self markDirty];
    }
    if (b == 0) {
        if (pressed) {
            [self.window makeFirstResponder:self.webView];
            double dt = ts - self.lastClickTime;
            double dist = hypot(cssX - self.lastClickX, cssY - self.lastClickY);
            if (dt < 0.35 && dist < 8.0) self.clickCount = MIN(3, self.clickCount + 1);
            else self.clickCount = 1;
            self.lastClickTime = ts;
            self.lastClickX = cssX;
            self.lastClickY = cssY;
            self.leftDown = YES;
            NSEvent *ev = [NSEvent mouseEventWithType:NSEventTypeLeftMouseDown
                                             location:winPt
                                        modifierFlags:mods
                                            timestamp:ts
                                         windowNumber:self.window.windowNumber
                                              context:nil
                                          eventNumber:++self.eventNum
                                           clickCount:self.clickCount
                                             pressure:1.0];
            [self.webView mouseDown:ev];
        } else {
            self.leftDown = NO;
            NSEvent *ev = [NSEvent mouseEventWithType:NSEventTypeLeftMouseUp
                                             location:winPt
                                        modifierFlags:mods
                                            timestamp:ts
                                         windowNumber:self.window.windowNumber
                                              context:nil
                                          eventNumber:++self.eventNum
                                           clickCount:self.clickCount
                                             pressure:0.0];
            [self.webView mouseUp:ev];
        }
        [self scheduleFallbackDirty];
    } else if (b == 2) {
        NSEventType t = pressed ? NSEventTypeRightMouseDown : NSEventTypeRightMouseUp;
        NSEvent *ev = [NSEvent mouseEventWithType:t location:winPt modifierFlags:mods timestamp:ts
                                     windowNumber:self.window.windowNumber context:nil
                                      eventNumber:++self.eventNum clickCount:1 pressure:pressed ? 1.0 : 0.0];
        if (pressed) [self.webView rightMouseDown:ev];
        else [self.webView rightMouseUp:ev];
        [self scheduleFallbackDirty];
    }
}

#pragma mark - Native NSEvent Keyboard + Paste Delivery

- (unsigned short)keyCodeForUnicode:(uint32_t)cp {
    switch (cp) {
        case '\r': case '\n': return 36;
        case '\t': return 48;
        case ' ': return 49;
        case 0x7f: case 0x08: return 51;
        case 0x1b: return 53;
        case 57361: return 117;
        case 57350: return 123;
        case 57351: return 124;
        case 57352: return 126;
        case 57353: return 125;
        case 57354: return 116;
        case 57355: return 121;
        case 57356: return 115;
        case 57357: return 119;
        default: return 0;
    }
}

- (NSString *)nsStringForKeyCodePoint:(uint32_t)cp {
    switch (cp) {
        case '\r': case '\n': return @"\r";
        case '\t': return @"\t";
        case 0x7f: case 0x08: return @"\x7f";
        case 0x1b: return @"\x1b";
        case 57361: { unichar c = NSDeleteFunctionKey; return [NSString stringWithCharacters:&c length:1]; }
        case 57350: { unichar c = NSLeftArrowFunctionKey; return [NSString stringWithCharacters:&c length:1]; }
        case 57351: { unichar c = NSRightArrowFunctionKey; return [NSString stringWithCharacters:&c length:1]; }
        case 57352: { unichar c = NSUpArrowFunctionKey; return [NSString stringWithCharacters:&c length:1]; }
        case 57353: { unichar c = NSDownArrowFunctionKey; return [NSString stringWithCharacters:&c length:1]; }
        case 57354: { unichar c = NSPageUpFunctionKey; return [NSString stringWithCharacters:&c length:1]; }
        case 57355: { unichar c = NSPageDownFunctionKey; return [NSString stringWithCharacters:&c length:1]; }
        case 57356: { unichar c = NSHomeFunctionKey; return [NSString stringWithCharacters:&c length:1]; }
        case 57357: { unichar c = NSEndFunctionKey; return [NSString stringWithCharacters:&c length:1]; }
        default: {
            if (cp == 0 || cp > 0x10FFFF) return @"";
            return [[NSString alloc] initWithBytes:&cp length:4 encoding:NSUTF32LittleEndianStringEncoding] ?: @"";
        }
    }
}

- (void)runExecCommand:(NSString *)cmd {
    NSString *js = [NSString stringWithFormat:@"document.execCommand('%@');", cmd];
    __weak typeof(self) weakSelf = self;
    [self.webView evaluateJavaScript:js completionHandler:^(id _Nullable r, NSError * _Nullable e) {
        (void)r; (void)e;
        [weakSelf markDirty];
    }];
}

- (void)runEditHelper:(NSString *)cmd {
    NSString *js = [NSString stringWithFormat:@"window.__dlvpEdit && window.__dlvpEdit('%@');", cmd];
    [self.webView evaluateJavaScript:js completionHandler:nil];
}

- (void)dispatchKeyCodePoint:(uint32_t)cp mods:(NSEventModifierFlags)mods {
    if (self.scrollLowResActive) {
        self.scrollLowResActive = NO;
        self.scrollSettleSeq++;
        [self markDirty];
    }
    if ((cp == 'q' || cp == 'Q') && (mods & NSEventModifierFlagControl)) {
        [self quitCleanly];
        return;
    }
    if ((cp == 0x7f || cp == 0x08) && (mods & NSEventModifierFlagCommand)) {
        [self runEditHelper:@"deleteLineStart"];
        return;
    }
    if ((cp == 0x7f || cp == 0x08) && (mods & NSEventModifierFlagOption)) {
        [self runEditHelper:@"deleteWordBackward"];
        return;
    }
    if (cp == 57361 && (mods & NSEventModifierFlagCommand)) {
        [self runEditHelper:@"deleteLineEnd"];
        return;
    }
    if (cp == 57361 && (mods & NSEventModifierFlagOption)) {
        [self runEditHelper:@"deleteWordForward"];
        return;
    }
    if ((mods & NSEventModifierFlagControl) && !(mods & NSEventModifierFlagCommand)) {
        if (cp == 'u' || cp == 'U') { [self runEditHelper:@"deleteLineStart"]; return; }
        if (cp == 'k' || cp == 'K') { [self runEditHelper:@"deleteLineEnd"]; return; }
        if (cp == 'w' || cp == 'W') { [self runEditHelper:@"deleteWordBackward"]; return; }
        if (cp == 'a' || cp == 'A') { [self runEditHelper:@"moveLineStart"]; return; }
        if (cp == 'e' || cp == 'E') { [self runEditHelper:@"moveLineEnd"]; return; }
    }
    if (mods & NSEventModifierFlagOption) {
        if (cp == 57350 || cp == 'b' || cp == 'B') { [self runEditHelper:@"moveWordLeft"]; return; }
        if (cp == 57351 || cp == 'f' || cp == 'F') { [self runEditHelper:@"moveWordRight"]; return; }
    }
    if (mods & NSEventModifierFlagCommand) {
        if (cp == 57350) { [self runEditHelper:@"moveLineStart"]; return; }
        if (cp == 57351) { [self runEditHelper:@"moveLineEnd"]; return; }
        if (cp == 'c' || cp == 'C') {
            __weak typeof(self) weakSelf = self;
            [self.webView evaluateJavaScript:@"window.getSelection ? window.getSelection().toString() : ''"
                           completionHandler:^(id _Nullable res, NSError * _Nullable err) {
                (void)err;
                if ([res isKindOfClass:[NSString class]] && [(NSString *)res length] > 0) {
                    [weakSelf sendClipboardOSC52:(NSString *)res];
                }
            }];
            return;
        }
        if (cp == 'a' || cp == 'A') {
            [self runExecCommand:@"selectAll"];
            return;
        }
        if (cp == 'z' || cp == 'Z') {
            [self runExecCommand:(mods & NSEventModifierFlagShift) ? @"redo" : @"undo"];
            return;
        }
    }

    NSString *chars = [self nsStringForKeyCodePoint:cp];
    if (!chars.length) return;
    unsigned short keyCode = [self keyCodeForUnicode:cp];
    NSTimeInterval ts = NSProcessInfo.processInfo.systemUptime;
    [self.window makeFirstResponder:self.webView];

    NSEvent *kd = [NSEvent keyEventWithType:NSEventTypeKeyDown
                                   location:NSZeroPoint
                              modifierFlags:mods
                                  timestamp:ts
                               windowNumber:self.window.windowNumber
                                    context:nil
                                 characters:chars
                charactersIgnoringModifiers:chars
                                  isARepeat:NO
                                    keyCode:keyCode];
    NSEvent *ku = [NSEvent keyEventWithType:NSEventTypeKeyUp
                                   location:NSZeroPoint
                              modifierFlags:mods
                                  timestamp:ts
                               windowNumber:self.window.windowNumber
                                    context:nil
                                 characters:chars
                charactersIgnoringModifiers:chars
                                  isARepeat:NO
                                    keyCode:keyCode];
    [self.webView keyDown:kd];
    [self.webView keyUp:ku];
    [self scheduleFallbackDirty];
}

- (void)insertPastedText:(NSString *)text {
    if (!text.length) return;
    NSData *d = [NSJSONSerialization dataWithJSONObject:@[text] options:0 error:nil];
    if (!d) return;
    NSString *arr = [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding];
    NSString *quoted = (arr.length >= 2) ? [arr substringWithRange:NSMakeRange(1, arr.length - 2)] : @"\"\"";
    NSString *js = [NSString stringWithFormat:@"document.execCommand('insertText', false, %@);", quoted];
    __weak typeof(self) weakSelf = self;
    [self.webView evaluateJavaScript:js completionHandler:^(id _Nullable r, NSError * _Nullable e) {
        (void)r; (void)e;
        [weakSelf markDirty];
    }];
}

#pragma mark - Terminal Stdin Decoder

- (void)handleStdinReadable {
    if (self.exiting) return;
    uint8_t tmp[8192];
    for (;;) {
        ssize_t n = read(STDIN_FILENO, tmp, sizeof(tmp));
        if (n > 0) {
            [self.stdinBuf appendBytes:tmp length:(NSUInteger)n];
        } else if (n == 0) {
            [self quitCleanly];
            return;
        } else {
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            if (errno == EINTR) continue;
            break;
        }
    }
    [self consumeStdin];
}

- (NSEventModifierFlags)modsFromKitty:(int)m {
    int bits = MAX(0, m - 1);
    NSEventModifierFlags f = 0;
    if (bits & 1) f |= NSEventModifierFlagShift;
    if (bits & 2) f |= NSEventModifierFlagOption;
    if (bits & 4) f |= NSEventModifierFlagControl;
    if (bits & 8) f |= NSEventModifierFlagCommand;
    return f;
}

- (void)consumeStdin {
    const uint8_t *bytes = (const uint8_t *)self.stdinBuf.bytes;
    NSUInteger len = self.stdinBuf.length;
    NSUInteger i = 0;
    double pendingWheelDx = 0.0;
    double pendingWheelDy = 0.0;
    double pendingWheelX = self.lastMouseCssX;
    double pendingWheelY = self.lastMouseCssY;

    while (i < len && !self.exiting) {
        if (self.inPaste) {
            const char *endSeq = "\x1b[201~";
            void *found = memmem(bytes + i, len - i, endSeq, 6);
            if (!found) {
                NSUInteger safe = (len - i > 5) ? (len - i - 5) : 0;
                if (safe > 0) {
                    [self.pasteBuf appendBytes:bytes + i length:safe];
                    i += safe;
                }
                break;
            }
            NSUInteger endIdx = (NSUInteger)((const uint8_t *)found - bytes);
            if (endIdx > i) [self.pasteBuf appendBytes:bytes + i length:endIdx - i];
            NSString *pasted = [[NSString alloc] initWithData:self.pasteBuf encoding:NSUTF8StringEncoding];
            [self.pasteBuf setLength:0];
            self.inPaste = NO;
            i = endIdx + 6;
            if (pasted) [self insertPastedText:pasted];
            continue;
        }

        uint8_t ch = bytes[i];
        if (ch == 0x1b) {
            if (i + 1 >= len) {
                i++;
                [self dispatchKeyCodePoint:0x1b mods:0];
                continue;
            }
            uint8_t next = bytes[i + 1];
            if (next == ']') {
                NSUInteger j = i + 2;
                BOOL done = NO;
                while (j < len) {
                    if (bytes[j] == 0x07) { i = j + 1; done = YES; break; }
                    if (bytes[j] == 0x1b && j + 1 < len && bytes[j + 1] == '\\') { i = j + 2; done = YES; break; }
                    j++;
                }
                if (!done) break;
                continue;
            }
            if (next == '_') {
                NSUInteger j = i + 2;
                BOOL done = NO;
                while (j < len) {
                    if (bytes[j] == 0x1b && j + 1 < len && bytes[j + 1] == '\\') {
                        NSUInteger bodyLen = j - (i + 2);
                        if (bodyLen >= 1 && bytes[i + 2] == 'G') {
                            self.awaitingAck = NO;
                            self.ackJustCleared = YES;
                        }
                        i = j + 2;
                        done = YES;
                        break;
                    }
                    j++;
                }
                if (!done) break;
                continue;
            }
            if (next == '[') {
                NSUInteger j = i + 2;
                while (j < len && !(bytes[j] >= 0x40 && bytes[j] <= 0x7e)) j++;
                if (j >= len) break;
                uint8_t fin = bytes[j];
                NSString *params = [[NSString alloc] initWithBytes:bytes + i + 2 length:j - (i + 2) encoding:NSASCIIStringEncoding] ?: @"";
                i = j + 1;

                if ([params isEqualToString:@"200"] && fin == '~') {
                    self.inPaste = YES;
                    [self.pasteBuf setLength:0];
                    continue;
                }
                if ([params hasPrefix:@"<"] && (fin == 'M' || fin == 'm')) {
                    NSArray<NSString *> *parts = [[params substringFromIndex:1] componentsSeparatedByString:@";"];
                    if (parts.count == 3) {
                        int mbtn = parts[0].intValue;
                        int mpx = parts[1].intValue;
                        int mpy = parts[2].intValue;
                        int wb = mbtn & ~(4 | 8 | 16);
                        if (wb >= 64 && wb <= 67 && fin == 'M') {
                            double wdx = (wb == 66) ? -40.0 : (wb == 67 ? 40.0 : 0.0);
                            double wdy = (wb == 64) ? -40.0 : (wb == 65 ? 40.0 : 0.0);
                            if ((mbtn & 4) && wdy != 0.0 && wdx == 0.0) { wdx = wdy; wdy = 0.0; }
                            pendingWheelDx += wdx;
                            pendingWheelDy += wdy;
                            pendingWheelX = MAX(0.0, (double)(mpx - 1) / self.scale);
                            pendingWheelY = MAX(0.0, (double)(mpy - 1) / self.scale);
                        } else {
                            if (pendingWheelDx != 0.0 || pendingWheelDy != 0.0) {
                                [self queueWheelAtCssX:pendingWheelX cssY:pendingWheelY dx:pendingWheelDx dy:pendingWheelDy];
                                pendingWheelDx = 0.0;
                                pendingWheelDy = 0.0;
                            }
                            [self handleSGRMouseBtn:mbtn px:mpx py:mpy pressed:(fin == 'M')];
                        }
                    }
                    continue;
                }
                if (fin == 'u') {
                    NSArray<NSString *> *parts = [params componentsSeparatedByString:@";"];
                    NSArray<NSString *> *codeParts = [parts.firstObject componentsSeparatedByString:@":"];
                    uint32_t code = (uint32_t)[codeParts.firstObject intValue];
                    int m = (parts.count >= 2) ? [[[parts[1] componentsSeparatedByString:@":"] firstObject] intValue] : 1;
                    NSEventModifierFlags mods = [self modsFromKitty:m];
                    if ((mods & NSEventModifierFlagShift) && codeParts.count >= 2 && codeParts[1].intValue > 0) {
                        code = (uint32_t)codeParts[1].intValue;
                    } else if ((mods & NSEventModifierFlagShift) && code >= 'a' && code <= 'z') {
                        code = code - 'a' + 'A';
                    }
                    [self dispatchKeyCodePoint:code mods:mods];
                    continue;
                }
                NSEventModifierFlags mods = 0;
                NSArray<NSString *> *parts = [params componentsSeparatedByString:@";"];
                if (parts.count >= 2) mods = [self modsFromKitty:parts[1].intValue];
                if (fin == 'A') [self dispatchKeyCodePoint:57352 mods:mods];
                else if (fin == 'B') [self dispatchKeyCodePoint:57353 mods:mods];
                else if (fin == 'C') [self dispatchKeyCodePoint:57351 mods:mods];
                else if (fin == 'D') [self dispatchKeyCodePoint:57350 mods:mods];
                else if (fin == 'H') [self dispatchKeyCodePoint:57356 mods:mods];
                else if (fin == 'F') [self dispatchKeyCodePoint:57357 mods:mods];
                else if (fin == 'Z') [self dispatchKeyCodePoint:'\t' mods:NSEventModifierFlagShift];
                else if (fin == '~') {
                    int n = parts.firstObject.intValue;
                    if (n == 3) [self dispatchKeyCodePoint:57361 mods:mods];
                    else if (n == 5) [self dispatchKeyCodePoint:57354 mods:mods];
                    else if (n == 6) [self dispatchKeyCodePoint:57355 mods:mods];
                    else if (n == 27 && parts.count >= 3) {
                        [self dispatchKeyCodePoint:(uint32_t)parts[2].intValue mods:[self modsFromKitty:parts[1].intValue]];
                    }
                }
                continue;
            }
            i += 2;
            [self dispatchKeyCodePoint:next mods:NSEventModifierFlagOption];
            continue;
        }

        if (ch < 0x20 || ch == 0x7f) {
            i++;
            if (ch == '\r' || ch == '\n') [self dispatchKeyCodePoint:'\r' mods:0];
            else if (ch == '\t') [self dispatchKeyCodePoint:'\t' mods:0];
            else if (ch == 0x7f || ch == 0x08) [self dispatchKeyCodePoint:0x7f mods:0];
            else if (ch == 0x03 || ch == 0x11) [self quitCleanly];
            else [self dispatchKeyCodePoint:(uint32_t)('a' + ch - 1) mods:NSEventModifierFlagControl];
            continue;
        }

        NSUInteger clen = 1;
        if ((ch & 0xE0) == 0xC0) clen = 2;
        else if ((ch & 0xF0) == 0xE0) clen = 3;
        else if ((ch & 0xF8) == 0xF0) clen = 4;
        if (i + clen > len) break;
        NSString *s = [[NSString alloc] initWithBytes:bytes + i length:clen encoding:NSUTF8StringEncoding];
        i += clen;
        if (s.length > 0) {
            uint32_t cp = 0;
            [s getBytes:&cp maxLength:4 usedLength:NULL encoding:NSUTF32LittleEndianStringEncoding options:0 range:NSMakeRange(0, s.length) remainingRange:NULL];
            [self dispatchKeyCodePoint:cp mods:0];
        }
    }

    if (pendingWheelDx != 0.0 || pendingWheelDy != 0.0) {
        [self queueWheelAtCssX:pendingWheelX cssY:pendingWheelY dx:pendingWheelDx dy:pendingWheelDy];
    }

    if (i > 0) {
        [self.stdinBuf replaceBytesInRange:NSMakeRange(0, i) withBytes:NULL length:0];
    }
    [self flushPendingWork];
}

- (void)quitCleanly {
    if (self.exiting) return;
    self.exiting = YES;
    if (self.stdinSource) { dispatch_source_cancel(self.stdinSource); self.stdinSource = nil; }
    if (self.activityToken) {
        [[NSProcessInfo processInfo] endActivity:self.activityToken];
        self.activityToken = nil;
    }
    [self.webView stopLoading];
    [self.window close];
    self.webView = nil;
    self.window = nil;
    cleanup_resources();
    exit(0);
}

@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        atexit(cleanup_resources);
        if (argc < 2) {
            fprintf(stderr, "Usage: dev-lavagna-pane <url|file> [--title TITLE] [--no-osc7501] [--dump-png PATH]\n");
            return 2;
        }
        LavagnaPaneApp *app = [[LavagnaPaneApp alloc] init];
        app.targetURL = [NSString stringWithUTF8String:argv[1]];
        RexTheme theme = app.theme;
        for (int i = 2; i < argc; i++) {
            if (strcmp(argv[i], "--title") == 0 && i + 1 < argc) {
                app.statusTitle = [NSString stringWithUTF8String:argv[++i]];
            } else if (strcmp(argv[i], "--no-osc7501") == 0) {
                app.noOsc7501 = YES;
            } else if (strcmp(argv[i], "--dump-png") == 0 && i + 1 < argc) {
                app.dumpPngPath = [NSString stringWithUTF8String:argv[++i]];
            } else if (strcmp(argv[i], "--theme-bg") == 0 && i + 1 < argc) {
                PaneRGB c;
                if (parse_hex_color(argv[++i], &c)) {
                    theme.bg = c;
                    theme.seenMask |= (1U << 1);
                }
            } else if (strcmp(argv[i], "--theme-fg") == 0 && i + 1 < argc) {
                PaneRGB c;
                if (parse_hex_color(argv[++i], &c)) {
                    theme.fg = c;
                    theme.seenMask |= (1U << 0);
                }
            }
        }
        app.theme = theme;
        NSApplication *nsApp = [NSApplication sharedApplication];
        [nsApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        dispatch_async(dispatch_get_main_queue(), ^{ [app start]; });
        [nsApp run];
    }
    return 0;
}
