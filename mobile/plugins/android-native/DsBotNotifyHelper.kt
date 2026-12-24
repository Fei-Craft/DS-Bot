package io.github.fei2411.dsbot.system

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Build
import android.os.PersistableBundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import io.github.fei2411.dsbot.MainActivity
import io.github.fei2411.dsbot.R
import java.util.Locale
import java.util.UUID

object DsBotNotifyHelper {
  const val CHANNEL_NEEDS_YOU = "dsbot_needs_you"
  const val CHANNEL_REPLIES = "dsbot_replies"
  const val CHANNEL_BACKGROUND = "dsbot_background"
  const val CHANNEL_LIVE = "dsbot_live"
  const val BG_NOTIFICATION_ID = 4100
  const val LIVE_NOTIFICATION_ID = 4101
  const val SYNC_JOB_ID = 4201
  private const val PUSH_JOB_ID_START = 4300
  private const val PUSH_JOB_SLOTS = 32
  private const val PREFS_NAME = "dsbot_native_notifications"

  const val KEY_BG_MODE = "bg_mode" // "off" | "periodic" | "instant"
  const val KEY_BG_TITLE = "bg_title"
  const val KEY_BG_SUBTITLE = "bg_subtitle"
  const val KEY_LIVE_ENABLED = "live_enabled"
  const val KEY_LOCALE = "locale"
  const val KEY_LOCALE_FOLLOW_SYSTEM = "locale_follow_system"
  private const val KEY_LOCALE_SCHEMA_VERSION = "locale_schema_version"
  private const val LOCALE_SCHEMA_VERSION = 2
  const val KEY_UP_DISTRIBUTOR = "up_distributor"
  const val KEY_UP_TOKEN = "up_token"
  const val KEY_UP_ENDPOINT = "up_endpoint"
  const val KEY_UP_ERROR = "up_error"
  const val KEY_UP_DISABLED = "up_disabled"
  private const val KEY_PUSH_SLOT = "push_slot"

  @Volatile var uiMounted: Boolean = false
  @Volatile var uiForeground: Boolean = false

  fun prefs(context: Context): SharedPreferences =
    context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  fun smallIconRes(): Int = R.drawable.ic_dsbot_notification

  private data class ChannelCopy(
    val needsYouName: String,
    val needsYouDesc: String,
    val repliesName: String,
    val repliesDesc: String,
    val bgName: String,
    val bgDesc: String,
    val liveName: String,
    val liveDesc: String,
    val bgActiveSubtitle: String,
  )

  fun normalizeLocale(raw: String?): String? {
    val trimmed = raw?.trim()?.replace('_', '-')?.lowercase(Locale.US) ?: return null
    if (trimmed.isEmpty() || trimmed == "auto" || trimmed == "system") return null
    return when {
      trimmed == "zh-tw" || trimmed == "zh-hk" || trimmed == "zh-mo" ||
        trimmed.startsWith("zh-hant") -> "zh-TW"
      trimmed.startsWith("zh") -> "zh"
      trimmed.startsWith("ja") -> "ja"
      trimmed.startsWith("ko") -> "ko"
      trimmed.startsWith("es") -> "es"
      trimmed.startsWith("fr") -> "fr"
      trimmed.startsWith("de") -> "de"
      trimmed.startsWith("en") -> "en"
      else -> null
    }
  }

  fun resolveSystemLocale(locale: Locale = Locale.getDefault()): String {
    val tag = locale.toLanguageTag()
    normalizeLocale(tag)?.let { return it }
    val lang = locale.language.lowercase(Locale.US)
    if (lang == "zh") {
      val script = locale.script.lowercase(Locale.US)
      val country = locale.country.uppercase(Locale.US)
      return if (script == "hant" || country == "TW" || country == "HK" || country == "MO") "zh-TW" else "zh"
    }
    return normalizeLocale(lang) ?: "en"
  }

  private fun persistLocalePreference(p: SharedPreferences, localeOverride: String) {
    val trimmed = localeOverride.trim()
    val normalized = normalizeLocale(trimmed)
    if (normalized != null) {
      p.edit()
        .putString(KEY_LOCALE, normalized)
        .putBoolean(KEY_LOCALE_FOLLOW_SYSTEM, false)
        .putInt(KEY_LOCALE_SCHEMA_VERSION, LOCALE_SCHEMA_VERSION)
        .apply()
    } else if (trimmed.isEmpty() || trimmed.equals("auto", ignoreCase = true) || trimmed.equals("system", ignoreCase = true)) {
      p.edit()
        .remove(KEY_LOCALE)
        .putBoolean(KEY_LOCALE_FOLLOW_SYSTEM, true)
        .putInt(KEY_LOCALE_SCHEMA_VERSION, LOCALE_SCHEMA_VERSION)
        .apply()
    }
  }

  fun resolveEffectiveLocale(context: Context): String {
    val p = prefs(context)
    val systemLocale = resolveSystemLocale()
    if (p.getInt(KEY_LOCALE_SCHEMA_VERSION, 0) >= LOCALE_SCHEMA_VERSION) {
      if (p.getBoolean(KEY_LOCALE_FOLLOW_SYSTEM, false)) {
        return systemLocale
      }
      return normalizeLocale(p.getString(KEY_LOCALE, null)) ?: systemLocale
    }
    // Pre-v2 legacy preferences (before JS performs its first v2 sync):
    // v1 persisted resolved "zh"/"en" even in follow-system mode without a
    // separate follow-system flag. Do not guess or prematurely consume
    // KEY_LOCALE_SCHEMA_VERSION here; only clear KEY_LOCALE when it already
    // equals resolveSystemLocale() (safe no-op for the current effective locale),
    // and defer committing KEY_LOCALE_FOLLOW_SYSTEM + LOCALE_SCHEMA_VERSION until
    // JS calls ensureChannels(context, localeOverride) with the authoritative preference.
    val stored = normalizeLocale(p.getString(KEY_LOCALE, null))
    if ((stored == "zh" || stored == "en") && stored == systemLocale) {
      p.edit().remove(KEY_LOCALE).apply()
      return systemLocale
    }
    return stored ?: systemLocale
  }

  private fun channelCopyFor(locale: String): ChannelCopy = when (locale) {
    "zh" -> ChannelCopy(
      needsYouName = "等你处理",
      needsYouDesc = "审批、提问、密钥与浏览器接管提醒",
      repliesName = "回复与完成",
      repliesDesc = "Bot 私聊回复、群聊消息与任务完成提醒",
      bgName = "后台连接",
      bgDesc = "保持实时后台提醒连接",
      liveName = "实时活动",
      liveDesc = "在状态栏、锁屏与灵动岛显示 Bot 实时进度",
      bgActiveSubtitle = "后台实时通知已开启",
    )
    "zh-TW" -> ChannelCopy(
      needsYouName = "等你處理",
      needsYouDesc = "審批、提問、金鑰與瀏覽器接管提醒",
      repliesName = "回覆與完成",
      repliesDesc = "Bot 私聊回覆、群聊訊息與任務完成提醒",
      bgName = "後台連線",
      bgDesc = "保持即時後台提醒連線",
      liveName = "即時活動",
      liveDesc = "在狀態列、鎖定畫面與動態島顯示 Bot 即時進度",
      bgActiveSubtitle = "後台即時通知已開啟",
    )
    "ja" -> ChannelCopy(
      needsYouName = "対応待ち",
      needsYouDesc = "承認、質問、シークレット、ブラウザ引き継ぎの通知",
      repliesName = "返信と完了",
      repliesDesc = "Bot の返信、グループメッセージ、タスク完了の通知",
      bgName = "バックグラウンド接続",
      bgDesc = "リアルタイムのバックグラウンド通知接続を維持します",
      liveName = "ライブアクティビティ",
      liveDesc = "ステータスバー、ロック画面、Dynamic Island に Bot の進行状況を表示します",
      bgActiveSubtitle = "バックグラウンド通知が有効です",
    )
    "ko" -> ChannelCopy(
      needsYouName = "확인 필요",
      needsYouDesc = "승인, 질문, 시크릿 및 브라우저 인계 알림",
      repliesName = "답장 및 완료",
      repliesDesc = "Bot 답장, 그룹 메시지 및 작업 완료 알림",
      bgName = "백그라운드 연결",
      bgDesc = "실시간 백그라운드 알림 연결을 유지합니다",
      liveName = "실시간 현황",
      liveDesc = "상태 표시줄, 잠금 화면 및 Dynamic Island에 Bot 진행 상황을 표시합니다",
      bgActiveSubtitle = "백그라운드 알림 활성화됨",
    )
    "es" -> ChannelCopy(
      needsYouName = "Te necesita",
      needsYouDesc = "Aprobaciones, preguntas, secretos y entregas del navegador",
      repliesName = "Respuestas y finalizaciones",
      repliesDesc = "Respuestas de Bots, mensajes de grupo y tareas terminadas",
      bgName = "Conexión en segundo plano",
      bgDesc = "Mantiene conectadas las notificaciones en tiempo real en segundo plano",
      liveName = "Actividad en directo",
      liveDesc = "Muestra el progreso del Bot en la barra de estado, pantalla de bloqueo y Dynamic Island",
      bgActiveSubtitle = "Notificaciones en segundo plano activas",
    )
    "fr" -> ChannelCopy(
      needsYouName = "Vous attend",
      needsYouDesc = "Approbations, questions, secrets et relais navigateur",
      repliesName = "Réponses et tâches terminées",
      repliesDesc = "Réponses des Bots, messages de groupe et tâches terminées",
      bgName = "Connexion en arrière-plan",
      bgDesc = "Maintient les notifications en temps réel en arrière-plan",
      liveName = "Activité en direct",
      liveDesc = "Affiche la progression du Bot dans la barre d’état, l’écran verrouillé et Dynamic Island",
      bgActiveSubtitle = "Notifications en arrière-plan actives",
    )
    "de" -> ChannelCopy(
      needsYouName = "Braucht dich",
      needsYouDesc = "Genehmigungen, Fragen, Geheimnisse und Browser-Übergaben",
      repliesName = "Antworten & Abschlüsse",
      repliesDesc = "Bot-Antworten, Gruppennachrichten und abgeschlossene Aufgaben",
      bgName = "Hintergrundverbindung",
      bgDesc = "Hält Echtzeit-Hintergrundbenachrichtigungen verbunden",
      liveName = "Live-Aktivität",
      liveDesc = "Zeigt den Live-Fortschritt des Bots in Statusleiste, Sperrbildschirm und Dynamic Island",
      bgActiveSubtitle = "Hintergrundbenachrichtigungen aktiv",
    )
    else -> ChannelCopy(
      needsYouName = "Needs you",
      needsYouDesc = "Approvals, questions, secrets, and browser handoffs",
      repliesName = "Replies & updates",
      repliesDesc = "Bot replies, group messages, and finished tasks",
      bgName = "Background connection",
      bgDesc = "Keeps real-time background notifications connected",
      liveName = "Live activity",
      liveDesc = "Shows live Bot progress in the status bar, lock screen, and Dynamic Island",
      bgActiveSubtitle = "Background notifications active",
    )
  }

  fun defaultBackgroundSubtitle(context: Context): String =
    channelCopyFor(resolveEffectiveLocale(context)).bgActiveSubtitle

  fun ensureChannels(context: Context, localeOverride: String? = null) {
    val p = prefs(context)
    if (localeOverride != null) {
      persistLocalePreference(p, localeOverride)
    }
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    val copy = channelCopyFor(resolveEffectiveLocale(context))

    val needsYou = NotificationChannel(
      CHANNEL_NEEDS_YOU,
      copy.needsYouName,
      NotificationManager.IMPORTANCE_HIGH,
    ).apply {
      description = copy.needsYouDesc
      enableVibration(true)
      setShowBadge(true)
    }

    val replies = NotificationChannel(
      CHANNEL_REPLIES,
      copy.repliesName,
      NotificationManager.IMPORTANCE_DEFAULT,
    ).apply {
      description = copy.repliesDesc
      setShowBadge(true)
    }

    val background = NotificationChannel(
      CHANNEL_BACKGROUND,
      copy.bgName,
      NotificationManager.IMPORTANCE_MIN,
    ).apply {
      description = copy.bgDesc
      setShowBadge(false)
      setSound(null, null)
      enableVibration(false)
    }

    val live = NotificationChannel(
      CHANNEL_LIVE,
      copy.liveName,
      NotificationManager.IMPORTANCE_DEFAULT,
    ).apply {
      description = copy.liveDesc
      setShowBadge(false)
      setSound(null, null)
      enableVibration(false)
      lockscreenVisibility = Notification.VISIBILITY_PRIVATE
    }

    manager.createNotificationChannel(needsYou)
    manager.createNotificationChannel(replies)
    manager.createNotificationChannel(background)
    manager.createNotificationChannel(live)
  }

  fun buildBackgroundNotification(context: Context, title: String, subtitle: String): Notification {
    ensureChannels(context)
    val openIntent = Intent(context, MainActivity::class.java).apply {
      addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }
    val pending = PendingIntent.getActivity(
      context,
      BG_NOTIFICATION_ID,
      openIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    return NotificationCompat.Builder(context, CHANNEL_BACKGROUND)
      .setSmallIcon(smallIconRes())
      .setColor(0xFF4D6BFE.toInt())
      .setContentTitle(title)
      .setContentText(subtitle)
      .setOngoing(true)
      .setSilent(true)
      .setOnlyAlertOnce(true)
      .setPriority(NotificationCompat.PRIORITY_MIN)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setContentIntent(pending)
      .build()
  }

  fun postNoticeNotification(
    context: Context,
    tag: String,
    title: String,
    body: String,
    channel: String,
    targetKind: String,
    targetId: String,
    hostId: String,
    silent: Boolean,
  ): Boolean {
    ensureChannels(context)
    if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false

    val channelId = if (channel == "needs_you") CHANNEL_NEEDS_YOU else CHANNEL_REPLIES
    val uriBuilder = Uri.Builder()
      .scheme("dsbot")
      .authority("open")
      .appendQueryParameter("kind", targetKind)
    if (targetId.isNotEmpty()) uriBuilder.appendQueryParameter("id", targetId)
    if (hostId.isNotEmpty()) uriBuilder.appendQueryParameter("host", hostId)

    val launchIntent = Intent(Intent.ACTION_VIEW, uriBuilder.build(), context, MainActivity::class.java).apply {
      addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }
    val notifId = if (channelId == CHANNEL_NEEDS_YOU) 2 else 1
    val requestCode = (tag.hashCode() * 31) + notifId
    val pending = PendingIntent.getActivity(
      context,
      requestCode,
      launchIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    val builder = NotificationCompat.Builder(context, channelId)
      .setSmallIcon(smallIconRes())
      .setColor(0xFF4D6BFE.toInt())
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setAutoCancel(true)
      .setCategory(NotificationCompat.CATEGORY_MESSAGE)
      .setPriority(if (channelId == CHANNEL_NEEDS_YOU) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
      .setContentIntent(pending)
      .setSilent(silent)

    return try {
      NotificationManagerCompat.from(context).notify(tag, notifId, builder.build())
      true
    } catch (_: SecurityException) {
      false
    }
  }

  fun cancelByTag(context: Context, tag: String) {
    val nm = NotificationManagerCompat.from(context)
    nm.cancel(tag, 1)
    nm.cancel(tag, 2)
  }

  fun schedulePeriodicSync(context: Context, enabled: Boolean): Boolean {
    val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler ?: return false
    if (!enabled) {
      scheduler.cancel(SYNC_JOB_ID)
      return false
    }
    val extras = PersistableBundle().apply { putString("kind", "sync") }
    val info = JobInfo.Builder(SYNC_JOB_ID, ComponentName(context, DsBotSyncJobService::class.java))
      .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
      .setPeriodic(15L * 60L * 1000L)
      .setPersisted(true)
      .setExtras(extras)
      .build()
    return try {
      scheduler.schedule(info) == JobScheduler.RESULT_SUCCESS
    } catch (_: Exception) {
      false
    }
  }

  fun isPeriodicSyncScheduled(context: Context): Boolean {
    val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler ?: return false
    return scheduler.getPendingJob(SYNC_JOB_ID) != null
  }

  fun enqueuePushJob(context: Context, rawPayload: String): Boolean {
    val scheduler = context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as? JobScheduler ?: return false
    val p = prefs(context)
    val slot = (p.getInt(KEY_PUSH_SLOT, 0) + 1) and (PUSH_JOB_SLOTS - 1)
    p.edit().putInt(KEY_PUSH_SLOT, slot).apply()
    val jobId = PUSH_JOB_ID_START + slot
    val extras = PersistableBundle().apply {
      putString("kind", "push")
      putString("rawPayload", rawPayload)
    }
    val builder = JobInfo.Builder(jobId, ComponentName(context, DsBotSyncJobService::class.java))
      .setExtras(extras)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setExpedited(true)
    } else {
      builder.setOverrideDeadline(1_000L)
    }
    return try {
      scheduler.schedule(builder.build()) == JobScheduler.RESULT_SUCCESS
    } catch (_: Exception) {
      false
    }
  }

  fun rotateUnifiedPushToken(context: Context): String {
    val created = UUID.randomUUID().toString()
    prefs(context).edit().putString(KEY_UP_TOKEN, created).apply()
    return created
  }
}
