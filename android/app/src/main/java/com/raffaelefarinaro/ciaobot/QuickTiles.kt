package com.raffaelefarinaro.ciaobot

import android.annotation.SuppressLint
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

/** Quick Settings tiles, the counterpart of the iOS controls. They use the server open in the app. */
abstract class QuickTile(private val action: String) : TileService() {
    override fun onStartListening() {
        val tile = qsTile ?: return
        tile.label = when (action) {
            "chat" -> tr("New chat")
            "voice" -> tr("Voice")
            else -> tr("Dictate")
        }
        if (Build.VERSION.SDK_INT >= 29) tile.subtitle = "Ciaobot"
        tile.state = Tile.STATE_INACTIVE // A button, not a switch.
        tile.updateTile()
    }

    // On a locked phone Android asks for the unlock first, then opens the app. Wrapping this
    // in unlockAndRun loses the launch on Android 16, which is still animating the unlock.
    @SuppressLint("StartActivityAndCollapseDeprecated")
    override fun onClick() {
        val origin = Servers.active(this)
        if (Build.VERSION.SDK_INT >= 34) startActivityAndCollapse(quickIntent(this, origin, action))
        else @Suppress("DEPRECATION") startActivityAndCollapse(quickLaunchIntent(this, origin, action))
    }
}

class ChatTile : QuickTile("chat")
class VoiceTile : QuickTile("voice")
class DictateTile : QuickTile("dictate")
