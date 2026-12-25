package expo.modules.t3agentnotifications

import android.app.Notification
import android.app.NotificationManager
import java.net.InetAddress
import java.net.ServerSocket
import java.util.Base64
import kotlin.concurrent.thread
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

private const val KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"

class PushAnswerSignatureTest {
  /** PushAnswers.test.ts checks the same values on the server. */
  @Test
  fun matchesTheServer() {
    val key = Base64.getUrlDecoder().decode(KEY)
    assertEquals("630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd", PushAnswers.keyId(key))
    assertEquals(
      "sSKhMhwZ0tXp8VStQD0Z3Lu5fhzaLbddljGgTP-VLFk",
      Base64.getUrlEncoder().withoutPadding().encodeToString(PushAnswers.sign(key, "{\"action\":\"allow\"}".toByteArray()))
    )
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 33, 36])
class PushAnswersTest {
  private val context get() = RuntimeEnvironment.getApplication()
  private val manager get() = context.getSystemService(NotificationManager::class.java)
  private val shown get() = manager.activeNotifications.single().notification
  private val labels get() = shown.actions.orEmpty().map { it.title.toString() }
  private val approval = mapOf(
    "kind" to "approval",
    "environmentId" to "environment",
    "threadId" to "thread",
    "eventId" to "approval:request",
    "requestId" to "request"
  )

  @Before
  fun setUp() {
    shadowOf(manager).setNotificationsEnabled(true)
    appInBackground(context)
    AgentNotifications.configurePrivatePush(context, "environment", null)
    AgentNotifications.configurePrivatePush(context, "environment", "quotient")
  }

  /** Answers one request with this response and returns the body the phone sent. */
  private fun serve(status: Int, response: String, push: () -> Unit): JSONObject {
    var body = ""
    ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { socket ->
      socket.soTimeout = 5000
      val server = thread {
        socket.accept().use { client ->
          val input = client.getInputStream()
          val head = StringBuilder()
          while (!head.endsWith("\r\n\r\n")) head.append(input.read().toChar())
          val length = Regex("(?i)content-length: (\\d+)").find(head)!!.groupValues[1].toInt()
          val bytes = ByteArray(length)
          var read = 0
          while (read < length) read += input.read(bytes, read, length - read)
          body = String(bytes, Charsets.UTF_8)
          val content = response.toByteArray(Charsets.UTF_8)
          client.getOutputStream().apply {
            write("HTTP/1.1 $status Status\r\nContent-Length: ${content.size}\r\nConnection: close\r\n\r\n".toByteArray())
            write(content)
            flush()
          }
        }
      }
      PushAnswers.set(context, "environment", "http://127.0.0.1:${socket.localPort}", KEY)
      push()
      server.join(5000)
    }
    return JSONObject(body)
  }

  @Test
  fun approvalShowsWhatTheServerDescribesAndOffersOnlyWhatItAllows() {
    val sent = serve(200, """{"text":"rm -r build","allow":false,"deny":true}""") {
      AgentNotifications.receivePrivatePush(context, approval)
    }
    assertEquals("describe", sent.getString("action"))
    assertEquals("request", sent.getString("requestId"))
    assertEquals("rm -r build", shown.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
    assertEquals(listOf(context.getString(R.string.quotient_push_deny)), labels)
  }

  @Test
  fun approvalWithoutADescriptionHasNoButtons() {
    serve(404, "{}") { AgentNotifications.receivePrivatePush(context, approval) }
    assertEquals(
      context.getString(R.string.quotient_push_approval),
      shown.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
    )
    assertTrue(labels.isEmpty())
  }

  @Test
  fun finishedRunOffersAReplyOnlyWithAKey() {
    val finished = mapOf(
      "kind" to "completed",
      "environmentId" to "environment",
      "threadId" to "thread",
      "eventId" to "run:without-key"
    )
    AgentNotifications.receivePrivatePush(context, finished)
    assertTrue(labels.isEmpty())
    manager.cancelAll()
    PushAnswers.set(context, "environment", "https://server.example", KEY)
    AgentNotifications.receivePrivatePush(context, finished + ("eventId" to "run:with-key"))
    assertEquals(listOf(context.getString(R.string.quotient_push_reply)), labels)
  }

  @Test
  fun turningAlertsOffForgetsTheKey() {
    PushAnswers.set(context, "environment", "https://server.example", KEY)
    assertTrue(PushAnswers.available(context, "environment"))
    AgentNotifications.configurePrivatePush(context, "environment", null)
    assertNull(PushAnswers.answer(context, approval, PushAnswers.ALLOW, null))
  }
}
