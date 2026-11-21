package com.qrprint.bridge

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Starts the bridge again after the phone reboots or the app is updated. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        val s = Settings(context)
        if (s.running && s.hasServer && s.hasPrinter) BridgeService.start(context)
    }
}
