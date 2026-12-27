package io.github.fei2411.dsbot.system

import android.graphics.Color
import org.json.JSONObject

/** Parsed JS -> Android Live Activity wire payload (Wire Contract A). */
data class DsBotLivePayload(
  val enabled: Boolean,
  val active: Boolean,
  val isForeground: Boolean,
  val forceRefresh: Boolean = false,
  val locale: String?,
  val content: DsBotLiveContent?,
)

/** Immutable visual & routing state rendered into Android 16 Live Updates and HyperOS Focus notifications. */
data class DsBotLiveContent(
  val kind: Kind,
  val title: String,
  val text: String,
  val publicText: String,
  val chip: String?,
  val focusChip: String?,
  val badgeCount: Int,
  val sinceMs: Long?,
  val accentColor: Int,
  val character: String?,
  val preview: Boolean,
  val deepLink: String?,
  val eventId: String?,
  val locale: String,
  val staleLabel: String?,
) {
  enum class Kind(val wire: String) {
    RUNNING("running"),
    WAITING("waiting"),
    DONE("done"),
    FAILED("failed");

    companion object {
      fun parse(wire: String?): Kind? = entries.firstOrNull { it.wire == wire }
    }
  }

  val busy: Boolean get() = kind == Kind.RUNNING
  val ending: Boolean get() = kind == Kind.DONE || kind == Kind.FAILED

  /**
   * Short status chip passed to Android 16 `setShortCriticalText`.
   * Returns null while `running` with a valid start timestamp so the status-bar pill shows a live chronometer.
   */
  val chipWords: String?
    get() = if (kind == Kind.RUNNING && sinceMs != null) {
      null
    } else {
      chip?.trim()?.takeIf { it.isNotEmpty() }?.take(CHIP_MAX)
    }

  /**
   * Compact label (<= 6 chars) for HyperOS `bigIslandArea`.
   * Prefers `focusChip`, then a word-safe chip fit, then a localized semantic fallback so words are never sliced mid-word.
   */
  val focusWord: String
    get() {
      wordSafeFit(focusChip, FOCUS_MAX)?.let { return it }
      wordSafeFit(chip, FOCUS_MAX)?.let { return it }
      return defaultFocusWord(kind, locale)
    }

  /** Safe generic lock-screen description used when previews are hidden or device is locked. */
  val safeLockText: String
    get() = publicText.ifBlank { defaultPublicText(kind, locale) }

  companion object {
    const val TITLE_MAX = 80
    const val TEXT_MAX = 160
    const val CHIP_MAX = 12
    const val FOCUS_MAX = 6
    const val LINK_MAX = 512
    const val EVENT_ID_MAX = 200

    private const val COLOR_RUNNING = 0xFF4D6BFE.toInt()
    private const val COLOR_WAITING = 0xFFE59819.toInt()
    private const val COLOR_DONE = 0xFF22A06B.toInt()
    private const val COLOR_FAILED = 0xFFD94848.toInt()

    fun parsePayload(payloadJson: String?): DsBotLivePayload? {
      if (payloadJson.isNullOrBlank()) return null
      val json = try {
        JSONObject(payloadJson)
      } catch (_: Exception) {
        return null
      }
      val enabled = json.optBoolean("enabled", false)
      val active = json.optBoolean("active", false)
      val isForeground = json.optBoolean("isForeground", false)
      val forceRefresh = json.optBoolean("forceRefresh", false)
      val rawLocale = optTrimmed(json, "locale", 16)
      val normalizedLocale = DsBotNotifyHelper.normalizeLocale(rawLocale)
      if (!enabled || !active) {
        return DsBotLivePayload(
          enabled = enabled,
          active = active,
          isForeground = isForeground,
          forceRefresh = forceRefresh,
          locale = normalizedLocale,
          content = null,
        )
      }
      val kind = Kind.parse(optTrimmed(json, "kind", 24)) ?: return DsBotLivePayload(
        enabled = enabled,
        active = false,
        isForeground = isForeground,
        forceRefresh = forceRefresh,
        locale = normalizedLocale,
        content = null,
      )
      val effectiveLocale = normalizedLocale ?: DsBotNotifyHelper.resolveSystemLocale()
      val title = optTrimmed(json, "title", TITLE_MAX) ?: "DS Bot"
      val text = optTrimmed(json, "text", TEXT_MAX) ?: ""
      val publicText = optTrimmed(json, "publicText", TEXT_MAX) ?: defaultPublicText(kind, effectiveLocale)
      val chip = optTrimmed(json, "chip", CHIP_MAX)
      val focusChip = optTrimmed(json, "focusChip", CHIP_MAX)
      val badgeCount = json.optInt("badgeCount", 0).coerceAtLeast(0)
      val rawSince = if (json.has("sinceMs") && !json.isNull("sinceMs")) json.optLong("sinceMs", 0L) else 0L
      val sinceMs = rawSince.takeIf { it > 0L }
      val accentColor = parseAccentColor(optTrimmed(json, "accentHex", 16), kind)
      val character = optTrimmed(json, "character", 48)
      val preview = if (json.has("preview") && !json.isNull("preview")) json.optBoolean("preview", true) else true
      val deepLink = optTrimmed(json, "deepLink", LINK_MAX)?.takeIf { it.startsWith("dsbot://") }
      val eventId = optTrimmed(json, "eventId", EVENT_ID_MAX)
      val staleLabel = optTrimmed(json, "staleLabel", 80)

      val content = DsBotLiveContent(
        kind = kind,
        title = title,
        text = text,
        publicText = publicText,
        chip = chip,
        focusChip = focusChip,
        badgeCount = badgeCount,
        sinceMs = sinceMs,
        accentColor = accentColor,
        character = character,
        preview = preview,
        deepLink = deepLink,
        eventId = eventId,
        locale = effectiveLocale,
        staleLabel = staleLabel,
      )
      return DsBotLivePayload(
        enabled = true,
        active = true,
        isForeground = isForeground,
        forceRefresh = forceRefresh,
        locale = normalizedLocale,
        content = content,
      )
    }

    fun defaultAccentColor(kind: Kind): Int = when (kind) {
      Kind.RUNNING -> COLOR_RUNNING
      Kind.WAITING -> COLOR_WAITING
      Kind.DONE -> COLOR_DONE
      Kind.FAILED -> COLOR_FAILED
    }

    private fun parseAccentColor(hex: String?, kind: Kind): Int {
      if (hex.isNullOrBlank()) return defaultAccentColor(kind)
      val candidate = if (hex.startsWith("#")) hex else "#$hex"
      if (candidate.length != 7 && candidate.length != 9) return defaultAccentColor(kind)
      return try {
        Color.parseColor(candidate)
      } catch (_: Exception) {
        defaultAccentColor(kind)
      }
    }

    private fun optTrimmed(json: JSONObject, key: String, maxLen: Int): String? {
      if (!json.has(key) || json.isNull(key)) return null
      val value = json.optString(key, "").trim()
      if (value.isEmpty()) return null
      return if (value.length <= maxLen) value else value.substring(0, maxLen)
    }

    internal fun wordSafeFit(raw: String?, limit: Int): String? {
      val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
      if (trimmed.length <= limit) return trimmed
      // For multi-word labels, keep the first complete word only if it fits cleanly.
      val firstWord = trimmed.split(Regex("\\s+")).firstOrNull()?.takeIf { it.isNotEmpty() }
      if (firstWord != null && firstWord.length <= limit) return firstWord
      // For CJK strings without whitespace, truncate cleanly up to the limit.
      val isCjk = trimmed.any { ch -> ch in '\u4E00'..'\u9FFF' || ch in '\u3400'..'\u4DBF' || ch in '\uF900'..'\uFAFF' }
      if (isCjk) return trimmed.take(limit)
      return null
    }

    private fun defaultFocusWord(kind: Kind, locale: String): String = when (locale) {
      "zh" -> when (kind) {
        Kind.RUNNING -> "工作中"
        Kind.WAITING -> "待处理"
        Kind.DONE -> "已完成"
        Kind.FAILED -> "已失败"
      }
      "zh-TW" -> when (kind) {
        Kind.RUNNING -> "工作中"
        Kind.WAITING -> "待處理"
        Kind.DONE -> "已完成"
        Kind.FAILED -> "已失敗"
      }
      "ja" -> when (kind) {
        Kind.RUNNING -> "作業"
        Kind.WAITING -> "要対応"
        Kind.DONE -> "完了"
        Kind.FAILED -> "失敗"
      }
      "ko" -> when (kind) {
        Kind.RUNNING -> "작업 중"
        Kind.WAITING -> "확인"
        Kind.DONE -> "완료"
        Kind.FAILED -> "실패"
      }
      "es" -> when (kind) {
        Kind.RUNNING -> "Activo"
        Kind.WAITING -> "Acción"
        Kind.DONE -> "Listo"
        Kind.FAILED -> "Error"
      }
      "fr" -> when (kind) {
        Kind.RUNNING -> "Actif"
        Kind.WAITING -> "Action"
        Kind.DONE -> "Fini"
        Kind.FAILED -> "Échec"
      }
      "de" -> when (kind) {
        Kind.RUNNING -> "Aktiv"
        Kind.WAITING -> "Aktion"
        Kind.DONE -> "Fertig"
        Kind.FAILED -> "Fehler"
      }
      else -> when (kind) {
        Kind.RUNNING -> "Busy"
        Kind.WAITING -> "Action"
        Kind.DONE -> "Done"
        Kind.FAILED -> "Failed"
      }
    }

    private fun defaultPublicText(kind: Kind, locale: String): String = when (locale) {
      "zh" -> when (kind) {
        Kind.RUNNING -> "Bot 正在处理任务"
        Kind.WAITING -> "有需要你处理的事项"
        Kind.DONE -> "任务已完成"
        Kind.FAILED -> "任务遇到问题"
      }
      "zh-TW" -> when (kind) {
        Kind.RUNNING -> "Bot 正在處理任務"
        Kind.WAITING -> "有需要你處理的事項"
        Kind.DONE -> "任務已完成"
        Kind.FAILED -> "任務遇到問題"
      }
      "ja" -> when (kind) {
        Kind.RUNNING -> "Bot が作業中です"
        Kind.WAITING -> "確認が必要な項目があります"
        Kind.DONE -> "タスクが完了しました"
        Kind.FAILED -> "タスクに問題が発生しました"
      }
      "ko" -> when (kind) {
        Kind.RUNNING -> "Bot이 작업 중입니다"
        Kind.WAITING -> "확인이 필요한 항목이 있습니다"
        Kind.DONE -> "작업이 완료되었습니다"
        Kind.FAILED -> "작업에 문제가 발생했습니다"
      }
      "es" -> when (kind) {
        Kind.RUNNING -> "El Bot está trabajando"
        Kind.WAITING -> "Esperando tu respuesta"
        Kind.DONE -> "Tarea completada"
        Kind.FAILED -> "La tarea requiere atención"
      }
      "fr" -> when (kind) {
        Kind.RUNNING -> "Le Bot est au travail"
        Kind.WAITING -> "En attente de votre réponse"
        Kind.DONE -> "Tâche terminée"
        Kind.FAILED -> "La tâche requiert votre attention"
      }
      "de" -> when (kind) {
        Kind.RUNNING -> "Bot arbeitet"
        Kind.WAITING -> "Wartet auf deine Eingabe"
        Kind.DONE -> "Aufgabe abgeschlossen"
        Kind.FAILED -> "Aufgabe erfordert Aufmerksamkeit"
      }
      else -> when (kind) {
        Kind.RUNNING -> "Bot is working"
        Kind.WAITING -> "Waiting for your input"
        Kind.DONE -> "Task finished"
        Kind.FAILED -> "Task needs attention"
      }
    }
  }
}
