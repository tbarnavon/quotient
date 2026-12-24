package expo.modules.t3agentnotifications

import android.content.Context
import android.util.AtomicFile
import android.util.Base64
import java.io.File
import org.json.JSONObject

internal object RelayAlertStore {
  private val senderId = Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
  private val encoded = Regex("[A-Za-z0-9_-]+")
  private fun file(context: Context) = AtomicFile(File(context.noBackupFilesDir, "quotient-relay-alerts.json"))
  private fun read(file: AtomicFile): JSONObject =
    try {
      JSONObject(file.readFully().toString(Charsets.UTF_8))
    } catch (_: java.io.FileNotFoundException) {
      JSONObject()
    }

  @Synchronized
  fun registrations(context: Context): Map<String, Map<String, String>> {
    val registrations = read(file(context))
    return registrations.keys().asSequence().associateWith { environment ->
      val value = registrations.getJSONObject(environment)
      mapOf("senderId" to value.getString("senderId"), "deviceId" to value.getString("deviceId"))
    }
  }

  @Synchronized
  fun set(context: Context, environment: String, sender: String?, device: String?, key: String?) {
    val file = file(context)
    val registrations = read(file)
    if (sender == null) {
      registrations.remove(environment)
    } else {
      require(sender.matches(senderId) && device != null && key != null)
      registrations.put(environment, JSONObject().put("senderId", sender).put("deviceId", device).put("key", key))
    }
    val stream = file.startWrite()
    try {
      stream.write(registrations.toString().toByteArray(Charsets.UTF_8))
      file.finishWrite(stream)
    } catch (error: Exception) {
      file.failWrite(stream)
      throw error
    }
  }

  fun receive(context: Context, data: Map<String, String>) {
    val alert = open(context, data) ?: return
    // Outside the lock: showing an approval asks the server about it first.
    AgentNotifications.receivePrivatePush(context, alert)
  }

  @Synchronized
  private fun open(context: Context, data: Map<String, String>): Map<String, String>? {
    val sender = data["sender"]?.takeIf { it.matches(senderId) } ?: return null
    val payload = data["payload"]?.takeIf { it.length <= 3000 && it.matches(encoded) } ?: return null
    return runCatching {
      val registrations = read(file(context))
      val environment = registrations.keys().asSequence().firstOrNull {
        registrations.getJSONObject(it).getString("senderId") == sender
      } ?: return null
      val flags = Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP
      val key = Base64.decode(registrations.getJSONObject(environment).getString("key"), flags)
      val decrypted = RelayAlertCrypto.decrypt(sender, key, Base64.decode(payload, flags)) ?: return null
      val json = JSONObject(decrypted)
      val expiry = (json.opt("expiresAt") as? Number)?.toLong() ?: return null
      if (expiry <= System.currentTimeMillis() ||
        json.opt("environmentId") != environment || json.opt("t3_kind") != "quotient_private_push"
      ) return null
      listOf(
        "eventId", "kind", "environmentId", "threadId", "requestId", "usageProvider", "usageLimit", "usagePercent"
      ).mapNotNull { name ->
        (json.opt(name) as? String)?.let { name to it }
      }.toMap()
    }.getOrNull()
  }
}
