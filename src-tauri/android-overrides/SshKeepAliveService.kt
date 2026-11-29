package com.hakenadu.mobilessh

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.Process
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Foreground service that keeps the app process (and with it the Rust SSH
 * core and its TCP connections) alive while the app is in the background,
 * like Termux or JuiceSSH do. It does no work itself: its only job is the
 * persistent notification, which tells Android not to freeze or kill us.
 *
 * Started/updated/stopped from Rust through [KeepAlivePlugin] whenever the
 * number of open SSH sessions changes.
 */
class SshKeepAliveService : Service() {
  companion object {
    private const val TAG = "SshKeepAlive"
    private const val CHANNEL_ID = "ssh_sessions"
    private const val NOTIFICATION_ID = 4711
    private const val ACTION_UPDATE = "com.hakenadu.mobilessh.KEEPALIVE_UPDATE"
    private const val ACTION_EXIT = "com.hakenadu.mobilessh.KEEPALIVE_EXIT"

    @Volatile private var running = false

    fun update(context: Context, count: Int, lost: Int, text: String, keepAwake: Boolean) {
      val app = context.applicationContext
      val intent = Intent(app, SshKeepAliveService::class.java)
      if (count <= 0) {
        app.stopService(intent)
        return
      }
      intent.action = ACTION_UPDATE
      intent.putExtra("count", count).putExtra("lost", lost).putExtra("text", text).putExtra("keepAwake", keepAwake)
      try {
        if (running) app.startService(intent) else ContextCompat.startForegroundService(app, intent)
      } catch (e: Exception) {
        // Android 12+ refuses to start a foreground service from the background.
        // Sessions are only opened from the foreground, so this only hits updates:
        // refresh the notification directly instead.
        Log.w(TAG, "could not start service: $e")
        if (running) {
          ensureChannel(app)
          app.getSystemService(NotificationManager::class.java)
            ?.notify(NOTIFICATION_ID, buildNotification(app, count, lost, text))
        }
      }
    }

    private fun ensureChannel(context: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      val nm = context.getSystemService(NotificationManager::class.java) ?: return
      if (nm.getNotificationChannel(CHANNEL_ID) != null) return
      val channel = NotificationChannel(CHANNEL_ID, "Aktive SSH-Sitzungen", NotificationManager.IMPORTANCE_LOW)
      channel.description = "Hält SSH-Verbindungen offen, während die App im Hintergrund ist"
      channel.setShowBadge(false)
      nm.createNotificationChannel(channel)
    }

    private fun buildNotification(context: Context, count: Int, lost: Int, text: String): Notification {
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      }
      val open = launch?.let { PendingIntent.getActivity(context, 0, it, flags) }
      val exit = PendingIntent.getService(
        context, 1, Intent(context, SshKeepAliveService::class.java).setAction(ACTION_EXIT), flags,
      )
      val title = when {
        count == 1 && lost == 0 -> "1 SSH-Sitzung aktiv"
        lost == 0 -> "$count SSH-Sitzungen aktiv"
        lost == count -> if (count == 1) "SSH-Verbindung unterbrochen" else "$count SSH-Verbindungen unterbrochen"
        else -> "$count SSH-Sitzungen, $lost unterbrochen"
      }
      return NotificationCompat.Builder(context, CHANNEL_ID)
        .setSmallIcon(R.drawable.ic_stat_ssh)
        .setContentTitle(title)
        .setContentText(text)
        .setContentIntent(open)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setShowWhen(false)
        .setSilent(true)
        .setCategory(NotificationCompat.CATEGORY_SERVICE)
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        .addAction(0, "Alle trennen & beenden", exit)
        .build()
    }
  }

  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_EXIT) {
      // Closing the process drops every connection; the server cleans up.
      releaseLocks()
      stopForegroundCompat()
      stopSelf()
      running = false
      Process.killProcess(Process.myPid())
      return START_NOT_STICKY
    }
    val count = intent?.getIntExtra("count", 1) ?: 1
    val lost = intent?.getIntExtra("lost", 0) ?: 0
    val text = intent?.getStringExtra("text") ?: ""
    val keepAwake = intent?.getBooleanExtra("keepAwake", true) ?: true

    ensureChannel(this)
    val notification = buildNotification(this, count, lost, text)
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
      running = true
    } catch (e: Exception) {
      Log.w(TAG, "startForeground failed: $e")
      stopSelf()
      return START_NOT_STICKY
    }
    // Hold the CPU (and Wi-Fi) awake only while every connection is up; a
    // dropped one is reconnected when the user comes back anyway.
    if (keepAwake && lost < count) acquireLocks() else releaseLocks()
    // Not sticky: if Android kills the process anyway, the sessions are gone and
    // restarting an empty service would only show a stale notification.
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    running = false
    releaseLocks()
    super.onDestroy()
  }

  @Suppress("DEPRECATION")
  private fun acquireLocks() {
    if (wakeLock == null) {
      wakeLock = getSystemService(PowerManager::class.java)
        ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "mobilessh:sessions")
        ?.apply { setReferenceCounted(false); acquire() }
    }
    if (wifiLock == null) {
      wifiLock = (applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager)
        ?.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "mobilessh:sessions")
        ?.apply { setReferenceCounted(false); acquire() }
    }
  }

  private fun releaseLocks() {
    wakeLock?.let { if (it.isHeld) it.release() }
    wakeLock = null
    wifiLock?.let { if (it.isHeld) it.release() }
    wifiLock = null
  }

  private fun stopForegroundCompat() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
      stopForeground(STOP_FOREGROUND_REMOVE)
    } else {
      @Suppress("DEPRECATION")
      stopForeground(true)
    }
  }
}
