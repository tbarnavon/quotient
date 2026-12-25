package expo.modules.t3quotientlink

import java.io.DataInputStream
import java.net.Socket
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

private class Sent(val type: Int, val id: Int, val payload: ByteArray)

class StreamsTest {
  private val frames = LinkedBlockingQueue<Sent>()
  private val carrier = object : Carrier {
    @Volatile override var open = true
    override val congested = false
    override fun send(frame: ByteArray) {
      frames.add(Sent(frame[0].toInt(), Frame.int(frame, 1), frame.copyOfRange(Frame.HEADER, frame.size)))
    }
    override fun wanted() {}
  }
  private val streams = Streams(ReentrantLock(), carrier, StreamIds(-1), 200)
  private val listener = Listener(null, streams::serve)
  private val sockets = mutableListOf<Socket>()

  @After fun close() {
    sockets.forEach { it.close() }
    listener.close()
    streams.close()
  }

  private fun connect() = Socket("127.0.0.1", listener.port).also { it.soTimeout = 5000; sockets.add(it) }
  private fun next() = frames.poll(5, TimeUnit.SECONDS) ?: error("no frame")
  private fun quiet() = assertNull(frames.poll(150, TimeUnit.MILLISECONDS)?.type)
  private fun opened(): Pair<Socket, Int> {
    val socket = connect()
    val frame = next()
    assertEquals(Frame.OPEN, frame.type)
    return socket to frame.id
  }
  /** Collects DATA until [bytes] arrived. */
  private fun data(bytes: Int): Map<Int, Int> {
    val sent = HashMap<Int, Int>()
    while (sent.values.sum() < bytes) {
      val frame = next()
      if (frame.type == Frame.OPEN) continue
      assertEquals(Frame.DATA, frame.type)
      sent.merge(frame.id, frame.payload.size, Int::plus)
    }
    return sent
  }

  @Test fun framesAreTypeIdPayload() {
    assertArrayEquals(byteArrayOf(2, -1, 0, 0, 1, 9), Frame.of(Frame.DATA, 0xff000001.toInt(), byteArrayOf(9)))
    assertArrayEquals(byteArrayOf(5, 0, 0, 0, 2, 0, 1, 0, 0), Frame.credit(2, 65536))
  }

  @Test fun idsCountUpWrapAndSkipLiveOnes() {
    val ids = StreamIds(-1)
    assertEquals(-1, ids.take { false })
    assertEquals(1, ids.take { it == 0 })
  }

  @Test fun sendsNoMoreThanItsCredit() {
    val (socket, id) = opened()
    Thread { runCatching { socket.getOutputStream().write(ByteArray(STREAM_WINDOW + 1000)) } }.start()
    assertEquals(mapOf(id to STREAM_WINDOW), data(STREAM_WINDOW))
    quiet()
    streams.receive(Frame.credit(id, 1000))
    assertEquals(mapOf(id to 1000), data(1000))
  }

  @Test fun allStreamsShareOneWindowAndEndingOneFreesIt() {
    val opened = (1..9).map { opened() }
    opened.forEach { (socket, _) -> Thread { runCatching { socket.getOutputStream().write(ByteArray(STREAM_WINDOW)) } }.start() }
    val sent = data(PEER_WINDOW)
    assertEquals(PEER_WINDOW, sent.values.sum())
    quiet()
    val full = sent.maxByOrNull { it.value }!!
    streams.receive(Frame.of(Frame.RESET, full.key))
    assertEquals(minOf(full.value, 9 * STREAM_WINDOW - PEER_WINDOW), data(minOf(full.value, 9 * STREAM_WINDOW - PEER_WINDOW)).values.sum())
  }

  @Test fun anEndedDirectionLeavesTheSharedWindow() {
    val (first, firstId) = opened()
    first.getOutputStream().write(ByteArray(STREAM_WINDOW))
    first.shutdownOutput()
    assertEquals(mapOf(firstId to STREAM_WINDOW), data(STREAM_WINDOW))
    assertEquals(Frame.END, next().type)
    // The computer never credits an ended direction, so the other streams get the whole window.
    val others = (1..8).map { opened() }
    others.forEach { (socket, _) -> Thread { runCatching { socket.getOutputStream().write(ByteArray(STREAM_WINDOW)) } }.start() }
    assertEquals(PEER_WINDOW, data(PEER_WINDOW).values.sum())
    // A credit that was already on its way is still taken.
    streams.receive(Frame.credit(firstId, 1000))
    quiet()
  }

  @Test fun creditsWhatItWroteInBatches() {
    val (socket, id) = opened()
    val chunk = ByteArray(Frame.MAX_DATA) { 3 }
    streams.receive(Frame.of(Frame.DATA, id, chunk))
    quiet()
    streams.receive(Frame.of(Frame.DATA, id, chunk))
    val credit = next()
    assertEquals(Frame.CREDIT, credit.type)
    assertEquals(CREDIT_BATCH, Frame.int(credit.payload, 0))
    DataInputStream(socket.getInputStream()).readFully(ByteArray(CREDIT_BATCH))
  }

  @Test fun halfClosesBothWays() {
    val (socket, id) = opened()
    socket.getOutputStream().write(1)
    socket.shutdownOutput()
    assertEquals(Frame.DATA, next().type)
    assertEquals(Frame.END, next().type)
    streams.receive(Frame.of(Frame.DATA, id, byteArrayOf(2)))
    streams.receive(Frame.of(Frame.END, id))
    assertEquals(2, socket.getInputStream().read())
    assertEquals(-1, socket.getInputStream().read())
    // Finished: later data is for an unknown stream, anything else is ignored.
    streams.receive(Frame.of(Frame.END, id))
    streams.receive(Frame.of(Frame.DATA, id, byteArrayOf(2)))
    assertEquals(Frame.RESET, next().type)
    quiet()
  }

  @Test fun resetsOnBadFrames() {
    val bad: List<(Int) -> List<ByteArray>> = listOf(
      { id -> listOf(Frame.of(Frame.DATA, id)) },
      { id -> listOf(Frame.of(Frame.DATA, id, ByteArray(Frame.MAX_DATA + 1))) },
      { id -> listOf(Frame.of(Frame.CREDIT, id, ByteArray(3))) },
      { id -> listOf(Frame.credit(id, 1)) },
      { id -> listOf(Frame.of(Frame.OPEN, id)) },
      { id -> listOf(Frame.of(9, id)) },
    )
    for (frame in bad) {
      val (socket, id) = opened()
      frame(id).forEach(streams::receive)
      val reset = next()
      assertEquals(Frame.RESET, reset.type)
      assertEquals(id, reset.id)
      assertEquals(true, runCatching { socket.getInputStream().read() }.let { it.isFailure || it.getOrNull() == -1 })
    }
  }

  @Test fun resetsMoreDataThanCredit() {
    val (_, id) = opened()
    // The local side does not read, so the socket fills and credit stops.
    repeat(2000) { streams.receive(Frame.of(Frame.DATA, id, ByteArray(Frame.MAX_DATA))) }
    var frame = next()
    while (frame.type == Frame.CREDIT) frame = next()
    assertEquals(Frame.RESET, frame.type)
  }

  @Test fun waitsForAChannelThenCloses() {
    carrier.open = false
    val socket = connect()
    assertEquals(true, runCatching { socket.getInputStream().read() }.let { it.isFailure || it.getOrNull() == -1 })
    quiet()
  }

  @Test fun dropsEveryStreamWithTheChannel() {
    val (socket, _) = opened()
    streams.drop()
    assertEquals(true, runCatching { socket.getInputStream().read() }.let { it.isFailure || it.getOrNull() == -1 })
    assertEquals(0, streams.size)
  }
}
