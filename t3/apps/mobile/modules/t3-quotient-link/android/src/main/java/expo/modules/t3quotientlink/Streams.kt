package expo.modules.t3quotientlink

import java.io.IOException
import java.net.Socket
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.thread
import kotlin.concurrent.withLock

internal const val STREAM_WINDOW = 262144
internal const val PEER_WINDOW = 2097152
internal const val CREDIT_BATCH = 65536
/** Unreported bytes over all streams at which small credits go out too; idle streams must not fill the peer window. */
internal const val CREDIT_PRESSURE = PEER_WINDOW / 2
internal const val MAX_STREAMS = 64

internal class StreamIds(private var next: Int = random.nextInt()) {
  @Synchronized
  fun take(live: (Int) -> Boolean): Int {
    while (live(next)) next++
    return next++
  }
}

/** The encrypted channel to one peer, as the streams see it. Called with the lock held. */
internal interface Carrier {
  val open: Boolean
  /** The relay connection has enough waiting to be sent. */
  val congested: Boolean
  fun send(frame: ByteArray)
  /** A local connection wants the channel. */
  fun wanted()
}

/** The local connections to one peer. All state is guarded by [lock]; sockets are only read and written outside it. */
internal class Streams(
  private val lock: ReentrantLock,
  private val carrier: Carrier,
  private val ids: StreamIds,
  private val channelWait: Long,
) {
  private class Stream(val id: Int, val socket: Socket) {
    var unacked = 0
    /** Bytes the other side has not been given credit for. */
    var received = 0
    /** Of those, the ones already written to the socket. */
    var consumed = 0
    val inbound = ArrayDeque<ByteArray>()
    var sentEnd = false
    var gotEnd = false
    var drained = false
    var dead = false
  }

  private val changed = lock.newCondition()
  private val live = HashMap<Int, Stream>()
  /** Finished on the channel, still being written to their sockets. */
  private val draining = HashSet<Stream>()
  private val waiting = HashSet<Socket>()
  private var outstanding = 0
  private var unreported = 0
  private var closed = false

  val size get() = lock.withLock { live.size + draining.size }

  fun serve(socket: Socket) {
    lock.withLock {
      if (closed || waiting.size + live.size + draining.size >= 2 * MAX_STREAMS) return abort(socket)
      waiting.add(socket)
      thread(name = "quotient-link-read", isDaemon = true) { run(socket) }
    }
  }

  private fun admit(socket: Socket): Stream? = lock.withLock {
    carrier.wanted()
    var left = TimeUnit.MILLISECONDS.toNanos(channelWait)
    while (!closed && left > 0 && (!carrier.open || live.size + draining.size >= MAX_STREAMS)) left = changed.awaitNanos(left)
    waiting.remove(socket)
    if (closed || !carrier.open || live.size + draining.size >= MAX_STREAMS) {
      abort(socket)
      return null
    }
    val stream = Stream(ids.take(live::containsKey), socket)
    live[stream.id] = stream
    carrier.send(Frame.of(Frame.OPEN, stream.id))
    stream.takeUnless { it.dead }
  }

  private fun run(socket: Socket) {
    val stream = admit(socket) ?: return
    thread(name = "quotient-link-write", isDaemon = true) { write(stream) }
    val buffer = ByteArray(Frame.MAX_DATA)
    try {
      socket.tcpNoDelay = true
      val input = socket.getInputStream()
      while (true) {
        val count = input.read(buffer)
        if (count < 0) break
        var offset = 0
        while (offset < count) lock.withLock {
          while (!stream.dead && (room(stream) <= 0 || carrier.congested)) changed.await(20, TimeUnit.MILLISECONDS)
          if (stream.dead) return
          val length = minOf(count - offset, room(stream))
          // Counted first: sending can end the channel, which takes the count back.
          stream.unacked += length
          outstanding += length
          carrier.send(Frame.of(Frame.DATA, stream.id, buffer, offset, length))
          offset += length
        }
      }
      lock.withLock {
        if (stream.dead) return
        stream.sentEnd = true
        // The computer gives no credit for a direction that ended, so its bytes leave the shared window now.
        outstanding -= stream.unacked
        changed.signalAll()
        carrier.send(Frame.of(Frame.END, stream.id))
        finish(stream)
      }
    } catch (_: IOException) {
      lock.withLock { reset(stream, true) }
    }
  }

  private fun room(stream: Stream) = minOf(STREAM_WINDOW - stream.unacked, PEER_WINDOW - outstanding, Frame.MAX_DATA)

  private fun write(stream: Stream) {
    try {
      val output = stream.socket.getOutputStream()
      while (true) {
        val chunk = lock.withLock {
          while (!stream.dead && stream.inbound.isEmpty() && !stream.gotEnd) changed.await()
          if (stream.dead) return
          stream.inbound.removeFirstOrNull()
        } ?: break
        output.write(chunk)
        lock.withLock {
          if (stream.dead) return
          consumed(stream, chunk.size)
        }
      }
      stream.socket.shutdownOutput()
      lock.withLock {
        stream.drained = true
        finish(stream)
      }
    } catch (_: IOException) {
      lock.withLock { reset(stream, true) }
    }
  }

  private fun consumed(stream: Stream, bytes: Int) {
    if (live[stream.id] !== stream) return
    stream.consumed += bytes
    unreported += bytes
    if (stream.consumed >= CREDIT_BATCH) credit(stream)
    else if (unreported >= CREDIT_PRESSURE) live.values.filter { it.consumed > 0 }.forEach(::credit)
  }

  private fun credit(stream: Stream) {
    val bytes = stream.consumed
    stream.consumed = 0
    stream.received -= bytes
    unreported -= bytes
    carrier.send(Frame.credit(stream.id, bytes))
  }

  private fun release(stream: Stream): Boolean {
    if (!live.remove(stream.id, stream)) return false
    if (!stream.sentEnd) outstanding -= stream.unacked
    unreported -= stream.consumed
    changed.signalAll()
    return true
  }

  private fun finish(stream: Stream) {
    if (stream.dead || !stream.sentEnd || !stream.gotEnd) return
    if (release(stream)) draining.add(stream)
    if (stream.drained && draining.remove(stream)) {
      runCatching { stream.socket.close() }
      changed.signalAll()
    }
  }

  private fun reset(stream: Stream, tell: Boolean) {
    if (stream.dead) return
    stream.dead = true
    stream.inbound.clear()
    val wasLive = release(stream)
    draining.remove(stream)
    abort(stream.socket)
    changed.signalAll()
    if (wasLive && tell && carrier.open) carrier.send(Frame.of(Frame.RESET, stream.id))
  }

  /** A reset rather than a clean end, so that a cut response does not look complete. */
  private fun abort(socket: Socket) {
    runCatching { socket.setSoLinger(true, 0) }
    runCatching { socket.close() }
  }

  /** A decrypted frame from the peer; the lock is held. */
  fun receive(frame: ByteArray) {
    lock.withLock {
      if (frame.size < Frame.HEADER) return
      val type = frame[0].toInt()
      val id = Frame.int(frame, 1)
      val length = frame.size - Frame.HEADER
      val stream = live[id]
      if (stream == null) {
        if (type == Frame.DATA && carrier.open) carrier.send(Frame.of(Frame.RESET, id))
        return
      }
      when {
        type == Frame.DATA && length in 1..Frame.MAX_DATA && !stream.gotEnd && stream.received + length <= STREAM_WINDOW -> {
          stream.received += length
          stream.inbound.add(frame.copyOfRange(Frame.HEADER, frame.size))
        }
        type == Frame.END && length == 0 -> {
          stream.gotEnd = true
          finish(stream)
        }
        type == Frame.RESET -> reset(stream, false)
        type == Frame.CREDIT && length == 4 && Frame.int(frame, Frame.HEADER) in 0..stream.unacked -> {
          val bytes = Frame.int(frame, Frame.HEADER)
          stream.unacked -= bytes
          // A credit already on its way when the END went out.
          if (!stream.sentEnd) outstanding -= bytes
        }
        else -> reset(stream, true)
      }
      changed.signalAll()
    }
  }

  /** The channel opened. */
  fun opened() = lock.withLock { changed.signalAll() }

  /** The channel ended: what was not finished is gone. */
  fun drop() = lock.withLock {
    live.values.toList().forEach { reset(it, false) }
    changed.signalAll()
  }

  fun close() = lock.withLock {
    closed = true
    drop()
    draining.toList().forEach { reset(it, false) }
    waiting.forEach(::abort)
    changed.signalAll()
  }
}
