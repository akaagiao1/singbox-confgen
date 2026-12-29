import Combine
import Foundation
import Libbox
import NetworkExtension
import os

/// App-side counterpart of Android's BoxCore: owns the VPN profile
/// (NETunnelProviderManager), mirrors tunnel state into the status JSON the
/// web UI consumes, and streams live stats/groups/logs from the core in the
/// extension over the libbox command socket in the App Group container.
final class TunnelManager: NSObject, ObservableObject, @unchecked Sendable {
    private static let logger = Logger(category: "TunnelManager")

    /// Called on the main queue whenever status or logs change.
    var onUpdate: (() -> Void)?

    private var manager: NETunnelProviderManager?
    private var commandClient: Libbox.CommandClient?
    private var connectAttempts = 0

    // Status fields, guarded by lock; read via statusJSON()/logsJSON().
    private let lock = NSLock()
    private var state = "stopped"
    private var message = ""
    private var startedAt: Int64 = 0
    private var uplinkRate: Int64 = 0
    private var downlinkRate: Int64 = 0
    private var uplinkTotal: Int64 = 0
    private var downlinkTotal: Int64 = 0
    private var connectionsIn: Int32 = 0
    private var connectionsOut: Int32 = 0
    private var groups: [[String: Any]] = []
    private var logBuffer: [String] = []

    override init() {
        super.init()
        setupLibbox()
        NotificationCenter.default.addObserver(
            self, selector: #selector(vpnStatusChanged(_:)),
            name: .NEVPNStatusDidChange, object: nil)
        Task { await loadManager() }
    }

    /// The app process also needs libbox setup so the command client dials
    /// the same <basePath>/command.sock the extension listens on.
    private func setupLibbox() {
        let options = SetupOptions(
            basePath: Shared.basePath,
            workingPath: Shared.workingPath,
            tempPath: Shared.cachePath,
            fixAndroidStack: false,
            commandServerListenPort: 0,
            commandServerSecret: "",
            logMaxLines: 3000,
            debug: false,
            crashReportSource: "Application",
            appVersion: Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1",
            appMarketingVersion: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0",
            oomKillerEnabled: false,
            oomKillerDisabled: true,
            oomMemoryLimit: 0,
            powerReportEnabled: false,
            platformMetadata: "{\"os\":\"iOS\"}"
        )
        do {
            try setup(options)
        } catch {
            Self.logger.error("libbox setup failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func coreVersion() -> String {
        version()
    }

    // MARK: - VPN profile

    private func loadManager() async {
        do {
            let managers = try await NETunnelProviderManager.loadAllFromPreferences()
            if let existing = managers.first(where: {
                ($0.protocolConfiguration as? NETunnelProviderProtocol)?
                    .providerBundleIdentifier == Shared.extensionBundleID
            }) {
                manager = existing
                applyVPNStatus(existing.connection.status)
            }
        } catch {
            Self.logger.error("load VPN preferences failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func ensureManager() async throws -> NETunnelProviderManager {
        if let manager { return manager }
        await loadManager()
        if let manager { return manager }
        let manager = NETunnelProviderManager()
        let proto = NETunnelProviderProtocol()
        proto.providerBundleIdentifier = Shared.extensionBundleID
        proto.serverAddress = "喵星"
        proto.includeAllNetworks = false
        proto.excludeLocalNetworks = false
        proto.enforceRoutes = false
        manager.protocolConfiguration = proto
        manager.localizedDescription = "喵星"
        manager.isEnabled = true
        try await manager.saveToPreferences()
        try await manager.loadFromPreferences()
        self.manager = manager
        return manager
    }

    // MARK: - Bridge entry points

    func start(configJSON: String) {
        do {
            try Shared.saveConfig(configJSON)
        } catch {
            setState("error", message: "保存配置失败：\(error.localizedDescription)")
            return
        }
        setState("starting")
        Task {
            do {
                let manager = try await ensureManager()
                if !manager.isEnabled {
                    manager.isEnabled = true
                    try await manager.saveToPreferences()
                    try await manager.loadFromPreferences()
                }
                switch manager.connection.status {
                case .connected, .connecting, .reasserting:
                    // Already up: reload the core in place, like Android.
                    try await sendReload(configJSON: configJSON, manager: manager)
                    applyVPNStatus(manager.connection.status)
                default:
                    try manager.connection.startVPNTunnel(options: [
                        "configContent": configJSON as NSString,
                    ])
                }
            } catch {
                Self.logger.error("start failed: \(error.localizedDescription, privacy: .public)")
                setState("error", message: error.localizedDescription)
            }
        }
    }

    func stop() {
        setState("stopping")
        manager?.connection.stopVPNTunnel()
        // If there is no manager the tunnel is not running anyway.
        if manager == nil {
            setState("stopped")
        }
    }

    private func sendReload(configJSON: String, manager: NETunnelProviderManager) async throws {
        guard let session = manager.connection as? NETunnelProviderSession else {
            throw NSError(domain: "TunnelManager", code: 0,
                          userInfo: [NSLocalizedDescriptionKey: "VPN session unavailable"])
        }
        let data = try JSONSerialization.data(withJSONObject: ["configContent": configJSON])
        let response: Data? = try await withCheckedThrowingContinuation { continuation in
            do {
                try session.sendProviderMessage(data) { response in
                    continuation.resume(returning: response)
                }
            } catch {
                continuation.resume(throwing: error)
            }
        }
        if let response, let text = String(data: response, encoding: .utf8), !text.isEmpty {
            throw NSError(domain: "TunnelManager", code: 0,
                          userInfo: [NSLocalizedDescriptionKey: text])
        }
    }

    func urlTest(tag: String) {
        DispatchQueue.global().async {
            guard let client = newStandaloneCommandClient() else { return }
            defer { try? client.disconnect() }
            do {
                try client.urlTest(tag)
            } catch {
                Self.logger.warning("urlTest \(tag, privacy: .public) failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    func selectOutbound(groupTag: String, itemTag: String) {
        DispatchQueue.global().async {
            guard let client = newStandaloneCommandClient() else { return }
            defer { try? client.disconnect() }
            do {
                try client.selectOutbound(groupTag, itemTag)
            } catch {
                Self.logger.warning("selectOutbound failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// Save an exported config into the app's Documents (visible in Files).
    func saveExport(name: String, text: String) {
        let fileName = (name as NSString).lastPathComponent
        guard let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
        else { return }
        try? text.write(to: documents.appendingPathComponent(fileName.isEmpty ? "config.json" : fileName),
                        atomically: true, encoding: .utf8)
    }

    // MARK: - State

    @objc private func vpnStatusChanged(_ notification: Notification) {
        guard let connection = notification.object as? NEVPNConnection,
              connection === manager?.connection
        else { return }
        applyVPNStatus(connection.status)
    }

    private func applyVPNStatus(_ status: NEVPNStatus) {
        switch status {
        case .connected:
            setState("started")
            connectCommandClient()
            refreshRuleSetsSoon()
        case .connecting, .reasserting:
            setState("starting")
        case .disconnecting:
            setState("stopping")
        case .disconnected, .invalid:
            disconnectCommandClient()
            let lastError = Shared.readLastError()
            lock.lock()
            let wasActive = state == "starting" || state == "started"
            lock.unlock()
            if wasActive && !lastError.isEmpty {
                setState("error", message: lastError)
            } else {
                setState("stopped")
            }
        @unknown default:
            setState("stopped")
        }
    }

    private func setState(_ newState: String, message newMessage: String = "") {
        lock.lock()
        state = newState
        message = newMessage
        if newState == "started" && startedAt == 0 {
            startedAt = Int64(Date().timeIntervalSince1970 * 1000)
        }
        if newState == "stopped" || newState == "error" {
            startedAt = 0
            uplinkRate = 0; downlinkRate = 0
            uplinkTotal = 0; downlinkTotal = 0
            connectionsIn = 0; connectionsOut = 0
            groups = []
        }
        lock.unlock()
        notifyUpdate()
    }

    private func notifyUpdate() {
        DispatchQueue.main.async { [weak self] in
            self?.onUpdate?()
        }
    }

    func statusJSON() -> String {
        lock.lock()
        defer { lock.unlock() }
        let object: [String: Any] = [
            "state": state,
            "message": message,
            "coreVersion": coreVersion(),
            "startedAt": startedAt,
            "uplinkRate": uplinkRate,
            "downlinkRate": downlinkRate,
            "uplinkTotal": uplinkTotal,
            "downlinkTotal": downlinkTotal,
            "connectionsIn": connectionsIn,
            "connectionsOut": connectionsOut,
            "groups": groups,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8)
        else { return "{\"state\":\"stopped\"}" }
        return text
    }

    func logsJSON() -> String {
        lock.lock()
        defer { lock.unlock() }
        guard let data = try? JSONSerialization.data(withJSONObject: logBuffer),
              let text = String(data: data, encoding: .utf8)
        else { return "[]" }
        return text
    }

    // MARK: - Command client (live stats/groups/logs from the extension)

    private func connectCommandClient() {
        lock.lock()
        if commandClient != nil {
            lock.unlock()
            return
        }
        lock.unlock()
        connectAttempts += 1
        let attempt = connectAttempts
        DispatchQueue.global().async { [weak self] in
            guard let self else { return }
            let options = CommandClientOptions(
                commands: [CommandStatus, CommandGroup, CommandLog],
                statusInterval: Int64(NSEC_PER_SEC))
            guard let client = newCommandClient(StatsHandler(manager: self), options) else { return }
            do {
                try client.connect()
            } catch {
                Self.logger.warning("command client connect failed: \(error.localizedDescription, privacy: .public)")
                // The extension may still be bringing the socket up.
                if attempt < 5 {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
                        guard let self, self.manager?.connection.status == .connected else { return }
                        self.connectCommandClient()
                    }
                }
                return
            }
            self.lock.lock()
            if self.commandClient == nil && self.state == "started" {
                self.commandClient = client
                self.lock.unlock()
                self.loadStartedAt()
            } else {
                self.lock.unlock()
                try? client.disconnect()
            }
        }
    }

    private func disconnectCommandClient() {
        lock.lock()
        let client = commandClient
        commandClient = nil
        connectAttempts = 0
        lock.unlock()
        if let client {
            DispatchQueue.global().async { try? client.disconnect() }
        }
    }

    private func loadStartedAt() {
        DispatchQueue.global().async { [weak self] in
            guard let client = newStandaloneCommandClient() else { return }
            defer { try? client.disconnect() }
            if let value = try? client.getStartedAt(), value > 0 {
                guard let self else { return }
                self.lock.lock()
                if self.state == "started" {
                    self.startedAt = value
                }
                self.lock.unlock()
                self.notifyUpdate()
            }
        }
    }

    fileprivate func handleStatus(_ status: StatusMessage) {
        lock.lock()
        uplinkRate = status.uplink
        downlinkRate = status.downlink
        uplinkTotal = status.uplinkTotal
        downlinkTotal = status.downlinkTotal
        connectionsIn = status.connectionsIn
        connectionsOut = status.connectionsOut
        lock.unlock()
        notifyUpdate()
    }

    fileprivate func handleGroups(_ message: [Libbox.OutboundGroup]) {
        let mapped: [[String: Any]] = message.map { group in
            [
                "tag": group.tag,
                "type": group.type,
                "selectable": group.selectable,
                "selected": group.selected,
                "items": group.items.map { item in
                    ["tag": item.tag, "type": item.type, "delay": item.urlTestDelay] as [String: Any]
                },
            ]
        }
        lock.lock()
        groups = mapped
        lock.unlock()
        notifyUpdate()
    }

    fileprivate func handleLogs(_ entries: [Libbox.LogEntry]) {
        lock.lock()
        for entry in entries {
            logBuffer.append(entry.message)
        }
        if logBuffer.count > 500 {
            logBuffer.removeFirst(logBuffer.count - 500)
        }
        lock.unlock()
        notifyUpdate()
    }

    fileprivate func clearLogs() {
        lock.lock()
        logBuffer = []
        lock.unlock()
        notifyUpdate()
    }

    // MARK: - Rule-set refresh

    /// Once the tunnel is up, refresh the bundled rule-sets through it (the
    /// app's own traffic rides the tunnel; the extension's does not), so the
    /// local copies stay current. Failures keep the previous copy. Mirrors
    /// BoxCore.refreshRuleSets on Android.
    private var ruleSetsRefreshed = false

    private func refreshRuleSetsSoon() {
        if ruleSetsRefreshed { return }
        ruleSetsRefreshed = true
        DispatchQueue.global().asyncAfter(deadline: .now() + 3) {
            let fm = FileManager.default
            try? fm.createDirectory(at: Shared.ruleSetsDirectory, withIntermediateDirectories: true)
            for (tag, urlString) in Shared.ruleSetRefreshURLs {
                guard let url = URL(string: urlString) else { continue }
                var request = URLRequest(url: url)
                request.timeoutInterval = 30
                let semaphore = DispatchSemaphore(value: 0)
                var downloaded: Data?
                URLSession.shared.dataTask(with: request) { data, response, _ in
                    if let http = response as? HTTPURLResponse, http.statusCode == 200 {
                        downloaded = data
                    }
                    semaphore.signal()
                }.resume()
                semaphore.wait()
                guard let data = downloaded, data.count > 1024,
                      data.prefix(3) == Data([0x53, 0x52, 0x53]) // "SRS" magic
                else { continue }
                let destination = Shared.ruleSetsDirectory.appendingPathComponent("\(tag).srs")
                let temporary = destination.appendingPathExtension("tmp")
                do {
                    try data.write(to: temporary)
                    _ = try fm.replaceItemAt(destination, withItemAt: temporary)
                    Self.logger.info("rule-set \(tag, privacy: .public) refreshed (\(data.count) bytes)")
                } catch {
                    Self.logger.warning("rule-set \(tag, privacy: .public) refresh failed: \(error.localizedDescription, privacy: .public)")
                }
            }
        }
    }
}

private final class StatsHandler: CommandClientHandler, @unchecked Sendable {
    private weak var manager: TunnelManager?

    init(manager: TunnelManager) {
        self.manager = manager
    }

    func connected() {}
    func disconnected(_: String) {}
    func setDefaultLogLevel(_: Int32) {}
    func clearLogs() { manager?.clearLogs() }
    func writeLogs(_ messageList: [Libbox.LogEntry]) { manager?.handleLogs(messageList) }
    func writeStatus(_ message: StatusMessage) { manager?.handleStatus(message) }
    func writeGroups(_ message: [Libbox.OutboundGroup]) { manager?.handleGroups(message) }
    func writeOutbounds(_: [Libbox.OutboundGroupItem]) {}
    func initializeClashMode(_: [String], _: String) {}
    func updateClashMode(_: String) {}
    func writeConnectionEvents(_: ConnectionEvents?) {}
}
