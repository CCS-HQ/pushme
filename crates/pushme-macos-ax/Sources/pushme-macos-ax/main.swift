import Foundation
import ApplicationServices
import CoreGraphics

private let readyMarker = "__PUSHME_AX_READY__"
private let resPrefix = "__PUSHME_AX_RES__"

func writeLine(_ text: String) {
  if let data = (text + "\n").data(using: .utf8) {
    FileHandle.standardOutput.write(data)
  }
}

func sendResult(id: Int, result: Any) {
  let payload: [String: Any] = ["id": id, "ok": true, "result": result]
  if let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
     let json = String(data: data, encoding: .utf8) {
    writeLine(resPrefix + json)
  }
}

func sendError(id: Int, message: String) {
  let payload: [String: Any] = ["id": id, "ok": false, "error": message]
  if let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
     let json = String(data: data, encoding: .utf8) {
    writeLine(resPrefix + json)
  }
}

func ensureTrusted() throws {
  if !AXIsProcessTrusted() {
    throw NSError(
      domain: "PushMeMacosAX",
      code: 403,
      userInfo: [
        NSLocalizedDescriptionKey:
          "macOS Accessibility permission not granted (AXIsProcessTrusted=false). Enable your terminal/IDE/Node host in System Settings -> Privacy & Security -> Accessibility."
      ]
    )
  }
}

func axStringAttr(_ el: AXUIElement, _ attr: String) -> String? {
  var value: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(el, attr as CFString, &value)
  guard err == .success, let v = value else { return nil }
  if let s = v as? String { return s }
  if let n = v as? NSNumber { return n.stringValue }
  return nil
}

func axBoolAttr(_ el: AXUIElement, _ attr: String) -> Bool? {
  var value: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(el, attr as CFString, &value)
  guard err == .success, let n = value as? NSNumber else { return nil }
  return n.boolValue
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
  var value: CFTypeRef?
  let err = AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &value)
  guard err == .success, let arr = value as? [AXUIElement] else { return [] }
  return arr
}

func axActions(_ el: AXUIElement) -> [String] {
  var names: CFArray?
  let err = AXUIElementCopyActionNames(el, &names)
  guard err == .success, let list = names as? [String] else { return [] }
  return list
}

func axBBox(_ el: AXUIElement) -> [String: Int] {
  var posVal: CFTypeRef?
  var sizeVal: CFTypeRef?
  var point = CGPoint.zero
  var size = CGSize.zero
  if AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posVal) == .success,
     let pv = posVal {
    AXValueGetValue(pv as! AXValue, .cgPoint, &point)
  }
  if AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeVal) == .success,
     let sv = sizeVal {
    AXValueGetValue(sv as! AXValue, .cgSize, &size)
  }
  return [
    "x": Int(round(point.x)),
    "y": Int(round(point.y)),
    "width": Int(round(size.width)),
    "height": Int(round(size.height)),
  ]
}

func listWindows(_ args: [String: Any]) -> [[String: Any]] {
  let pidFilter = args["pid"] as? Int
  let titleFilter = (args["titleIncludes"] as? String)?.lowercased()
  let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
  guard let infoList = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
    return []
  }
  var out: [[String: Any]] = []
  for w in infoList {
    let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
    if layer != 0 { continue }
    let pid = (w[kCGWindowOwnerPID as String] as? Int) ?? 0
    let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
    let title = (w[kCGWindowName as String] as? String) ?? owner
    let num = (w[kCGWindowNumber as String] as? Int) ?? 0
    if let pf = pidFilter, pid != pf { continue }
    if let tf = titleFilter, !title.lowercased().contains(tf), !owner.lowercased().contains(tf) {
      continue
    }
    let bounds = (w[kCGWindowBounds as String] as? [String: Any]) ?? [:]
    let x = Int(round((bounds["X"] as? Double) ?? 0))
    let y = Int(round((bounds["Y"] as? Double) ?? 0))
    let width = Int(round((bounds["Width"] as? Double) ?? 0))
    let height = Int(round((bounds["Height"] as? Double) ?? 0))
    if width <= 1 || height <= 1 { continue }
    out.append([
      "handle": String(format: "ax-%d-%d", pid, num),
      "pid": pid,
      "title": title,
      "className": owner,
      "controlType": "AXWindow",
      "bbox": ["x": x, "y": y, "width": width, "height": height],
    ])
  }
  return out
}

func resolveWindowElement(_ args: [String: Any]) throws -> (AXUIElement, [String: Any]) {
  try ensureTrusted()
  let wins = listWindows(args)
  let handleFilter = args["handle"] as? String
  let chosen = handleFilter != nil ? wins.first(where: { ($0["handle"] as? String) == handleFilter }) : wins.first
  guard let winInfo = chosen, let pid = winInfo["pid"] as? Int else {
    throw NSError(domain: "PushMeMacosAX", code: 404, userInfo: [NSLocalizedDescriptionKey: "No matching macOS window found."])
  }
  let appEl = AXUIElementCreateApplication(pid_t(pid))
  var winListVal: CFTypeRef?
  _ = AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winListVal)
  let axWins = (winListVal as? [AXUIElement]) ?? []
  let titleTarget = (winInfo["title"] as? String) ?? ""
  let axWin = axWins.first(where: { axStringAttr($0, kAXTitleAttribute as String) == titleTarget }) ?? axWins.first ?? appEl
  return (axWin, winInfo)
}

func inspectWindow(_ args: [String: Any]) throws -> [String: Any] {
  let (rootWin, winInfo) = try resolveWindowElement(args)
  let maxEl = (args["maxElements"] as? Int) ?? 150
  let maxDepth = (args["maxDepth"] as? Int) ?? 8
  var collected: [[String: Any]] = []

  func walk(_ el: AXUIElement, _ depth: Int) {
    if collected.count >= maxEl || depth > maxDepth { return }
    let role = axStringAttr(el, kAXRoleAttribute as String) ?? "AXUnknown"
    let title = axStringAttr(el, kAXTitleAttribute as String)
      ?? axStringAttr(el, kAXDescriptionAttribute as String)
      ?? axStringAttr(el, kAXPlaceholderValueAttribute as String)
      ?? ""
    let identifier = axStringAttr(el, kAXIdentifierAttribute as String) ?? ""
    let val = axStringAttr(el, kAXValueAttribute as String)
    let enabled = axBoolAttr(el, kAXEnabledAttribute as String) ?? true
    let focused = axBoolAttr(el, kAXFocusedAttribute as String) ?? false
    let actions = axActions(el)
    let bbox = axBBox(el)

    let keep = depth > 0 && ((bbox["width"] ?? 0) > 0) && ((bbox["height"] ?? 0) > 0) && (!actions.isEmpty || !title.isEmpty)
    if keep {
      let ref = "@os\(collected.count + 1)"
      var rec: [String: Any] = [
        "ref": ref,
        "controlType": role,
        "name": title,
        "automationId": identifier,
        "enabled": enabled,
        "offscreen": false,
        "patterns": actions,
        "bbox": bbox,
        "depth": depth,
      ]
      if let val = val { rec["value"] = val }
      if focused { rec["focused"] = true }
      if role == "AXCheckBox" || role == "AXRadioButton", let val = val {
        rec["checked"] = (val == "1" || val.lowercased() == "true")
      }
      collected.append(rec)
    }

    for child in axChildren(el) {
      if collected.count >= maxEl { break }
      walk(child, depth + 1)
    }
  }

  walk(rootWin, 0)
  return ["window": winInfo, "elements": collected]
}

func findTargetControl(_ root: AXUIElement, _ args: [String: Any]) -> AXUIElement? {
  let idFilter = args["automationId"] as? String
  let nameFilter = (args["name"] as? String)?.lowercased()
  let roleFilter = (args["controlType"] as? String)?.lowercased()
  let targetIndex = (args["index"] as? Int) ?? 0
  var matches: [AXUIElement] = []

  func walk(_ el: AXUIElement, _ depth: Int) {
    if depth > 10 { return }
    let role = (axStringAttr(el, kAXRoleAttribute as String) ?? "").lowercased()
    let title = (axStringAttr(el, kAXTitleAttribute as String)
      ?? axStringAttr(el, kAXDescriptionAttribute as String)
      ?? "").lowercased()
    let ident = axStringAttr(el, kAXIdentifierAttribute as String) ?? ""

    var ok = true
    if let idf = idFilter, !idf.isEmpty, ident != idf { ok = false }
    if let nf = nameFilter, !nf.isEmpty, title != nf && !title.contains(nf) { ok = false }
    if let rf = roleFilter, !rf.isEmpty, role != rf { ok = false }
    if ok && (idFilter != nil || nameFilter != nil || roleFilter != nil) && depth > 0 {
      matches.append(el)
    }
    for child in axChildren(el) {
      walk(child, depth + 1)
    }
  }

  walk(root, 0)
  if targetIndex < matches.count { return matches[targetIndex] }
  return matches.first
}

func actControl(_ args: [String: Any]) throws -> [String: Any] {
  let (rootWin, _) = try resolveWindowElement(args)
  let action = (args["action"] as? String) ?? "press"
  let target = findTargetControl(rootWin, args) ?? rootWin
  let matchedRole = axStringAttr(target, kAXRoleAttribute as String) ?? "AXElement"
  let matchedTitle = axStringAttr(target, kAXTitleAttribute as String) ?? ""

  switch action {
  case "press", "click", "invoke", "toggle", "check", "uncheck", "select":
    let err = AXUIElementPerformAction(target, kAXPressAction as CFString)
    if err != .success {
      throw NSError(domain: "PushMeMacosAX", code: Int(err.rawValue), userInfo: [NSLocalizedDescriptionKey: "AXPress failed (code=\(err.rawValue))"])
    }
    return ["ok": true, "matched": "\(matchedRole) \"\(matchedTitle)\"", "detail": "Performed AXPress (focus-free)"]
  case "set_value", "clear":
    let val = action == "clear" ? "" : ((args["value"] as? String) ?? "")
    let err = AXUIElementSetAttributeValue(target, kAXValueAttribute as CFString, val as CFTypeRef)
    if err != .success {
      throw NSError(domain: "PushMeMacosAX", code: Int(err.rawValue), userInfo: [NSLocalizedDescriptionKey: "Set kAXValueAttribute failed (code=\(err.rawValue))"])
    }
    return ["ok": true, "matched": "\(matchedRole) \"\(matchedTitle)\"", "detail": "Updated AXValue (focus-free)"]
  default:
    throw NSError(domain: "PushMeMacosAX", code: 400, userInfo: [NSLocalizedDescriptionKey: "Unsupported macOS AX action: \(action)"])
  }
}

writeLine(readyMarker)

while let line = readLine(strippingNewline: true) {
  let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
  if trimmed.isEmpty { continue }
  var reqId = 0
  do {
    guard let data = trimmed.data(using: .utf8),
          let req = try JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
      sendError(id: 0, message: "Invalid JSON request")
      continue
    }
    reqId = (req["id"] as? Int) ?? 0
    let op = (req["op"] as? String) ?? ""
    let args = (req["args"] as? [String: Any]) ?? [:]
    switch op {
    case "check_trust":
      sendResult(id: reqId, result: ["trusted": AXIsProcessTrusted()])
    case "list":
      sendResult(id: reqId, result: ["items": listWindows(args)])
    case "inspect":
      sendResult(id: reqId, result: try inspectWindow(args))
    case "act":
      sendResult(id: reqId, result: try actControl(args))
    default:
      sendError(id: reqId, message: "Unknown op: \(op)")
    }
  } catch {
    sendError(id: reqId, message: error.localizedDescription)
  }
}
