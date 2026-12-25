package expo.modules.t3quotientlink

import org.json.JSONArray
import org.json.JSONObject

/** Keeps one secret text. Both calls throw when the storage itself fails. */
internal interface LinkStorage {
  /** Null when there is nothing, or it can no longer be decrypted. */
  fun load(): String?
  fun save(text: String)
}

internal class StoredPeer(
  val address: String,
  val channel: ByteArray,
  val relay: String,
  val name: String,
  val pending: Boolean,
  val port: Int?,
)

internal class Stored(val identity: KeyPair, val channelKey: KeyPair, val peers: List<StoredPeer>) {
  fun encode(): String = JSONObject()
    .put("version", 1)
    .put("addressKey", encode(identity.privateKey))
    .put("channelKey", encode(channelKey.privateKey))
    .put("peers", JSONArray(peers.map { peer ->
      JSONObject().put("address", peer.address).put("channel", encode(peer.channel)).put("relay", peer.relay)
        .put("name", peer.name).put("pending", peer.pending).put("port", peer.port ?: 0)
    }))
    .toString()

  companion object {
    fun fresh() = Stored(ed25519(), x25519(), emptyList())

    /** Null when the text is damaged. */
    fun decode(text: String): Stored? = runCatching {
      val json = JSONObject(text)
      require(json.getInt("version") == 1)
      val peers = json.getJSONArray("peers")
      Stored(
        ed25519(key32(json.getString("addressKey"))!!),
        x25519(key32(json.getString("channelKey"))!!),
        (0 until peers.length()).map { index ->
          val peer = peers.getJSONObject(index)
          StoredPeer(
            peer.getString("address").also { requireNotNull(key32(it)) },
            key32(peer.getString("channel"))!!,
            relayUrl(peer.getString("relay"))!!,
            peer.getString("name"),
            peer.getBoolean("pending"),
            peer.getInt("port").takeIf { it in 1..65535 },
          )
        },
      )
    }.getOrNull()
  }
}
