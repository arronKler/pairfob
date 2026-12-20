import Capacitor
import Foundation
import UIKit
import WebKit

/// Chunked P2P file-save bridge for the bundled app's main frame (`window.PairfobDownload`).
/// Writes received chunks to a temporary file and exports it via `UIDocumentPickerViewController`
/// (with `UIActivityViewController` fallback if the document picker cannot present).
final class PairfobDownload: NSObject, WKScriptMessageHandler, UIDocumentPickerDelegate {
    static let shared = PairfobDownload()

    private static let handlerName = "pairfobDownload"
    private static let maxMessageBytes = 256 * 1024
    private static let maxFileBytes: Int64 = 1_073_741_824
    private static let maxActive = 4

    private weak var webView: WKWebView?
    private weak var viewController: CAPBridgeViewController?
    private let ioQueue = DispatchQueue(label: "com.pairfob.app.download")
    private var active: [String: ActiveDownload] = [:]
    private var pendingExport: PendingExport?

    private static let shim = """
    (function () {
      if (window.PairfobDownload) return;
      window.PairfobDownload = {
        postMessage: function (message) {
          window.webkit.messageHandlers.pairfobDownload.postMessage(String(message));
        },
        onmessage: null
      };
    })();
    """

    func install(webView: WKWebView, viewController: CAPBridgeViewController) {
        self.webView = webView
        self.viewController = viewController
        let controller = webView.configuration.userContentController
        controller.removeScriptMessageHandler(forName: Self.handlerName)
        controller.add(self, name: Self.handlerName)
        controller.addUserScript(WKUserScript(
            source: Self.shim,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.handlerName,
              message.frameInfo.isMainFrame,
              allowed(message.frameInfo.securityOrigin),
              let body = message.body as? String,
              body.utf8.count <= Self.maxMessageBytes,
              let data = body.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data),
              let request = object as? [String: Any],
              let id = request["id"] as? String,
              id.range(of: "^[0-9]{1,16}$", options: .regularExpression) != nil,
              let method = request["method"] as? String
        else { return }

        ioQueue.async {
            switch method {
            case "open":
                self.open(request, id: id)
            case "write":
                self.write(request, id: id)
            case "close":
                self.close(request, id: id)
            case "abort":
                self.abort(request, id: id)
            default:
                self.respond(id: id, ok: false, value: "unknown method")
            }
        }
    }

    private func allowed(_ origin: WKSecurityOrigin) -> Bool {
        if origin.protocol == "capacitor" && origin.host == "localhost" { return true }
        #if DEBUG
        if origin.protocol == "http" || origin.protocol == "https" {
            return origin.host == "localhost" || origin.host == "127.0.0.1"
        }
        #endif
        return false
    }

    private func open(_ request: [String: Any], id: String) {
        guard active.count < Self.maxActive else {
            respond(id: id, ok: false, value: "too many active downloads")
            return
        }
        guard let sizeNumber = request["size"] as? NSNumber else {
            respond(id: id, ok: false, value: "invalid download size")
            return
        }
        let size = sizeNumber.int64Value
        guard size >= 0, size <= Self.maxFileBytes else {
            respond(id: id, ok: false, value: "invalid download size")
            return
        }
        let safeName = sanitizeName(request["name"] as? String ?? "download")
        let downloadId = UUID().uuidString.lowercased()
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("pairfob-downloads", isDirectory: true)
            .appendingPathComponent(downloadId, isDirectory: true)
        let fileURL = dir.appendingPathComponent(safeName, isDirectory: false)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            FileManager.default.createFile(atPath: fileURL.path, contents: nil)
            let handle = try FileHandle(forWritingTo: fileURL)
            active[downloadId] = ActiveDownload(
                id: downloadId,
                dir: dir,
                fileURL: fileURL,
                handle: handle,
                expectedSize: size
            )
            respond(id: id, ok: true, value: ["downloadId": downloadId])
        } catch {
            try? FileManager.default.removeItem(at: dir)
            respond(id: id, ok: false, value: "native download failed")
        }
    }

    private func write(_ request: [String: Any], id: String) {
        guard let downloadId = request["downloadId"] as? String,
              let entry = active[downloadId]
        else {
            respond(id: id, ok: false, value: "unknown download")
            return
        }
        let encoded = request["data_b64"] as? String ?? ""
        let data: Data
        if encoded.isEmpty {
            data = Data()
        } else if let decoded = Data(base64Encoded: encoded) {
            data = decoded
        } else {
            cleanup(entry)
            active.removeValue(forKey: downloadId)
            respond(id: id, ok: false, value: "invalid download chunk")
            return
        }
        let nextWritten = entry.written + Int64(data.count)
        guard nextWritten <= entry.expectedSize else {
            cleanup(entry)
            active.removeValue(forKey: downloadId)
            respond(id: id, ok: false, value: "download size mismatch")
            return
        }
        do {
            if !data.isEmpty {
                try entry.handle.write(contentsOf: data)
                entry.written = nextWritten
            }
            respond(id: id, ok: true, value: ["written": entry.written])
        } catch {
            cleanup(entry)
            active.removeValue(forKey: downloadId)
            respond(id: id, ok: false, value: "native download failed")
        }
    }

    private func close(_ request: [String: Any], id: String) {
        guard let downloadId = request["downloadId"] as? String,
              let entry = active.removeValue(forKey: downloadId)
        else {
            respond(id: id, ok: false, value: "unknown download")
            return
        }
        try? entry.handle.synchronize()
        try? entry.handle.close()
        guard entry.written == entry.expectedSize else {
            try? FileManager.default.removeItem(at: entry.dir)
            respond(id: id, ok: false, value: "download size mismatch")
            return
        }
        DispatchQueue.main.async {
            self.presentExporter(for: entry, requestId: id)
        }
    }

    private func abort(_ request: [String: Any], id: String) {
        guard let downloadId = request["downloadId"] as? String else {
            respond(id: id, ok: true, value: ["aborted": true])
            return
        }
        if let entry = active.removeValue(forKey: downloadId) {
            cleanup(entry)
        }
        respond(id: id, ok: true, value: ["aborted": true])
    }

    @MainActor
    private func presentExporter(for entry: ActiveDownload, requestId: String) {
        guard let host = viewController, host.presentedViewController == nil, pendingExport == nil else {
            try? FileManager.default.removeItem(at: entry.dir)
            respond(id: requestId, ok: false, value: "native download failed")
            return
        }
        pendingExport = PendingExport(requestId: requestId, dir: entry.dir)
        let picker = UIDocumentPickerViewController(forExporting: [entry.fileURL], asCopy: true)
        picker.delegate = self
        picker.shouldShowFileExtensions = true
        host.present(picker, animated: true) { [weak self, weak host, weak picker] in
            guard let self = self else { return }
            if picker?.presentingViewController == nil, let host = host {
                let share = UIActivityViewController(activityItems: [entry.fileURL], applicationActivities: nil)
                if let popover = share.popoverPresentationController {
                    popover.sourceView = self.webView ?? host.view
                    popover.sourceRect = CGRect(
                        x: (self.webView ?? host.view).bounds.midX,
                        y: (self.webView ?? host.view).bounds.midY,
                        width: 1,
                        height: 1
                    )
                    popover.permittedArrowDirections = []
                }
                share.completionWithItemsHandler = { [weak self] _, completed, _, _ in
                    guard let self = self, let pending = self.pendingExport else { return }
                    self.pendingExport = nil
                    try? FileManager.default.removeItem(at: pending.dir)
                    self.respond(id: pending.requestId, ok: true, value: completed ? ["saved": true] : ["saved": false, "cancelled": true])
                }
                host.present(share, animated: true)
            }
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let pending = pendingExport else { return }
        pendingExport = nil
        try? FileManager.default.removeItem(at: pending.dir)
        respond(id: pending.requestId, ok: true, value: ["saved": true])
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        guard let pending = pendingExport else { return }
        pendingExport = nil
        try? FileManager.default.removeItem(at: pending.dir)
        respond(id: pending.requestId, ok: true, value: ["saved": false, "cancelled": true])
    }

    private func cleanup(_ entry: ActiveDownload) {
        try? entry.handle.close()
        try? FileManager.default.removeItem(at: entry.dir)
    }

    private func sanitizeName(_ raw: String) -> String {
        let normalized = raw.replacingOccurrences(of: "\\", with: "/")
        let last = (normalized as NSString).lastPathComponent
        let scalars = last.unicodeScalars.map { scalar -> Character in
            if scalar.value < 0x20 || scalar.value == 0x7f || scalar == "\"" || scalar == "\\" || scalar == ";" {
                return "_"
            }
            return Character(scalar)
        }
        let cleaned = String(scalars).trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty || cleaned == "." || cleaned == ".." { return "download" }
        return String(cleaned.prefix(180))
    }

    private func respond(id: String, ok: Bool, value: Any) {
        var payload: [String: Any] = ["id": id, "ok": ok]
        if ok {
            payload["value"] = value
        } else {
            payload["error"] = value
        }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8),
              let quoted = jsString(json)
        else { return }
        let script = "window.PairfobDownload&&window.PairfobDownload.onmessage&&"
            + "window.PairfobDownload.onmessage({data:\(quoted)})"
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    private func jsString(_ value: String) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: .fragmentsAllowed) else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    private final class ActiveDownload {
        let id: String
        let dir: URL
        let fileURL: URL
        let handle: FileHandle
        let expectedSize: Int64
        var written: Int64 = 0

        init(id: String, dir: URL, fileURL: URL, handle: FileHandle, expectedSize: Int64) {
            self.id = id
            self.dir = dir
            self.fileURL = fileURL
            self.handle = handle
            self.expectedSize = expectedSize
        }
    }

    private struct PendingExport {
        let requestId: String
        let dir: URL
    }
}
