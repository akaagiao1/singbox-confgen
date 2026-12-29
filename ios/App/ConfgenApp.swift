import SwiftUI

@main
struct ConfgenApp: App {
    @StateObject private var tunnel = TunnelManager()

    var body: some Scene {
        WindowGroup {
            WebView(tunnel: tunnel)
                .ignoresSafeArea()
                .preferredColorScheme(.dark)
                .background(Color(red: 0x0A / 255, green: 0x0C / 255, blue: 0x11 / 255))
        }
    }
}
