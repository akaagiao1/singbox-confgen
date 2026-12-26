package io.github.akaagiao1.confgen

import android.net.DnsResolver
import android.os.Build
import android.os.CancellationSignal
import android.system.ErrnoException
import androidx.annotation.RequiresApi
import io.nekohasekai.libbox.LocalDNSExchangeResult
import io.nekohasekai.libbox.LocalDNSLookupResult
import io.nekohasekai.libbox.LocalDNSTransport
import java.net.InetAddress
import java.net.UnknownHostException
import java.util.concurrent.Executors
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.coroutines.suspendCoroutine

/**
 * The "local" DNS transport for libbox: queries run on the underlying network
 * (outside the tunnel) through the system resolver, so direct domains get
 * nearby answers. Adapted from SFA's LocalResolver without coroutines.
 */
object LocalResolver : LocalDNSTransport {
    private const val RCODE_NXDOMAIN = 3
    private val executor = Executors.newCachedThreadPool()

    override fun raw(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q

    @RequiresApi(Build.VERSION_CODES.Q)
    override suspend fun exchange(message: ByteArray): LocalDNSExchangeResult {
        val network = DefaultNetworkMonitor.defaultNetwork
            ?: error("missing default interface")
        return suspendCoroutine { continuation ->
            val signal = CancellationSignal()
            val callback = object : DnsResolver.Callback<ByteArray> {
                override fun onAnswer(answer: ByteArray, rcode: Int) {
                    if (rcode == 0) {
                        continuation.resume(
                            LocalDNSExchangeResult(message = answer, rcode = 0, errno = 0),
                        )
                    } else {
                        continuation.resume(
                            LocalDNSExchangeResult(message = ByteArray(0), rcode = rcode, errno = 0),
                        )
                    }
                }

                override fun onError(error: DnsResolver.DnsException) {
                    val cause = error.cause
                    if (cause is ErrnoException) {
                        continuation.resume(
                            LocalDNSExchangeResult(message = ByteArray(0), rcode = 0, errno = cause.errno),
                        )
                    } else {
                        continuation.resumeWithException(error)
                    }
                }
            }
            DnsResolver.getInstance().rawQuery(
                network,
                message,
                DnsResolver.FLAG_NO_RETRY,
                executor,
                signal,
                callback,
            )
        }
    }

    override suspend fun lookup(network: String, domain: String): LocalDNSLookupResult {
        val defaultNetwork = DefaultNetworkMonitor.defaultNetwork
            ?: error("missing default interface")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            return lookupQ(defaultNetwork, network, domain)
        }
        return suspendCoroutine { continuation ->
            executor.execute {
                try {
                    val answer = defaultNetwork.getAllByName(domain)
                    continuation.resume(
                        LocalDNSLookupResult(
                            addresses = answer.mapNotNull { it.hostAddress },
                            rcode = 0,
                            errno = 0,
                        ),
                    )
                } catch (_: UnknownHostException) {
                    continuation.resume(
                        LocalDNSLookupResult(addresses = emptyList(), rcode = RCODE_NXDOMAIN, errno = 0),
                    )
                } catch (e: Throwable) {
                    continuation.resumeWithException(e)
                }
            }
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private suspend fun lookupQ(
        defaultNetwork: android.net.Network,
        network: String,
        domain: String,
    ): LocalDNSLookupResult = suspendCoroutine { continuation ->
        val signal = CancellationSignal()
        val callback = object : DnsResolver.Callback<Collection<InetAddress>> {
            override fun onAnswer(answer: Collection<InetAddress>, rcode: Int) {
                if (rcode == 0) {
                    @Suppress("UNCHECKED_CAST")
                    val addresses = (answer as Collection<InetAddress?>).mapNotNull { it?.hostAddress }
                    continuation.resume(
                        LocalDNSLookupResult(addresses = addresses, rcode = 0, errno = 0),
                    )
                } else {
                    continuation.resume(
                        LocalDNSLookupResult(addresses = emptyList(), rcode = rcode, errno = 0),
                    )
                }
            }

            override fun onError(error: DnsResolver.DnsException) {
                val cause = error.cause
                if (cause is ErrnoException) {
                    continuation.resume(
                        LocalDNSLookupResult(addresses = emptyList(), rcode = 0, errno = cause.errno),
                    )
                } else {
                    continuation.resumeWithException(error)
                }
            }
        }
        val type = when {
            network.endsWith("4") -> DnsResolver.TYPE_A
            network.endsWith("6") -> DnsResolver.TYPE_AAAA
            else -> null
        }
        if (type != null) {
            DnsResolver.getInstance().query(
                defaultNetwork, domain, type, DnsResolver.FLAG_NO_RETRY, executor, signal, callback,
            )
        } else {
            DnsResolver.getInstance().query(
                defaultNetwork, domain, DnsResolver.FLAG_NO_RETRY, executor, signal, callback,
            )
        }
    }
}
