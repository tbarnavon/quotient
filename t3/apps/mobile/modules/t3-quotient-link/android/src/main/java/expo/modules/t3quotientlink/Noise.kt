package expo.modules.t3quotientlink

// Noise_IK and Noise_IKpsk2 over 25519, ChaChaPoly and SHA256, revision 34. Mirrors src/link-noise.ts.
private const val TAG = 16
private const val DH = 32
private const val MAX_MESSAGE = 65535
private val EMPTY = ByteArray(0)

private fun hkdf(chainingKey: ByteArray, material: ByteArray, outputs: Int): List<ByteArray> {
  val temp = hmac(chainingKey, material)
  var last = EMPTY
  return (1..outputs).map { index -> hmac(temp, last, byteArrayOf(index.toByte())).also { last = it } }
}

/** One direction of a channel. The counter only moves forward, and only for a message that was really sealed or opened. */
internal class CipherState(private val key: ByteArray) {
  var count = 0L
    private set

  private fun nonce() = ByteArray(12).also { for (i in 0..7) it[4 + i] = (count ushr (8 * i)).toByte() }

  fun encrypt(plaintext: ByteArray, ad: ByteArray = EMPTY): ByteArray {
    check(count < Long.MAX_VALUE) { "Nonces are used up" }
    val out = chacha(true, key, nonce(), ad, plaintext)!!
    count++
    return out
  }

  fun decrypt(ciphertext: ByteArray, ad: ByteArray = EMPTY): ByteArray? {
    if (count == Long.MAX_VALUE || ciphertext.size < TAG) return null
    return chacha(false, key, nonce(), ad, ciphertext)?.also { count++ }
  }
}

internal class Session(val send: CipherState, val receive: CipherState) {
  var opened = 0L
  var received = 0
}

/** IK: `<- s`, then `-> e, es, s, ss` and `<- e, ee, se` (and `psk`). */
internal class Handshake(
  private val initiator: Boolean,
  prologue: ByteArray,
  private val s: KeyPair,
  remoteStatic: ByteArray? = null,
  private val psk: ByteArray? = null,
  /** Only test vectors choose the ephemeral key. */
  private val fixed: KeyPair? = null,
) {
  private data class State(var ck: ByteArray, var h: ByteArray, var cipher: CipherState? = null) {
    fun mixHash(data: ByteArray) { h = sha256(h, data) }
    fun mixKey(material: ByteArray) {
      val (next, key) = hkdf(ck, material, 2)
      ck = next
      cipher = CipherState(key)
    }
    fun mixKeyAndHash(material: ByteArray) {
      val (next, hash, key) = hkdf(ck, material, 3)
      ck = next
      mixHash(hash)
      cipher = CipherState(key)
    }
    fun seal(plaintext: ByteArray) = (cipher?.encrypt(plaintext, h) ?: plaintext).also(::mixHash)
    fun open(ciphertext: ByteArray): ByteArray {
      val out = cipher.let { if (it == null) ciphertext else it.decrypt(ciphertext, h) }
      requireNotNull(out) { "The handshake message does not decrypt" }
      mixHash(ciphertext)
      return out
    }
  }

  private var state: State
  private var step = 0
  private var e: KeyPair? = null
  private var re: ByteArray? = null
  var remoteStatic: ByteArray? = if (initiator) remoteStatic else null
    private set

  init {
    require(!initiator || remoteStatic?.size == DH) { "The initiator needs the responder's static key" }
    require(psk == null || psk.size == 32) { "A pre-shared key has 32 bytes" }
    val name = "Noise_IK${if (psk == null) "" else "psk2"}_25519_ChaChaPoly_SHA256".toByteArray()
    val h = if (name.size <= 32) name.copyOf(32) else sha256(name)
    state = State(h, h)
    state.mixHash(prologue)
    state.mixHash(if (initiator) remoteStatic!! else s.publicKey)
  }

  private fun State.ephemeral(publicKey: ByteArray) {
    mixHash(publicKey)
    if (psk != null) mixKey(publicKey)
  }

  fun write(payload: ByteArray): ByteArray {
    val first = step == 0
    check(step < 2 && first == initiator) { "Not this side's turn" }
    val next = state.copy()
    val own = fixed ?: x25519()
    next.ephemeral(own.publicKey)
    var message = own.publicKey
    if (first) {
      next.mixKey(dh(own, remoteStatic!!))
      message += next.seal(s.publicKey)
      next.mixKey(dh(s, remoteStatic!!))
    } else {
      next.mixKey(dh(own, re!!))
      next.mixKey(dh(own, remoteStatic!!))
      if (psk != null) next.mixKeyAndHash(psk)
    }
    message += next.seal(payload)
    check(message.size <= MAX_MESSAGE) { "The handshake message is too long" }
    state = next
    e = own
    step++
    return message
  }

  /** Returns the payload. A message that is refused leaves the handshake as it was. */
  fun read(message: ByteArray): ByteArray {
    val first = step == 0
    check(step < 2 && first != initiator) { "Not this side's turn" }
    require(message.size <= MAX_MESSAGE && message.size >= if (first) DH + DH + TAG + TAG else DH + TAG) { "Wrong handshake message length" }
    val next = state.copy()
    val theirs = message.copyOf(DH)
    var rs = remoteStatic
    var offset = DH
    next.ephemeral(theirs)
    if (first) {
      next.mixKey(dh(s, theirs))
      rs = next.open(message.copyOfRange(offset, offset + DH + TAG))
      offset += DH + TAG
      next.mixKey(dh(s, rs))
    } else {
      next.mixKey(dh(e!!, theirs))
      next.mixKey(dh(s, theirs))
      if (psk != null) next.mixKeyAndHash(psk)
    }
    val payload = next.open(message.copyOfRange(offset, message.size))
    state = next
    re = theirs
    remoteStatic = rs
    step++
    return payload
  }

  fun split(): Session {
    check(step == 2) { "The handshake is not finished, or was already split" }
    // A second split would start the same keys at nonce zero again.
    step++
    val (one, two) = hkdf(state.ck, EMPTY, 2).map(::CipherState)
    return if (initiator) Session(one, two) else Session(two, one)
  }
}
