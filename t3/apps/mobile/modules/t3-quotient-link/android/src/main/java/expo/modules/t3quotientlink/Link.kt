package expo.modules.t3quotientlink

import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import org.json.JSONArray
import org.json.JSONObject

// The phone's half of the Quotient link protocol (version 1): it accepts invitations, then keeps a channel to each
// computer. Mirrors src/link.ts. The relay and everything it passes on are untrusted input.
internal const val ERR_INVALID = "ERR_LINK_INVALID"
internal const val ERR_REFUSED = "ERR_LINK_REFUSED"
internal const val ERR_TIMEOUT = "ERR_LINK_TIMEOUT"
internal const val ERR_RELAY = "ERR_LINK_RELAY"
internal const val ERR_UNKNOWN = "ERR_LINK_UNKNOWN"
internal const val ERR_STORAGE = "ERR_LINK_STORAGE"

internal class LinkException(val code: String, message: String) : Exception(message)

/** Waiting times in milliseconds. Only tests change them. */
internal data class Timing(
  val signIn: Long = 15_000, val reconnectMin: Long = 1000, val reconnectMax: Long = 60_000, val stable: Long = 30_000,
  val keepalive: Long = 30_000, val ping: Long = 30_000, val pairing: Long = 30_000, val retry: Long = 10_000,
  val retryMax: Long = 300_000, val lost: Long = 10_000, val oldKeys: Long = 30_000, val renew: Long = 24 * 3600_000L,
  val expire: Long = 25 * 3600_000L, val channelWait: Long = 10_000,
)

internal class Timer {
  var cancelled = false
  var handle: Cancellable? = null
  fun cancel() {
    cancelled = true
    handle?.cancel()
  }
}

/** Timers that run under the lock, and never after they were cancelled under it. */
internal class Timers(private val lock: ReentrantLock, private val clock: Clock) {
  fun now() = clock.now()
  fun after(delay: Long, block: () -> Unit): Timer {
    val timer = Timer()
    timer.handle = clock.schedule(delay) { lock.withLock { if (!timer.cancelled) block() } }
    return timer
  }
}

internal data class PeerInfo(val address: String, val name: String, val port: Int?, val online: Boolean, val open: Boolean)

private const val PAIR_FIRST = 0x01
private const val PAIR_SECOND = 0x02
private const val CHANNEL_FIRST = 0x11
private const val CHANNEL_SECOND = 0x12
private const val NO_CHANNEL = 0x13
private const val DATA = 0x20
private const val MAX_PEERS = 64
private const val MAX_MESSAGES = 1L shl 48
private val EMPTY = ByteArray(0)
private val PAIRED = "paired".toByteArray()

private fun prologue(label: String, initiator: ByteArray, responder: ByteArray) = label.toByteArray() + initiator + responder
private fun lower(one: ByteArray, other: ByteArray): Boolean {
  for (i in one.indices) if (one[i] != other[i]) return (one[i].toInt() and 0xff) < (other[i].toInt() and 0xff)
  return false
}

internal class Link(
  private val storage: LinkStorage,
  private val clock: Clock = SystemClock(),
  private val timing: Timing = Timing(),
  private val ids: StreamIds = processIds,
  /** Called on the clock's thread, without the lock. */
  private val onChange: () -> Unit = {},
) : Relay.Handlers {
  private inner class Peer(
    val address: String,
    var channel: ByteArray,
    var relay: String,
    var name: String,
    /** Stored before the other side's `paired` arrived. */
    var pending: Boolean,
    var port: Int?,
  ) : Carrier {
    val bytes = key32(address)!!
    val initiates = lower(identity.publicKey, bytes)
    val streams = Streams(lock, this, ids, timing.channelWait)
    var listener: Listener? = null
    /** The open channel, and earlier ones kept only to receive. */
    var current: Session? = null
    var old = listOf<Session>()
    /** Initiator: the handshake under way, with its keys once answered. */
    var handshake: Handshake? = null
    var answered: Session? = null
    /** Responder: the unconfirmed handshake. */
    var next: Session? = null
    var attempts = 0
    var lastStart = 0L
    var retry: Timer? = null
    var delayed: Timer? = null
    var renewal: Timer? = null
    var dropOld: Timer? = null

    override val open get() = current != null && relays[relay]?.ready == true
    override val congested get() = relays[relay]?.congested == true
    override fun send(frame: ByteArray) {
      expire(this)
      val keys = current ?: return
      val to = relays[relay]?.takeIf { it.ready } ?: return
      to.binary(bytes, DATA, keys.send.encrypt(frame))
      wear(this, keys)
    }
    override fun wanted() {
      if (!open) relays[relay]?.hurry(false, 2000)
    }
  }

  private class Accepting(val relay: Relay, val invitation: Invitation, val name: String, val done: (Result<PeerInfo>) -> Unit) {
    var joining = false
    var handshake: Handshake? = null
    var keys: Session? = null
    var theirName = ""
    var timer: Timer? = null
    val address get() = invitation.address
  }

  private val lock = ReentrantLock()
  private val timers = Timers(lock, clock)
  private val client = relayClient(timing.ping)
  private val peers = LinkedHashMap<String, Peer>()
  private val relays = HashMap<String, Relay>()
  private var accepting: Accepting? = null
  private var closed = false
  private var changed = false
  private val identity: KeyPair
  private val channelKey: KeyPair
  val address: String

  init {
    val text = try {
      storage.load()
    } catch (_: Exception) {
      throw LinkException(ERR_STORAGE, "The pairings cannot be read")
    }
    // Nothing is written until there is a pairing, so a passing decryption failure destroys nothing by itself.
    val stored = text?.let(Stored::decode) ?: Stored.fresh()
    identity = stored.identity
    channelKey = stored.channelKey
    address = encode(identity.publicKey)
    lock.withLock {
      // A pairing that was never confirmed is undone.
      for (peer in stored.peers) if (!peer.pending) peers[peer.address] = Peer(peer.address, peer.channel, peer.relay, peer.name, false, peer.port)
      if (peers.size != stored.peers.size) runCatching { save() }
      for (peer in peers.values) relay(peer.relay)
    }
  }

  fun list(): List<PeerInfo> = lock.withLock { peers.values.filter { !it.pending }.map(::info) }

  private fun info(peer: Peer) = PeerInfo(peer.address, peer.name, peer.listener?.takeIf { it.alive }?.port, online(peer), peer.open)

  /** Binds the listener and starts the relay connection; does not wait for the channel. */
  fun open(address: String): Int = lock.withLock {
    val peer = peers[address]?.takeIf { !it.pending && !closed } ?: throw LinkException(ERR_UNKNOWN, "Not paired with this computer")
    val relay = relay(peer.relay)
    if (relay.replaced) relay.hurry(true) else if (!relay.ready) relay.hurry(false, 5000)
    listen(peer)
  }

  private fun listen(peer: Peer): Int {
    peer.listener?.takeIf { it.alive }?.let { return it.port }
    val listener = try {
      Listener(peer.port, peer.streams::serve)
    } catch (_: java.io.IOException) {
      throw LinkException(ERR_RELAY, "No local port is available")
    }
    peer.listener = listener
    if (peer.port != listener.port) {
      peer.port = listener.port
      // The port works either way; only its reuse after a restart is lost.
      runCatching { save() }
    }
    change()
    return listener.port
  }

  fun pair(link: String, name: String, done: (Result<PeerInfo>) -> Unit) {
    fun reject(code: String, message: String) = done(Result.failure(LinkException(code, message)))
    val invitation = Invitation.parse(link) ?: return reject(ERR_INVALID, "This is not a Quotient link")
    lock.withLock {
      when {
        closed -> return reject(ERR_RELAY, "The link is closed")
        accepting != null -> return reject(ERR_REFUSED, "Another pairing is under way")
        invitation.address == address -> return reject(ERR_INVALID, "This link was made by this device")
        invitation.address !in peers && peers.size >= MAX_PEERS -> return reject(ERR_REFUSED, "Only $MAX_PEERS computers can be paired")
      }
      val relay = relay(invitation.relay)
      val clean = name.take(if (name.codePointCount(0, name.length) > 200) name.offsetByCodePoints(0, 200) else name.length)
      val pairing = Accepting(relay, invitation, clean, done)
      accepting = pairing
      pairing.timer = timers.after(timing.pairing) {
        if (relay.ready) refuse(ERR_TIMEOUT, "Pairing timed out") else refuse(ERR_RELAY, "The relay cannot be reached")
      }
      // Not `hurry(true)`: a relay made just now is already connecting, and that would start it over.
      if (relay.ready) join(pairing) else relay.hurry(false)
    }
  }

  fun forget(address: String) = lock.withLock {
    if (accepting?.address == address) refuse(ERR_REFUSED, "The computer was forgotten")
    val peer = peers.remove(address) ?: throw LinkException(ERR_UNKNOWN, "Not paired with this computer")
    try {
      save()
    } catch (error: LinkException) {
      peers[address] = peer
      throw error
    }
    discard(peer)
    relays[peer.relay]?.let(::allow)
    prune()
    change()
  }

  /** The app came to the foreground, or ([networkChanged]) its connections may be dead. */
  fun nudge(networkChanged: Boolean) = lock.withLock {
    relays.values.toList().forEach { it.hurry(networkChanged) }
  }

  fun close() {
    lock.withLock {
      if (closed) return
      refuse(ERR_RELAY, "The link is closed")
      closed = true
      peers.values.forEach(::discard)
      relays.values.forEach { it.stop() }
      relays.clear()
    }
    clock.close()
    client.dispatcher.executorService.shutdown()
  }

  private fun discard(peer: Peer) {
    reset(peer)
    peer.listener?.close()
    peer.listener = null
    peer.streams.close()
  }

  private fun save() {
    val stored = Stored(identity, channelKey, peers.values.map { StoredPeer(it.address, it.channel, it.relay, it.name, it.pending, it.port) })
    try {
      storage.save(stored.encode())
    } catch (_: Exception) {
      throw LinkException(ERR_STORAGE, "The pairing could not be stored")
    }
  }

  private fun change() {
    if (changed || closed) return
    changed = true
    clock.schedule(0) {
      lock.withLock { changed = false }
      onChange()
    }
  }

  private fun relay(url: String) = relays.getOrPut(url) {
    Relay(url, lock, identity, client, timing, timers, this).also { it.start() }
  }

  /** Closes connections to relays that nothing uses any more. */
  private fun prune() {
    relays.values.filter { relay -> accepting?.relay !== relay && peers.values.none { it.relay == relay.url } }.forEach {
      relays.remove(it.url)
      it.stop()
    }
  }

  private fun allowed(relay: Relay): List<String> =
    (listOfNotNull(accepting?.takeIf { it.relay === relay }?.address) + peers.values.filter { it.relay == relay.url }.map { it.address })
      .distinct().take(MAX_PEERS)

  private fun allow(relay: Relay) {
    if (relay.ready) relay.text(JSONObject().put("type", "allow").put("peers", JSONArray(allowed(relay))))
  }

  override fun keepalive(relay: Relay) = allow(relay)

  override fun ready(relay: Relay) {
    allow(relay)
    accepting?.takeIf { it.relay === relay && !it.joining }?.let(::join)
    change()
  }

  override fun down(relay: Relay) {
    peers.values.filter { it.relay == relay.url }.forEach(::reset)
    val pairing = accepting
    if (pairing?.relay === relay && (pairing.joining || relay.replaced)) refuse(ERR_RELAY, "The relay connection was lost")
    change()
  }

  override fun control(relay: Relay, message: Control) {
    val pairing = accepting?.takeIf { it.relay === relay }
    when (message) {
      is Control.Presence -> presence(relay, message.peer, message.online)
      is Control.Refused -> if (pairing?.joining == true && pairing.handshake == null) {
        refuse(ERR_REFUSED, "The invitation has expired or was used, or the computer is offline")
      }
      is Control.Joined ->
        if (pairing?.joining == true && pairing.handshake == null && pairing.address == message.peer) first(pairing)
        // Nobody was expected: this takes the permission back.
        else allow(relay)
    }
  }

  private fun join(pairing: Accepting) {
    pairing.joining = true
    allow(pairing.relay)
    pairing.relay.text(JSONObject().put("type", "join").put("to", pairing.address).put("ticket", pairing.invitation.ticket))
  }

  private fun first(pairing: Accepting) {
    val to = key32(pairing.address)!!
    val message = try {
      val handshake = Handshake(true, prologue("quotient-link-pair-v1", identity.publicKey, to), channelKey,
        pairing.invitation.channel, pairing.invitation.key)
      pairing.handshake = handshake
      handshake.write(JSONObject().put("name", pairing.name).toString().toByteArray())
    } catch (_: IllegalStateException) {
      return refuse(ERR_INVALID, "This link has an unusable key")
    }
    pairing.relay.binary(to, PAIR_FIRST, message)
  }

  private fun pairSecond(relay: Relay, from: String, content: ByteArray) {
    val pairing = accepting ?: return
    val handshake = pairing.handshake ?: return
    if (pairing.relay !== relay || pairing.address != from || pairing.keys != null) return
    val payload = try {
      handshake.read(content)
    } catch (_: RuntimeException) {
      return
    }
    pairing.theirName = runCatching { label(JSONObject(String(payload)).opt("name"))!! }.getOrNull()
      ?: return refuse(ERR_REFUSED, "The computer sent a malformed pairing message")
    val keys = handshake.split()
    pairing.keys = keys
    // A known computer keeps its record until the new pairing has succeeded.
    if (from !in peers) {
      if (peers.size >= MAX_PEERS) return refuse(ERR_REFUSED, "Only $MAX_PEERS computers can be paired")
      peers[from] = Peer(from, pairing.invitation.channel, relay.url, pairing.theirName, true, null)
      try {
        save()
      } catch (_: LinkException) {
        return refuse(ERR_STORAGE, "The pairing could not be stored")
      }
    }
    relay.binary(key32(from)!!, DATA, keys.send.encrypt(PAIRED))
  }

  /** Whether a data message was the `paired` that finishes a pairing. */
  private fun confirmation(relay: Relay, from: String, content: ByteArray): Boolean {
    val pairing = accepting?.takeIf { it.relay === relay && it.address == from } ?: return false
    val plaintext = pairing.keys?.receive?.decrypt(content) ?: return false
    if (!plaintext.contentEquals(PAIRED)) {
      refuse(ERR_REFUSED, "The computer did not confirm the pairing")
      return true
    }
    val peer = peers[from] ?: return true
    val before = listOf(peer.channel, peer.relay, peer.name, peer.pending)
    reset(peer)
    peer.channel = pairing.invitation.channel
    peer.relay = relay.url
    peer.name = pairing.theirName
    peer.pending = false
    val port = try {
      val bound = listen(peer)
      save()
      bound
    } catch (error: LinkException) {
      peer.channel = before[0] as ByteArray
      peer.relay = before[1] as String
      peer.name = before[2] as String
      peer.pending = before[3] as Boolean
      refuse(error.code, error.message!!)
      return true
    }
    accepting = null
    pairing.timer?.cancel()
    // Presence may have arrived before the pairing was confirmed.
    allow(relay)
    prune()
    if (peer.initiates) start(peer)
    change()
    pairing.done(Result.success(info(peer).copy(port = port)))
    return true
  }

  private fun refuse(code: String, reason: String) {
    val pairing = accepting ?: return
    accepting = null
    pairing.timer?.cancel()
    peers[pairing.address]?.takeIf { it.pending }?.let {
      peers.remove(it.address)
      discard(it)
      // If this fails the record stays marked as pending, so the next start drops it.
      runCatching { save() }
    }
    allow(pairing.relay)
    prune()
    change()
    pairing.done(Result.failure(LinkException(code, reason)))
  }

  override fun binary(relay: Relay, from: String, payload: ByteArray) {
    val type = payload[0].toInt()
    val content = payload.copyOfRange(1, payload.size)
    if (type == PAIR_SECOND) return pairSecond(relay, from, content)
    if (type == DATA && confirmation(relay, from, content)) return
    val peer = peers[from]?.takeIf { !it.pending && it.relay == relay.url } ?: return
    when {
      type == DATA -> data(peer, relay, content)
      type == CHANNEL_FIRST && !peer.initiates -> respond(peer, relay, content)
      type == CHANNEL_SECOND && peer.initiates -> answered(peer, relay, content)
      type == NO_CHANNEL && content.isEmpty() && peer.initiates -> {
        // The computer has no channel, so what ran over ours is gone there.
        peer.streams.drop()
        schedule(peer)
      }
    }
  }

  // Channel

  private fun online(peer: Peer) = relays[peer.relay]?.online?.contains(peer.address) == true

  private fun presence(relay: Relay, address: String, online: Boolean) {
    // Only allowed peers are remembered, so the relay cannot grow this set at will.
    if (online && address in allowed(relay)) relay.online.add(address) else relay.online.remove(address)
    peers[address]?.takeIf { it.relay == relay.url }?.let { peer ->
      if (!online) reset(peer)
      else if (!peer.pending && peer.current == null && peer.handshake == null && peer.initiates) start(peer)
    }
    change()
  }

  private fun start(peer: Peer) {
    peer.retry?.cancel()
    peer.delayed?.cancel()
    peer.delayed = null
    val relay = relays[peer.relay]
    if (relay?.ready != true || !online(peer) || peer.pending) return
    val handshake = Handshake(true, prologue("quotient-link-v1", identity.publicKey, peer.bytes), channelKey, peer.channel)
    // A stored channel key of small order cannot be used; the peer just stays closed.
    val first = try {
      handshake.write(EMPTY)
    } catch (_: IllegalStateException) {
      return
    }
    peer.handshake = handshake
    peer.answered = null
    peer.lastStart = timers.now()
    relay.binary(peer.bytes, CHANNEL_FIRST, first)
    val wait = minOf(timing.retry shl minOf(peer.attempts++, 20), timing.retryMax)
    peer.retry = timers.after(wait) { start(peer) }
  }

  /** A new handshake asked for by a lost channel: not more often than the protocol allows. */
  private fun schedule(peer: Peer) {
    if (peer.delayed != null || !online(peer)) return
    val wait = peer.lastStart + timing.lost - timers.now()
    if (wait <= 0) start(peer)
    else peer.delayed = timers.after(wait) {
      peer.delayed = null
      start(peer)
    }
  }

  private fun respond(peer: Peer, relay: Relay, content: ByteArray) {
    val handshake = Handshake(false, prologue("quotient-link-v1", peer.bytes, identity.publicKey), channelKey)
    val answer = try {
      if (handshake.read(content).isNotEmpty() || !handshake.remoteStatic!!.contentEquals(peer.channel)) return
      handshake.write(EMPTY)
    } catch (_: RuntimeException) {
      return
    }
    peer.next = handshake.split()
    relay.binary(peer.bytes, CHANNEL_SECOND, answer)
  }

  private fun answered(peer: Peer, relay: Relay, content: ByteArray) {
    val handshake = peer.handshake ?: return
    if (peer.answered != null) return
    try {
      if (handshake.read(content).isNotEmpty()) return
    } catch (_: RuntimeException) {
      return
    }
    val keys = handshake.split()
    peer.answered = keys
    relay.binary(peer.bytes, DATA, keys.send.encrypt(EMPTY))
  }

  private fun data(peer: Peer, relay: Relay, content: ByteArray) {
    expire(peer)
    // Newest keys first. A handshake's keys open nothing but its empty confirmation.
    val unconfirmed = if (peer.initiates) peer.answered else peer.next
    val confirmation = unconfirmed?.receive?.decrypt(content)
    if (unconfirmed != null && confirmation != null) {
      if (confirmation.isNotEmpty()) return
      open(peer, unconfirmed)
      if (!peer.initiates) relay.binary(peer.bytes, DATA, unconfirmed.send.encrypt(EMPTY))
      // Only now: streams send on the new channel, which the other side accepts after our confirmation.
      peer.streams.opened()
      return
    }
    for (keys in listOfNotNull(peer.current) + if (peer.current != null) peer.old else emptyList()) {
      val plaintext = keys.receive.decrypt(content) ?: continue
      // A second message on the new channel shows that the other side has moved to it.
      if (keys === peer.current && ++keys.received >= 2) forgetOld(peer)
      if (plaintext.isNotEmpty()) peer.streams.receive(plaintext)
      wear(peer, keys)
      return
    }
    if (peer.current != null) end(peer)
    else if (peer.initiates) { if (peer.handshake == null) schedule(peer) }
    else if (peer.next == null) relay.binary(peer.bytes, NO_CHANNEL, EMPTY)
  }

  private fun open(peer: Peer, keys: Session) {
    peer.dropOld?.cancel()
    peer.current?.let { peer.old = (listOf(it) + peer.old).take(2) }
    if (peer.old.isNotEmpty()) peer.dropOld = timers.after(timing.oldKeys) { forgetOld(peer) }
    keys.opened = timers.now()
    keys.received = 1
    peer.current = keys
    peer.renewal?.cancel()
    if (peer.initiates) {
      peer.retry?.cancel()
      peer.delayed?.cancel()
      peer.delayed = null
      peer.handshake = null
      peer.answered = null
      peer.attempts = 0
      peer.renewal = timers.after(timing.renew) { start(peer) }
    } else {
      peer.next = null
      peer.renewal = timers.after(timing.expire) { end(peer) }
    }
    change()
  }

  private fun forgetOld(peer: Peer) {
    peer.dropOld?.cancel()
    peer.old = emptyList()
  }

  /** Timers stand still while a phone sleeps, so the age is checked on use too. */
  private fun expire(peer: Peer) {
    val keys = peer.current ?: return
    val age = timers.now() - keys.opened
    if (!peer.initiates) { if (age > timing.expire) end(peer) }
    else if (age > timing.renew && peer.handshake == null) schedule(peer)
  }

  private fun wear(peer: Peer, keys: Session) {
    val used = maxOf(keys.send.count, keys.receive.count)
    if (used >= MAX_MESSAGES && peer.current === keys) end(peer)
    else if (used >= MAX_MESSAGES / 2 && peer.initiates && peer.handshake == null) schedule(peer)
  }

  /** The channel is gone while the other may still be there. */
  private fun end(peer: Peer) {
    forgetOld(peer)
    peer.renewal?.cancel()
    peer.current = null
    peer.streams.drop()
    if (online(peer)) {
      if (!peer.initiates) relays[peer.relay]!!.binary(peer.bytes, NO_CHANNEL, EMPTY)
      else if (peer.handshake == null) schedule(peer)
    }
    change()
  }

  /** Everything about the channel goes: the other is offline, forgotten or paired anew. */
  private fun reset(peer: Peer) {
    val open = peer.current != null
    forgetOld(peer)
    peer.retry?.cancel()
    peer.delayed?.cancel()
    peer.renewal?.cancel()
    peer.current = null
    peer.handshake = null
    peer.answered = null
    peer.next = null
    peer.delayed = null
    peer.attempts = 0
    peer.lastStart = 0
    peer.streams.drop()
    if (open) change()
  }

  companion object {
    /** Stream ids start at a random value once per process. */
    private val processIds = StreamIds()
  }
}
