import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildEnrichedEnv } from '../config.js';

const execFileAsync = promisify(execFile);

const SWIFT_HELPER_SOURCE = String.raw`
import Foundation
import CoreGraphics
import ApplicationServices
import AppKit

func printJson(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let str = String(data: data, encoding: .utf8) {
        print(str)
    }
}

func screenMetrics() -> (width: Int, height: Int, scale: Double) {
    if let screen = NSScreen.main {
        return (Int(screen.frame.width), Int(screen.frame.height), Double(screen.backingScaleFactor))
    }
    let bounds = CGDisplayBounds(CGMainDisplayID())
    return (Int(bounds.width), Int(bounds.height), 1.0)
}

func frontmostAppName() -> String {
    return NSWorkspace.shared.frontmostApplication?.localizedName ?? "Unknown"
}

func postMouseClick(x: Double, y: Double, button: String, clickCount: Int64) {
    let pt = CGPoint(x: x, y: y)
    let isRight = button == "right"
    let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
    let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
    let mouseButton: CGMouseButton = isRight ? .right : .left

    if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        move.post(tap: .cghidEventTap)
    }
    usleep(20_000)

    for i in 1...clickCount {
        if let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: pt, mouseButton: mouseButton) {
            down.setIntegerValueField(.mouseEventClickState, value: i)
            down.post(tap: .cghidEventTap)
        }
        usleep(18_000)
        if let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: pt, mouseButton: mouseButton) {
            up.setIntegerValueField(.mouseEventClickState, value: i)
            up.post(tap: .cghidEventTap)
        }
        usleep(25_000)
    }
}

func keyCodeFor(_ name: String) -> CGKeyCode? {
    switch name.lowercased() {
    case "a": return 0
    case "s": return 1
    case "d": return 2
    case "f": return 3
    case "h": return 4
    case "g": return 5
    case "z": return 6
    case "x": return 7
    case "c": return 8
    case "v": return 9
    case "b": return 11
    case "q": return 12
    case "w": return 13
    case "e": return 14
    case "r": return 15
    case "y": return 16
    case "t": return 17
    case "1": return 18
    case "2": return 19
    case "3": return 20
    case "4": return 21
    case "6": return 22
    case "5": return 23
    case "=": return 24
    case "9": return 25
    case "7": return 26
    case "-": return 27
    case "8": return 28
    case "0": return 29
    case "]": return 30
    case "o": return 31
    case "u": return 32
    case "[": return 33
    case "i": return 34
    case "p": return 35
    case "return", "enter": return 36
    case "l": return 37
    case "j": return 38
    case "k": return 40
    case "n": return 45
    case "m": return 46
    case "tab": return 48
    case "space": return 49
    case "backspace", "delete": return 51
    case "escape", "esc": return 53
    case "left": return 123
    case "right": return 124
    case "down": return 125
    case "up": return 126
    case "home": return 115
    case "end": return 119
    case "pageup": return 116
    case "pagedown": return 121
    default: return nil
    }
}

func postTypeUnicode(_ text: String) {
    for scalar in text.utf16 {
        var char = scalar
        if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true) {
            down.keyboardSetUnicodeString(stringLength: 1, unicodeString: &char)
            down.post(tap: .cghidEventTap)
        }
        if let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
            up.keyboardSetUnicodeString(stringLength: 1, unicodeString: &char)
            up.post(tap: .cghidEventTap)
        }
        usleep(4_000)
    }
}

let args = CommandLine.arguments
let cmd = args.count > 1 ? args[1] : "status"
let metrics = screenMetrics()
let trusted = AXIsProcessTrusted()

switch cmd {
case "status":
    printJson([
        "ok": true,
        "platform": "darwin",
        "accessibilityTrusted": trusted,
        "screenWidth": metrics.width,
        "screenHeight": metrics.height,
        "scaleFactor": metrics.scale,
        "frontmostApp": frontmostAppName()
    ])
case "move":
    guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else {
        printJson(["ok": false, "error": "Usage: move <x> <y>"]); exit(1)
    }
    let pt = CGPoint(x: x, y: y)
    if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        move.post(tap: .cghidEventTap)
    }
    printJson(["ok": true, "action": "move", "x": x, "y": y, "accessibilityTrusted": trusted])
case "click":
    guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else {
        printJson(["ok": false, "error": "Usage: click <x> <y> [left|right|double]"]); exit(1)
    }
    let mode = args.count >= 5 ? args[4] : "left"
    if mode == "double" {
        postMouseClick(x: x, y: y, button: "left", clickCount: 2)
    } else {
        postMouseClick(x: x, y: y, button: mode, clickCount: 1)
    }
    printJson(["ok": true, "action": "click", "mode": mode, "x": x, "y": y, "accessibilityTrusted": trusted])
case "scroll":
    guard args.count >= 6,
          let x = Double(args[2]), let y = Double(args[3]),
          let dx = Int32(args[4]), let dy = Int32(args[5]) else {
        printJson(["ok": false, "error": "Usage: scroll <x> <y> <dx> <dy>"]); exit(1)
    }
    let pt = CGPoint(x: x, y: y)
    if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        move.post(tap: .cghidEventTap)
    }
    usleep(15_000)
    if let scroll = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) {
        scroll.post(tap: .cghidEventTap)
    }
    printJson(["ok": true, "action": "scroll", "x": x, "y": y, "dx": dx, "dy": dy, "accessibilityTrusted": trusted])
case "type":
    guard args.count >= 3,
          let rawData = Data(base64Encoded: args[2]),
          let text = String(data: rawData, encoding: .utf8) else {
        printJson(["ok": false, "error": "Usage: type <base64-utf8>"]); exit(1)
    }
    postTypeUnicode(text)
    printJson(["ok": true, "action": "type", "length": text.count, "accessibilityTrusted": trusted])
case "key":
    guard args.count >= 3 else {
        printJson(["ok": false, "error": "Usage: key <combo>"]); exit(1)
    }
    let parts = args[2].split(separator: "+").map { String($0).trimmingCharacters(in: .whitespaces).lowercased() }
    var flags = CGEventFlags()
    var mainKey: String = ""
    for p in parts {
        switch p {
        case "cmd", "command", "meta": flags.insert(.maskCommand)
        case "ctrl", "control": flags.insert(.maskControl)
        case "alt", "option", "opt": flags.insert(.maskAlternate)
        case "shift": flags.insert(.maskShift)
        default: mainKey = p
        }
    }
    guard let code = keyCodeFor(mainKey) else {
        printJson(["ok": false, "error": "Unsupported key: \(mainKey)"]); exit(1)
    }
    if let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true) {
        down.flags = flags
        down.post(tap: .cghidEventTap)
    }
    usleep(15_000)
    if let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) {
        up.flags = flags
        up.post(tap: .cghidEventTap)
    }
    printJson(["ok": true, "action": "key", "combo": args[2], "accessibilityTrusted": trusted])
default:
    printJson(["ok": false, "error": "Unknown command: \(cmd)"])
    exit(1)
}
`;

const HELPER_HASH = createHash('sha256').update(SWIFT_HELPER_SOURCE).digest('hex').slice(0, 12);

export function isComputerUseEnabled(): boolean {
  return process.env.COVE_COMPUTER_USE !== '0';
}

export async function ensureDesktopHelper(dataDir: string): Promise<string> {
  if (process.platform !== 'darwin') {
    throw new Error('原生桌面 Computer Use 目前仅支持 macOS (darwin)');
  }
  const binDir = path.join(dataDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const helperPath = path.join(binDir, `cove-desktop-helper-${HELPER_HASH}`);
  if (fs.existsSync(helperPath)) {
    return helperPath;
  }

  const srcPath = path.join(binDir, `cove-desktop-helper-${HELPER_HASH}.swift`);
  fs.writeFileSync(srcPath, SWIFT_HELPER_SOURCE, 'utf8');
  await execFileAsync(
    'swiftc',
    ['-O', srcPath, '-o', helperPath, '-framework', 'AppKit', '-framework', 'ApplicationServices'],
    { env: buildEnrichedEnv(), timeout: 60_000 }
  );
  try {
    fs.unlinkSync(srcPath);
  } catch {
    // ignore cleanup error
  }
  return helperPath;
}

export async function runDesktopHelper(
  dataDir: string,
  args: string[]
): Promise<Record<string, unknown>> {
  const helper = await ensureDesktopHelper(dataDir);
  const { stdout } = await execFileAsync(helper, args, {
    env: buildEnrichedEnv(),
    timeout: 15_000,
  });
  const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
  if (parsed.accessibilityTrusted === false && args[0] !== 'status') {
    return {
      ...parsed,
      ok: false,
      error:
        'macOS 尚未授予「辅助功能」权限，无法向桌面发送点击/键盘事件。请在「系统设置 → 隐私与安全性 → 辅助功能」中勾选当前终端或 CoveStack 后重试。',
    };
  }
  return parsed;
}

export async function takeDesktopScreenshot(
  dataDir: string,
  options?: { region?: { x: number; y: number; width: number; height: number } }
): Promise<Record<string, unknown>> {
  if (process.platform !== 'darwin') {
    throw new Error('原生桌面截屏目前仅支持 macOS (darwin)');
  }
  const dir = path.join(dataDir, 'screenshots');
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `screen-${Date.now()}-${randomUUID().slice(0, 6)}.png`;
  const filePath = path.join(dir, fileName);

  const scArgs = ['-x'];
  if (options?.region) {
    const r = options.region;
    scArgs.push('-R', `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`);
  }
  scArgs.push(filePath);

  await execFileAsync('screencapture', scArgs, {
    env: buildEnrichedEnv(),
    timeout: 15_000,
  });

  if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
    return {
      ok: false,
      error:
        '截屏失败：请在「系统设置 → 隐私与安全性 → 屏幕与系统音频录制」中授予当前终端或 CoveStack 权限。',
    };
  }

  let status: Record<string, unknown> = {};
  try {
    status = await runDesktopHelper(dataDir, ['status']);
  } catch {
    // non-fatal
  }

  // Keep Retina screenshots within LLM inline image size limits (~5MB base64)
  // while preserving 1:1 logical coordinate fidelity.
  if (fs.statSync(filePath).size > 2_500_000) {
    const targetWidth = options?.region
      ? Math.round(options.region.width)
      : typeof status.screenWidth === 'number' && status.screenWidth > 0
        ? Math.round(status.screenWidth)
        : 1600;
    try {
      await execFileAsync('sips', ['--resampleWidth', String(targetWidth), filePath], {
        env: buildEnrichedEnv(),
        timeout: 10_000,
      });
    } catch {
      // non-fatal: keep original PNG
    }
  }

  return {
    ok: true,
    fileName,
    filePath,
    url: `/api/screenshots/${encodeURIComponent(fileName)}`,
    screenWidth: status.screenWidth ?? null,
    screenHeight: status.screenHeight ?? null,
    scaleFactor: status.scaleFactor ?? null,
    frontmostApp: status.frontmostApp ?? null,
    accessibilityTrusted: status.accessibilityTrusted ?? null,
    hint: '已随 MCP 工具结果内联返回 PNG 图像（也可通过 filePath 读取）；桌面点击坐标请使用逻辑像素 (0..screenWidth, 0..screenHeight)。',
  };
}

export async function openDesktopApp(appName: string): Promise<Record<string, unknown>> {
  if (process.platform !== 'darwin') {
    throw new Error('open_app 目前仅支持 macOS (darwin)');
  }
  await execFileAsync('open', ['-a', appName.trim()], {
    env: buildEnrichedEnv(),
    timeout: 10_000,
  });
  return { ok: true, action: 'open_app', appName: appName.trim() };
}
