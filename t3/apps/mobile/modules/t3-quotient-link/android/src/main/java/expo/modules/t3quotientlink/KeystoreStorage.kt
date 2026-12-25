package expo.modules.t3quotientlink

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.io.FileNotFoundException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val ALIAS = "t3-quotient-link"
private const val IV = 12

/** AES-GCM with a key that stays in the Android Keystore, in a file that backups leave out. */
internal class KeystoreStorage(context: Context) : LinkStorage {
  private val file = AtomicFile(File(context.noBackupFilesDir, "quotient-link.bin"))
  private val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

  private fun key(): SecretKey = keys.getKey(ALIAS, null) as? SecretKey
    ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
      init(
        KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
          .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
          .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
          .setKeySize(256)
          .build(),
      )
      generateKey()
    }

  override fun load(): String? {
    val bytes = try {
      file.readFully()
    } catch (_: FileNotFoundException) {
      return null
    }
    return try {
      require(bytes.size > IV)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, IV))
      String(cipher.doFinal(bytes, IV, bytes.size - IV), Charsets.UTF_8)
    } catch (_: GeneralSecurityException) {
      null
    } catch (_: ProviderException) {
      null
    } catch (_: IllegalArgumentException) {
      null
    }
  }

  override fun save(text: String) {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    try {
      cipher.init(Cipher.ENCRYPT_MODE, key())
    } catch (_: GeneralSecurityException) {
      // The key can no longer be used; what it encrypted is lost either way.
      keys.deleteEntry(ALIAS)
      cipher.init(Cipher.ENCRYPT_MODE, key())
    }
    val sealed = cipher.iv + cipher.doFinal(text.toByteArray(Charsets.UTF_8))
    val stream = file.startWrite()
    try {
      stream.write(sealed)
      file.finishWrite(stream)
    } catch (error: Exception) {
      file.failWrite(stream)
      throw error
    }
  }
}
