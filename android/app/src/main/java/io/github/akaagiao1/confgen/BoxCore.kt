package io.github.akaagiao1.confgen

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.ParcelFileDescriptor
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import io.nekohasekai.libbox.CommandClient
import io.nekohasekai.libbox.CommandClientHandler
import io.nekohasekai.libbox.CommandClientOptions
import io.nekohasekai.libbox.CommandGroup
import io.nekohasekai.libbox.CommandLog
import io.nekohasekai.libbox.CommandServer
import io.nekohasekai.libbox.CommandServerHandler
import io.nekohasekai.libbox.CommandStatus
import io.nekohasekai.libbox.ConnectionEvents
import io.nekohasekai.libbox.LogEntry
import io.nekohasekai.libbox.OutboundGroup
import io.nekohasekai.libbox.OutboundGroupItem
import io.nekohasekai.libbox.StatusMessage
import io.nekohasekai.libbox.Notification
import io.nekohasekai.libbox.OverrideOptions
import io.nekohasekai.libbox.SetupOptions
import io.nekohasekai.libbox.SystemProxyStatus
import io.nekohasekai.libbox.newCommandClient
import io.nekohasekai.libbox.newCommandServer
import io.nekohasekai.libbox.newStandaloneCommandClient
import io.nekohasekai.libbox.setup
import io.nekohasekai.libbox.version
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

/**
 * Owns the sing-box core lifecycle: libbox setup, the command server, the
 * saved config, the foreground notification and the status state machine the
 * web UI observes. Adapted from SFA's BoxService, simplified to one profile.
 *
 * All core operations run on a single executor so start/reload/stop can never
 * interleave; libbox callbacks only enqueue work.
 */
object BoxCore : CommandServerHandler {
    private const val TAG = "BoxCore"
    private const val NOTIFICATION_ID = 1
    private const val CHANNEL_SERVICE = "vpn-service"

    const val ACTION_START = "io.github.akaagiao1.confgen.START"
    const val ACTION_STOP = "io.github.akaagiao1.confgen.STOP"

    enum class State { STOPPED, STARTING, STARTED, STOPPING, ERROR }

    data class Status(val state: State, val message: String = "", val startedAt: Long = 0)

    @Volatile
    var status: Status = Status(State.STOPPED)
        private set

    /** MainActivity registers here to push status into the WebView. */
    @Volatile
    var statusListener: ((Status) -> Unit)? = null

    @Volatile
    private var service: ConfgenVpnService? = null

    @Volatile
    var tunFileDescriptor: ParcelFileDescriptor? = null

    private val executor = Executors.newSingleThreadExecutor()
    private val lock = Any()
    private var commandServer: CommandServer? = null
    private var setupDone = false

    fun coreVersion(): String = runCatching { version() }.getOrDefault("unknown")

    // Live stats from the core command client; zero/empty until connected.
    @Volatile private var uplinkRate = 0L
    @Volatile private var downlinkRate = 0L
    @Volatile private var uplinkTotal = 0L
    @Volatile private var downlinkTotal = 0L
    @Volatile private var connectionsIn = 0
    @Volatile private var connectionsOut = 0
    @Volatile private var groupsJson = JSONArray()
    private var statsClient: CommandClient? = null
    private val logBuffer = ArrayDeque<String>()

    fun logsJson(): String {
        val array = JSONArray()
        synchronized(logBuffer) { logBuffer.forEach { array.put(it) } }
        return array.toString()
    }

    fun statusJson(): String = JSONObject()
        .put("state", status.state.name.lowercase())
        .put("message", status.message)
        .put("coreVersion", coreVersion())
        .put("startedAt", status.startedAt)
        .put("uplinkRate", uplinkRate)
        .put("downlinkRate", downlinkRate)
        .put("uplinkTotal", uplinkTotal)
        .put("downlinkTotal", downlinkTotal)
        .put("connectionsIn", connectionsIn)
        .put("connectionsOut", connectionsOut)
        .put("groups", groupsJson)
        .toString()

    private fun notifyStatus() {
        statusListener?.invoke(status)
    }

    /** Subscribe to status + group streams once the core is up. */
    private fun connectStatsClient() {
        synchronized(lock) {
            if (statsClient != null) return
        }
        executor.execute {
            val client = runCatching {
                checkNotNull(
                    newCommandClient(
                        StatsHandler,
                        CommandClientOptions(
                            commands = listOf(CommandStatus, CommandGroup, CommandLog),
                            statusInterval = 1_000_000_000L,
                        ),
                    ),
                ).also { it.connect() }
            }.onFailure { Log.w(TAG, "stats client connect failed", it) }.getOrNull() ?: return@execute
            synchronized(lock) {
                if (status.state == State.STARTED && statsClient == null) {
                    statsClient = client
                } else {
                    runCatching { client.use { it.disconnect() } }
                }
            }
        }
    }

    private fun disconnectStatsClient() {
        val client = synchronized(lock) {
            val current = statsClient
            statsClient = null
            current
        }
        uplinkRate = 0; downlinkRate = 0; uplinkTotal = 0; downlinkTotal = 0
        connectionsIn = 0; connectionsOut = 0; groupsJson = JSONArray()
        if (client != null) {
            Thread { runCatching { client.use { it.disconnect() } } }.start()
        }
    }

    fun urlTest(tag: String): String {
        if (status.state != State.STARTED) return "内核未运行"
        Thread {
            runCatching { checkNotNull(newStandaloneCommandClient()).use { it.urlTest(tag) } }
                .onFailure { Log.w(TAG, "urlTest $tag failed", it) }
        }.start()
        return "ok"
    }

    fun selectOutbound(groupTag: String, itemTag: String): String {
        if (status.state != State.STARTED) return "内核未运行"
        Thread {
            runCatching {
                checkNotNull(newStandaloneCommandClient()).use { it.selectOutbound(groupTag, itemTag) }
            }.onFailure { Log.w(TAG, "selectOutbound failed", it) }
        }.start()
        return "ok"
    }

    private object StatsHandler : CommandClientHandler {
        override fun connected() {}
        override fun disconnected(message: String) {}
        override fun setDefaultLogLevel(level: Int) {}
        override fun clearLogs() {
            synchronized(logBuffer) { logBuffer.clear() }
        }

        override fun writeLogs(messageList: List<LogEntry>) {
            synchronized(logBuffer) {
                for (entry in messageList) {
                    logBuffer.addLast(entry.message)
                    while (logBuffer.size > 500) logBuffer.removeFirst()
                }
            }
        }
        override fun writeOutbounds(message: List<OutboundGroupItem>) {}
        override fun initializeClashMode(modeList: List<String>, currentMode: String) {}
        override fun updateClashMode(newMode: String) {}
        override fun writeConnectionEvents(events: ConnectionEvents?) {}

        override fun writeStatus(message: StatusMessage) {
            uplinkRate = message.uplink
            downlinkRate = message.downlink
            uplinkTotal = message.uplinkTotal
            downlinkTotal = message.downlinkTotal
            connectionsIn = message.connectionsIn
            connectionsOut = message.connectionsOut
            notifyStatus()
        }

        override fun writeGroups(message: List<OutboundGroup>) {
            val array = JSONArray()
            for (group in message) {
                val items = JSONArray()
                for (item in group.items) {
                    items.put(
                        JSONObject()
                            .put("tag", item.tag)
                            .put("type", item.type)
                            .put("delay", item.urlTestDelay),
                    )
                }
                array.put(
                    JSONObject()
                        .put("tag", group.tag)
                        .put("type", group.type)
                        .put("selectable", group.selectable)
                        .put("selected", group.selected)
                        .put("items", items),
                )
            }
            groupsJson = array
            notifyStatus()
        }
    }

    private fun setState(state: State, message: String = "") {
        val startedAt = when (state) {
            State.STARTED -> if (status.state == State.STARTED) status.startedAt else System.currentTimeMillis()
            State.STARTING, State.STOPPING -> status.startedAt
            else -> 0L
        }
        status = Status(state, message, startedAt)
        Log.i(TAG, "state=$state $message")
        statusListener?.invoke(status)
        service?.let { updateForegroundNotification(it) }
    }

    // -- config persistence -------------------------------------------------

    private fun configFile(context: Context): File = File(context.filesDir, "config.json")

    fun saveConfig(context: Context, configJson: String) {
        configFile(context).writeText(configJson)
    }

    private fun readConfig(context: Context): String =
        configFile(context).takeIf { it.exists() }?.readText().orEmpty()

    /**
     * Point the built-in remote rule-sets at the copies bundled in the app.
     * First start cannot download them (no proxy yet, GitHub unreachable
     * direct), which used to fail the whole core start.
     */
    private fun localizeRuleSets(context: Context, configJson: String): String {
        return try {
            val root = JSONObject(configJson)
            val route = root.optJSONObject("route") ?: return configJson
            val sets = route.optJSONArray("rule_set") ?: return configJson
            val dir = File(context.filesDir, "rulesets").apply { mkdirs() }
            var changed = false
            for (i in 0 until sets.length()) {
                val set = sets.optJSONObject(i) ?: continue
                if (set.optString("type") != "remote") continue
                val tag = set.optString("tag")
                val b64 = BundledRuleSets.files[tag] ?: continue
                val file = File(dir, "$tag.srs")
                val bytes = android.util.Base64.decode(b64, android.util.Base64.DEFAULT)
                if (!file.exists()) {
                    file.writeBytes(bytes)
                }
                set.put("type", "local")
                set.put("path", file.absolutePath)
                set.remove("url")
                set.remove("update_interval")
                set.remove("download_detour")
                changed = true
            }
            if (changed) root.toString() else configJson
        } catch (e: Exception) {
            Log.w(TAG, "localizeRuleSets failed, using config as-is", e)
            configJson
        }
    }

    private val ruleSetUrls = mapOf(
        "geoip-cn" to "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geoip/cn.srs",
        "geosite-geolocation-cn" to "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/geolocation-cn.srs",
        "gfwlist" to "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/sing/geo/geosite/gfw.srs",
    )

    /**
     * Once the proxy is up, refresh the bundled rule-sets through it (this
     * app's own traffic rides the TUN, and github is in the gfw list), so the
     * local copies stay current. Failures keep the previous copy.
     */
    private fun refreshRuleSets(context: Context) {
        Thread {
            val dir = File(context.filesDir, "rulesets").apply { mkdirs() }
            for ((tag, url) in ruleSetUrls) {
                try {
                    val conn = java.net.URL(url).openConnection() as java.net.HttpURLConnection
                    conn.connectTimeout = 15000
                    conn.readTimeout = 30000
                    val bytes = conn.inputStream.use { it.readBytes() }
                    if (conn.responseCode == 200 && bytes.size > 1024) {
                        val tmp = File(dir, "$tag.srs.tmp")
                        tmp.writeBytes(bytes)
                        tmp.renameTo(File(dir, "$tag.srs"))
                        Log.i(TAG, "rule-set $tag refreshed (${bytes.size} bytes)")
                    } else {
                        Log.w(TAG, "rule-set $tag refresh HTTP ${conn.responseCode}")
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "rule-set $tag refresh failed: ${e.message}")
                }
            }
        }.start()
    }

    // -- entry points ---------------------------------------------------------

    /**
     * Save [configJson] and make it live: reload in place when already
     * running, otherwise start the VPN service. Caller must have VPN
     * permission already (MainActivity runs the prepare flow first).
     */
    fun applyOrStart(context: Context, configJson: String) {
        saveConfig(context, configJson)
        if (status.state == State.STARTED || status.state == State.STARTING) {
            reload()
            return
        }
        val intent = Intent(context, ConfgenVpnService::class.java).setAction(ACTION_START)
        ContextCompat.startForegroundService(context, intent)
    }

    fun hasSavedConfig(context: Context): Boolean = readConfig(context).isNotBlank()

    /** Quick-settings tile toggle. Returns false when the app must open first. */
    fun toggleFromTile(context: Context): Boolean {
        return when (status.state) {
            State.STARTED, State.STARTING -> { stop(); true }
            State.STOPPED, State.ERROR -> {
                if (!hasSavedConfig(context)) return false
                if (android.net.VpnService.prepare(context) != null) return false
                applyOrStart(context, readConfig(context))
                true
            }
            State.STOPPING -> true
        }
    }

    fun reload() {
        executor.execute {
            val svc = service ?: return@execute
            val server = synchronized(lock) { commandServer } ?: return@execute
            val content = readConfig(svc)
            if (content.isBlank()) {
                setState(State.ERROR, "还没有配置")
                return@execute
            }
            setState(State.STARTING)
            try {
                server.startOrReloadService(localizeRuleSets(svc, content), overrideOptions())
                setState(State.STARTED)
            refreshRuleSets(svc)
                refreshRuleSets(svc)
                connectStatsClient()
            } catch (e: Exception) {
                Log.e(TAG, "reload", e)
                setState(State.ERROR, e.message ?: "内核重载失败")
            }
        }
    }

    fun stop() {
        if (status.state == State.STOPPED) return
        if (status.state == State.ERROR) {
            setState(State.STOPPED)
            service?.let { stopServiceUi(it) }
            return
        }
        setState(State.STOPPING)
        executor.execute { shutdown() }
    }

    fun setDeviceIdle(idle: Boolean) {
        val server = synchronized(lock) { commandServer } ?: return
        executor.execute {
            runCatching { if (idle) server.pause() else server.wake() }
        }
    }

    // -- service lifecycle (called by ConfgenVpnService) ----------------------

    fun attach(svc: ConfgenVpnService) {
        service = svc
    }

    fun detach(svc: ConfgenVpnService) {
        if (service === svc) service = null
    }

    fun onStartCommand(svc: ConfgenVpnService, intent: Intent?): Int {
        attach(svc)
        if (intent?.action == ACTION_STOP) {
            stop()
            return Service.START_NOT_STICKY
        }
        // Must go foreground immediately; the core starts on the executor.
        startForeground(svc)
        if (status.state == State.STARTED || status.state == State.STARTING) {
            return Service.START_NOT_STICKY
        }
        setState(State.STARTING)
        executor.execute { startCore(svc) }
        return Service.START_NOT_STICKY
    }

    fun onRevoke() {
        Log.w(TAG, "VPN revoked")
        stop()
    }

    private fun startCore(svc: ConfgenVpnService) {
        // A stop queued ahead of this start wins; the user can start again.
        if (status.state != State.STARTING) return
        try {
            ensureSetup(svc)
            val server = ensureCommandServer(svc)
            DefaultNetworkMonitor.start(svc)
            val content = readConfig(svc)
            if (content.isBlank()) error("还没有配置：先在界面里填好节点再启动")
            server.startOrReloadService(localizeRuleSets(svc, content), overrideOptions())
            if (server.needWIFIState()) {
                // confgen configs do not use Wi-Fi rules by default; without
                // location permission readWIFIState() just returns empty.
                Log.w(TAG, "core wants Wi-Fi state; SSID may be empty without location permission")
            }
            setState(State.STARTED)
            refreshRuleSets(svc)
            connectStatsClient()
        } catch (e: Exception) {
            Log.e(TAG, "start", e)
            cleanupCore()
            setState(State.ERROR, e.message ?: "内核启动失败")
            stopServiceUi(svc)
        }
    }

    private fun shutdown() {
        cleanupCore()
        val svc = service
        setState(State.STOPPED)
        if (svc != null) stopServiceUi(svc)
    }

    private fun cleanupCore() {
        disconnectStatsClient()
        tunFileDescriptor?.let { pfd ->
            runCatching { pfd.close() }
            tunFileDescriptor = null
        }
        DefaultNetworkMonitor.stop()
        val server = synchronized(lock) {
            val current = commandServer
            commandServer = null
            current
        }
        if (server != null) {
            runCatching { server.closeService() }
                .onFailure { runCatching { server.setError("android: close service: ${it.message}") } }
            runCatching { server.use { it.goClose() } }
        }
    }

    private fun stopServiceUi(svc: ConfgenVpnService) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            svc.stopForeground(Service.STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            svc.stopForeground(true)
        }
        svc.stopSelf()
    }

    private fun ensureSetup(context: Context) {
        synchronized(lock) {
            if (setupDone) return
            val workingDir = File(context.filesDir, "libbox").apply { mkdirs() }
            context.filesDir.mkdirs()
            context.cacheDir.mkdirs()
            setup(
                SetupOptions(
                    basePath = context.filesDir.path,
                    workingPath = workingDir.path,
                    tempPath = context.cacheDir.path,
                    fixAndroidStack = fixAndroidStack(),
                    commandServerListenPort = 0,
                    commandServerSecret = "",
                    logMaxLines = 3000,
                    debug = BuildConfig.DEBUG,
                    crashReportSource = "Confgen",
                    appVersion = BuildConfig.VERSION_CODE.toString(),
                    appMarketingVersion = BuildConfig.VERSION_NAME,
                    oomKillerEnabled = false,
                    oomKillerDisabled = true,
                    oomMemoryLimit = 0,
                    powerReportEnabled = false,
                    platformMetadata = JSONObject().apply {
                        put("os", "Android " + Build.VERSION.RELEASE)
                        put("sdk", Build.VERSION.SDK_INT)
                        put("manufacturer", Build.MANUFACTURER)
                        put("model", Build.MODEL)
                    }.toString(),
                ),
            )
            setupDone = true
        }
    }

    // Same condition as SFA's Bugs.fixAndroidStack (golang/go#68760).
    private fun fixAndroidStack(): Boolean =
        BuildConfig.DEBUG ||
            (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N &&
                Build.VERSION.SDK_INT <= Build.VERSION_CODES.N_MR1) ||
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.P

    private fun ensureCommandServer(svc: ConfgenVpnService): CommandServer {
        synchronized(lock) {
            commandServer?.let { return it }
            val server = checkNotNull(newCommandServer(this, svc))
            try {
                server.start()
            } catch (e: Throwable) {
                runCatching { server.use { it.goClose() } }
                throw e
            }
            commandServer = server
            return server
        }
    }

    private fun overrideOptions(): OverrideOptions =
        OverrideOptions(false, emptyList(), emptyList())

    // -- CommandServerHandler -------------------------------------------------

    override fun serviceStop() {
        Log.i(TAG, "core requested service stop")
        stop()
    }

    override fun serviceReload() {
        reload()
    }

    override fun getSystemProxyStatus(): SystemProxyStatus {
        val svc = service
        return if (svc != null) {
            SystemProxyStatus(svc.systemProxyAvailable, svc.systemProxyEnabled)
        } else {
            SystemProxyStatus(false, false)
        }
    }

    override fun setSystemProxyEnabled(enabled: Boolean) {
        service?.systemProxyEnabled = enabled
        reload()
    }

    override fun triggerNativeCrash() {
        Thread {
            Thread.sleep(200)
            throw RuntimeException("debug native crash")
        }.start()
    }

    override fun writeDebugMessage(message: String) {
        Log.d("sing-box", message)
    }

    override fun connectSSHAgent(): Int = -1

    // -- notifications ----------------------------------------------------------

    private fun startForeground(svc: ConfgenVpnService) {
        val notification = buildServiceNotification(svc)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            svc.startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
        } else {
            svc.startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun updateForegroundNotification(svc: ConfgenVpnService) {
        if (status.state == State.STOPPED || status.state == State.ERROR) return
        val manager = svc.getSystemService(NotificationManager::class.java) ?: return
        manager.notify(NOTIFICATION_ID, buildServiceNotification(svc))
    }

    private fun buildServiceNotification(svc: ConfgenVpnService): android.app.Notification {
        ensureChannel(
            svc,
            CHANNEL_SERVICE,
            svc.getString(R.string.notification_channel_service),
            NotificationManager.IMPORTANCE_LOW,
        )
        val text = when (status.state) {
            State.STARTING -> svc.getString(R.string.status_starting)
            State.STARTED -> svc.getString(R.string.status_started)
            State.STOPPING -> svc.getString(R.string.status_stopping)
            else -> svc.getString(R.string.status_starting)
        }
        val contentIntent = PendingIntent.getActivity(
            svc,
            0,
            Intent(svc, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopIntent = PendingIntent.getService(
            svc,
            1,
            Intent(svc, ConfgenVpnService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(svc, CHANNEL_SERVICE)
            .setSmallIcon(R.drawable.ic_stat_vpn)
            .setContentTitle(svc.getString(R.string.app_name))
            .setContentText(text)
            .setContentIntent(contentIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .addAction(0, svc.getString(R.string.action_stop), stopIntent)
            .build()
    }

    /** Notifications raised by the core itself (PlatformInterface). */
    fun sendCoreNotification(context: Context, notification: Notification) {
        val channel = "core-${notification.typeID}"
        ensureChannel(
            context,
            channel,
            notification.typeName.ifBlank { context.getString(R.string.notification_channel_core) },
            NotificationManager.IMPORTANCE_HIGH,
        )
        val builder = NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_stat_vpn)
            .setContentTitle(notification.title)
            .setContentText(notification.body)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_EVENT)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setShowWhen(false)
        if (notification.subtitle.isNotBlank()) {
            builder.setContentInfo(notification.subtitle)
        }
        if (notification.openURL.isNotBlank()) {
            builder.setContentIntent(
                PendingIntent.getActivity(
                    context,
                    2,
                    Intent(context, MainActivity::class.java).apply {
                        action = Intent.ACTION_VIEW
                        data = Uri.parse(notification.openURL)
                        addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
                    },
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                ),
            )
        }
        context.getSystemService(NotificationManager::class.java)
            ?.notify(notification.identifier, notification.typeID, builder.build())
    }

    fun cancelCoreNotification(context: Context, identifier: String, typeID: Int) {
        context.getSystemService(NotificationManager::class.java)?.cancel(identifier, typeID)
    }

    private fun ensureChannel(context: Context, id: String, name: String, importance: Int) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(id) == null) {
            manager.createNotificationChannel(NotificationChannel(id, name, importance))
        }
    }
}
