package expo.modules.t3agentnotifications

import java.nio.charset.StandardCharsets
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

internal object RelayAlertCrypto {
  fun decrypt(sender: String, secret: ByteArray, bytes: ByteArray): String? {
    return runCatching {
      val length = bytes.size - 12 - 16
      if (secret.size != 32 || length <= 0 || length % 512 != 0) return null
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(secret, "AES"), GCMParameterSpec(128, bytes, 0, 12))
      cipher.updateAAD(sender.toByteArray(StandardCharsets.UTF_8))
      StandardCharsets.UTF_8.newDecoder()
        .decode(java.nio.ByteBuffer.wrap(cipher.doFinal(bytes, 12, bytes.size - 12)))
        .toString().trimEnd(' ')
    }.getOrNull()
  }
}
