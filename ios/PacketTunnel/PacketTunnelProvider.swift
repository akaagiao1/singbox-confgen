import Foundation
import Libbox
import NetworkExtension
import os

/// Packet-tunnel extension: owns the sing-box core (libbox command server)
/// for the lifetime of the VPN session. The app hands the generated config
/// over as a start option (and persists it in the App Group, so a system
/// restart of the tunnel can reload it), and talks to the core through the
/// command socket in the App Group container.
final class PacketTunnelProvider: NEPacketTunnelProvider, CommandServerHandler, @unchecked Sendable {
    private static let logger = Logger(category: "PacketTunnelProvider")
    private let serviceQueue = DispatchQueue(label: "io.github.akaagiao1.confgen.service")
    private var commandServer: CommandServer?
    private var platformInterface: ExtensionPlatformInterface?
    private var configContent: String = ""

    // MARK: - Tunnel lifecycle

    override func startTunnel(options: [String: NSObject]?) async throws {
        do {
            try await runOnServiceQueue { [self] in
                try startSession(options: options)
            }
        } catch {
            Shared.saveLastError(error.localizedDescription)
            Self.logger.error("start failed: \(error.localizedDescription, privacy: .public)")
            throw error
        }
        Shared.clearLastError()
    }

    override func stopTunnel(with reason: NEProviderStopReason) async {
        Self.logger.info("stopping, reason: \(String(describing: reason), privacy: .public)")
        await closeSession()
    }

    override func handleAppMessage(_ messageData: Data) async -> Data? {
        // Reload with a fresh config while the tunnel stays up (mode switch,
        // node edit + start pressed again). Message is JSON:
        // {"configContent": "..."}.
        do {
            guard let object = try JSONSerialization.jsonObject(with: messageData) as? [String: Any],
                  let content = object["configContent"] as? String
            else {
                return "invalid reload message".data(using: .utf8)
            }
            try await runOnServiceQueue { [self] in
                configContent = content
                try Shared.saveConfig(content)
                reasserting = true
                defer { reasserting = false }
                try startOrReloadService()
            }
            return nil
        } catch {
            Shared.saveLastError(error.localizedDescription)
            return error.localizedDescription.data(using: .utf8)
        }
    }

    override func sleep() async {
        commandServer?.pause()
    }

    override func wake() {
        commandServer?.wake()
    }

    // MARK: - Core session

    private func startSession(options: [String: NSObject]?) throws {
        if let content = options?["configContent"] as? String, !content.isEmpty {
            configContent = content
            try? Shared.saveConfig(content)
        } else {
            configContent = Shared.readConfig()
        }
        guard !configContent.isEmpty else {
            throw NSError(domain: "PacketTunnelProvider", code: 0,
                          userInfo: [NSLocalizedDescriptionKey: "还没有配置：先在界面里填好节点再启动"])
        }

        let setupOptions = SetupOptions(
            basePath: Shared.basePath,
            workingPath: Shared.workingPath,
            tempPath: Shared.cachePath,
            fixAndroidStack: false,
            commandServerListenPort: 0,
            commandServerSecret: "",
            logMaxLines: 3000,
            debug: false,
            crashReportSource: "NetworkExtension",
            appVersion: Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1",
            appMarketingVersion: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0",
            // iOS kills the extension around 50MB; the OOM killer + low-memory
            // build tags are what keep the core inside that budget.
            oomKillerEnabled: true,
            oomKillerDisabled: false,
            oomMemoryLimit: 0,
            powerReportEnabled: false,
            platformMetadata: "{\"os\":\"iOS\"}"
        )
        try setup(setupOptions)

        let platform = ExtensionPlatformInterface(self)
        platformInterface = platform
        let server = try newCommandServer(self, platform)
        commandServer = server
        try server.start()
        try startOrReloadService()
    }

    private func startOrReloadService() throws {
        guard let commandServer else {
            throw NSError(domain: "PacketTunnelProvider", code: 0,
                          userInfo: [NSLocalizedDescriptionKey: "command server stopped"])
        }
        let localized = Shared.localizeRuleSets(configJSON: configContent, bundle: Bundle.main)
        try commandServer.startOrReloadService(
            localized,
            OverrideOptions(autoRedirect: false, includePackage: [], excludePackage: []))
    }

    private func closeSession() async {
        let server: CommandServer? = try? await runOnServiceQueue { [self] in
            try? commandServer?.closeService()
            platformInterface?.reset()
            let server = commandServer
            commandServer = nil
            platformInterface = nil
            return server
        }
        if let server {
            try? await Task.sleep(nanoseconds: 100 * NSEC_PER_MSEC)
            server.close()
        }
    }

    private func runOnServiceQueue<T>(_ body: @escaping () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            serviceQueue.async {
                continuation.resume(with: Result { try body() })
            }
        }
    }

    // MARK: - CommandServerHandler

    func serviceStop() throws {
        serviceQueue.async { [self] in
            try? commandServer?.closeService()
            cancelTunnelWithError(nil)
        }
    }

    func serviceReload() throws {
        try runBlocking { [self] in
            try await runOnServiceQueue { [self] in
                configContent = Shared.readConfig()
                reasserting = true
                defer { reasserting = false }
                try startOrReloadService()
            }
        }
    }

    func getSystemProxyStatus() throws -> SystemProxyStatus {
        platformInterface?.systemProxyStatus() ?? SystemProxyStatus(available: false, enabled: false)
    }

    func setSystemProxyEnabled(_ enabled: Bool) throws {
        try platformInterface?.setSystemProxyEnabled(enabled)
    }

    func triggerNativeCrash() throws {
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(200)) {
            fatalError("debug native crash")
        }
    }

    func writeDebugMessage(_ message: String) {
        Self.logger.debug("\(message, privacy: .public)")
    }

    func connectSSHAgent() throws -> Int32 {
        throw NSError(domain: "PacketTunnelProvider", code: -1,
                      userInfo: [NSLocalizedDescriptionKey: "SSH agent forwarding is not supported"])
    }
}
