import SwiftUI
import UIKit
import WebKit

/// Hosts the confgen web UI (bundled www/) and injects the synchronous
/// `window.ConfgenAndroid` shim the page expects. The shim caches
/// status/logs/version pushed from native and forwards actions over
/// WKScriptMessageHandler, so the web code is identical to Android's.
struct WebView: UIViewRepresentable {
    let tunnel: TunnelManager

    func makeCoordinator() -> Coordinator {
        Coordinator(tunnel: tunnel)
    }

    func makeUIView(context: Context) -> WKWebView {
        let coordinator = context.coordinator
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(coordinator, forURLScheme: Coordinator.scheme)
        let controller = configuration.userContentController
        controller.add(coordinator, name: "confgen")
        controller.addUserScript(WKUserScript(
            source: coordinator.shimScript(),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true))

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = coordinator
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 0x0A / 255, green: 0x0C / 255, blue: 0x11 / 255, alpha: 1)
        webView.scrollView.backgroundColor = webView.backgroundColor
        coordinator.webView = webView
        tunnel.onUpdate = { [weak coordinator] in
            coordinator?.pushStatus()
        }
        webView.load(URLRequest(url: URL(string: "\(Coordinator.scheme)://app/index.html")!))
        return webView
    }

    func updateUIView(_: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKURLSchemeHandler {
        static let scheme = "confgen"
        private let tunnel: TunnelManager
        weak var webView: WKWebView?
        private var lastSafeTop = -1
        private var lastSafeBottom = -1

        init(tunnel: TunnelManager) {
            self.tunnel = tunnel
        }

        func shimScript() -> String {
            """
            window.ConfgenAndroid = {
              _status: \(tunnel.statusJSON()),
              _logs: \(tunnel.logsJSON()),
              _version: \(jsonString(tunnel.coreVersion())),
              start: function (config) {
                window.webkit.messageHandlers.confgen.postMessage({ method: "start", config: config });
                return "ok";
              },
              stop: function () {
                window.webkit.messageHandlers.confgen.postMessage({ method: "stop" });
                return "ok";
              },
              getStatus: function () { return JSON.stringify(this._status); },
              getLogs: function () { return JSON.stringify(this._logs); },
              coreVersion: function () { return this._version; },
              saveConfig: function (name, text) {
                window.webkit.messageHandlers.confgen.postMessage({ method: "saveConfig", name: name, text: text });
                return "ok:文件 App / 喵星";
              },
              urlTest: function (tag) {
                window.webkit.messageHandlers.confgen.postMessage({ method: "urlTest", tag: tag });
                return "ok";
              },
              selectOutbound: function (group, item) {
                window.webkit.messageHandlers.confgen.postMessage({ method: "selectOutbound", group: group, item: item });
                return "ok";
              },
              platform: function () { return "apple"; }
            };
            """
        }

        private func jsonString(_ value: String) -> String {
            guard let data = try? JSONSerialization.data(withJSONObject: [value]),
                  let text = String(data: data, encoding: .utf8)
            else { return "\"\"" }
            return String(text.dropFirst().dropLast())
        }

        func pushStatus() {
            guard let webView else { return }
            let script = """
            if (window.ConfgenAndroid) {
              window.ConfgenAndroid._status = \(tunnel.statusJSON());
              window.ConfgenAndroid._logs = \(tunnel.logsJSON());
              window.dispatchEvent(new CustomEvent('confgen-status', { detail: window.ConfgenAndroid._status }));
            }
            """
            webView.evaluateJavaScript(script)
            pushSafeAreaInsets()
        }

        /// The page reads --safe-top/--safe-bottom (env() reports 0 in a
        /// full-screen WKWebView), same contract as the Android shell.
        private func pushSafeAreaInsets() {
            guard let webView, let window = webView.window else { return }
            let top = Int(window.safeAreaInsets.top)
            let bottom = Int(window.safeAreaInsets.bottom)
            if top == lastSafeTop && bottom == lastSafeBottom { return }
            lastSafeTop = top
            lastSafeBottom = bottom
            webView.evaluateJavaScript(
                "document.documentElement.style.setProperty('--safe-top','\(top)px');" +
                "document.documentElement.style.setProperty('--safe-bottom','\(bottom)px')")
        }

        // MARK: WKScriptMessageHandler

        func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let body = message.body as? [String: Any],
                  let method = body["method"] as? String
            else { return }
            switch method {
            case "start":
                if let config = body["config"] as? String {
                    tunnel.start(configJSON: config)
                }
            case "stop":
                tunnel.stop()
            case "saveConfig":
                tunnel.saveExport(name: body["name"] as? String ?? "config.json",
                                  text: body["text"] as? String ?? "")
            case "urlTest":
                if let tag = body["tag"] as? String {
                    tunnel.urlTest(tag: tag)
                }
            case "selectOutbound":
                if let group = body["group"] as? String, let item = body["item"] as? String {
                    tunnel.selectOutbound(groupTag: group, itemTag: item)
                }
            default:
                break
            }
        }

        // MARK: WKNavigationDelegate

        func webView(_: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            if url.scheme == Self.scheme {
                decisionHandler(.allow)
            } else {
                // External links (GitHub, client downloads) go to Safari.
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
            }
        }

        func webView(_: WKWebView, didFinish _: WKNavigation!) {
            lastSafeTop = -1
            lastSafeBottom = -1
            pushStatus()
        }

        // MARK: WKURLSchemeHandler (bundled www/)

        func webView(_: WKWebView, start task: WKURLSchemeTask) {
            guard let url = task.request.url else {
                task.didFailWithError(URLError(.badURL))
                return
            }
            var path = url.path
            if path.hasPrefix("/") { path.removeFirst() }
            if path.isEmpty { path = "index.html" }
            let safePath = path.split(separator: "/")
                .filter { !$0.isEmpty && $0 != "." && $0 != ".." }
                .joined(separator: "/")
            let www = Bundle.main.bundleURL.appendingPathComponent("www", isDirectory: true)
            var fileURL = www.appendingPathComponent(safePath)
            if !FileManager.default.fileExists(atPath: fileURL.path),
               !safePath.contains(".") {
                fileURL = www.appendingPathComponent("index.html")
            }
            guard let data = try? Data(contentsOf: fileURL) else {
                task.didFailWithError(URLError(.fileDoesNotExist))
                return
            }
            let response = URLResponse(url: url, mimeType: mimeType(for: fileURL.pathExtension),
                                       expectedContentLength: data.count, textEncodingName: "utf-8")
            task.didReceive(response)
            task.didReceive(data)
            task.didFinish()
        }

        func webView(_: WKWebView, stop _: WKURLSchemeTask) {}

        private func mimeType(for ext: String) -> String {
            switch ext.lowercased() {
            case "html": return "text/html"
            case "js", "mjs": return "text/javascript"
            case "css": return "text/css"
            case "json", "map": return "application/json"
            case "svg": return "image/svg+xml"
            case "png": return "image/png"
            case "jpg", "jpeg": return "image/jpeg"
            case "gif": return "image/gif"
            case "webp": return "image/webp"
            case "ico": return "image/x-icon"
            case "woff2": return "font/woff2"
            case "woff": return "font/woff"
            case "ttf": return "font/ttf"
            case "txt": return "text/plain"
            case "xml": return "application/xml"
            default: return "application/octet-stream"
            }
        }
    }
}
