package expo.modules.t3agentnotifications

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.AtomicFile
import android.util.Base64
import androidx.core.app.RemoteInput
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import kotlin.concurrent.thread
import org.json.JSONObject

/** Sends an answer given on a notification straight to its server, without the app or its session. */
internal object PushAnswers {
  const val ALLOW = "allow"
  const val DENY = "deny"
  const val REPLY = "reply"
  const val TEXT = "text"
  private const val ROUTE = "/api/notifications/answer"
  private const val TIMEOUT_MS = 4000
  private const val MAX_RESPONSE = 16 * 1024
  private const val FLAGS = Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP

  class Approval(val text: String, val allow: Boolean, val deny: Boolean)
  private class Server(val url: String, val key: ByteArray)

  private fun file(context: Context) = AtomicFile(File(context.noBackupFilesDir, "quotient-push-answers.json"))
  private fun read(file: AtomicFile): JSONObject =
    try {
      JSONObject(file.readFully().toString(Charsets.UTF_8))
    } catch (_: java.io.FileNotFoundException) {
      JSONObject()
    }

  @Synchronized
  fun set(context: Context, environment: String, url: String?, key: String?) {
    val file = file(context)
    val servers = read(file)
    if (url == null || key == null) {
      if (servers.remove(environment) == null) return
    } else {
      require(url.startsWith("https://") || url.startsWith("http://"))
      require(Base64.decode(key, FLAGS).size == 32)
      servers.put(environment, JSONObject().put("url", url.trimEnd('/')).put("key", key))
    }
    val stream = file.startWrite()
    try {
      stream.write(servers.toString().toByteArray(Charsets.UTF_8))
      file.finishWrite(stream)
    } catch (error: Exception) {
      file.failWrite(stream)
      throw error
    }
  }

  @Synchronized
  private fun server(context: Context, environment: String?): Server? {
    if (environment == null) return null
    return runCatching {
      read(file(context)).optJSONObject(environment)?.let {
        Server(it.getString("url"), Base64.decode(it.getString("key"), FLAGS))
      }
    }.getOrNull()
  }

  fun available(context: Context, environment: String): Boolean = server(context, environment) != null

  fun keyId(key: ByteArray): String =
    MessageDigest.getInstance("SHA-256").digest(key).joinToString("") { "%02x".format(it) }

  fun sign(key: ByteArray, body: ByteArray): ByteArray {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(key, "HmacSHA256"))
    mac.update("$ROUTE\n".toByteArray(Charsets.UTF_8))
    return mac.doFinal(body)
  }

  /** What would be approved. The push itself never says, so Google and the relay cannot read it. */
  fun describe(context: Context, data: Map<String, String>): Approval? {
    val (status, response) = send(context, data, "describe", null) ?: return null
    if (status != 200 || response == null) return null
    val text = response.optString("text").takeIf { it.isNotBlank() } ?: return null
    return Approval(text, response.optBoolean("allow"), response.optBoolean("deny"))
  }

  /** The server's status, or null when it could not be reached. */
  fun answer(context: Context, data: Map<String, String>, action: String, text: String?): Int? =
    send(context, data, action, text)?.first

  private fun send(
    context: Context,
    data: Map<String, String>,
    action: String,
    text: String?
  ): Pair<Int, JSONObject?>? {
    val server = server(context, data["environmentId"]) ?: return null
    val json = JSONObject().put("action", action).put("at", System.currentTimeMillis())
      .put("threadId", data["threadId"])
    if (action == REPLY) json.put("eventId", data["eventId"]).put("text", text) else json.put("requestId", data["requestId"])
    val body = json.toString().toByteArray(Charsets.UTF_8)
    return runCatching {
      val connection = URL(server.url + ROUTE).openConnection() as HttpURLConnection
      try {
        connection.requestMethod = "POST"
        connection.connectTimeout = TIMEOUT_MS
        connection.readTimeout = TIMEOUT_MS
        connection.instanceFollowRedirects = false
        connection.doOutput = true
        connection.setFixedLengthStreamingMode(body.size)
        connection.setRequestProperty("Content-Type", "application/json")
        connection.setRequestProperty("X-Quotient-Key", keyId(server.key))
        connection.setRequestProperty("X-Quotient-Signature", Base64.encodeToString(sign(server.key, body), FLAGS))
        connection.outputStream.use { it.write(body) }
        val status = connection.responseCode
        val response = if (status == 200) {
          connection.inputStream.bufferedReader().use { reader ->
            val buffer = CharArray(MAX_RESPONSE)
            var length = 0
            while (length < buffer.size) {
              val count = reader.read(buffer, length, buffer.size - length)
              if (count < 0) break
              length += count
            }
            JSONObject(String(buffer, 0, length))
          }
        } else {
          null
        }
        status to response
      } finally {
        connection.disconnect()
      }
    }.getOrNull()
  }
}

class PushAnswerReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val action = intent.action ?: return
    val data = AgentNotifications.answerData(intent)
    // Android 12 asks for the unlock itself; older versions run the action over the lock screen.
    if (context.getSystemService(KeyguardManager::class.java).isDeviceLocked) {
      AgentNotifications.answerFailed(context, data, R.string.quotient_push_locked, null)
      return
    }
    val text = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(PushAnswers.TEXT)?.toString()?.trim()
    if (action == PushAnswers.REPLY && text.isNullOrEmpty()) {
      AgentNotifications.answerFailed(context, data, R.string.quotient_push_failed, null)
      return
    }
    val pending = goAsync()
    thread {
      try {
        val status = PushAnswers.answer(context, data, action, text)
        // 409: the request was answered elsewhere or is over, so there is nothing left to ask.
        if (status == 200 || (status == 409 && action != PushAnswers.REPLY)) {
          AgentNotifications.answered(context, data)
        } else {
          AgentNotifications.answerFailed(context, data, R.string.quotient_push_failed, text)
        }
      } finally {
        pending.finish()
      }
    }
  }
}
