package expo.modules.t3quotientlink

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3QuotientLinkModule : Module() {
  @Volatile private var link: Link? = null
  private var network: ConnectivityManager.NetworkCallback? = null
  private var destroyed = false

  private val connectivity get() = appContext.reactContext?.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

  /** Made on first use: it reads the stored pairings and connects when there are any. */
  @Synchronized
  private fun link(): Link {
    link?.let { return it }
    val context = appContext.reactContext
    if (destroyed || context == null) throw LinkException(ERR_STORAGE, "The app is not ready")
    val storage = try {
      KeystoreStorage(context.applicationContext)
    } catch (_: Exception) {
      throw LinkException(ERR_STORAGE, "The Android Keystore is unavailable")
    }
    return Link(storage, onChange = { sendEvent("onChange", emptyMap<String, Any>()) }).also { link = it }
  }

  private inline fun <T> coded(block: () -> T): T = try {
    block()
  } catch (error: LinkException) {
    throw CodedException(error.code, error.message, null)
  }

  private fun map(peer: PeerInfo) = mapOf(
    "address" to peer.address, "name" to peer.name, "port" to peer.port, "online" to peer.online, "open" to peer.open,
  )

  override fun definition() = ModuleDefinition {
    Name("T3QuotientLink")
    Events("onChange")

    AsyncFunction("pair") { text: String, name: String, promise: Promise ->
      coded {
        link().pair(text, name) { result ->
          result.fold(
            { promise.resolve(mapOf("address" to it.address, "name" to it.name, "port" to it.port)) },
            {
              val error = it as LinkException
              promise.reject(error.code, error.message, null)
            },
          )
        }
      }
    }

    AsyncFunction("open") { address: String -> coded { mapOf("port" to link().open(address)) } }
    AsyncFunction("forget") { address: String -> coded { link().forget(address) } }
    AsyncFunction("list") { coded { link().list().map(::map) } }

    OnCreate {
      val callback = object : ConnectivityManager.NetworkCallback() {
        private var current: Network? = null
        private var lost = false

        override fun onAvailable(network: Network) {
          // The first call reports the network that was already there. One that went away took its connections along.
          val changed = lost || (current != null && current != network)
          current = network
          lost = false
          link?.nudge(changed)
        }

        override fun onLost(network: Network) {
          lost = true
        }
      }
      connectivity?.registerDefaultNetworkCallback(callback)
      network = callback
    }

    OnActivityEntersForeground {
      link?.nudge(false)
    }

    OnDestroy {
      network?.let { runCatching { connectivity?.unregisterNetworkCallback(it) } }
      synchronized(this@T3QuotientLinkModule) {
        destroyed = true
        link?.close()
        link = null
      }
    }
  }
}
