package expo.modules.t3quotientlink

import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import kotlin.concurrent.thread

/** A TCP listener on the loopback address, on the port it had before when that is free. */
internal class Listener(preferred: Int?, accept: (Socket) -> Unit) {
  private val server = preferred?.let { runCatching { bind(it) }.getOrNull() } ?: bind(0)
  val port: Int = server.localPort
  val alive get() = !server.isClosed

  init {
    thread(name = "quotient-link-accept", isDaemon = true) {
      try {
        while (true) accept(server.accept())
      } catch (_: IOException) {
        close()
      }
    }
  }

  private fun bind(port: Int): ServerSocket {
    val socket = ServerSocket()
    try {
      socket.reuseAddress = true
      socket.bind(InetSocketAddress(InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1)), port), 64)
    } catch (error: IOException) {
      socket.close()
      throw error
    }
    return socket
  }

  fun close() {
    runCatching { server.close() }
  }
}
