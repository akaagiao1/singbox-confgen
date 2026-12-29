import Foundation
import Libbox
import Network
import NetworkExtension
import UserNotifications
import os

/// The iOS side of libbox's PlatformInterface, simplified from the official
/// sing-box-for-apple ExtensionPlatformInterface (GPL-3.0, same license as
/// this repo) to iPhone-only, no Wi-Fi SSID entitlement, and root/desktop
/// features (shell, bridge, auto-redirect) refused like on Android.
final class ExtensionPlatformInterface: PlatformInterface, @unchecked Sendable {
    private static let logger = Logger(category: "PlatformInterface")
    private weak var tunnel: PacketTunnelProvider?
    private var networkSettings: NEPacketTunnelNetworkSettings?
    private var pathMonitor: NWPathMonitor?
    private var lastNetworkPath: String?

    init(_ tunnel: PacketTunnelProvider) {
        self.tunnel = tunnel
    }

    func reset() {
        networkSettings = nil
        pathMonitor?.cancel()
        pathMonitor = nil
        lastNetworkPath = nil
    }

    // MARK: - TUN

    func openTun(_ options: TunOptions) throws -> Int32 {
        try runBlocking { [self] in
            try await openTunAsync(options)
        }
    }

    private func openTunAsync(_ options: TunOptions) async throws -> Int32 {
        guard let tunnel else {
            throw NSError(domain: "PlatformInterface", code: 0,
                          userInfo: [NSLocalizedDescriptionKey: "tunnel provider gone"])
        }
        let settings = NEPacketTunnelNetworkSettings(tunnelRemoteAddress: "127.0.0.1")
        settings.mtu = NSNumber(value: options.mtu)

        let ipv4Prefixes = options.inet4Address
        let ipv6Prefixes = options.inet6Address

        if options.autoRoute {
            if !ipv4Prefixes.isEmpty {
                let ipv4 = NEIPv4Settings(addresses: ipv4Prefixes.map(\.address),
                                          subnetMasks: ipv4Prefixes.map(\.mask))
                if !options.inet4RouteAddress.isEmpty {
                    ipv4.includedRoutes = options.inet4RouteAddress.map {
                        NEIPv4Route(destinationAddress: $0.address, subnetMask: $0.mask)
                    }
                } else {
                    ipv4.includedRoutes = [NEIPv4Route.default()]
                }
                ipv4.excludedRoutes = options.inet4RouteExcludeAddress.map {
                    NEIPv4Route(destinationAddress: $0.address, subnetMask: $0.mask)
                }
                settings.ipv4Settings = ipv4
            }
            if !ipv6Prefixes.isEmpty {
                let ipv6 = NEIPv6Settings(addresses: ipv6Prefixes.map(\.address),
                                          networkPrefixLengths: ipv6Prefixes.map { NSNumber(value: $0.prefix) })
                if !options.inet6RouteAddress.isEmpty {
                    ipv6.includedRoutes = options.inet6RouteAddress.map {
                        NEIPv6Route(destinationAddress: $0.address,
                                    networkPrefixLength: NSNumber(value: $0.prefix))
                    }
                } else {
                    ipv6.includedRoutes = [NEIPv6Route.default()]
                }
                ipv6.excludedRoutes = options.inet6RouteExcludeAddress.map {
                    NEIPv6Route(destinationAddress: $0.address,
                                networkPrefixLength: NSNumber(value: $0.prefix))
                }
                settings.ipv6Settings = ipv6
            }
            if !options.dnsServerAddress.isEmpty {
                let dns = NEDNSSettings(servers: options.dnsServerAddress)
                let hasDefaultRoute = options.inet4RouteAddress.isEmpty && !ipv4Prefixes.isEmpty
                if !hasDefaultRoute {
                    dns.matchDomains = [""]
                    dns.matchDomainsNoSearch = true
                }
                settings.dnsSettings = dns
            }
        } else {
            if !ipv4Prefixes.isEmpty {
                settings.ipv4Settings = NEIPv4Settings(addresses: ipv4Prefixes.map(\.address),
                                                       subnetMasks: ipv4Prefixes.map(\.mask))
            }
            if !ipv6Prefixes.isEmpty {
                settings.ipv6Settings = NEIPv6Settings(
                    addresses: ipv6Prefixes.map(\.address),
                    networkPrefixLengths: ipv6Prefixes.map { NSNumber(value: $0.prefix) })
            }
        }

        if options.httpProxyEnabled {
            let proxy = NEProxySettings()
            let server = NEProxyServer(address: options.httpProxyServer,
                                       port: Int(options.httpProxyServerPort))
            proxy.httpServer = server
            proxy.httpsServer = server
            proxy.httpEnabled = true
            proxy.httpsEnabled = true
            if !options.httpProxyBypassDomain.isEmpty {
                proxy.exceptionList = options.httpProxyBypassDomain
            }
            if !options.httpProxyMatchDomain.isEmpty {
                proxy.matchDomains = options.httpProxyMatchDomain
            }
            settings.proxySettings = proxy
        }

        networkSettings = settings
        try await tunnel.setTunnelNetworkSettings(settings)

        if let fd = tunnel.packetFlow.value(forKeyPath: "socket.fileDescriptor") as? Int32 {
            return fd
        }
        let fd = getTunnelFileDescriptor()
        if fd != -1 {
            return fd
        }
        throw NSError(domain: "PlatformInterface", code: 0,
                      userInfo: [NSLocalizedDescriptionKey: "missing tunnel file descriptor"])
    }

    func usePlatformAutoDetectInterfaceControl() -> Bool { false }

    func autoDetectInterfaceControl(_: Int32) throws {}

    // MARK: - Default interface monitor

    func startDefaultInterfaceMonitor(_ listener: InterfaceUpdateListenerRef?) throws {
        guard let listener else { return }
        let monitor = NWPathMonitor()
        pathMonitor = monitor
        let semaphore = DispatchSemaphore(value: 0)
        monitor.pathUpdateHandler = { [weak self] path in
            self?.onUpdateDefaultInterface(listener, path)
            semaphore.signal()
            monitor.pathUpdateHandler = { [weak self] path in
                self?.onUpdateDefaultInterface(listener, path)
            }
        }
        monitor.start(queue: DispatchQueue.global())
        semaphore.wait()
    }

    private func onUpdateDefaultInterface(_ listener: InterfaceUpdateListenerRef, _ path: NWPath) {
        let description = describe(path)
        listener.updateNetworkPath(description)
        if description == lastNetworkPath { return }
        lastNetworkPath = description
        guard path.status != .unsatisfied, let iface = path.availableInterfaces.first else {
            listener.updateDefaultInterface("", -1, false, false)
            return
        }
        listener.updateDefaultInterface(iface.name, Int32(iface.index), path.isExpensive, path.isConstrained)
    }

    private func describe(_ path: NWPath) -> String {
        var parts: [String] = []
        switch path.status {
        case .satisfied: parts.append("satisfied")
        case .unsatisfied: parts.append("unsatisfied(\(path.unsatisfiedReason))")
        case .requiresConnection: parts.append("requiresConnection")
        @unknown default: parts.append("unknown")
        }
        if !path.availableInterfaces.isEmpty {
            parts.append("interfaces=" + path.availableInterfaces
                .map { "\($0.name)#\($0.index)/\($0.type)" }.joined(separator: ","))
        }
        if path.supportsIPv4 { parts.append("ipv4") }
        if path.supportsIPv6 { parts.append("ipv6") }
        if path.supportsDNS { parts.append("dns") }
        if path.isExpensive { parts.append("expensive") }
        if path.isConstrained { parts.append("constrained") }
        return parts.joined(separator: " ")
    }

    func closeDefaultInterfaceMonitor(_: InterfaceUpdateListenerRef?) throws {
        pathMonitor?.cancel()
        pathMonitor = nil
        lastNetworkPath = nil
    }

    func getInterfaces() throws -> [NetworkInterface] {
        guard let pathMonitor else {
            throw NSError(domain: "PlatformInterface", code: 0,
                          userInfo: [NSLocalizedDescriptionKey: "NWPathMonitor not started"])
        }
        let path = pathMonitor.currentPath
        if path.status == .unsatisfied { return [] }
        return path.availableInterfaces.map { iface in
            let type: Int32
            switch iface.type {
            case .wifi: type = InterfaceTypeWIFI
            case .cellular: type = InterfaceTypeCellular
            case .wiredEthernet: type = InterfaceTypeEthernet
            default: type = InterfaceTypeOther
            }
            return NetworkInterface(index: Int32(iface.index), mtu: 0, name: iface.name,
                                    addresses: [], flags: 0, type: type,
                                    dnsServer: [], dnsSearchDomain: [], gateway: [],
                                    metered: false)
        }
    }

    // MARK: - Platform queries

    func localDNSTransport() -> (any LocalDNSTransport)? { nil }

    func findConnectionOwner(_: Int32, _: String, _: Int32, _: String, _: Int32) throws -> ConnectionOwner {
        throw NSError(domain: "PlatformInterface", code: 0,
                      userInfo: [NSLocalizedDescriptionKey: "connection owner lookup not supported on iOS"])
    }

    func underNetworkExtension() -> Bool { true }

    func underAppStore() -> Bool { false }

    func includeAllNetworks() -> Bool {
        tunnel?.protocolConfiguration.includeAllNetworks ?? false
    }

    func clearDNSCache() {
        guard let networkSettings, let tunnel else { return }
        runBlocking {
            tunnel.reasserting = true
            defer { tunnel.reasserting = false }
            await withCheckedContinuation { continuation in
                tunnel.setTunnelNetworkSettings(nil) { _ in continuation.resume() }
            }
            await withCheckedContinuation { continuation in
                tunnel.setTunnelNetworkSettings(networkSettings) { _ in continuation.resume() }
            }
        }
    }

    func readWIFIState() -> WIFIState {
        // No wifi-info entitlement in v1: SSID-based rules see an empty state,
        // same as Android without location permission.
        WIFIState(ssid: "", bssid: "")
    }

    func sendNotification(_ notification: Libbox.Notification) throws {
        let content = UNMutableNotificationContent()
        content.title = notification.title
        content.subtitle = notification.subtitle
        content.body = notification.body
        if !notification.openURL.isEmpty {
            content.userInfo["OPEN_URL"] = notification.openURL
        }
        let request = UNNotificationRequest(identifier: notification.identifier,
                                            content: content, trigger: nil)
        try runBlocking {
            let center = UNUserNotificationCenter.current()
            _ = try? await center.requestAuthorization(options: [.alert])
            try await center.add(request)
        }
    }

    func cancelNotification(_ identifier: String, _: Int32) throws {
        UNUserNotificationCenter.current()
            .removePendingNotificationRequests(withIdentifiers: [identifier])
        UNUserNotificationCenter.current()
            .removeDeliveredNotifications(withIdentifiers: [identifier])
    }

    func startNeighborMonitor(_: NeighborUpdateListenerRef?) throws {}

    func closeNeighborMonitor(_: NeighborUpdateListenerRef?) throws {}

    func registerMyInterface(_: String) {}

    func tailscaleHostname() -> String {
        ProcessInfo.processInfo.hostName
    }

    // MARK: - System proxy (driven via CommandServerHandler in the provider)

    func systemProxyStatus() -> SystemProxyStatus {
        guard let proxy = networkSettings?.proxySettings, proxy.httpServer != nil else {
            return SystemProxyStatus(available: false, enabled: false)
        }
        return SystemProxyStatus(available: true, enabled: proxy.httpEnabled)
    }

    func setSystemProxyEnabled(_ enabled: Bool) throws {
        guard let networkSettings, let proxy = networkSettings.proxySettings,
              proxy.httpServer != nil, proxy.httpEnabled != enabled, let tunnel
        else { return }
        proxy.httpEnabled = enabled
        proxy.httpsEnabled = enabled
        networkSettings.proxySettings = proxy
        try runBlocking {
            try await tunnel.setTunnelNetworkSettings(networkSettings)
        }
    }

    // MARK: - Refused: desktop/root-only features

    func usePlatformShell() -> Bool { false }

    func checkPlatformShell() throws {
        throw NSError(domain: "PlatformInterface", code: -1,
                      userInfo: [NSLocalizedDescriptionKey: "platform shell is not supported"])
    }

    func openShellSession(_: PlatformUser, _: String, _: [String], _: String,
                          _: Int32, _: Int32) throws -> (any ShellSession)? {
        throw NSError(domain: "PlatformInterface", code: -1,
                      userInfo: [NSLocalizedDescriptionKey: "platform shell is not supported"])
    }

    func lookupUser(_: String) throws -> PlatformUser {
        throw NSError(domain: "PlatformInterface", code: -1,
                      userInfo: [NSLocalizedDescriptionKey: "platform shell is not supported"])
    }

    func lookupSFTPServer() throws -> String {
        throw NSError(domain: "PlatformInterface", code: -1,
                      userInfo: [NSLocalizedDescriptionKey: "platform shell is not supported"])
    }

    func readSystemSSHHostKey() throws -> String {
        throw NSError(domain: "PlatformInterface", code: -1,
                      userInfo: [NSLocalizedDescriptionKey: "platform shell is not supported"])
    }

    func usePlatformBridge() -> Bool { false }

    func createBridge(_: BridgeOptions) throws -> (any BridgeSession)? {
        throw NSError(domain: "PlatformInterface", code: -1,
                      userInfo: [NSLocalizedDescriptionKey: "platform bridge is not supported"])
    }

    func usePlatformAutoRedirect() -> Bool { false }

    func createAutoRedirect(_: Data, _: AutoRedirectHandlerRef?) throws -> (any AutoRedirectSession)? {
        throw NSError(domain: "PlatformInterface", code: -1,
                      userInfo: [NSLocalizedDescriptionKey: "auto-redirect is not supported"])
    }
}

/// Blocking bridge for libbox callbacks that must return synchronously.
/// Adapted from sing-box-for-apple (GPL-3.0).
func runBlocking<T>(_ block: @escaping () async -> T) -> T {
    let semaphore = DispatchSemaphore(value: 0)
    let box = ResultBox<T>()
    Task.detached(priority: .userInitiated) {
        box.value = await block()
        semaphore.signal()
    }
    semaphore.wait()
    return box.value
}

func runBlocking<T>(_ block: @escaping () async throws -> T) throws -> T {
    let semaphore = DispatchSemaphore(value: 0)
    let box = ResultBox<Result<T, Error>>()
    Task.detached(priority: .userInitiated) {
        do {
            box.value = .success(try await block())
        } catch {
            box.value = .failure(error)
        }
        semaphore.signal()
    }
    semaphore.wait()
    return try box.value.get()
}

private final class ResultBox<T>: @unchecked Sendable {
    var value: T!
}
