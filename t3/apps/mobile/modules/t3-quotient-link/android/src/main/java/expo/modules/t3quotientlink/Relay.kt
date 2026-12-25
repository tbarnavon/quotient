package expo.modules.t3quotientlink

import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject

private const val MAX_TEXT = 8192
private const val MAX_QUEUED = 4L * 1024 * 1024
private const val MAX_RETRY_AFTER = 600_000L

internal fun relayClient(ping: Long): OkHttpClient = OkHttpClient.Builder()
  .pingInterval(ping, TimeUnit.MILLISECONDS)
  .followRedirects(false)
  .followSslRedirects(false)
  // Compression would let a few bytes unpack into any amount of memory, so it is never offered.
  .addInterceptor { it.proceed(it.request().newBuilder().removeHeader("Sec-WebSocket-Extensions").build()) }
  .build()

internal sealed interface Control {
  class Presence(val peer: String, val online: Boolean) : Control
  class Joined(val peer: String) : Control
  object Refused : Control
}

/** The connection to one relay. Everything runs under [lock], which the reader thread takes per message. */
internal class Relay(
  val url: String,
  private val lock: ReentrantLock,
  private val identity: KeyPair,
  private val client: OkHttpClient,
  private val timing: Timing,
  private val timers: Timers,
  private val handlers: Handlers,
) {
  interface Handlers {
    fun ready(relay: Relay)
    fun down(relay: Relay)
    fun control(relay: Relay, message: Control)
    fun binary(relay: Relay, from: String, payload: ByteArray)
    fun keepalive(relay: Relay)
  }

  private enum class State { CONNECTING, READY, WAITING, REPLACED, CLOSED }

  private var state = State.CONNECTING
  private var socket: WebSocket? = null
  private var attempt = 0
  private var started = 0L
  /** The relay asked for no new connection before this time. */
  private var notBefore = 0L
  private var reconnect: Timer? = null
  private var signIn: Timer? = null
  private var stable: Timer? = null
  private var keepalive: Timer? = null
  /** Peers the relay says are online. */
  val online = HashSet<String>()

  val ready get() = state == State.READY
  val replaced get() = state == State.REPLACED
  val congested get() = (socket?.queueSize() ?: 0) > MAX_QUEUED

  fun start() {
    clear()
    socket?.cancel()
    state = State.CONNECTING
    started = timers.now()
    var challenged = false
    var opened = false
    val listener = object : WebSocketListener() {
      private inline fun guarded(webSocket: WebSocket, block: () -> Unit) = lock.withLock {
        if (socket !== webSocket) return
        try {
          block()
        } catch (_: Exception) {
          fail()
        }
      }

      override fun onOpen(webSocket: WebSocket, response: Response) = guarded(webSocket) {
        if (response.header("Sec-WebSocket-Extensions") != null) fail()
      }

      override fun onMessage(webSocket: WebSocket, text: String) = guarded(webSocket) {
        if (text.length > MAX_TEXT || text.toByteArray().size > MAX_TEXT) return fail()
        val message = JSONObject(text)
        fun key(name: String) = (message.get(name) as String).also { requireNotNull(key32(it)) }
        when (val type = message.get("type")) {
          "challenge" -> {
            if (challenged || message.get("version") != 1) return fail()
            challenged = true
            val address = encode(identity.publicKey)
            val signed = listOf("quotient-relay-link-v1", relayHost(url), key("nonce"), address).joinToString("\n")
            text(JSONObject().put("type", "hello").put("version", 1).put("address", address)
              .put("signature", encode(sign(identity, signed.toByteArray()))))
          }
          "ready" -> {
            if (!challenged || opened) return fail()
            opened = true
            signIn?.cancel()
            state = State.READY
            stable = timers.after(timing.stable) { attempt = 0 }
            beat()
            handlers.ready(this@Relay)
          }
          else -> {
            if (!opened) return fail()
            handlers.control(this@Relay, when (type) {
              "presence" -> Control.Presence(key("peer"), message.get("online") as Boolean)
              "joined" -> Control.Joined(key("peer"))
              "refused" -> Control.Refused.also { require(message.get("request") == "join") }
              "undelivered" -> return key("to").let {}
              else -> return fail()
            })
          }
        }
      }

      override fun onMessage(webSocket: WebSocket, bytes: ByteString) = guarded(webSocket) {
        if (!opened || bytes.size < 33 || bytes.size > 32 + 65535) return fail()
        handlers.binary(this@Relay, encode(bytes.substring(0, 32).toByteArray()), bytes.substring(32).toByteArray())
      }

      override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(1000, null)
        guarded(webSocket) { down(code) }
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = guarded(webSocket) {
        val retry = response?.takeIf { it.code == 429 || it.code == 503 }?.header("Retry-After")?.toLongOrNull()
        down(null, retry?.let { it.coerceIn(0, MAX_RETRY_AFTER / 1000) * 1000 })
      }
    }
    signIn = timers.after(timing.signIn) { fail() }
    socket = client.newWebSocket(Request.Builder().url("$url/v1/link").build(), listener)
  }

  /** Connects again without waiting out the backoff. [fresh] also replaces a connection that may be dead. */
  fun hurry(fresh: Boolean, minimum: Long = 0) {
    if (state == State.CLOSED || timers.now() < notBefore || timers.now() - started < minimum) return
    if (state == State.READY) {
      if (!fresh) return
      drop()
      handlers.down(this)
    } else if (state == State.CONNECTING && !fresh) return
    attempt = 0
    start()
  }

  fun text(message: JSONObject) {
    socket?.send(message.toString())
  }

  fun binary(to: ByteArray, type: Int, content: ByteArray) {
    val message = ByteArray(33 + content.size)
    to.copyInto(message)
    message[32] = type.toByte()
    content.copyInto(message, 33)
    socket?.send(message.toByteString())
  }

  fun stop() {
    clear()
    val old = socket
    socket = null
    val wasReady = state == State.READY
    state = State.CLOSED
    online.clear()
    if (wasReady) old?.close(1000, null) else old?.cancel()
  }

  // Writing now and then is also what makes a silently dead connection fail.
  private fun beat() {
    keepalive = timers.after(timing.keepalive) {
      handlers.keepalive(this)
      beat()
    }
  }

  private fun clear() {
    reconnect?.cancel()
    signIn?.cancel()
    stable?.cancel()
    keepalive?.cancel()
  }

  private fun drop() {
    val old = socket
    socket = null
    clear()
    online.clear()
    state = State.WAITING
    old?.cancel()
  }

  private fun fail() {
    if (socket != null) down(null)
  }

  private fun down(code: Int?, retryAfter: Long? = null) {
    drop()
    if (code == 4001) {
      state = State.REPLACED
    } else {
      val backoff = if (code == 4029) timing.reconnectMax
      else minOf(timing.reconnectMin shl minOf(attempt, 20), timing.reconnectMax)
      attempt++
      var delay = (backoff * (0.5 + Math.random() / 2)).toLong()
      if (code == 4029 || retryAfter != null) {
        delay = maxOf(delay, retryAfter ?: 0)
        notBefore = timers.now() + delay
      }
      reconnect = timers.after(delay) { start() }
    }
    handlers.down(this)
  }
}
