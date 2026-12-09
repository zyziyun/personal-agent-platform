import UIKit
import WebKit
import SafariServices
import AuthenticationServices
import UserNotifications
import ObjectiveC
import Photos

// This bridge grants one operation to the main console frame, not Tauri IPC.
private final class DeviceBrowserHandler: NSObject, WKScriptMessageHandler, ASWebAuthenticationPresentationContextProviding {
    weak var webView: WKWebView?
    private var authSession: ASWebAuthenticationSession?
    init(_ webView: WKWebView) { self.webView = webView }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == "https",
              origin.host == "agent.personalagent.example", origin.port == 443 || origin.port == 0,
              let address = message.body as? String, let url = URL(string: address),
              ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.host != nil,
              var presenter = webView?.window?.rootViewController else { return }
        while let next = presenter.presentedViewController { presenter = next }
        if url.scheme == "https", url.host == "agent.personalagent.example", url.path == "/api/auth/google/authorize" {
            // AuthenticationServices uses the system's authentication browser and returns
            // the one-use callback to this app, rather than signing in inside WKWebView.
            authSession = ASWebAuthenticationSession(url: url, callbackURLScheme: "personalagent") { [weak self] callback, _ in
                DispatchQueue.main.async {
                    guard let self, let webView = self.webView,
                          webView.url?.host == "agent.personalagent.example", webView.url?.scheme == "https" else { return }
                    let ticket = callback.flatMap { url -> String? in
                        guard url.scheme == "personalagent", url.host == "auth", url.path.isEmpty,
                              let value = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "ticket" })?.value,
                              value.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil else { return nil }
                        return value
                    }
                    let detail = ticket.map { ["ticket": $0] } ?? ["error": "failed"]
                    guard let data = try? JSONSerialization.data(withJSONObject: detail), let json = String(data: data, encoding: .utf8) else { return }
                    webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('pa-google-return',{detail:\(json)}));")
                    self.authSession = nil
                }
            }
            authSession?.presentationContextProvider = self
            authSession?.start()
            return
        }
        // SafariServices supplies real browser navigation and system safe areas.
        let browser = SFSafariViewController(url: url)
        browser.modalPresentationStyle = .pageSheet
        if #available(iOS 16.0, *), let sheet = browser.sheetPresentationController {
            sheet.detents = [.custom(identifier: .init("nineTenths")) { context in context.maximumDetentValue * 0.9 }]
            sheet.prefersGrabberVisible = true
            sheet.preferredCornerRadius = 20
        }
        presenter.present(browser, animated: true)
    }
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        webView?.window ?? ASPresentationAnchor()
    }
}

// Sign in with Apple through the system sheet (App Store rule 4.8). The console sends the
// server's nonce; the identity token Apple signs goes back to the page, which hands it to
// the server to check. Only the console's own main frame may ask.
private final class AppleSignInHandler: NSObject, WKScriptMessageHandler, ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding {
    weak var webView: WKWebView?
    private var controller: ASAuthorizationController?
    init(_ webView: WKWebView) { self.webView = webView }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == "https",
              origin.host == "agent.personalagent.example", origin.port == 443 || origin.port == 0,
              let nonce = message.body as? String,
              nonce.range(of: "^[A-Za-z0-9_-]{16,128}$", options: .regularExpression) != nil else { return }
        let request = ASAuthorizationAppleIDProvider().createRequest()
        request.requestedScopes = [.email]
        request.nonce = nonce
        let authorization = ASAuthorizationController(authorizationRequests: [request])
        authorization.delegate = self
        authorization.presentationContextProvider = self
        self.controller = authorization
        authorization.performRequests()
    }
    func authorizationController(controller: ASAuthorizationController, didCompleteWithAuthorization authorization: ASAuthorization) {
        guard let credential = authorization.credential as? ASAuthorizationAppleIDCredential,
              let data = credential.identityToken, let token = String(data: data, encoding: .utf8) else { reply(["error": "failed"]); return }
        reply(["identityToken": token])
    }
    func authorizationController(controller: ASAuthorizationController, didCompleteWithError error: Error) {
        reply(["error": (error as? ASAuthorizationError)?.code == .canceled ? "canceled" : "failed"])
    }
    func presentationAnchor(for controller: ASAuthorizationController) -> ASPresentationAnchor {
        webView?.window ?? ASPresentationAnchor()
    }
    private func reply(_ detail: [String: String]) {
        DispatchQueue.main.async {
            self.controller = nil
            guard let webView = self.webView, webView.url?.host == "agent.personalagent.example", webView.url?.scheme == "https",
                  let data = try? JSONSerialization.data(withJSONObject: detail), let json = String(data: data, encoding: .utf8) else { return }
            webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('pa-apple-return',{detail:\(json)}));")
        }
    }
}

// A marker, not an operation: the console sees it and saves files through the share sheet,
// because this shell declares the Photos permission behind its "Save Image" (Info.plist).
// WKWebView ignores download links, and an older shell would be closed by iOS on that tap.
private final class SaveFilesMarker: NSObject, WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {}
}

// An image or video goes straight into Photos, from the bytes the console already has, with no share
// sheet. The console sends JSON strings: "begin" (name, mime; this is where iOS asks once to add to
// Photos), the file in base64 "chunk"s (a long video is never one huge message), then "finish" or
// "cancel"; "settings" opens this app's page in Settings, where a refusal is undone. Every answer is a
// JSON string: {"id"} for "begin", {"error": "denied" | …} when something failed, {} otherwise.
//
// Any other file goes to Files: "begin" with "to": "files" (any type, no permission), and "finish" opens
// the system's full-screen "save to Files" picker; its answer waits for the picker, {"error": "cancelled"}
// when it is closed without saving. The share sheet this replaces is a small panel on iOS 26 that a large
// system text size crops past use. The `paSaveToFiles` marker tells the console this shell can.
private final class SaveMediaHandler: NSObject, WKScriptMessageHandlerWithReply, UIDocumentPickerDelegate {
    private static let types: [String: (ext: String, kind: PHAssetResourceType)] = [
        "image/png": ("png", .photo), "image/jpeg": ("jpg", .photo), "image/gif": ("gif", .photo),
        "image/webp": ("webp", .photo), "image/heic": ("heic", .photo),
        "video/mp4": ("mp4", .video), "video/quicktime": ("mov", .video), "video/x-m4v": ("m4v", .video),
    ]
    private struct Transfer { let file: URL; let handle: FileHandle; let kind: PHAssetResourceType?; let name: String }
    private var transfers: [String: Transfer] = [:]
    /** The picker on screen, with the answer it owes and the folder its copy came from. */
    private var exporting: (picker: UIDocumentPickerViewController, reply: ([String: String]) -> Void, folder: URL)?

    override init() {
        super.init()
        // What is left of a transfer the app was closed in the middle of.
        let temp = FileManager.default.temporaryDirectory
        for file in (try? FileManager.default.contentsOfDirectory(at: temp, includingPropertiesForKeys: nil)) ?? []
        where file.lastPathComponent.hasPrefix("pa-save-") {
            try? FileManager.default.removeItem(at: file)
        }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        let reply = { (detail: [String: String]) in
            let data = try? JSONSerialization.data(withJSONObject: detail)
            replyHandler(data.flatMap { String(data: $0, encoding: .utf8) } ?? "{}", nil)
        }
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == "https",
              origin.host == "agent.personalagent.example", origin.port == 443 || origin.port == 0,
              let text = message.body as? String,
              let body = (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any],
              let type = body["type"] as? String else { reply(["error": "refused"]); return }
        let id = body["id"] as? String ?? ""
        switch type {
        case "begin" where body["to"] as? String == "files":
            let given = ((body["name"] as? String) ?? "").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: ":", with: "_")
            let name = given.isEmpty || given.hasPrefix(".") ? "file" : String(given.prefix(200))
            let id = UUID().uuidString
            // A folder of its own, so the copy in Files keeps the file's own name.
            let folder = FileManager.default.temporaryDirectory.appendingPathComponent("pa-save-\(id)")
            let file = folder.appendingPathComponent(name)
            guard (try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)) != nil,
                  FileManager.default.createFile(atPath: file.path, contents: nil),
                  let handle = try? FileHandle(forWritingTo: file) else { reply(["error": "failed"]); return }
            transfers[id] = Transfer(file: file, handle: handle, kind: nil, name: name)
            reply(["id": id])
        case "begin":
            guard let mime = body["mime"] as? String, let entry = Self.types[mime] else { reply(["error": "type"]); return }
            let name = String(((body["name"] as? String) ?? "").replacingOccurrences(of: "/", with: "_").prefix(200))
            PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
                DispatchQueue.main.async {
                    guard status == .authorized || status == .limited else { reply(["error": "denied"]); return }
                    let id = UUID().uuidString
                    let file = FileManager.default.temporaryDirectory.appendingPathComponent("pa-save-\(id).\(entry.ext)")
                    guard FileManager.default.createFile(atPath: file.path, contents: nil),
                          let handle = try? FileHandle(forWritingTo: file) else { reply(["error": "failed"]); return }
                    self.transfers[id] = Transfer(file: file, handle: handle, kind: entry.kind, name: name)
                    reply(["id": id])
                }
            }
        case "chunk":
            guard let transfer = transfers[id], let data = (body["data"] as? String).flatMap({ Data(base64Encoded: $0) }) else {
                drop(id)
                reply(["error": "failed"])
                return
            }
            do {
                try transfer.handle.write(contentsOf: data)
                reply([:])
            } catch {
                drop(id)
                reply(["error": "failed"])
            }
        case "finish":
            guard let transfer = transfers.removeValue(forKey: id) else { reply(["error": "failed"]); return }
            try? transfer.handle.close()
            guard let kind = transfer.kind else {
                let folder = transfer.file.deletingLastPathComponent()
                guard exporting == nil, var presenter = message.webView?.window?.rootViewController else {
                    try? FileManager.default.removeItem(at: folder)
                    reply(["error": "failed"])
                    return
                }
                while let next = presenter.presentedViewController { presenter = next }
                let picker = UIDocumentPickerViewController(forExporting: [transfer.file], asCopy: true)
                picker.delegate = self
                exporting = (picker, reply, folder)
                presenter.present(picker, animated: true)
                return
            }
            PHPhotoLibrary.shared().performChanges({
                let options = PHAssetResourceCreationOptions()
                if !transfer.name.isEmpty { options.originalFilename = transfer.name }
                PHAssetCreationRequest.forAsset().addResource(with: kind, fileURL: transfer.file, options: options)
            }) { ok, _ in
                DispatchQueue.main.async {
                    try? FileManager.default.removeItem(at: transfer.file)
                    reply(ok ? [:] : ["error": "failed"])
                }
            }
        case "cancel":
            drop(id)
            reply([:])
        case "settings":
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
            reply([:])
        default: reply(["error": "unknown"])
        }
    }

    private func drop(_ id: String) {
        guard let transfer = transfers.removeValue(forKey: id) else { return }
        try? transfer.handle.close()
        try? FileManager.default.removeItem(at: transfer.kind == nil ? transfer.file.deletingLastPathComponent() : transfer.file)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { exported(controller, saved: true) }
    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { exported(controller, saved: false) }

    private func exported(_ picker: UIDocumentPickerViewController, saved: Bool) {
        guard let done = exporting, done.picker === picker else { return }
        exporting = nil
        try? FileManager.default.removeItem(at: done.folder)
        done.reply(saved ? [:] : ["error": "cancelled"])
    }
}

// A touch the console asks for (`paHaptic`, src/ui/src/haptics.ts): "tap" for its main buttons, "start"
// when the microphone opens, and the outcome of something important.
private final class HapticHandler: NSObject, WKScriptMessageHandler {
    private let light = UIImpactFeedbackGenerator(style: .light)
    private let medium = UIImpactFeedbackGenerator(style: .medium)
    private let outcome = UINotificationFeedbackGenerator()

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == "https", origin.host == "agent.personalagent.example",
              let kind = message.body as? String else { return }
        switch kind {
        case "tap": light.impactOccurred()
        case "start": medium.impactOccurred()
        case "success": outcome.notificationOccurred(.success)
        case "warning": outcome.notificationOccurred(.warning)
        case "error": outcome.notificationOccurred(.error)
        default: return
        }
    }
}

// Notifications through APNs, because WKWebView has no Web Push. The console sends "status",
// "enable" (the system prompt, then registering with APNs) or "settings" (this app's page in
// Settings, where a refusal is undone). Each answer is an `pa-push` event with the permission
// and, once granted, the device token and its APNs environment, for the console to hand to the server.
private final class PushHandler: NSObject, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    static weak var shared: PushHandler?
    weak var webView: WKWebView?
    init(_ webView: WKWebView) {
        self.webView = webView
        super.init()
        PushHandler.shared = self
        UNUserNotificationCenter.current().delegate = self
        PushHandler.hookAppDelegate()
        // Opening the app clears its notifications: the console now shows what they said.
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        }
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == "https",
              origin.host == "agent.personalagent.example", origin.port == 443 || origin.port == 0,
              let action = message.body as? String else { return }
        switch action {
        case "status": report()
        case "enable":
            UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in
                DispatchQueue.main.async { self.report() }
            }
        case "settings":
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        default: return
        }
    }

    // With the permission granted, registering again is how the token is learned: iOS answers at once with the current one.
    private func report() {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            DispatchQueue.main.async {
                switch settings.authorizationStatus {
                case .authorized, .provisional, .ephemeral: UIApplication.shared.registerForRemoteNotifications()
                case .denied: self.send(["permission": "denied"])
                default: self.send(["permission": "default"])
                }
            }
        }
    }

    fileprivate func registered(_ token: Data?) {
        var detail = ["permission": "granted", "environment": PushHandler.environment]
        if let token { detail["token"] = token.map { String(format: "%02x", $0) }.joined() } else { detail["error"] = "register" }
        send(detail)
    }

    private func send(_ detail: [String: String]) {
        guard let webView, webView.url?.host == "agent.personalagent.example", webView.url?.scheme == "https",
              let data = try? JSONSerialization.data(withJSONObject: detail), let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('pa-push',{detail:\(json)}));")
    }

    // Not shown while the app is open: the console on screen already says it. The server skips a device
    // whose console is on screen, but only by its heartbeat, so one can still arrive in the meantime.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([])
    }

    // A tap opens the app on the console; a notification naming another console page opens that page.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        defer { completionHandler() }
        guard let path = response.notification.request.content.userInfo["url"] as? String, path.hasPrefix("/"), !path.hasPrefix("//"), path != "/",
              let url = URL(string: "https://agent.personalagent.example" + path), let webView else { return }
        webView.load(URLRequest(url: url))
    }

    // TestFlight and App Store installs carry no provisioning profile and use APNs production;
    // a development build's profile names its environment; the simulator uses the sandbox.
    static let environment: String = {
        #if targetEnvironment(simulator)
        return "development"
        #else
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let raw = try? Data(contentsOf: url), let text = String(data: raw, encoding: .isoLatin1) else { return "production" }
        guard let start = text.range(of: "<?xml"), let end = text.range(of: "</plist>"),
              let plist = try? PropertyListSerialization.propertyList(from: Data(text[start.lowerBound..<end.upperBound].utf8), format: nil) as? [String: Any],
              let entitlements = plist["Entitlements"] as? [String: Any],
              let value = entitlements["aps-environment"] as? String else { return "development" }
        return value == "production" ? "production" : "development"
        #endif
    }()

    // The device token reaches the application delegate, which belongs to Tauri: add the two
    // callbacks to its class, then set the delegate again so UIKit sees them (it caches what the
    // delegate answers to when the delegate is set). UIApplication does not retain a delegate set
    // later, so the one UIApplicationMain created is kept here.
    private static var delegate: UIApplicationDelegate?
    private static func hookAppDelegate() {
        let app = UIApplication.shared
        guard PushHandler.delegate == nil, let delegate = app.delegate else { return }
        PushHandler.delegate = delegate
        let cls: AnyClass = type(of: delegate)
        let ok: @convention(block) (AnyObject, UIApplication, Data) -> Void = { _, _, token in PushHandler.shared?.registered(token) }
        let failed: @convention(block) (AnyObject, UIApplication, NSError) -> Void = { _, _, _ in PushHandler.shared?.registered(nil) }
        class_addMethod(cls, #selector(UIApplicationDelegate.application(_:didRegisterForRemoteNotificationsWithDeviceToken:)), imp_implementationWithBlock(ok), "v@:@@")
        class_addMethod(cls, #selector(UIApplicationDelegate.application(_:didFailToRegisterForRemoteNotificationsWithError:)), imp_implementationWithBlock(failed), "v@:@@")
        app.delegate = nil
        app.delegate = delegate
    }
}

// WebKit scrolled the page to reveal the focused box while the console put it back at the top
// (useKeyboardViewport), and the page sprang up and down; resizing the web view instead left the page
// blank while WebKit repainted, moved the content in one step ahead of the keyboard, and stranded menus
// opened from the composer; sending the keyboard's height on every frame made the page lay itself out
// on every frame, which a long conversation could not keep up with. So the web view keeps its size and
// is held at the top while a keyboard is up or moving, and the page is told once, as the keyboard starts
// to move, where it will end, whether it animates and when it started (`pa-keyboard` with `height`,
// `duration` and `start`); the page moves its content with the keyboard's own curve on the compositor,
// in step with it, and settles its layout at the end. WebKit keeps its own keyboard handling (it swaps
// the keyboard for the attachment menu, for one).
final class KeyboardFit: NSObject, WKScriptMessageHandler {
    private weak var webView: WKWebView?
    private var height: CGFloat = 0
    private var movingUntil = Date.distantPast
    /** The console asked to be held at the top for good (it never scrolls as a document); a new page load ends it. */
    private var hold = false
    static var shared: KeyboardFit?

    init(_ webView: WKWebView) {
        self.webView = webView
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(change(_:)), name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
        webView.scrollView.addObserver(self, forKeyPath: "contentOffset", options: [.new], context: nil)
        webView.addObserver(self, forKeyPath: "loading", options: [.new], context: nil)
        // A marker: the console follows `pa-keyboard` only when the app sends it. It also says "hold" once
        // it is up: WebKit scrolls to a focused box as soon as it is tapped, before the keyboard is announced.
        webView.configuration.userContentController.add(self, name: "paKeyboard")
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame else { return }
        if message.body as? String == "hold" { hold = true }
        if message.body as? String == "release" { hold = false }
    }

    override func observeValue(forKeyPath keyPath: String?, of object: Any?, change: [NSKeyValueChangeKey: Any]?, context: UnsafeMutableRawPointer?) {
        if keyPath == "loading" {
            if webView?.isLoading == true { hold = false }
            return
        }
        guard hold || height > 0 || Date() < movingUntil, let scroll = webView?.scrollView, scroll.contentOffset != .zero else { return }
        scroll.contentOffset = .zero
    }

    @objc private func change(_ note: Notification) {
        guard let webView, let info = note.userInfo,
              let end = (info[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue else { return }
        // Only what the keyboard covers of the web view: closing the photo picker, iOS announces a frame that is
        // not on screen (empty, at the top), which read as a keyboard the height of the screen.
        let covered = webView.bounds.intersection(webView.convert(end, from: nil))
        let target = covered.isNull || covered.isEmpty ? 0 : covered.height
        let duration = (info[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0
        let value = (target * 2).rounded() / 2
        movingUntil = Date().addingTimeInterval(max(duration, 0.6))
        guard value != height else { return }
        height = value
        // When the motion started (the page's clock), so a page that hears of it a frame or two late keeps pace.
        let start = Int(Date().timeIntervalSince1970 * 1000)
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('pa-keyboard',{detail:{height:\(value),duration:\(duration),start:\(start)}}))")
    }
}

// WebKit puts a bar over the keyboard (previous / next field and Done). The console has none of the forms it
// is for: the composer sends on its own button and the keyboard closes with a tap on the conversation. Its
// content view (WKContentView, the responder that supplies the bar) becomes a subclass that offers no bar.
enum NoInputBar {
    static func install(_ webView: WKWebView) {
        guard let content = webView.scrollView.subviews.first(where: { String(describing: type(of: $0)).hasPrefix("WKContent") }) else { return }
        let base: AnyClass = type(of: content)
        let name = "PANoInputBar_\(NSStringFromClass(base))"
        var cls: AnyClass? = NSClassFromString(name)
        if cls == nil, let made = objc_allocateClassPair(base, name, 0) {
            let none: @convention(block) (AnyObject) -> UIView? = { _ in nil }
            class_addMethod(made, #selector(getter: UIResponder.inputAccessoryView), imp_implementationWithBlock(none), "@@:")
            objc_registerClassPair(made)
            cls = made
        }
        if let cls { object_setClass(content, cls) }
    }
}

@objc(PADeviceBrowser)
final class DeviceBrowser: NSObject {
    @objc(installDeviceBrowser:)
    static func install(_ webView: WKWebView) {
        webView.configuration.userContentController.add(DeviceBrowserHandler(webView), name: "paDeviceBrowser")
        webView.configuration.userContentController.add(SaveFilesMarker(), name: "paSaveFiles")
        webView.configuration.userContentController.add(SaveFilesMarker(), name: "paSaveToFiles")
        webView.configuration.userContentController.addScriptMessageHandler(SaveMediaHandler(), contentWorld: .page, name: "paSaveMedia")
        webView.configuration.userContentController.add(AppleSignInHandler(webView), name: "paAppleSignIn")
        webView.configuration.userContentController.add(PushHandler(webView), name: "paPush")
        webView.configuration.userContentController.add(HapticHandler(), name: "paHaptic")
        KeyboardFit.shared = KeyboardFit(webView)
        NoInputBar.install(webView)
        // In the app the console does not zoom as a whole page (WKWebView, unlike Safari, honours the
        // limit); its image and remote-screen views handle pinching themselves. Run now as well, for a
        // page that loaded before the script was added.
        let noZoom = "document.querySelector('meta[name=viewport]')?.setAttribute('content','width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover')"
        webView.configuration.userContentController.addUserScript(WKUserScript(source: noZoom, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        webView.evaluateJavaScript(noZoom)
    }
}
