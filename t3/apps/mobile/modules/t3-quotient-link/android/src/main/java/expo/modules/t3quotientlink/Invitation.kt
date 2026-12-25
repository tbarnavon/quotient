package expo.modules.t3quotientlink

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okio.ByteString.Companion.decodeBase64
import org.json.JSONObject

private const val PREFIX = "quotient-link:"
private val alphabet = Regex("[A-Za-z0-9_-]+")
private val loopbackHost = Regex("localhost|::1|127\\.\\d+\\.\\d+\\.\\d+")

/** https:, or http: for this device only; without credentials, query or fragment. Null otherwise. */
internal fun relayUrl(text: String): String? {
  if (text.length > 2048 || text.any { it == '?' || it == '#' }) return null
  val url = text.toHttpUrlOrNull() ?: return null
  if (url.username.isNotEmpty() || url.password.isNotEmpty() || !(url.isHttps || loopbackHost.matches(url.host))) return null
  return url.toString().trimEnd('/')
}

/** The host as it is signed: lower case, with the port unless it is the scheme's default. */
internal fun relayHost(relay: String): String {
  val url = relay.toHttpUrlOrNull()!!
  val host = if (':' in url.host) "[${url.host}]" else url.host
  return if (url.port == okhttp3.HttpUrl.defaultPort(url.scheme)) host else "$host:${url.port}"
}

/** A label of up to 200 characters, without control characters. */
internal fun label(value: Any?): String? = (value as? String)
  ?.takeIf { it.length <= 400 && it.codePointCount(0, it.length) <= 200 }
  ?.filterNot { it.isISOControl() }

internal class Invitation(val relay: String, val address: String, val channel: ByteArray, val ticket: String, val key: ByteArray) {
  companion object {
    fun parse(input: String): Invitation? = runCatching {
      val text = input.trim()
      require(text.length <= 4096 && text.startsWith(PREFIX))
      val body = text.removePrefix(PREFIX)
      require(alphabet.matches(body))
      val json = JSONObject(body.decodeBase64()!!.utf8())
      require(json.keys().asSequence().toSet() == setOf("v", "relay", "address", "channel", "ticket", "key"))
      require(json.get("v") == 1)
      fun text(name: String) = json.get(name) as String
      val address = text("address").also { requireNotNull(key32(it)) }
      val ticket = text("ticket").also { requireNotNull(key32(it)) }
      Invitation(relayUrl(text("relay"))!!, address, key32(text("channel"))!!, ticket, key32(text("key"))!!)
    }.getOrNull()
  }
}
