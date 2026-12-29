import Foundation

/// Constants and file layout shared by the app and the packet-tunnel
/// extension. Everything both processes need lives in the App Group
/// container: the saved config, the libbox command socket (basePath), the
/// localized rule-sets and the last extension error.
enum Shared {
    static let appGroup = "group.io.github.akaagiao1.confgen"
    static let extensionBundleID = "io.github.akaagiao1.confgen.PacketTunnel"

    static var containerURL: URL {
        // Force-unwrap is intentional: without the App Group entitlement the
        // app cannot work at all, and a loud crash beats silent data loss.
        // Signing with a paid team + automatic signing provisions the group.
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup)!
    }

    /// libbox basePath: the command server listens on <basePath>/command.sock,
    /// so app and extension must agree on this directory.
    static var basePath: String { containerURL.path }
    static var cachePath: String {
        containerURL.appendingPathComponent("Library/Caches", isDirectory: true).path
    }
    static var workingPath: String {
        containerURL.appendingPathComponent("Library/Caches/Working", isDirectory: true).path
    }

    static var configURL: URL { containerURL.appendingPathComponent("config.json") }
    static var lastErrorURL: URL { containerURL.appendingPathComponent("last-error.txt") }
    static var ruleSetsDirectory: URL {
        containerURL.appendingPathComponent("rulesets", isDirectory: true)
    }

    static func saveConfig(_ configJSON: String) throws {
        try configJSON.write(to: configURL, atomically: true, encoding: .utf8)
    }

    static func readConfig() -> String {
        (try? String(contentsOf: configURL, encoding: .utf8)) ?? ""
    }

    static func saveLastError(_ message: String) {
        try? message.write(to: lastErrorURL, atomically: true, encoding: .utf8)
    }

    static func readLastError() -> String {
        (try? String(contentsOf: lastErrorURL, encoding: .utf8)) ?? ""
    }

    static func clearLastError() {
        try? FileManager.default.removeItem(at: lastErrorURL)
    }

    /// Rule-set tags bundled with the app (extracted in CI from the Android
    /// client's BundledRuleSets.kt, same MetaCubeX snapshot). First start
    /// cannot download them: no proxy yet and GitHub is unreachable direct,
    /// which used to fail the whole core start on Android.
    static let bundledRuleSetTags = ["geoip-cn", "geosite-geolocation-cn", "gfwlist"]

    static let ruleSetRefreshURLs: [String: String] = [
        "geoip-cn": "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geoip/cn.srs",
        "geosite-geolocation-cn": "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/geolocation-cn.srs",
        "gfwlist": "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs",
    ]

    /// Point built-in remote rule-sets at the bundled copies in the App
    /// Group. Mirrors BoxCore.localizeRuleSets on Android. `bundle` is the
    /// extension bundle, which carries the .srs resources.
    static func localizeRuleSets(configJSON: String, bundle: Bundle) -> String {
        guard let data = configJSON.data(using: .utf8),
              var root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              var route = root["route"] as? [String: Any],
              var sets = route["rule_set"] as? [[String: Any]]
        else { return configJSON }

        let fm = FileManager.default
        try? fm.createDirectory(at: ruleSetsDirectory, withIntermediateDirectories: true)
        var changed = false
        for index in sets.indices {
            guard sets[index]["type"] as? String == "remote",
                  let tag = sets[index]["tag"] as? String,
                  bundledRuleSetTags.contains(tag)
            else { continue }
            let destination = ruleSetsDirectory.appendingPathComponent("\(tag).srs")
            if !fm.fileExists(atPath: destination.path),
               let source = bundle.url(forResource: tag, withExtension: "srs", subdirectory: "rulesets") {
                try? fm.copyItem(at: source, to: destination)
            }
            guard fm.fileExists(atPath: destination.path) else { continue }
            sets[index]["type"] = "local"
            sets[index]["path"] = destination.path
            sets[index].removeValue(forKey: "url")
            sets[index].removeValue(forKey: "update_interval")
            sets[index].removeValue(forKey: "download_detour")
            changed = true
        }
        guard changed else { return configJSON }
        route["rule_set"] = sets
        root["route"] = route
        guard let output = try? JSONSerialization.data(withJSONObject: root),
              let text = String(data: output, encoding: .utf8)
        else { return configJSON }
        return text
    }
}
