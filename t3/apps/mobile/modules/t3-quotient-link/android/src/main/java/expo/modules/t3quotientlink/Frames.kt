package expo.modules.t3quotientlink

/** One frame of the stream layer: type, stream id (big endian), payload. */
internal object Frame {
  const val OPEN = 1
  const val DATA = 2
  const val END = 3
  const val RESET = 4
  const val CREDIT = 5
  const val HEADER = 5
  const val MAX_DATA = 32768

  fun of(type: Int, id: Int, payload: ByteArray = ByteArray(0), offset: Int = 0, length: Int = payload.size): ByteArray {
    val frame = ByteArray(HEADER + length)
    frame[0] = type.toByte()
    putInt(frame, 1, id)
    payload.copyInto(frame, HEADER, offset, offset + length)
    return frame
  }

  fun credit(id: Int, bytes: Int) = of(CREDIT, id, ByteArray(4).also { putInt(it, 0, bytes) })

  fun int(bytes: ByteArray, at: Int): Int = (0..3).fold(0) { value, i -> (value shl 8) or (bytes[at + i].toInt() and 0xff) }

  private fun putInt(bytes: ByteArray, at: Int, value: Int) {
    for (i in 0..3) bytes[at + i] = (value ushr (24 - 8 * i)).toByte()
  }
}
