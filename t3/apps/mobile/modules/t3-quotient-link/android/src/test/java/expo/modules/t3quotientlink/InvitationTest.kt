package expo.modules.t3quotientlink

import okio.ByteString.Companion.encodeUtf8
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class InvitationTest {
  private val key = encode(ByteArray(32) { 7 })
  private fun json() = JSONObject().put("v", 1).put("relay", "https://relay.example/base/").put("address", key)
    .put("channel", key).put("ticket", key).put("key", key)
  private fun link(json: Any) = "quotient-link:" + json.toString().encodeUtf8().base64Url().trimEnd('=')

  @Test fun parses() {
    val invitation = Invitation.parse("  ${link(json())}\n")!!
    assertEquals("https://relay.example/base", invitation.relay)
    assertEquals(key, invitation.address)
  }

  @Test fun refusesOtherSpellings() {
    val good = link(json())
    for (bad in listOf(
      good.removePrefix("quotient-"), good.uppercase(), "$good=", good.replace(":", ": "), "quotient-link:", "quotient-link:!!!",
      link(json().put("v", 2)), link(json().put("v", "1")), link(json().put("extra", 1)), link(json().apply { remove("key") }),
      link(json().put("key", "$key=")), link(json().put("key", key.dropLast(1))), link(json().put("ticket", key.dropLast(1) + "d")),
      link(json().put("channel", "+" + key.drop(1))), link(json().put("address", 5)), link("[]"),
    )) assertNull(bad, Invitation.parse(bad))
  }

  @Test fun relaysMustBeSecureOrLoopback() {
    for (bad in listOf("http://relay.example", "http://127.0.0.1.example", "ws://localhost", "https://user@relay.example",
      "https://relay.example?a", "https://relay.example#a", "https://" + "a".repeat(2100))) assertNull(bad, relayUrl(bad))
    for (good in listOf("http://127.0.0.1:8080", "http://localhost", "http://[::1]:1", "https://relay.example")) assertNotNull(good, relayUrl(good))
    assertEquals("relay.example", relayHost("https://Relay.Example:443"))
    assertEquals("[::1]:81", relayHost("http://[::1]:81"))
    assertNull(Invitation.parse(link(json().put("relay", "http://relay.example"))))
  }

  @Test fun refusesOversize() {
    assertNull(Invitation.parse(link(json().put("relay", "https://relay.example/" + "a".repeat(2048)))))
    assertNull(Invitation.parse("quotient-link:" + "A".repeat(5000)))
  }
}
