package io.github.akaagiao1.confgen

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.IpPrefix
import android.net.NetworkCapabilities
import android.net.ProxyInfo
import android.net.VpnService
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.Process
import android.provider.Settings
import android.system.OsConstants
import android.util.Log
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import io.nekohasekai.libbox.AutoRedirectHandlerRef
import io.nekohasekai.libbox.AutoRedirectSession
import io.nekohasekai.libbox.BridgeOptions
import io.nekohasekai.libbox.BridgeSession
import io.nekohasekai.libbox.ConnectionOwner
import io.nekohasekai.libbox.DNSModeDisabled
import io.nekohasekai.libbox.InterfaceTypeCellular
import io.nekohasekai.libbox.InterfaceTypeEthernet
import io.nekohasekai.libbox.InterfaceTypeOther
import io.nekohasekai.libbox.InterfaceTypeWIFI
import io.nekohasekai.libbox.InterfaceUpdateListenerRef
import io.nekohasekai.libbox.LocalDNSTransport
import io.nekohasekai.libbox.NeighborUpdateListenerRef
import io.nekohasekai.libbox.Notification
import io.nekohasekai.libbox.PlatformInterface
import io.nekohasekai.libbox.PlatformUser
import io.nekohasekai.libbox.RoutePrefix
import io.nekohasekai.libbox.ShellSession
import io.nekohasekai.libbox.TunOptions
import io.nekohasekai.libbox.WIFIState
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.InterfaceAddress
import java.net.NetworkInterface
import io.nekohasekai.libbox.NetworkInterface as LibboxNetworkInterface
import io.nekohasekai.libbox.findConnectionOwner as libboxFindConnectionOwner

/**
 * The Android side of libbox's PlatformInterface. TUN setup follows SFA's
 * VPNService; root-only features (shell, bridge, auto-redirect) are refused.
 */
class ConfgenVpnService : VpnService(), PlatformInterface {
    companion object {
        private const val TAG = "ConfgenVpnService"
    }

    var systemProxyAvailable = false
    var systemProxyEnabled = true

    private val idleReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == PowerManager.ACTION_DEVICE_IDLE_MODE_CHANGED) {
                val power = getSystemService(PowerManager::class.java)
                BoxCore.setDeviceIdle(power?.isDeviceIdleMode == true)
            }
        }
    }
    private var idleReceiverRegistered = false

    override fun onCreate() {
        super.onCreate()
        BoxCore.attach(this)
        ContextCompat.registerReceiver(
            this,
            idleReceiver,
            IntentFilter(PowerManager.ACTION_DEVICE_IDLE_MODE_CHANGED),
            ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        idleReceiverRegistered = true
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int =
        BoxCore.onStartCommand(this, intent)

    override fun onBind(intent: Intent): IBinder? = super.onBind(intent)

    override fun onRevoke() {
        BoxCore.onRevoke()
    }

    override fun onDestroy() {
        if (idleReceiverRegistered) {
            runCatching { unregisterReceiver(idleReceiver) }
            idleReceiverRegistered = false
        }
        BoxCore.detach(this)
        super.onDestroy()
    }

    // -- TUN --------------------------------------------------------------------

    override fun usePlatformAutoDetectInterfaceControl(): Boolean = true

    override fun autoDetectInterfaceControl(fd: Int) {
        protect(fd)
    }

    override fun openTun(options: TunOptions): Int {
        if (prepare(this) != null) error("android: missing vpn permission")

        val builder = Builder()
            .setSession(getString(R.string.app_name))
            .setMtu(options.mtu)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            builder.setMetered(false)
        }

        val inet4Address = options.inet4Address
        for (address in inet4Address) {
            builder.addAddress(address.address, address.prefix)
        }
        val inet6Address = options.inet6Address
        for (address in inet6Address) {
            builder.addAddress(address.address, address.prefix)
        }

        if (options.autoRoute) {
            if (options.dnsMode != DNSModeDisabled) {
                for (dnsServer in options.dnsServerAddress) {
                    builder.addDnsServer(dnsServer)
                }
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                val inet4RouteAddress = options.inet4RouteAddress
                if (inet4RouteAddress.isNotEmpty()) {
                    for (address in inet4RouteAddress) builder.addRoute(address.toIpPrefix())
                } else if (inet4Address.isNotEmpty()) {
                    builder.addRoute("0.0.0.0", 0)
                }

                val inet6RouteAddress = options.inet6RouteAddress
                if (inet6RouteAddress.isNotEmpty()) {
                    for (address in inet6RouteAddress) builder.addRoute(address.toIpPrefix())
                } else if (inet6Address.isNotEmpty()) {
                    builder.addRoute("::", 0)
                }

                for (address in options.inet4RouteExcludeAddress) {
                    builder.excludeRoute(address.toIpPrefix())
                }
                for (address in options.inet6RouteExcludeAddress) {
                    builder.excludeRoute(address.toIpPrefix())
                }
            } else {
                for (address in options.inet4RouteRange) {
                    builder.addRoute(address.address, address.prefix)
                }
                for (address in options.inet6RouteRange) {
                    builder.addRoute(address.address, address.prefix)
                }
            }

            for (nextPackage in options.includePackage) {
                try {
                    builder.addAllowedApplication(nextPackage)
                } catch (e: PackageManager.NameNotFoundException) {
                    Log.e(TAG, "addAllowedApplication: $nextPackage", e)
                }
            }
            for (nextPackage in options.excludePackage) {
                try {
                    builder.addDisallowedApplication(nextPackage)
                } catch (e: PackageManager.NameNotFoundException) {
                    Log.e(TAG, "addDisallowedApplication: $nextPackage", e)
                }
            }
        }

        if (options.httpProxyEnabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            systemProxyAvailable = true
            if (systemProxyEnabled) {
                builder.setHttpProxy(
                    ProxyInfo.buildDirectProxy(
                        options.httpProxyServer,
                        options.httpProxyServerPort,
                        options.httpProxyBypassDomain,
                    ),
                )
            }
        } else {
            systemProxyAvailable = false
        }

        val pfd = builder.establish()
            ?: error("android: the application is not prepared or is revoked")
        BoxCore.tunFileDescriptor = pfd
        return pfd.fd
    }

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    private fun RoutePrefix.toIpPrefix(): IpPrefix =
        IpPrefix(InetAddress.getByName(address), prefix)

    // -- platform queries ---------------------------------------------------------

    override fun localDNSTransport(): LocalDNSTransport = LocalResolver

    override fun findConnectionOwner(
        ipProtocol: Int,
        sourceAddress: String,
        sourcePort: Int,
        destinationAddress: String,
        destinationPort: Int,
    ): ConnectionOwner {
        val uid = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val connectivity = getSystemService(ConnectivityManager::class.java)
                ?: error("android: connectivity unavailable")
            val ownerUid = connectivity.getConnectionOwnerUid(
                ipProtocol,
                InetSocketAddress(sourceAddress, sourcePort),
                InetSocketAddress(destinationAddress, destinationPort),
            )
            if (ownerUid == Process.INVALID_UID) error("android: connection owner not found")
            ownerUid
        } else {
            libboxFindConnectionOwner(
                ipProtocol, sourceAddress, sourcePort, destinationAddress, destinationPort,
            ).userId
        }
        val packages = packageManager.getPackagesForUid(uid)?.toList().orEmpty()
        return ConnectionOwner(
            userId = uid,
            userName = packages.firstOrNull() ?: "",
            processPath = "",
            processPaths = emptyList(),
            androidPackageNames = packages,
        )
    }

    override fun startDefaultInterfaceMonitor(listener: InterfaceUpdateListenerRef?) {
        DefaultNetworkMonitor.setListener(listener)
    }

    override fun closeDefaultInterfaceMonitor(listener: InterfaceUpdateListenerRef?) {
        DefaultNetworkMonitor.setListener(null)
        if (listener != null) runCatching { listener.close() }
    }

    override fun getInterfaces(): List<LibboxNetworkInterface> {
        val connectivity = getSystemService(ConnectivityManager::class.java)
            ?: return emptyList()
        val networkInterfaces = NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()
        val interfaces = mutableListOf<LibboxNetworkInterface>()
        for (network in connectivity.allNetworks) {
            val linkProperties = connectivity.getLinkProperties(network) ?: continue
            val capabilities = connectivity.getNetworkCapabilities(network) ?: continue
            val name = linkProperties.interfaceName ?: continue
            val networkInterface = networkInterfaces.find { it.name == name } ?: continue
            val dnsServer = linkProperties.dnsServers.mapNotNull { it.hostAddress }
            val dnsSearchDomain = linkProperties.domains
                ?.split(Regex("""[,\s]+"""))
                ?.filter { it.isNotEmpty() }
                .orEmpty()
            val gateway = linkProperties.routes
                .filter { it.destination.prefixLength == 0 }
                .mapNotNull { it.gateway }
                .filterNot { it.isAnyLocalAddress }
                .mapNotNull { it.hostAddress }
            val type = when {
                capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> InterfaceTypeWIFI
                capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> InterfaceTypeCellular
                capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> InterfaceTypeEthernet
                else -> InterfaceTypeOther
            }
            val mtu = runCatching { networkInterface.mtu }.getOrDefault(0)
            val addresses = networkInterface.interfaceAddresses.map { it.toPrefix() }
            var flags = 0
            if (capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
                flags = flags or OsConstants.IFF_UP or OsConstants.IFF_RUNNING
            }
            if (runCatching { networkInterface.isLoopback }.getOrDefault(false)) {
                flags = flags or OsConstants.IFF_LOOPBACK
            }
            if (runCatching { networkInterface.isPointToPoint }.getOrDefault(false)) {
                flags = flags or OsConstants.IFF_POINTOPOINT
            }
            if (runCatching { networkInterface.supportsMulticast() }.getOrDefault(false)) {
                flags = flags or OsConstants.IFF_MULTICAST
            }
            val metered = !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            interfaces.add(
                LibboxNetworkInterface(
                    index = networkInterface.index,
                    mtu = mtu,
                    name = name,
                    addresses = addresses,
                    flags = flags,
                    type = type,
                    dnsServer = dnsServer,
                    dnsSearchDomain = dnsSearchDomain,
                    gateway = gateway,
                    metered = metered,
                ),
            )
        }
        return interfaces
    }

    private fun InterfaceAddress.toPrefix(): String =
        if (address is Inet6Address) {
            "${Inet6Address.getByAddress(address.address).hostAddress}/$networkPrefixLength"
        } else {
            "${address.hostAddress}/$networkPrefixLength"
        }

    override fun underNetworkExtension(): Boolean = false

    override fun underAppStore(): Boolean = false

    override fun includeAllNetworks(): Boolean = false

    override fun clearDNSCache() {
    }

    override fun readWIFIState(): WIFIState {
        @Suppress("DEPRECATION")
        val wifiInfo = getSystemService(WifiManager::class.java)?.connectionInfo
            ?: return WIFIState("", "")
        var ssid = wifiInfo.ssid ?: ""
        if (ssid == "<unknown ssid>") return WIFIState("", "")
        if (ssid.startsWith("\"") && ssid.endsWith("\"") && ssid.length >= 2) {
            ssid = ssid.substring(1, ssid.length - 1)
        }
        return WIFIState(ssid, wifiInfo.bssid ?: "")
    }

    override fun sendNotification(notification: Notification) {
        BoxCore.sendCoreNotification(this, notification)
    }

    override fun cancelNotification(identifier: String, typeID: Int) {
        BoxCore.cancelCoreNotification(this, identifier, typeID)
    }

    override fun startNeighborMonitor(listener: NeighborUpdateListenerRef?) {
        // Neighbor table needs root on Android; nothing to report.
    }

    override fun closeNeighborMonitor(listener: NeighborUpdateListenerRef?) {
        if (listener != null) runCatching { listener.close() }
    }

    override fun registerMyInterface(name: String) {
    }

    override fun tailscaleHostname(): String =
        Settings.Global.getString(contentResolver, Settings.Global.DEVICE_NAME)
            ?.takeIf { it.isNotBlank() }
            ?: "${Build.MANUFACTURER} ${Build.MODEL}"

    // -- refused: root-only platform features -------------------------------------

    override fun usePlatformShell(): Boolean = false

    override fun checkPlatformShell() {
        throw UnsupportedOperationException("platform shell is not supported")
    }

    override fun openShellSession(
        user: PlatformUser,
        command: String,
        environ: List<String>,
        term: String,
        rows: Int,
        cols: Int,
    ): ShellSession {
        throw UnsupportedOperationException("platform shell is not supported")
    }

    override fun lookupUser(username: String): PlatformUser {
        throw UnsupportedOperationException("platform shell is not supported")
    }

    override fun lookupSFTPServer(): String {
        throw UnsupportedOperationException("platform shell is not supported")
    }

    override fun readSystemSSHHostKey(): String {
        throw UnsupportedOperationException("platform shell is not supported")
    }

    override fun usePlatformBridge(): Boolean = false

    override fun createBridge(options: BridgeOptions): BridgeSession {
        throw UnsupportedOperationException("platform bridge is not supported")
    }

    override fun usePlatformAutoRedirect(): Boolean = false

    override fun createAutoRedirect(
        options: ByteArray,
        handler: AutoRedirectHandlerRef?,
    ): AutoRedirectSession {
        throw UnsupportedOperationException("auto-redirect is not supported")
    }
}
