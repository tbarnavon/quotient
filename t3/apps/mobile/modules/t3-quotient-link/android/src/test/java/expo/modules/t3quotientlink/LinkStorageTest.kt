package expo.modules.t3quotientlink

import java.net.ServerSocket
import java.net.InetAddress
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

private class Memory(var text: String? = null) : LinkStorage {
  override fun load() = text
  override fun save(text: String) { this.text = text }
}

/** No relay listens on port 1; nothing here leaves the machine. */
class LinkStorageTest {
  private val peer = encode(ByteArray(32) { 1 })
  private fun stored(pending: Boolean = false) = Stored.fresh().let {
    Stored(it.identity, it.channelKey, listOf(StoredPeer(peer, x25519().publicKey, "http://127.0.0.1:1", "Laptop", pending, null)))
  }.encode()

  private fun <T> with(storage: Memory, block: (Link) -> T): T {
    val link = Link(storage)
    return try { block(link) } finally { link.close() }
  }

  @Test fun remembersThePortAndTakesAnotherWhenItIsTaken() {
    val storage = Memory(stored())
    with(storage) { assertNull(it.list().single().port) }
    val port = with(storage) { link -> link.open(peer).also { assertEquals(it, link.open(peer)) } }
    with(storage) { assertEquals(port, it.open(peer)) }
    ServerSocket(port, 1, InetAddress.getByName("127.0.0.1")).use {
      val other = with(storage) { link -> link.open(peer).also { assertEquals(it, link.list().single().port) } }
      assertNotEquals(port, other)
      with(storage) { assertEquals(other, it.open(peer)) }
    }
  }

  @Test fun dropsUnconfirmedPeers() {
    with(Memory(stored(pending = true))) { assertEquals(emptyList<PeerInfo>(), it.list()) }
  }

  @Test fun startsAgainWhenTheStoreIsDamaged() {
    val storage = Memory("not json")
    with(storage) {
      assertEquals(emptyList<PeerInfo>(), it.list())
      assertEquals(ERR_UNKNOWN, assertThrows(LinkException::class.java) { it.open(peer) }.code)
      assertEquals(ERR_UNKNOWN, assertThrows(LinkException::class.java) { it.forget(peer) }.code)
    }
  }

  @Test fun forgetsAPeerAndItsPort() {
    val storage = Memory(stored())
    with(storage) {
      it.open(peer)
      it.forget(peer)
      assertEquals(emptyList<PeerInfo>(), it.list())
    }
    assertEquals(emptyList<StoredPeer>(), Stored.decode(storage.text!!)!!.peers)
  }

  @Test fun rejectsWhatIsNotALinkWithoutRepeatingIt() {
    with(Memory()) { link ->
      var failure: LinkException? = null
      link.pair("quotient-link:secret", "Phone") { failure = it.exceptionOrNull() as LinkException }
      assertEquals(ERR_INVALID, failure!!.code)
      assertEquals(false, failure!!.message!!.contains("secret"))
    }
  }
}
