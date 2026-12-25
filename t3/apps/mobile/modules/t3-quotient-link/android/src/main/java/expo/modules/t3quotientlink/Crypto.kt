package expo.modules.t3quotientlink

import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import okio.ByteString.Companion.decodeBase64
import okio.ByteString.Companion.toByteString
import org.bouncycastle.crypto.modes.ChaCha20Poly1305
import org.bouncycastle.crypto.params.AEADParameters
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.KeyParameter
import org.bouncycastle.crypto.params.X25519PrivateKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.bouncycastle.math.ec.rfc7748.X25519

// BouncyCastle's lightweight API: minSdk is older than these algorithms, and no global provider is registered.
internal val random = SecureRandom()
internal fun randomBytes(size: Int) = ByteArray(size).also(random::nextBytes)

internal fun encode(bytes: ByteArray): String = bytes.toByteString().base64Url().trimEnd('=')

/** Only the canonical unpadded base64url spelling of 32 bytes. */
internal fun key32(text: String): ByteArray? =
  text.takeIf { it.length == 43 }?.decodeBase64()?.toByteArray()?.takeIf { it.size == 32 && encode(it) == text }

internal class KeyPair(val privateKey: ByteArray, val publicKey: ByteArray)

internal fun x25519(privateKey: ByteArray = randomBytes(32)) =
  KeyPair(privateKey, X25519PrivateKeyParameters(privateKey, 0).generatePublicKey().encoded)

internal fun ed25519(privateKey: ByteArray = randomBytes(32)) =
  KeyPair(privateKey, Ed25519PrivateKeyParameters(privateKey, 0).generatePublicKey().encoded)

internal fun sign(identity: KeyPair, message: ByteArray): ByteArray = Ed25519Signer().run {
  init(true, Ed25519PrivateKeyParameters(identity.privateKey, 0))
  update(message, 0, message.size)
  generateSignature()
}

internal fun dh(own: KeyPair, remote: ByteArray): ByteArray {
  require(remote.size == 32)
  val shared = ByteArray(32)
  // A small-order public key would give a key that everybody knows.
  check(X25519.calculateAgreement(own.privateKey, 0, remote, 0, shared, 0)) { "Refused an all-zero X25519 result" }
  return shared
}

internal fun sha256(vararg parts: ByteArray): ByteArray =
  MessageDigest.getInstance("SHA-256").run { parts.forEach { update(it) }; digest() }

internal fun hmac(key: ByteArray, vararg parts: ByteArray): ByteArray = Mac.getInstance("HmacSHA256").run {
  init(SecretKeySpec(key, "HmacSHA256"))
  parts.forEach { update(it) }
  doFinal()
}

/** Null when the tag does not verify. */
internal fun chacha(seal: Boolean, key: ByteArray, nonce: ByteArray, ad: ByteArray, input: ByteArray): ByteArray? {
  val cipher = ChaCha20Poly1305()
  cipher.init(seal, AEADParameters(KeyParameter(key), 128, nonce, ad))
  val out = ByteArray(cipher.getOutputSize(input.size))
  return try {
    val written = cipher.processBytes(input, 0, input.size, out, 0)
    cipher.doFinal(out, written)
    out
  } catch (_: org.bouncycastle.crypto.InvalidCipherTextException) {
    null
  }
}
