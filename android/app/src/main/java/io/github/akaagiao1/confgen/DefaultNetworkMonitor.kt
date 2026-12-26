package io.github.akaagiao1.confgen

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import io.nekohasekai.libbox.InterfaceUpdateListenerRef
import java.net.NetworkInterface

/**
 * Tracks the underlying (non-VPN) default network for libbox: it needs the
 * interface name/index for auto-detect, and LocalResolver needs the Network
 * object to run DNS queries outside the tunnel.
 *
 * Simplified from SFA's DefaultNetworkMonitor/DefaultNetworkListener, without
 * coroutines: a plain NetworkCallback on a handler thread.
 */
object DefaultNetworkMonitor {
    private const val TAG = "DefaultNetworkMonitor"

    @Volatile
    var defaultNetwork: Network? = null
        private set

    private val lock = Any()
    private var connectivity: ConnectivityManager? = null
    private var listener: InterfaceUpdateListenerRef? = null
    private var registered = false

    private val callbackHandler: Handler by lazy {
        Handler(HandlerThread("network-callback").apply { start() }.looper)
    }

    private val request: NetworkRequest = NetworkRequest.Builder()
        .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_RESTRICTED)
        .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
        .build()

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            defaultNetwork = network
            notifyListener(network)
        }

        override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
            if (network == defaultNetwork) notifyListener(network)
        }

        override fun onLost(network: Network) {
            if (network == defaultNetwork) {
                defaultNetwork = null
                notifyListener(null)
            }
        }
    }

    fun start(context: Context) {
        synchronized(lock) {
            if (registered) return
            val cm = context.getSystemService(ConnectivityManager::class.java) ?: return
            connectivity = cm
            defaultNetwork = cm.activeNetwork?.takeUnless { isVpn(cm, it) }
            try {
                when {
                    Build.VERSION.SDK_INT >= 31 ->
                        cm.registerBestMatchingNetworkCallback(request, callback, callbackHandler)
                    Build.VERSION.SDK_INT >= 28 ->
                        cm.requestNetwork(request, callback, callbackHandler)
                    else ->
                        cm.registerDefaultNetworkCallback(callback, callbackHandler)
                }
                registered = true
            } catch (e: Exception) {
                Log.e(TAG, "register network callback", e)
            }
        }
        notifyListener(defaultNetwork)
    }

    fun stop() {
        synchronized(lock) {
            if (!registered) return
            registered = false
            runCatching { connectivity?.unregisterNetworkCallback(callback) }
        }
    }

    fun setListener(newListener: InterfaceUpdateListenerRef?) {
        val previous: InterfaceUpdateListenerRef?
        synchronized(lock) {
            previous = listener
            if (previous === newListener) return
            listener = newListener
        }
        if (previous != null && previous !== newListener) {
            runCatching { previous.close() }
        }
        if (newListener != null) notifyListener(defaultNetwork)
    }

    private fun isVpn(cm: ConnectivityManager, network: Network): Boolean {
        val capabilities = cm.getNetworkCapabilities(network) ?: return true
        return capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
    }

    private fun notifyListener(network: Network?) {
        val current = synchronized(lock) { listener } ?: return
        // Interface details may lag the callback; retry briefly like SFA does.
        // Runs on the callback thread or a libbox thread, never the main thread.
        if (network == null) {
            runCatching { current.updateDefaultInterface("", -1, false, false) }
            return
        }
        val cm = connectivity ?: return
        repeat(10) {
            val name = cm.getLinkProperties(network)?.interfaceName
            if (name != null) {
                val index = runCatching { NetworkInterface.getByName(name)?.index }.getOrNull()
                if (index != null) {
                    runCatching { current.updateDefaultInterface(name, index, false, false) }
                    return
                }
            }
            Thread.sleep(100)
        }
    }
}
