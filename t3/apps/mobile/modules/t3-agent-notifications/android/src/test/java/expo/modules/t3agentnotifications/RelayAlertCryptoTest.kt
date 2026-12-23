package expo.modules.t3agentnotifications

import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RelayAlertCryptoTest {
  @Test
  fun readsServerVectorAndAuthenticatesSender() {
    val sender = "00000000-0000-0000-0000-000000000001"
    val key = ByteArray(32) { it.toByte() }
    val bytes = Base64.getUrlDecoder().decode(
      "AAECAwQFBgcICQoLPCCzbaCLtlLpY62pw5wWV_Wz5ECfCX1QGgKd9XQbZcFAZIzGnvYkr0aSTdi4txgI3iRArXr2g_of" +
      "two5OMPVztAc5lrz8QZBPHSKTs-vLsgYqulCVkNzSN3dvuxY0Jmt69h5xoRh6Dq-PB6SaFUBX5pHQovD5QW6bd937aLG" +
      "Ti6bciDmlPfrcyjBaIEd-mziFtTDFRUxs2qsf8hX2vLJzrO3vjXJ3-xeh0P92v-gppu97uoCq4tTnEX_4OdR5ZfTM2yq" +
      "2i399ukXdvPGmmH5pMFe2FYdIJrRUbG652For9pjA_SPxgAjBXJnmCiVMVxxiLOZVb0QqYU3S0dTq7xioTTx0rC9-mge" +
      "V_9SJ5cNGir6lOrtoKuhj1EPTXEq1JprISP-aJrl7jeyHBp6KrWA87jqe35ptO83uBE9NrcdZcnptV8Kq0BYyYPAWwB9" +
      "8z1Cszr3pLw0pShpg1hGrZFo33kP2fmldFLrAI-EA7eVQgik3T9ZztEg4b_FFPz8d3kShaPg-acn8_yBUN5fHmAyp8Ir" +
      "TJu_AHL0HTD-Zm3Gm3Y5WndL4_FxUoCY_HLf2JCFfUtkMjyjAMXHmcPNpos_WFpajv2Od59dyzrAd9G09XFJqkty47o-" +
      "HGPlmpAx36aUOc8JIbez_-5xiiStyIzNoLCM8bodjsEAlyKxfefIczw0QRocQDmQ_mouwDMNO9Wb"
    )
    assertEquals("""{"eventId":"run:vector","expiresAt":1767262500000}""", RelayAlertCrypto.decrypt(sender, key, bytes))
    assertNull(RelayAlertCrypto.decrypt("wrong-sender", key, bytes))
    bytes[12] = (bytes[12].toInt() xor 1).toByte()
    assertNull(RelayAlertCrypto.decrypt(sender, key, bytes))
  }
}
