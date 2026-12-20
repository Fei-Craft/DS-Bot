package io.github.fei2411.dsbot.system

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.common.LifecycleState

class DsBotSpeechModule(private val context: ReactApplicationContext) :
  ReactContextBaseJavaModule(context), LifecycleEventListener {
  companion object {
    const val NAME = "DsBotSpeech"
    private const val READY_EVENT = "DsBotSpeechReady"
    private const val STARTING_TIMEOUT_MS = 10_000L
    private const val FINISHING_TIMEOUT_MS = 10_000L
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var session: Session? = null

  init {
    context.addLifecycleEventListener(this)
  }

  override fun getName(): String = NAME

  private fun onMainThread(action: () -> Unit) {
    if (UiThreadUtil.isOnUiThread()) action() else UiThreadUtil.runOnUiThread { action() }
  }

  @ReactMethod
  fun isAvailable(promise: Promise) = onMainThread {
    promise.resolve(SpeechRecognizer.isRecognitionAvailable(context))
  }

  @ReactMethod
  fun start(requestId: String, promise: Promise) = onMainThread {
    if (context.lifecycleState != LifecycleState.RESUMED) {
      promise.resolve(null)
      return@onMainThread
    }
    if (session != null) {
      promise.reject("failed", "Speech recognition is already running")
      return@onMainThread
    }
    if (!SpeechRecognizer.isRecognitionAvailable(context)) {
      promise.reject("unavailable", "No Android speech recognition service")
      return@onMainThread
    }

    val next = try {
      Session(SpeechRecognizer.createSpeechRecognizer(context), requestId, promise)
    } catch (err: RuntimeException) {
      promise.reject("failed", err)
      return@onMainThread
    }
    session = next
    next.scheduleTimeout(STARTING_TIMEOUT_MS)
    try {
      next.recognizer.setRecognitionListener(next)
      next.recognizer.startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
        putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
      })
    } catch (err: RuntimeException) {
      next.fail(if (err is SecurityException) "permission-denied" else "failed")
    }
  }

  @ReactMethod
  fun stop() = onMainThread {
    session?.stop()
  }

  @ReactMethod
  fun cancel() = onMainThread {
    session?.cancelSession()
  }

  override fun onHostResume() = Unit
  override fun onHostPause() = cancel()
  override fun onHostDestroy() = cancel()

  override fun invalidate() {
    context.removeLifecycleEventListener(this)
    cancel()
    super.invalidate()
  }

  private inner class Session(
    val recognizer: SpeechRecognizer,
    private val requestId: String,
    private val promise: Promise,
  ) : RecognitionListener {
    private var stopping = false
    private var timeoutRunnable: Runnable? = null

    fun scheduleTimeout(delayMs: Long) {
      clearTimeout()
      val runnable = Runnable {
        if (session === this@Session) {
          fail("failed")
        }
      }
      timeoutRunnable = runnable
      mainHandler.postDelayed(runnable, delayMs)
    }

    private fun clearTimeout() {
      timeoutRunnable?.let { mainHandler.removeCallbacks(it) }
      timeoutRunnable = null
    }

    fun stop() {
      if (session !== this || stopping) return
      stopping = true
      scheduleTimeout(FINISHING_TIMEOUT_MS)
      runCatching { recognizer.stopListening() }.onFailure { fail("failed") }
    }

    private fun close(cancelFirst: Boolean = false): Boolean {
      if (session !== this) return false
      session = null
      clearTimeout()
      if (cancelFirst) {
        runCatching { recognizer.cancel() }
      }
      runCatching { recognizer.destroy() }
      return true
    }

    fun complete(text: String?) {
      if (close()) promise.resolve(text)
    }

    fun cancelSession() {
      if (close(cancelFirst = true)) promise.resolve(null)
    }

    fun fail(code: String) {
      if (close(cancelFirst = true)) promise.reject(code, "Android speech recognition did not complete")
    }

    override fun onResults(results: Bundle?) {
      complete(results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty())
    }

    override fun onError(error: Int) {
      fail(when (error) {
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "permission-denied"
        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "no-speech"
        SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE -> "unavailable"
        else -> "failed"
      })
    }

    override fun onReadyForSpeech(params: Bundle?) {
      if (session === this && !stopping) {
        clearTimeout()
        if (context.hasActiveReactInstance()) {
          context.emitDeviceEvent(READY_EVENT, requestId)
        }
      }
    }
    override fun onBeginningOfSpeech() = Unit
    override fun onRmsChanged(rmsdB: Float) = Unit
    override fun onBufferReceived(buffer: ByteArray?) = Unit
    override fun onEndOfSpeech() = Unit
    override fun onPartialResults(partialResults: Bundle?) = Unit
    override fun onEvent(eventType: Int, params: Bundle?) = Unit
  }
}
