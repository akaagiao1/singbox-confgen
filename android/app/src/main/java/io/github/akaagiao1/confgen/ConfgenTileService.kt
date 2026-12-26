package io.github.akaagiao1.confgen

import android.app.PendingIntent
import android.content.Intent
import android.graphics.drawable.Icon
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

/** Quick-settings tile: tap to connect/disconnect without opening the app. */
class ConfgenTileService : TileService() {
    override fun onStartListening() {
        super.onStartListening()
        updateTile()
    }

    override fun onClick() {
        super.onClick()
        if (!BoxCore.toggleFromTile(this)) {
            // No saved config or VPN permission not granted yet: open the app.
            val intent = Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startActivityAndCollapse(
                    PendingIntent.getActivity(
                        this, 0, intent,
                        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
                    ),
                )
            } else {
                @Suppress("DEPRECATION")
                startActivityAndCollapse(intent)
            }
            return
        }
        updateTile()
    }

    private fun updateTile() {
        val tile = qsTile ?: return
        val running = BoxCore.status.state == BoxCore.State.STARTED ||
            BoxCore.status.state == BoxCore.State.STARTING
        tile.state = if (running) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        tile.label = "Confgen"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            tile.subtitle = if (running) "已连接" else "未连接"
        }
        tile.icon = Icon.createWithResource(this, R.drawable.ic_stat_vpn)
        tile.updateTile()
    }
}
