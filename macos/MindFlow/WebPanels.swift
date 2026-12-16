import AppKit
import WebKit

extension MindFlow: WKUIDelegate {
    // WebKit can deliver window.open directly here. The navigation delegate
    // cancels handled requests, so it never requests a second web view.
    func webView(_ page: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if action.targetFrame == nil { routeExternal(page, action) }
        return nil
    }

    private func trusted(_ page: WKWebView, _ frame: WKFrameInfo) -> Bool {
        page === web && frame.isMainFrame && page.url == Dashboard.home && window.isVisible
    }

    func webView(_ page: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard trusted(page, frame) else { return completionHandler(nil) }
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = !parameters.allowsDirectories
        panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
    }

    private func dialog(_ message: String, cancel: Bool = true) -> NSAlert {
        let alert = NSAlert()
        alert.messageText = "MindFlow"
        alert.informativeText = message
        alert.addButton(withTitle: "确定")
        if cancel { alert.addButton(withTitle: "取消").keyEquivalent = "\u{1b}" }
        return alert
    }

    func webView(_ page: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        guard trusted(page, frame) else { return completionHandler() }
        dialog(message, cancel: false).beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ page: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard trusted(page, frame) else { return completionHandler(false) }
        dialog(message).beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ page: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        guard trusted(page, frame) else { return completionHandler(nil) }
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 290, height: 24))
        field.stringValue = defaultText ?? ""
        let alert = dialog(prompt)
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn ? field.stringValue : nil) }
    }
}

@MainActor final class Downloads: NSObject, WKDownloadDelegate {
    private struct Transfer {
        let temporary: URL
        let destination: URL
        let replacing: Bool
    }
    private var transfers: [WKDownload: Transfer] = [:]

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        guard let window = download.webView?.window, window.isVisible else { return completionHandler(nil) }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = (suggestedFilename as NSString).lastPathComponent
        panel.beginSheetModal(for: window) { [self] result in
            guard result == .OK, let url = panel.url else { return completionHandler(nil) }
            do {
                // WebKit requires a nonexistent path. Keep any previous file intact
                // until a replacement selected in the save dialog is complete.
                let fm = FileManager.default
                let folder = try fm.url(for: .itemReplacementDirectory, in: .userDomainMask,
                                        appropriateFor: url, create: true)
                let temp = folder.appendingPathComponent(url.lastPathComponent)
                transfers[download] = Transfer(temporary: temp, destination: url,
                                               replacing: fm.fileExists(atPath: url.path))
                completionHandler(temp)
            } catch {
                completionHandler(nil)
                NSApp.presentError(error)
            }
        }
    }

    func download(_ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, decisionHandler: @escaping (WKDownload.RedirectPolicy) -> Void) {
        decisionHandler(.cancel)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let transfer = transfers.removeValue(forKey: download) else { return }
        let fm = FileManager.default
        defer { try? fm.removeItem(at: transfer.temporary.deletingLastPathComponent()) }
        do {
            if transfer.replacing {
                _ = try fm.replaceItemAt(transfer.destination, withItemAt: transfer.temporary)
            } else {
                try fm.moveItem(at: transfer.temporary, to: transfer.destination)
            }
        } catch { NSApp.presentError(error) }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let transfer = transfers.removeValue(forKey: download) {
            try? FileManager.default.removeItem(at: transfer.temporary.deletingLastPathComponent())
        }
        if (error as NSError).code != NSURLErrorCancelled { NSApp.presentError(error) }
    }
}
