// Fixed program for both local and SSH sessions. Only JSON actions travel on stdin.
export const desktop = String.raw`
import AppKit
import ScreenCaptureKit

func reply(_ message: String) {
    print(message)
    fflush(stdout)
}
func stop(_ reason: String) -> Never {
    reply(reason)
    exit(1)
}

let lock = open(NSTemporaryDirectory() + "everyplace-desktop.lock", O_CREAT | O_NOFOLLOW | O_RDWR, 0o600)
guard lock >= 0, flock(lock, LOCK_EX | LOCK_NB) == 0 else { stop("busy") }
alarm(45)
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.activate(ignoringOtherApps: true)
let alert = NSAlert()
alert.messageText = "Allow Everyplace to view and control this Mac for five minutes?"
alert.informativeText = "The connected agent can see your main screen, click and type in any app. Allow only if you just requested computer use."
alert.addButton(withTitle: "Deny")
alert.addButton(withTitle: "Allow")
guard alert.runModal() == .alertSecondButtonReturn else { stop("denied") }
guard CGPreflightScreenCaptureAccess(), AXIsProcessTrusted() else { stop("permissions") }
alarm(300)

struct Action: Decodable {
    let action: String
    let x, y: Int?
    let text, key: String?
}
let display = CGMainDisplayID()
let bounds = CGDisplayBounds(display)
let scale = min(1, 1440 / bounds.width)
let width = Int(bounds.width * scale)
let height = Int(bounds.height * scale)
let keys: [String: CGKeyCode] = ["enter": 36, "tab": 48, "escape": 53, "backspace": 51,
                                "left": 123, "right": 124, "down": 125, "up": 126]
while let line = readLine() {
    guard display == CGMainDisplayID(), bounds == CGDisplayBounds(display),
          let input = try? JSONDecoder().decode(Action.self, from: Data(line.utf8)) else { stop("invalid") }
    switch input.action {
    case "screenshot":
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let screen = content.displays.first(where: { $0.displayID == display }) else { stop("display") }
        let filter = SCContentFilter(display: screen, excludingWindows: [])
        let config = SCStreamConfiguration()
        config.width = width
        config.height = height
        let image: CGImage = await withCheckedContinuation { continuation in
            SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, _ in
                guard let image else { stop("capture") }
                continuation.resume(returning: image)
            }
        }
        guard let jpeg = NSBitmapImageRep(cgImage: image).representation(using: .jpeg, properties: [.compressionFactor: 0.8]),
              jpeg.count <= 3000000 else { stop("capture") }
        reply(jpeg.base64EncodedString())
        continue
    case "click":
        guard let x = input.x, let y = input.y, (0..<width).contains(x), (0..<height).contains(y) else { stop("invalid") }
        let point = CGPoint(x: CGFloat(x) * bounds.width / CGFloat(width), y: CGFloat(y) * bounds.height / CGFloat(height))
        for kind in [CGEventType.leftMouseDown, .leftMouseUp] {
            CGEvent(mouseEventSource: nil, mouseType: kind, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
        }
    case "key", "type":
        guard let code = input.action == "type" ? 0 : keys[input.key ?? ""] else { stop("invalid") }
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { stop("invalid") }
            if let text = input.text {
                let units = Array(text.utf16)
                event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
            }
            event.post(tap: .cghidEventTap)
        }
    default: stop("invalid")
    }
    reply("ok")
}
`
