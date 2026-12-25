package expo.modules.t3quotientlink

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

/** The vectors were written by src/link-noise.ts with these fixed keys. */
class NoiseTest {
  private val vectors = JSONObject(javaClass.getResource("/link-vectors.json")!!.readText())
  private fun ByteArray.hex() = joinToString("") { "%02x".format(it) }
  private fun String.bytes() = chunked(2).map { it.toInt(16).toByte() }.toByteArray()
  private fun fill(value: Int) = ByteArray(32) { value.toByte() }

  private fun check(name: String, psk: ByteArray?) {
    val vector = vectors.getJSONObject(name)
    val messages = vector.getJSONArray("messages")
    val transport = vector.getJSONArray("transport")
    val initiator = x25519(fill(1))
    val responder = x25519(fill(2))
    assertEquals(vector.getJSONArray("publicKeys").getString(1), responder.publicKey.hex())
    val prologue = "quotient test prologue".toByteArray()
    val i = Handshake(true, prologue, initiator, responder.publicKey, psk, x25519(fill(3)))
    val r = Handshake(false, prologue, responder, psk = psk, fixed = x25519(fill(4)))
    val one = i.write("first payload".toByteArray())
    assertEquals(messages.getString(0), one.hex())
    assertEquals("first payload", String(r.read(one)))
    assertArrayEquals(initiator.publicKey, r.remoteStatic)
    val two = r.write("second payload".toByteArray())
    assertEquals(messages.getString(1), two.hex())
    // A refused message leaves the handshake as it was.
    assertThrows(IllegalArgumentException::class.java) { i.read(two.copyOf().also { it[40] = (it[40] + 1).toByte() }) }
    assertEquals("second payload", String(i.read(two)))
    val a = i.split()
    val b = r.split()
    assertEquals(transport.getString(0), a.send.encrypt("paired".toByteArray()).hex())
    assertEquals(transport.getString(1), a.send.encrypt(ByteArray(0)).hex())
    assertNull(a.receive.decrypt(transport.getString(0).bytes()))
    assertEquals("paired", String(a.receive.decrypt(transport.getString(2).bytes())!!))
    assertEquals("paired", String(b.receive.decrypt(transport.getString(0).bytes())!!))
  }

  @Test fun ik() = check("ik", null)
  @Test fun ikPsk2() = check("ikpsk2", fill(9))

  @Test fun relaySignature() {
    val identity = ed25519(fill(5))
    assertEquals(vectors.getJSONObject("ed25519").getString("publicKey"), identity.publicKey.hex())
    assertEquals(vectors.getJSONObject("ed25519").getString("signature"), sign(identity, "quotient-relay-link-v1".toByteArray()).hex())
  }

  @Test fun refusesAnAllZeroSharedSecret() {
    assertThrows(IllegalStateException::class.java) { dh(x25519(), ByteArray(32)) }
  }
}
