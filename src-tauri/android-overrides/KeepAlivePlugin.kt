package com.hakenadu.mobilessh

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class KeepAliveArgs {
  var count: Int = 0
  var lost: Int = 0
  var text: String = ""
  var keepAwake: Boolean = true
}

/**
 * Bridge between the Rust core (`src/keepalive.rs`) and [SshKeepAliveService].
 * Registered from Rust via `register_android_plugin`, not called from JS.
 */
@TauriPlugin
class KeepAlivePlugin(private val activity: Activity) : Plugin(activity) {
  private var askedForNotifications = false

  @Command
  fun update(invoke: Invoke) {
    val args = invoke.parseArgs(KeepAliveArgs::class.java)
    if (args.count > 0) askNotificationPermission()
    SshKeepAliveService.update(activity, args.count, args.lost, args.text, args.keepAwake)
    invoke.resolve(JSObject())
  }

  /** Android 13+: without it the service still runs, but the notification is hidden. */
  private fun askNotificationPermission() {
    if (askedForNotifications || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    askedForNotifications = true
    val permission = Manifest.permission.POST_NOTIFICATIONS
    if (ContextCompat.checkSelfPermission(activity, permission) == PackageManager.PERMISSION_GRANTED) return
    activity.runOnUiThread {
      if (!activity.isFinishing) ActivityCompat.requestPermissions(activity, arrayOf(permission), 4711)
    }
  }
}
